// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { playableStart, openInTime, waitForDecodableFrame, VideoWaitError, type WaitForFrameOptions } from './mediaReadiness'

// ---------------------------------------------------------------------------
// waitForDecodableFrame
// ---------------------------------------------------------------------------

/**
 * The two engine behaviours this function sits between. A
 * `prerolling` element reaches `canplay` on its own; a `passive` one
 * only ever does so once something plays it, which is WebKitGTK and
 * which deadlocked a wait that ran before the caller's own `play()`.
 */
function fakeVideo(kind: 'prerolling' | 'passive' | 'dead', readyState = 0) {
  const listeners = new Map<string, Set<() => void>>()
  const video = {
    readyState,
    playCalls: 0,
    pauseCalls: 0,
    muted: false,
    buffered: { length: 0 },
    pause() {
      video.pauseCalls++
    },
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
      if (type === 'canplay' && kind === 'prerolling') queueMicrotask(() => video.fire('canplay'))
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn)
    },
    fire(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn()
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0
    },
    play() {
      video.playCalls++
      if (kind === 'passive') queueMicrotask(() => video.fire('canplay'))
      return Promise.resolve()
    },
  }
  return video
}

describe('waitForDecodableFrame', () => {
  it('resolves without playing when the element is already decodable', async () => {
    const video = fakeVideo('prerolling', 4)
    await waitForDecodableFrame(video as unknown as HTMLVideoElement)
    expect(video.playCalls).toBe(0)
  })

  it('resolves on canplay from an engine that prerolls by itself', async () => {
    const video = fakeVideo('prerolling')
    await waitForDecodableFrame(video as unknown as HTMLVideoElement)
    expect(video.listenerCount('canplay')).toBe(0)
  })

  // The regression. A passive engine emits `canplay` only in response
  // to being played, so a wait that does not nudge never resolves and
  // the caller's own `play()` — which comes after this wait — can
  // never run. Measured on WebKitGTK: 88 s buffered, readyState 1.
  it('nudges a passive engine into prerolling rather than waiting for it', async () => {
    const video = fakeVideo('passive')
    await waitForDecodableFrame(video as unknown as HTMLVideoElement)
    expect(video.playCalls).toBe(1)
  })

  it('survives a rejected play() and still resolves if canplay arrives', async () => {
    const video = fakeVideo('prerolling')
    video.play = () => {
      video.playCalls++
      return Promise.reject(new Error('NotAllowedError'))
    }
    await waitForDecodableFrame(video as unknown as HTMLVideoElement)
    expect(video.playCalls).toBe(1)
  })

  // An output is a window on a projector and the nudge is not a
  // playback the operator asked for, so no autoplay policy should have
  // grounds to refuse it and nothing should come out of the speakers.
  it('mutes before nudging', async () => {
    const video = fakeVideo('passive')
    await waitForDecodableFrame(video as unknown as HTMLVideoElement)
    expect(video.muted).toBe(true)
  })

  // The multi-monitor output's case: it wants the pipeline prerolled
  // but its playhead belongs to `outputSync`, which decides play/pause
  // from the control window's transport.
  it('pauses on resolve when the caller asked it to', async () => {
    const video = fakeVideo('passive')
    await waitForDecodableFrame(video as unknown as HTMLVideoElement, { pauseWhenReady: true })
    expect(video.playCalls).toBe(1)
    expect(video.pauseCalls).toBe(1)
  })

  it('leaves the element playing when the caller did not', async () => {
    const video = fakeVideo('passive')
    await waitForDecodableFrame(video as unknown as HTMLVideoElement)
    expect(video.pauseCalls).toBe(0)
  })

  // A rejection means the nudge never took, so there is nothing to
  // pause — and pausing would hide the throw behind a second operation
  // that can itself fail.
  it('does not pause on the timeout path', async () => {
    vi.useFakeTimers()
    try {
      const video = fakeVideo('dead')
      const seen = waitForDecodableFrame(video as unknown as HTMLVideoElement, {
        timeoutMs: 20000,
        pauseWhenReady: true,
      }).catch((e: Error) => e)
      await vi.advanceTimersByTimeAsync(20000)
      await seen
      expect(video.pauseCalls).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects and unhooks when no frame ever becomes decodable', async () => {
    vi.useFakeTimers()
    try {
      const video = fakeVideo('dead')
      const settled = waitForDecodableFrame(video as unknown as HTMLVideoElement, { timeoutMs: 20000 })
      const seen = settled.catch((e: Error) => e)
      await vi.advanceTimersByTimeAsync(20000)
      const err = await seen
      expect((err as Error).message).toMatch(/took too long/)
      expect(video.listenerCount('canplay')).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the timeout once a frame arrives', async () => {
    vi.useFakeTimers()
    try {
      const video = fakeVideo('passive')
      await waitForDecodableFrame(video as unknown as HTMLVideoElement, { timeoutMs: 20000 })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

// ---------------------------------------------------------------------------
// waitForDecodableFrame — which failure, and when
// ---------------------------------------------------------------------------

describe('waitForDecodableFrame: slow or stuck', () => {
  let visibility: DocumentVisibilityState

  function show(state: DocumentVisibilityState): void {
    visibility = state
    document.dispatchEvent(new Event('visibilitychange'))
  }

  beforeEach(() => {
    vi.useFakeTimers()
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** Start a wait that never gets a frame, and record how it ends. */
  function wait(options: WaitForFrameOptions, video = fakeVideo('dead')) {
    const run = { video, error: null as VideoWaitError | null, resolved: false }
    waitForDecodableFrame(video as unknown as HTMLVideoElement, options).then(
      () => { run.resolved = true },
      (e: VideoWaitError) => { run.error = e },
    )
    return run
  }

  it('calls a wait slow when no video data arrived', async () => {
    const run = wait({ timeoutMs: 20000, stuckAfterMs: 8000, mediaArrived: new Promise(() => {}) })
    await vi.advanceTimersByTimeAsync(19999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error).toBeInstanceOf(VideoWaitError)
    expect(run.error?.kind).toBe('slow')
  })

  // The browser's own HLS and a single file never say when data came.
  it('calls it stuck when the element has data and nothing said it arrived', async () => {
    const video = fakeVideo('dead')
    video.buffered = { length: 1 }
    const run = wait({ timeoutMs: 20000 }, video)
    await vi.advanceTimersByTimeAsync(20000)
    expect(run.error?.kind).toBe('stuck')
  })

  it('calls it stuck, counting from the download rather than the start', async () => {
    let arrive = (): void => {}
    const run = wait({ timeoutMs: 20000, stuckAfterMs: 8000, mediaArrived: new Promise(r => { arrive = r }) })
    await vi.advanceTimersByTimeAsync(5000)
    arrive()
    await vi.advanceTimersByTimeAsync(7999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('stuck')
    expect(vi.getTimerCount()).toBe(0)
  })

  // The last second of the download's time is not the player's.
  it('gives data that arrives late the same time to show as data that arrives early', async () => {
    let arrive = (): void => {}
    const run = wait({ timeoutMs: 20000, stuckAfterMs: 8000, mediaArrived: new Promise(r => { arrive = r }) })
    await vi.advanceTimersByTimeAsync(19000)
    arrive()
    await vi.advanceTimersByTimeAsync(7999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('stuck')
  })

  // Nothing has been asked of the network until the player opens, so it
  // is not the connection that is slow.
  it('calls a player that never opens stuck, without waiting out the download', async () => {
    const run = wait({
      timeoutMs: 20000, stuckAfterMs: 8000,
      mediaOpened: new Promise(() => {}), mediaArrived: new Promise(() => {}),
    })
    await vi.advanceTimersByTimeAsync(8000)
    expect(run.error?.kind).toBe('stuck')
    expect(vi.getTimerCount()).toBe(0)
  })

  // Nothing can download before the player opens, so the time it took to
  // open is not the connection's to answer for.
  it('gives the download its whole time from when the player opened', async () => {
    let open = (): void => {}
    let arrive = (): void => {}
    const run = wait({
      timeoutMs: 20000, stuckAfterMs: 8000,
      mediaOpened: new Promise(r => { open = r }), mediaArrived: new Promise(r => { arrive = r }),
    })
    await vi.advanceTimersByTimeAsync(7000)
    open()
    await vi.advanceTimersByTimeAsync(19000)
    expect(run.error).toBeNull()
    arrive()
    await vi.advanceTimersByTimeAsync(7999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('stuck')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('calls that download slow when its whole time has gone', async () => {
    let open = (): void => {}
    const run = wait({
      timeoutMs: 20000, stuckAfterMs: 8000,
      mediaOpened: new Promise(r => { open = r }), mediaArrived: new Promise(() => {}),
    })
    await vi.advanceTimersByTimeAsync(7000)
    open()
    await vi.advanceTimersByTimeAsync(19999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('slow')
    expect(vi.getTimerCount()).toBe(0)
  })

  /** An element whose `play()` the browser refuses for want of a tap. */
  function refusing(): ReturnType<typeof fakeVideo> {
    const video = fakeVideo('dead')
    video.play = () => Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    return video
  }

  // An iPhone that wants a tap refuses the play and never opens the
  // player. More time does not help it, so the visitor is asked early.
  it('gives a player the browser refused to play two seconds to open', async () => {
    const never = new Promise<void>(() => {})
    const run = wait({ timeoutMs: 20000, stuckAfterMs: 8000, mediaOpened: never, mediaArrived: never }, refusing())
    await vi.advanceTimersByTimeAsync(1999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('refused')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves the network its whole time when the player opened anyway', async () => {
    let arrive = (): void => {}
    const run = wait({
      timeoutMs: 20000, stuckAfterMs: 8000,
      mediaOpened: Promise.resolve(), mediaArrived: new Promise(r => { arrive = r }),
    }, refusing())
    await vi.advanceTimersByTimeAsync(19000)
    expect(run.error).toBeNull()
    arrive()
    // And the picture its whole time after that.
    await vi.advanceTimersByTimeAsync(7999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('refused')
  })

  // The browser's own HLS and a single file never say when data came, and
  // an iPhone that wants a tap may ask for none.
  it('does not blame the network for a refused video that cannot say what arrived', async () => {
    const run = wait({ timeoutMs: 20000, stuckAfterMs: 8000, mediaOpened: Promise.resolve() }, refusing())
    await vi.advanceTimersByTimeAsync(7999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('refused')
  })

  it('calls a refused video slow when it was the network that owed the next step', async () => {
    const run = wait({
      timeoutMs: 20000, stuckAfterMs: 8000, mediaOpened: Promise.resolve(), mediaArrived: new Promise(() => {}),
    }, refusing())
    await vi.advanceTimersByTimeAsync(20000)
    expect(run.error?.kind).toBe('slow')
  })

  it('shows a refused video that loads anyway', async () => {
    const run = wait({ timeoutMs: 20000, stuckAfterMs: 8000, mediaOpened: new Promise(() => {}) }, refusing())
    await vi.advanceTimersByTimeAsync(1500)
    run.video.fire('canplay')
    await vi.advanceTimersByTimeAsync(0)
    expect(run.resolved).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  // hls.js interrupts a play by reattaching the element. That is not the
  // browser asking for a tap.
  it('gives an interrupted play the ordinary time', async () => {
    const video = refusing()
    video.play = () => Promise.reject(Object.assign(new Error('no'), { name: 'AbortError' }))
    const run = wait({ timeoutMs: 20000, stuckAfterMs: 8000, mediaOpened: new Promise(() => {}) }, video)
    await vi.advanceTimersByTimeAsync(7999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('stuck')
  })

  it('stops that clock when the player opens', async () => {
    const run = wait({
      timeoutMs: 20000, stuckAfterMs: 8000,
      mediaOpened: Promise.resolve(), mediaArrived: new Promise(() => {}),
    })
    await vi.advanceTimersByTimeAsync(19999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('slow')
  })

  it('calls it stuck when the browser has told the player not to download', async () => {
    const run = wait({
      timeoutMs: 20000, stuckAfterMs: 8000,
      mediaOpened: Promise.resolve(), mediaArrived: new Promise(() => {}), downloadHeld: () => true,
    })
    await vi.advanceTimersByTimeAsync(20000)
    expect(run.error?.kind).toBe('stuck')
  })

  describe('openInTime', () => {
    function open(opening: Promise<void>, onlyWhileVisible = false, video = document.createElement('video')) {
      const run = { error: null as unknown, resolved: false }
      openInTime(opening, video, { timeoutMs: 20000, onlyWhileVisible })
        .then(() => { run.resolved = true }, e => { run.error = e })
      return run
    }

    it('gives up on a source that never answers', async () => {
      const run = open(new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(20000)
      expect(run.error).toMatchObject({ name: 'VideoWaitError', kind: 'slow' })
      expect(vi.getTimerCount()).toBe(0)
    })

    // A single file with its index at the end has to arrive whole.
    it('gives a file time for as long as it is still arriving', async () => {
      const video = document.createElement('video')
      const run = open(new Promise(() => {}), false, video)
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(15000)
        video.dispatchEvent(new Event('progress'))
      }
      await vi.advanceTimersByTimeAsync(19999)
      expect(run.error).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(run.error).toMatchObject({ kind: 'slow' })
      video.dispatchEvent(new Event('progress'))
      expect(vi.getTimerCount()).toBe(0)
    })

    it('passes a source on as it settles, and leaves no timer', async () => {
      const opened = open(Promise.resolve())
      const failed = open(Promise.reject(new Error('404')))
      await vi.advanceTimersByTimeAsync(0)
      expect(opened.resolved).toBe(true)
      expect(failed.error).toMatchObject({ message: '404' })
      expect(vi.getTimerCount()).toBe(0)
    })

    it('holds its clock while the page is out of sight', async () => {
      visibility = 'hidden'
      const run = open(new Promise(() => {}), true)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(run.error).toBeNull()
      show('visible')
      await vi.advanceTimersByTimeAsync(20000)
      expect(run.error).toMatchObject({ kind: 'slow', wasHidden: true })
    })
  })

  it('waits the whole time without stuckAfterMs, and still says stuck', async () => {
    const run = wait({ timeoutMs: 20000, mediaArrived: Promise.resolve() })
    await vi.advanceTimersByTimeAsync(19999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('stuck')
  })

  it('leaves no timer behind when the frame comes after the data', async () => {
    const run = wait({ timeoutMs: 20000, stuckAfterMs: 8000, mediaArrived: Promise.resolve() })
    await vi.advanceTimersByTimeAsync(1000)
    run.video.fire('canplay')
    await vi.advanceTimersByTimeAsync(0)
    expect(run.resolved).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not start the stuck clock for data that arrives after the frame', async () => {
    let arrive = (): void => {}
    const run = wait({ stuckAfterMs: 8000, mediaArrived: new Promise(r => { arrive = r }) })
    run.video.fire('canplay')
    arrive()
    await vi.advanceTimersByTimeAsync(0)
    expect(run.resolved).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('names the error play() was refused with', async () => {
    const video = fakeVideo('dead')
    video.play = () => Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    const run = wait({ timeoutMs: 1000 }, video)
    await vi.advanceTimersByTimeAsync(1000)
    expect(run.error?.playRefusal).toBe('NotAllowedError')
  })

  // A visitor who follows a link from a chat app and goes back to it
  // must not return to a failure their absence caused.
  it('holds the clock while the page is out of sight, and starts it again on return', async () => {
    const run = wait({ timeoutMs: 20000, stuckAfterMs: 8000, mediaArrived: Promise.resolve(), onlyWhileVisible: true })
    await vi.advanceTimersByTimeAsync(7000)
    show('hidden')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(run.error).toBeNull()
    show('visible')
    await vi.advanceTimersByTimeAsync(7999)
    expect(run.error).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.error?.kind).toBe('stuck')
    expect(run.error?.wasHidden).toBe(true)
  })

  it('starts no clock for a page that opened out of sight until it is seen', async () => {
    visibility = 'hidden'
    const run = wait({ timeoutMs: 20000, onlyWhileVisible: true })
    await vi.advanceTimersByTimeAsync(600_000)
    expect(run.error).toBeNull()
    show('visible')
    await vi.advanceTimersByTimeAsync(20000)
    expect(run.error?.wasHidden).toBe(true)
  })

  // An output window may never report itself visible.
  it('counts hidden time for a caller that did not ask otherwise', async () => {
    visibility = 'hidden'
    const run = wait({ timeoutMs: 20000 })
    await vi.advanceTimersByTimeAsync(20000)
    expect(run.error?.kind).toBe('slow')
  })

  it('stops listening for visibility on either outcome', async () => {
    const added = vi.spyOn(document, 'addEventListener')
    const removed = vi.spyOn(document, 'removeEventListener')
    const handlers = (spy: typeof added | typeof removed): Set<unknown> =>
      new Set(spy.mock.calls.filter(([type]) => type === 'visibilitychange').map(([, handler]) => handler))
    const opts = { timeoutMs: 1000, stuckAfterMs: 500, mediaArrived: Promise.resolve(), onlyWhileVisible: true }
    const failed = wait(opts)
    await vi.advanceTimersByTimeAsync(1000)
    expect(failed.error).not.toBeNull()
    const shown = wait(opts)
    await vi.advanceTimersByTimeAsync(0)
    shown.video.fire('canplay')
    await vi.advanceTimersByTimeAsync(0)
    expect(shown.resolved).toBe(true)
    expect(handlers(added).size).toBeGreaterThan(0)
    expect(handlers(removed)).toEqual(handlers(added))
  })
})

// ---------------------------------------------------------------------------
// playableStart
// ---------------------------------------------------------------------------

function ranges(...pairs: Array<[number, number]>): TimeRanges {
  return {
    length: pairs.length,
    start: (i: number) => pairs[i][0],
    end: (i: number) => pairs[i][1],
  } as unknown as TimeRanges
}

describe('playableStart', () => {
  it('is zero when the asset is buffered from the start', () => {
    expect(playableStart(ranges([0, 94.1]))).toBe(0)
  })

  it('is zero before anything is buffered, so a fresh element is untouched', () => {
    expect(playableStart(ranges())).toBe(0)
  })

  // The regression. WebKitGTK measured [6.0, 94.1] on a 94.1 s asset;
  // rewinding to 0 parks a decodable element on a hole, which reads
  // exactly like a frozen first frame and reports nothing.
  it('skips a hole at the head rather than parking the playhead in it', () => {
    expect(playableStart(ranges([5.999999, 94.099999]))).toBeCloseTo(5.999999)
  })

  it('takes the earliest range when several are buffered', () => {
    expect(playableStart(ranges([40, 50], [6, 12]))).toBe(6)
  })

  it('still answers zero when a range merely touches it', () => {
    expect(playableStart(ranges([0, 0.5], [6, 94.1]))).toBe(0)
  })

  // A zero-length range at the origin contains no frame, so it is not
  // somewhere to park: `end > 0` is what rules it out.
  it('ignores an empty range at the origin', () => {
    expect(playableStart(ranges([0, 0], [6, 94.1]))).toBe(6)
  })
})

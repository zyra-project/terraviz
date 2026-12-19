// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for a published volume's atlas stream: the codec question asked
 * before anything is fetched, the frame arithmetic that skips held
 * copies, the clock-following law, and the stream's lifecycle against a
 * stand-in loader and element, since a unit test can decode no video.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  atlasFrameIndex,
  atlasSync,
  canDecodeVolumeCodec,
  stallLimit,
  volumeCodecMime,
  VolumeStream,
  type AtlasLoader,
  type VolumeStreamFailure,
  type VolumeStreamOptions,
} from './volumeStream'
import type { VolumeFrameResult } from './earthTileLayer'
import { parseVolumeLayout, type VolumeLayout } from '../types/volume-layout'
import { twoFrameLayoutJson, volumeLayoutJson, VOLUME_ATLAS_URL, VOLUME_CODEC } from '../types/volume-wire.test-fixtures'

function layout(raw: Record<string, unknown>): VolumeLayout {
  const l = parseVolumeLayout(raw)
  if (!l) throw new Error('fixture did not parse')
  return l
}

// --- the codec -----------------------------------------------------------------

describe('canDecodeVolumeCodec', () => {
  it('asks about the codec in an MP4 container', () => {
    expect(volumeCodecMime('avc1.640033')).toBe('video/mp4; codecs="avc1.640033"')
  })

  it('takes Media Source Extensions at its word', () => {
    const isTypeSupported = vi.fn(() => true)
    expect(canDecodeVolumeCodec(VOLUME_CODEC, { isTypeSupported, canPlayType: () => '' })).toBe(true)
    expect(isTypeSupported).toHaveBeenCalledWith('video/mp4; codecs="avc1.640033"')
  })

  it('takes a native player that says maybe or probably', () => {
    expect(canDecodeVolumeCodec('hvc1.1.6.L153.B0', { isTypeSupported: () => false, canPlayType: () => 'probably' })).toBe(true)
    expect(canDecodeVolumeCodec('hvc1.1.6.L153.B0', { isTypeSupported: null, canPlayType: () => 'maybe' })).toBe(true)
  })

  it('refuses when neither path says yes', () => {
    expect(canDecodeVolumeCodec('hvc1.1.6.L153.B0', { isTypeSupported: () => false, canPlayType: () => '' })).toBe(false)
    expect(canDecodeVolumeCodec('hvc1.1.6.L153.B0', {})).toBe(false)
  })

  it('treats a throwing answer as no answer, and tries the other path', () => {
    const boom = () => {
      throw new Error('nope')
    }
    expect(canDecodeVolumeCodec(VOLUME_CODEC, { isTypeSupported: boom, canPlayType: () => 'maybe' })).toBe(true)
    expect(canDecodeVolumeCodec(VOLUME_CODEC, { isTypeSupported: () => false, canPlayType: boom })).toBe(false)
  })
})

// --- the frames ----------------------------------------------------------------

describe('atlasFrameIndex', () => {
  it('counts each held frame once', () => {
    // Held three copies: output frames 0-2 are atlas frame 0, 3-5 frame 1.
    expect(atlasFrameIndex(0, 3)).toBe(0)
    expect(atlasFrameIndex(2 / 30, 3)).toBe(0)
    expect(atlasFrameIndex(3 / 30, 3)).toBe(1)
    expect(atlasFrameIndex(5 / 30, 3)).toBe(1)
    expect(atlasFrameIndex(6 / 30, 3)).toBe(2)
  })

  it('rounds a timestamp a hair before its frame onto it', () => {
    expect(atlasFrameIndex(3 / 30 - 1e-6, 3)).toBe(1)
    expect(atlasFrameIndex(1 / 30 - 1e-6, 1)).toBe(1)
  })

  it('answers null for a time or count that is not one', () => {
    expect(atlasFrameIndex(Number.NaN, 3)).toBeNull()
    expect(atlasFrameIndex(-1, 3)).toBeNull()
    expect(atlasFrameIndex(1, 0)).toBeNull()
    expect(atlasFrameIndex(1, 1.5)).toBeNull()
  })
})

describe('stallLimit', () => {
  it('allows eight timesteps of frames', () => {
    expect(stallLimit(1)).toBe(8)
    expect(stallLimit(2)).toBe(16)
    expect(stallLimit(0)).toBe(8)
  })
})

// --- following the clock -------------------------------------------------------

describe('atlasSync', () => {
  it('leaves an atlas on the clock where it is, at the clock rate', () => {
    const s = atlasSync({ time: 4, duration: 10, rate: 1 }, { time: 4, duration: 10 })
    expect(s.shouldSeek).toBe(false)
    expect(s.targetTime).toBeCloseTo(4, 6)
    expect(s.rate).toBeCloseTo(1, 6)
  })

  it('carries the clock position onto a playlist a little longer', () => {
    // An HLS playlist's rounding leaves the durations a frame apart; the
    // position is a fraction, not a time.
    const s = atlasSync({ time: 5, duration: 10, rate: 1 }, { time: 5.016, duration: 10.033 })
    expect(s.targetTime).toBeCloseTo(5.0165, 3)
    expect(s.shouldSeek).toBe(false)
  })

  it('trims the rate for small drift and seeks past the threshold', () => {
    const behind = atlasSync({ time: 4, duration: 10, rate: 1 }, { time: 3.95, duration: 10 })
    expect(behind.shouldSeek).toBe(false)
    expect(behind.rate).toBeGreaterThan(1)
    const far = atlasSync({ time: 4, duration: 10, rate: 1 }, { time: 3, duration: 10 })
    expect(far.shouldSeek).toBe(true)
    expect(far.targetTime).toBeCloseTo(4, 6)
  })

  it('puts the atlas at the clock time when a duration is unknown', () => {
    const near = atlasSync({ time: 4, duration: Number.NaN, rate: 2 }, { time: 4.1, duration: 10 })
    expect(near).toEqual({ targetTime: 4, rate: 2, shouldSeek: false })
    const far = atlasSync({ time: 4, duration: 10, rate: 1 }, { time: 1, duration: Infinity })
    expect(far.shouldSeek).toBe(true)
    expect(far.targetTime).toBe(4)
  })
})

// --- the stream ----------------------------------------------------------------

/** An element with the parts the stream touches, and a hand on its
 *  frame callback. */
class FakeVideo extends EventTarget {
  currentTime = 0
  duration = 10
  playbackRate = 1
  paused = true
  seeking = false
  readyState = 4
  videoWidth = 4096
  videoHeight = 2048
  private callbacks = new Map<number, VideoFrameRequestCallback>()
  private nextId = 1
  play = vi.fn(async () => {
    this.paused = false
  })
  pause = vi.fn(() => {
    this.paused = true
  })
  requestVideoFrameCallback(cb: VideoFrameRequestCallback): number {
    const id = this.nextId++
    this.callbacks.set(id, cb)
    return id
  }
  cancelVideoFrameCallback(id: number): void {
    this.callbacks.delete(id)
  }
  get pendingFrames(): number {
    return this.callbacks.size
  }
  /** Present a frame at `mediaTime`, as the engine would. */
  frame(mediaTime: number): void {
    const pending = [...this.callbacks.values()]
    this.callbacks.clear()
    for (const cb of pending) cb(0, { mediaTime } as VideoFrameCallbackMetadata)
  }
}

interface Harness {
  stream: VolumeStream
  clock: FakeVideo
  atlas: FakeVideo
  loader: AtlasLoader & { loadStream: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }
  offer: ReturnType<typeof vi.fn<(video: HTMLVideoElement) => VolumeFrameResult>>
  resetAssembly: ReturnType<typeof vi.fn>
  failures: Array<{ reason: VolumeStreamFailure; detail?: unknown }>
  fatal: (error: unknown) => void
}

const copy = (completes = true): VolumeFrameResult => ({ kind: 'copy', frame: 0, step: null, completes })

function harness(over: Partial<VolumeStreamOptions> & { atlas?: FakeVideo } = {}): Harness {
  const clock = new FakeVideo()
  const atlas = over.atlas ?? new FakeVideo()
  let fatalHandler: ((error: unknown) => void) | null = null
  const loader = {
    createVideo: () => atlas as unknown as HTMLVideoElement,
    loadStream: vi.fn(async () => {}),
    onFatalError: (handler: ((error: unknown) => void) | null) => {
      fatalHandler = handler
    },
    destroy: vi.fn(),
  }
  const offer = vi.fn<(video: HTMLVideoElement) => VolumeFrameResult>(() => copy())
  const resetAssembly = vi.fn()
  const failures: Harness['failures'] = []
  const stream = new VolumeStream({
    clock: clock as unknown as HTMLVideoElement,
    atlasLink: VOLUME_ATLAS_URL,
    layout: layout(volumeLayoutJson()),
    heldCopies: 3,
    offer,
    resetAssembly,
    onFailure: (reason, detail) => failures.push({ reason, detail }),
    createLoader: () => loader as unknown as AtlasLoader,
    waitForFrame: async () => {},
    ...over,
  })
  return {
    stream,
    clock,
    atlas,
    loader: loader as unknown as Harness['loader'],
    offer,
    resetAssembly,
    failures,
    fatal: (error) => fatalHandler?.(error),
  }
}

describe('VolumeStream: loading', () => {
  it('loads the atlas link on the full ladder and offers its first picture', async () => {
    const h = harness()
    await h.stream.start()
    expect(h.loader.loadStream).toHaveBeenCalledWith(VOLUME_ATLAS_URL, h.atlas, false)
    expect(h.offer).toHaveBeenCalledTimes(1)
    expect(h.failures).toEqual([])
    expect(h.stream.element).toBe(h.atlas)
  })

  it('refuses a picture that is not the layout frame', async () => {
    const atlas = new FakeVideo()
    atlas.videoWidth = 2048
    atlas.videoHeight = 1024
    const h = harness({ atlas })
    await h.stream.start()
    expect(h.failures).toEqual([{ reason: 'size', detail: '2048x1024 for a 4096x2048 layout' }])
    expect(h.offer).not.toHaveBeenCalled()
  })

  it('fails at once on an engine with no frame callback, before fetching', async () => {
    const atlas = new FakeVideo()
    ;(atlas as unknown as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback = undefined
    const h = harness({ atlas })
    await h.stream.start()
    expect(h.failures.map((f) => f.reason)).toEqual(['no-frame-callback'])
    expect(h.loader.loadStream).not.toHaveBeenCalled()
  })

  it('reports a playlist that would not load, or never gave a frame', async () => {
    const rejected = harness()
    rejected.loader.loadStream.mockRejectedValueOnce(new Error('404'))
    await rejected.stream.start()
    expect(rejected.failures.map((f) => f.reason)).toEqual(['load'])

    const timedOut = harness({ waitForFrame: () => Promise.reject(new Error('timeout')) })
    await timedOut.stream.start()
    expect(timedOut.failures.map((f) => f.reason)).toEqual(['load'])
    expect(timedOut.offer).not.toHaveBeenCalled()
  })

  it('reports a fatal HLS error once, and stops following', async () => {
    const h = harness()
    await h.stream.start()
    h.fatal({ type: 'networkError' })
    h.fatal({ type: 'networkError' })
    expect(h.failures.map((f) => f.reason)).toEqual(['load'])
    expect(h.atlas.pendingFrames).toBe(0)
    h.offer.mockClear()
    h.clock.dispatchEvent(new Event('seeking'))
    h.atlas.dispatchEvent(new Event('seeked'))
    expect(h.offer).not.toHaveBeenCalled()
  })

  it('does nothing after dispose, mid-load included', async () => {
    let release: () => void = () => {}
    const h = harness({ waitForFrame: () => new Promise<void>((r) => (release = r)) })
    const started = h.stream.start()
    h.stream.dispose()
    release()
    await started
    expect(h.offer).not.toHaveBeenCalled()
    expect(h.failures).toEqual([])
    expect(h.loader.destroy).toHaveBeenCalledTimes(1)
    h.stream.dispose()
    expect(h.loader.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('VolumeStream: following the clock', () => {
  it('plays when the clock plays and pauses when it pauses', async () => {
    const h = harness()
    await h.stream.start()
    h.clock.paused = false
    h.clock.dispatchEvent(new Event('play'))
    expect(h.atlas.play).toHaveBeenCalled()
    h.clock.paused = true
    h.clock.dispatchEvent(new Event('pause'))
    expect(h.atlas.pause).toHaveBeenCalled()
  })

  it('seeks the atlas to a seeking clock and forgets the timestep in progress', async () => {
    const h = harness()
    await h.stream.start()
    h.clock.currentTime = 6
    h.clock.dispatchEvent(new Event('seeking'))
    expect(h.atlas.currentTime).toBeCloseTo(6, 6)
    expect(h.resetAssembly).toHaveBeenCalledTimes(1)
    // The seek lands: its picture is offered, though its index equals
    // nothing offered since the reset.
    h.offer.mockClear()
    h.atlas.dispatchEvent(new Event('seeked'))
    expect(h.offer).toHaveBeenCalledTimes(1)
  })

  it('leaves an atlas already on the frame alone', async () => {
    const h = harness()
    await h.stream.start()
    h.clock.currentTime = 0.01
    h.clock.dispatchEvent(new Event('seeking'))
    expect(h.resetAssembly).not.toHaveBeenCalled()
  })

  it('trims the rate of a playing atlas and seeks one that fell far behind', async () => {
    const h = harness()
    await h.stream.start()
    h.clock.paused = false
    h.clock.currentTime = 4
    h.atlas.currentTime = 3.95
    h.clock.dispatchEvent(new Event('timeupdate'))
    expect(h.atlas.playbackRate).toBeGreaterThan(1)
    expect(h.resetAssembly).not.toHaveBeenCalled()

    h.atlas.currentTime = 2
    h.clock.dispatchEvent(new Event('timeupdate'))
    expect(h.atlas.currentTime).toBeCloseTo(4, 6)
    expect(h.resetAssembly).toHaveBeenCalledTimes(1)
  })

  it('writes no second seek over one still landing', async () => {
    const h = harness()
    await h.stream.start()
    h.clock.paused = false
    h.clock.currentTime = 4
    h.atlas.currentTime = 2
    h.atlas.seeking = true
    h.clock.dispatchEvent(new Event('timeupdate'))
    expect(h.atlas.currentTime).toBe(2)
    expect(h.resetAssembly).not.toHaveBeenCalled()
  })

  it('stops listening to the clock once disposed', async () => {
    const h = harness()
    await h.stream.start()
    h.stream.dispose()
    h.clock.currentTime = 6
    h.clock.dispatchEvent(new Event('seeking'))
    expect(h.resetAssembly).not.toHaveBeenCalled()
    expect(h.loader.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('VolumeStream: handing frames over', () => {
  it('offers each atlas frame once, skipping its held copies', async () => {
    const h = harness()
    await h.stream.start()
    expect(h.offer).toHaveBeenCalledTimes(1) // frame 0, at start
    h.atlas.frame(1 / 30)
    h.atlas.frame(2 / 30)
    expect(h.offer).toHaveBeenCalledTimes(1)
    h.atlas.frame(3 / 30)
    expect(h.offer).toHaveBeenCalledTimes(2)
    expect(h.atlas.pendingFrames).toBe(1)
  })

  it('offers again after a held answer, since nothing was taken', async () => {
    const h = harness()
    h.offer.mockReturnValueOnce({ kind: 'held' })
    await h.stream.start()
    h.atlas.frame(1 / 30)
    expect(h.offer).toHaveBeenCalledTimes(2)
  })

  it('reports an upload that threw as a frame failure', async () => {
    const h = harness()
    await h.stream.start()
    h.offer.mockImplementationOnce(() => {
      throw new DOMException('tainted', 'SecurityError')
    })
    h.atlas.frame(3 / 30)
    expect(h.failures.map((f) => f.reason)).toEqual(['frame'])
    expect(h.atlas.pendingFrames).toBe(0)
  })

  it('reports a lost context', async () => {
    const h = harness()
    await h.stream.start()
    h.offer.mockReturnValueOnce({ kind: 'skip', reason: 'context-lost' })
    h.atlas.frame(3 / 30)
    expect(h.failures.map((f) => f.reason)).toEqual(['context-lost'])
  })

  it('calls itself stalled when frames arrive and no timestep completes', async () => {
    const h = harness({ layout: layout(twoFrameLayoutJson()), heldCopies: 1 })
    await h.stream.start()
    h.offer.mockReturnValue(copy(false))
    const limit = stallLimit(2)
    for (let n = 1; n <= limit; n++) h.atlas.frame(n / 30)
    expect(h.failures).toEqual([])
    h.atlas.frame((limit + 1) / 30)
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
  })

  it('counts neither held copies nor completing frames toward a stall', async () => {
    const h = harness({ layout: layout(twoFrameLayoutJson()), heldCopies: 1 })
    await h.stream.start()
    let n = 1
    for (let round = 0; round < 40; round++) {
      h.offer.mockReturnValueOnce(copy(false))
      h.atlas.frame(n++ / 30)
      h.offer.mockReturnValueOnce({ kind: 'skip', reason: 'held-copy' })
      h.atlas.frame(n++ / 30)
      h.offer.mockReturnValueOnce(copy(true))
      h.atlas.frame(n++ / 30)
    }
    expect(h.failures).toEqual([])
  })

  it('ignores a frame when no volume is on the globe', async () => {
    const h = harness()
    h.offer.mockReturnValue(null)
    await h.stream.start()
    for (let n = 1; n <= 100; n++) h.atlas.frame((3 * n) / 30)
    expect(h.failures).toEqual([])
  })
})

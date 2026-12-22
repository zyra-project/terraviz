// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for a published volume's atlas stream: the codec question asked
 * before anything is fetched, the frame arithmetic, the clock-following
 * law, and the stream's lifecycle against a stand-in loader and element
 * whose seeks land only when a test says so, since a unit test can
 * decode no video and a real seek is never instant.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  atlasFrameIndex,
  atlasFrameTime,
  atlasLeadS,
  atlasSeekThresholdS,
  atlasSync,
  canDecodeVolumeCodec,
  outputFrameAt,
  playingStallLimitS,
  polledAtlasFrame,
  stallLimitS,
  isAppleWebKit,
  primeFrameCallback,
  volumeCodecMime,
  volumeDecodable,
  VolumeStream,
  type AtlasLoader,
  type VolumeStreamFailure,
  type VolumeStreamOptions,
} from './volumeStream'
import type { VolumeFrameResult } from './earthTileLayer'
import { parseVolumeLayout, type VolumeLayout } from '../types/volume-layout'
import { until } from '../test-utils'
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

  it('asks Media Source Extensions alone where they exist, since hls.js will decode', () => {
    const isTypeSupported = vi.fn(() => false)
    const canPlayType = vi.fn(() => 'maybe')
    expect(canDecodeVolumeCodec(VOLUME_CODEC, { isTypeSupported, canPlayType })).toBe(false)
    expect(isTypeSupported).toHaveBeenCalledWith('video/mp4; codecs="avc1.640033"')
    expect(canPlayType).not.toHaveBeenCalled()
    expect(canDecodeVolumeCodec(VOLUME_CODEC, { isTypeSupported: () => true, canPlayType: () => '' })).toBe(true)
  })

  it('asks a native player only where there is no Media Source', () => {
    expect(canDecodeVolumeCodec('hvc1.1.6.L153.B0', { isTypeSupported: null, canPlayType: () => 'probably' })).toBe(true)
    expect(canDecodeVolumeCodec('hvc1.1.6.L153.B0', { isTypeSupported: null, canPlayType: () => 'maybe' })).toBe(true)
    expect(canDecodeVolumeCodec('hvc1.1.6.L153.B0', { isTypeSupported: null, canPlayType: () => '' })).toBe(false)
    expect(canDecodeVolumeCodec('hvc1.1.6.L153.B0', {})).toBe(false)
  })

  it('treats a throwing answer as no', () => {
    const boom = () => {
      throw new Error('nope')
    }
    expect(canDecodeVolumeCodec(VOLUME_CODEC, { isTypeSupported: boom, canPlayType: () => 'maybe' })).toBe(false)
    expect(canDecodeVolumeCodec(VOLUME_CODEC, { isTypeSupported: null, canPlayType: boom })).toBe(false)
  })
})

describe('volumeDecodable', () => {
  const frame = { width: 4096, height: 2048 }

  it('tells mediaCapabilities the frame size and takes its answer', async () => {
    const decodingInfo = vi.fn(async () => ({ supported: false }))
    expect(await volumeDecodable(VOLUME_CODEC, frame, { isTypeSupported: () => true, decodingInfo })).toBe(false)
    expect(decodingInfo).toHaveBeenCalledWith(expect.objectContaining({
      type: 'media-source',
      video: expect.objectContaining({ contentType: 'video/mp4; codecs="avc1.640033"', width: 4096, height: 2048, framerate: 30 }),
    }))
  })

  it('asks nothing more of a device that refuses the type', async () => {
    const decodingInfo = vi.fn(async () => ({ supported: true }))
    expect(await volumeDecodable(VOLUME_CODEC, frame, { isTypeSupported: () => false, decodingInfo })).toBe(false)
    expect(decodingInfo).not.toHaveBeenCalled()
  })

  it('refuses a software decoder on a phone, where a second 4K stream would starve both', async () => {
    const decodingInfo = vi.fn(async () => ({ supported: true, smooth: true, powerEfficient: false }))
    expect(await volumeDecodable(VOLUME_CODEC, frame, { isTypeSupported: () => true, decodingInfo }, { mobile: true })).toBe(false)
    expect(await volumeDecodable(VOLUME_CODEC, frame, { isTypeSupported: () => true, decodingInfo })).toBe(true)
  })

  it('leaves the type answer standing without mediaCapabilities, or when it throws', async () => {
    expect(await volumeDecodable(VOLUME_CODEC, frame, { isTypeSupported: () => true })).toBe(true)
    const decodingInfo = vi.fn(async () => {
      throw new TypeError('unsupported config')
    })
    expect(await volumeDecodable(VOLUME_CODEC, frame, { isTypeSupported: () => true, decodingInfo })).toBe(true)
  })
})

// --- the frames ----------------------------------------------------------------

describe('frame arithmetic', () => {
  it('counts each held frame once from a frame timestamp, rounding a hair early onto it', () => {
    expect(atlasFrameIndex(0, 3)).toBe(0)
    expect(atlasFrameIndex(2 / 30, 3)).toBe(0)
    expect(atlasFrameIndex(3 / 30, 3)).toBe(1)
    expect(atlasFrameIndex(3 / 30 - 1e-6, 3)).toBe(1)
    expect(atlasFrameIndex(Number.NaN, 3)).toBeNull()
    expect(atlasFrameIndex(-1, 3)).toBeNull()
    expect(atlasFrameIndex(1, 0)).toBeNull()
    expect(atlasFrameIndex(1, 1.5)).toBeNull()
  })

  it('reads a position as the frame whose interval holds it', () => {
    // Seven tenths into output frame 100 is frame 100, not 101.
    expect(outputFrameAt(100.7 / 30)).toBe(100)
    expect(outputFrameAt(101 / 30 - 1e-9)).toBe(101)
    expect(outputFrameAt(0)).toBe(0)
  })

  it('runs the atlas ahead by the frames of a timestep before its last', () => {
    expect(atlasLeadS(1, 5)).toBe(0)
    expect(atlasLeadS(2, 5)).toBeCloseTo(5 / 30, 9)
    expect(atlasLeadS(3, 2)).toBeCloseTo(4 / 30, 9)
  })

  it('seeks to the middle of an atlas frame’s held copies, so a landing a couple of frames off still finds it', () => {
    expect(atlasFrameTime(0, 1)).toBeCloseTo(0.5 / 30, 9)
    expect(atlasFrameTime(0, 5)).toBeCloseTo(2.5 / 30, 9)
    for (const off of [-2, -1, 0, 1, 2]) {
      expect(Math.floor(outputFrameAt(atlasFrameTime(7, 5) + off / 30) / 5)).toBe(7)
    }
  })

  it('offers a polled frame from the middle of its held copies, where the picture is surely that frame', () => {
    // Six copies a frame: output frames 0-5 hold atlas frame 0, and it
    // is offered from copy 3.
    expect(polledAtlasFrame(0, 6)).toBeNull()
    expect(polledAtlasFrame(2.5 / 30, 6)).toBeNull()
    expect(polledAtlasFrame(3 / 30, 6)).toBe(0)
    expect(polledAtlasFrame(5.5 / 30, 6)).toBe(0)
    expect(polledAtlasFrame(6 / 30, 6)).toBeNull()
    expect(polledAtlasFrame(9 / 30, 6)).toBe(1)
    // A position written as a frame's start and read back a hair early.
    expect(polledAtlasFrame(9 / 30 - 1e-6, 6)).toBe(1)
    // Two and three copies: from the second.
    expect(polledAtlasFrame(0, 2)).toBeNull()
    expect(polledAtlasFrame(1 / 30, 2)).toBe(0)
    expect(polledAtlasFrame(3 / 30, 3)).toBeNull()
    expect(polledAtlasFrame(4 / 30, 3)).toBe(1)
    // One copy a frame: nothing to wait for.
    expect(polledAtlasFrame(0, 1)).toBe(0)
    expect(polledAtlasFrame(1 / 30, 1)).toBe(1)
    expect(polledAtlasFrame(Number.NaN, 6)).toBeNull()
    expect(polledAtlasFrame(-1, 6)).toBeNull()
    expect(polledAtlasFrame(1, 0)).toBeNull()
  })

  it('allows eight timesteps of playback, and at least four seconds', () => {
    expect(stallLimitS(1, 1)).toBe(4)
    expect(stallLimitS(2, 15)).toBeCloseTo(8, 9)
    expect(stallLimitS(1, 30)).toBeCloseTo(8, 9)
  })

  it('raises the limit to eight times what a seek cost, in media time, up to twenty seconds', () => {
    expect(playingStallLimitS(4, 0, 1)).toBe(4)
    expect(playingStallLimitS(4, 0.3, 1)).toBe(4)
    expect(playingStallLimitS(4, 0.9, 1)).toBeCloseTo(7.2, 9)
    // A tour's rate of four: the same seek is four times the media time.
    expect(playingStallLimitS(4, 0.2, 4)).toBeCloseTo(6.4, 9)
    // A slowed clock is not given less than the fixed limit.
    expect(playingStallLimitS(4, 0.9, 0.25)).toBeCloseTo(7.2, 9)
    // A seek measured long once does not excuse a frozen volume for long.
    expect(playingStallLimitS(4, 60, 1)).toBe(20)
    expect(playingStallLimitS(8, -1, 1)).toBe(8)
  })
})

// --- following the clock -------------------------------------------------------

describe('atlasSync', () => {
  const plain = { leadS: 0, thresholdS: 0.15 }

  it('leaves an atlas on the clock where it is, at the clock rate', () => {
    const s = atlasSync({ time: 4, rate: 1 }, { time: 4, duration: 10 }, plain)
    expect(s.shouldSeek).toBe(false)
    expect(s.targetTime).toBeCloseTo(4, 6)
    expect(s.rate).toBeCloseTo(1, 6)
  })

  it('maps time to time, whatever the playlists claim for duration', () => {
    const s = atlasSync({ time: 5, rate: 2 }, { time: 5, duration: 10.033 }, plain)
    expect(s.targetTime).toBeCloseTo(5, 6)
    expect(s.rate).toBeCloseTo(2, 6)
  })

  it('aims ahead by the lead, and never past the last frame', () => {
    expect(atlasSync({ time: 4, rate: 1 }, { time: 4, duration: 10 }, { leadS: 0.5, thresholdS: 0.15 }).targetTime).toBeCloseTo(4.5, 6)
    expect(atlasSync({ time: 9.9, rate: 1 }, { time: 4, duration: 10 }, { leadS: 0.5, thresholdS: 0.15 }).targetTime).toBeCloseTo(10 - 0.5 / 30, 6)
  })

  it('trims the rate for small drift and seeks past the threshold it is given', () => {
    const behind = atlasSync({ time: 4, rate: 1 }, { time: 3.95, duration: 10 }, plain)
    expect(behind.shouldSeek).toBe(false)
    expect(behind.rate).toBeGreaterThan(1)
    expect(atlasSync({ time: 4, rate: 1 }, { time: 3, duration: 10 }, plain).shouldSeek).toBe(true)
    expect(atlasSync({ time: 4, rate: 1 }, { time: 3.7, duration: 10 }, { leadS: 0, thresholdS: 0.45 }).shouldSeek).toBe(false)
  })

  it('works with the duration unknown', () => {
    const far = atlasSync({ time: 4, rate: 1 }, { time: 1, duration: Number.NaN }, plain)
    expect(far.shouldSeek).toBe(true)
    expect(far.targetTime).toBeCloseTo(4, 6)
  })
})

describe('atlasSeekThresholdS', () => {
  it('is the sibling threshold at rest, raised after a seek and to what seeks cost', () => {
    expect(atlasSeekThresholdS(Infinity, 0, 1)).toBeCloseTo(0.15, 9)
    expect(atlasSeekThresholdS(200, 0, 1)).toBeCloseTo(0.4, 9)
    expect(atlasSeekThresholdS(Infinity, 0.5, 1)).toBeCloseTo(0.75, 9)
    expect(atlasSeekThresholdS(Infinity, 0.5, 2)).toBeCloseTo(1.5, 9)
  })
})

// --- the stream ----------------------------------------------------------------

/** An element with the parts the stream touches. A seek holds `seeking`
 *  until `land()`, and the frame callback runs when `frame()` says. */
class FakeVideo extends EventTarget {
  private time = 0
  duration = 10
  playbackRate = 1
  paused = true
  ended = false
  seeking = false
  readyState = 4
  videoWidth = 4096
  videoHeight = 2048
  seeks: number[] = []
  private callbacks = new Map<number, VideoFrameRequestCallback>()
  private nextId = 1
  play = vi.fn(async () => {
    this.paused = false
  })
  pause = vi.fn(() => {
    this.paused = true
  })
  get currentTime(): number {
    return this.time
  }
  set currentTime(t: number) {
    this.time = t
    this.seeking = true
    this.seeks.push(t)
  }
  /** Move the position without a seek: playback, or a clock's state. */
  at(t: number): this {
    this.time = t
    return this
  }
  /** The seek lands. */
  land(): void {
    this.seeking = false
    this.dispatchEvent(new Event('seeked'))
  }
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
  fire(type: string): void {
    this.dispatchEvent(new Event(type))
  }
}

/** Animation frames that run when a test says. */
class FakeFrames {
  private callbacks = new Map<number, () => void>()
  private nextId = 1
  readonly frames = {
    request: (callback: () => void): number => {
      const id = this.nextId++
      this.callbacks.set(id, callback)
      return id
    },
    cancel: (id: number): void => {
      this.callbacks.delete(id)
    },
  }
  get pending(): number {
    return this.callbacks.size
  }
  /** Run the animation frame. */
  tick(): void {
    const pending = [...this.callbacks.values()]
    this.callbacks.clear()
    for (const cb of pending) cb()
  }
}

interface Harness {
  stream: VolumeStream
  frames: FakeFrames
  clock: FakeVideo
  atlas: FakeVideo
  loader: AtlasLoader & { loadStream: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }
  createLoader: ReturnType<typeof vi.fn>
  offer: ReturnType<typeof vi.fn<(video: HTMLVideoElement) => VolumeFrameResult>>
  resetAssembly: ReturnType<typeof vi.fn>
  failures: Array<{ reason: VolumeStreamFailure; detail?: unknown }>
  fatal: (error: unknown) => void
  ms: { now: number }
}

const copy = (completes = true): VolumeFrameResult => ({ kind: 'copy', frame: 0, step: null, completes })

function harness(over: Omit<Partial<VolumeStreamOptions>, 'clock'> & { atlas?: FakeVideo; clock?: FakeVideo } = {}): Harness {
  const clock = over.clock ?? new FakeVideo()
  const atlas = over.atlas ?? new FakeVideo()
  const ms = { now: 0 }
  let fatalHandler: ((error: unknown) => void) | null = null
  const loader = {
    createVideo: () => atlas as unknown as HTMLVideoElement,
    loadStream: vi.fn(async () => {}),
    onFatalError: (handler: ((error: unknown) => void) | null) => {
      fatalHandler = handler
    },
    destroy: vi.fn(),
  }
  const createLoader = vi.fn(() => loader as unknown as AtlasLoader)
  const offer = vi.fn<(video: HTMLVideoElement) => VolumeFrameResult>(() => copy())
  const resetAssembly = vi.fn()
  const failures: Harness['failures'] = []
  const frames = new FakeFrames()
  const { clock: _clock, atlas: _atlas, ...rest } = over
  const stream = new VolumeStream({
    clock: clock as unknown as HTMLVideoElement,
    atlasLink: VOLUME_ATLAS_URL,
    codec: VOLUME_CODEC,
    layout: layout(volumeLayoutJson()),
    heldCopies: 3,
    mobile: false,
    offer,
    resetAssembly,
    onFailure: (reason, detail) => failures.push({ reason, detail }),
    createLoader,
    waitForFrame: async () => {},
    decodable: async () => true,
    pageHidden: () => false,
    now: () => ms.now,
    animationFrames: frames.frames,
    // happy-dom's user agent names WebKit: each test says which path it is on.
    readAtAnimationFrame: false,
    ...rest,
  })
  return {
    stream,
    frames,
    clock,
    atlas,
    loader: loader as unknown as Harness['loader'],
    createLoader,
    offer,
    resetAssembly,
    failures,
    fatal: (error) => fatalHandler?.(error),
    ms,
  }
}

/** A clock that is playing at `t`. */
function playingClock(t = 0): FakeVideo {
  const clock = new FakeVideo().at(t)
  clock.paused = false
  return clock
}

/** Two frames a timestep, each held five copies: a timestep is ten
 *  output frames, a third of a second. */
const twoFrames = () => ({ layout: layout(twoFrameLayoutJson()), heldCopies: 5 })

afterEach(() => {
  vi.useRealTimers()
})

describe('VolumeStream: loading', () => {
  it('asks whether the device can decode before making anything', async () => {
    const h = harness({ decodable: async () => false })
    await h.stream.start()
    expect(h.failures).toEqual([{ reason: 'codec', detail: VOLUME_CODEC }])
    expect(h.createLoader).not.toHaveBeenCalled()
  })

  it('loads the atlas link with the device’s buffer, and asks for the paused clock’s timestep', async () => {
    const h = harness({ mobile: true })
    await h.stream.start()
    expect(h.loader.loadStream).toHaveBeenCalledWith(VOLUME_ATLAS_URL, h.atlas, true)
    expect(h.atlas.seeks).toEqual([atlasFrameTime(0, 3)])
    h.atlas.land()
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

  it('reports a playlist that would not load, never settled, or never gave a frame', async () => {
    const rejected = harness()
    rejected.loader.loadStream.mockRejectedValueOnce(new Error('404'))
    await rejected.stream.start()
    expect(rejected.failures.map((f) => f.reason)).toEqual(['load'])

    const hung = harness({ loadTimeoutMs: 5 })
    hung.loader.loadStream.mockImplementationOnce(() => new Promise<void>(() => {}))
    await hung.stream.start()
    expect(hung.failures.map((f) => f.reason)).toEqual(['load'])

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
    h.atlas.land()
    h.clock.fire('seeking')
    expect(h.offer).not.toHaveBeenCalled()
  })

  it('does nothing after dispose, mid-load included', async () => {
    let release: () => void = () => {}
    const h = harness({ waitForFrame: () => new Promise<void>((r) => (release = r)) })
    const started = h.stream.start()
    await until(() => h.loader.loadStream.mock.calls.length > 0, 'the playlist fetch')
    h.stream.dispose()
    release()
    await started
    expect(h.atlas.seeks).toEqual([])
    expect(h.failures).toEqual([])
    expect(h.loader.destroy).toHaveBeenCalledTimes(1)
    h.stream.dispose()
    expect(h.loader.destroy).toHaveBeenCalledTimes(1)
  })

  // A browser that wants a tap refuses the atlas as it refused the
  // companion, so the tap's own player is handed over for it.
  describe('with a player a tap has allowed to play', () => {
    const allowed = (atlas: FakeVideo) => ({
      createVideo: () => atlas as unknown as HTMLVideoElement,
      loadStream: vi.fn(async () => {}),
      onFatalError: () => {},
      destroy: vi.fn(),
    })

    it('plays the atlas in it, and makes no other', async () => {
      const atlas = new FakeVideo()
      const player = allowed(atlas)
      const h = harness({ player: player as unknown as AtlasLoader })
      await h.stream.start()
      expect(player.loadStream).toHaveBeenCalledWith(VOLUME_ATLAS_URL, atlas, false)
      expect(h.stream.element).toBe(atlas)
      expect(h.createLoader).not.toHaveBeenCalled()
    })

    it('ends it when the stream goes before it started', () => {
      const player = allowed(new FakeVideo())
      harness({ player: player as unknown as AtlasLoader }).stream.dispose()
      expect(player.destroy).toHaveBeenCalledTimes(1)
    })
  })

  it('settles at once when disposed while a destroyed loader never answers', async () => {
    const h = harness()
    h.loader.loadStream.mockImplementation(() => new Promise<void>(() => {}))
    const started = h.stream.start()
    await until(() => h.loader.loadStream.mock.calls.length > 0, 'the playlist fetch')
    h.stream.dispose()
    // Without a way out this waits the twenty-second load deadline.
    let settled = false
    void started.then(() => { settled = true })
    await until(() => settled, 'start() settling after dispose', { timeoutMs: 1000 })
    expect(h.failures).toEqual([])
  })
})

describe('VolumeStream: a paused clock', () => {
  it('assembles a timestep of two frames, one seek each, from its frame 0', async () => {
    const h = harness(twoFrames())
    h.offer.mockReturnValueOnce(copy(false)).mockReturnValueOnce(copy(true))
    await h.stream.start()
    expect(h.atlas.seeks).toEqual([atlasFrameTime(0, 5)])
    h.atlas.land()
    expect(h.atlas.seeks).toEqual([atlasFrameTime(0, 5), atlasFrameTime(1, 5)])
    h.atlas.land()
    expect(h.offer).toHaveBeenCalledTimes(2)
    expect(h.atlas.seeks).toHaveLength(2)
    // One reset, for leaving where the atlas was; none between the frames.
    expect(h.resetAssembly).toHaveBeenCalledTimes(1)
  })

  it('asks for no frame callback while the clock is paused, which in WebKit would pin the uploads its seeks offer', async () => {
    const h = harness()
    await h.stream.start()
    expect(h.atlas.pendingFrames).toBe(0)
    h.atlas.land()
    expect(h.atlas.pendingFrames).toBe(0)
    h.clock.paused = false
    h.clock.fire('play')
    expect(h.atlas.pendingFrames).toBe(1)
    h.clock.paused = true
    h.clock.fire('pause')
    expect(h.atlas.pendingFrames).toBe(0)
    h.clock.paused = false
    h.clock.fire('play')
    h.clock.fire('playing')
    expect(h.atlas.pendingFrames).toBe(1)
  })

  it('shows the timestep a paused scrub lands on, every time, and never calls it stalled', async () => {
    const h = harness(twoFrames())
    let frameOfStep = 0
    h.offer.mockImplementation(() => copy(frameOfStep++ % 2 === 1))
    await h.stream.start()
    h.atlas.land()
    h.atlas.land()
    // Every timestep of the ten-second fake but the first.
    for (let step = 1; step <= 29; step++) {
      h.clock.at((step * 10 + 4) / 30)
      h.clock.fire('seeking')
      expect(h.atlas.seeks.at(-1)).toBeCloseTo(atlasFrameTime(step * 2, 5), 9)
      h.atlas.land()
      expect(h.atlas.seeks.at(-1)).toBeCloseTo(atlasFrameTime(step * 2 + 1, 5), 9)
      h.atlas.land()
    }
    expect(h.offer).toHaveBeenCalledTimes(60)
    expect(h.failures).toEqual([])
  })

  it('asks nothing for a scrub inside the timestep shown', async () => {
    const h = harness()
    await h.stream.start()
    h.atlas.land()
    h.clock.at(2 / 30)
    h.clock.fire('seeking')
    expect(h.atlas.seeks).toHaveLength(1)
    h.clock.at(3 / 30)
    h.clock.fire('seeking')
    expect(h.atlas.seeks).toHaveLength(2)
  })

  it('tries again while the globe holds frames for a pass still being built, less often each time', async () => {
    vi.useFakeTimers()
    const h = harness(twoFrames())
    h.offer
      .mockReturnValueOnce({ kind: 'held' })
      .mockReturnValueOnce({ kind: 'held' })
      .mockReturnValueOnce(copy(false))
      .mockReturnValueOnce(copy(true))
    await h.stream.start()
    h.atlas.land()
    expect(h.atlas.seeks).toHaveLength(1)
    vi.advanceTimersByTime(250)
    expect(h.atlas.seeks).toHaveLength(2)
    h.atlas.land()
    vi.advanceTimersByTime(250)
    expect(h.atlas.seeks).toHaveLength(2)
    vi.advanceTimersByTime(250)
    expect(h.atlas.seeks).toHaveLength(3)
    h.atlas.land()
    h.atlas.land()
    expect(h.offer).toHaveBeenCalledTimes(4)
    h.stream.dispose()
  })

  it('assembles the last timestep for a clock paused at the very end', async () => {
    const h = harness({ clock: new FakeVideo().at(10), ...twoFrames() })
    await h.stream.start()
    // Output frame 299 is the last: timestep 29, atlas frames 58 and 59.
    expect(h.atlas.seeks).toEqual([atlasFrameTime(58, 5)])
  })

  it('starts a timestep again once when a frame is refused, then gives up', async () => {
    const outOfOrder: VolumeFrameResult = { kind: 'skip', reason: 'out-of-order' }
    const h = harness(twoFrames())
    h.offer
      .mockReturnValueOnce(copy(false))
      .mockReturnValueOnce(outOfOrder)
      .mockReturnValueOnce(copy(false))
      .mockReturnValueOnce(outOfOrder)
    await h.stream.start()
    h.atlas.land()
    h.atlas.land()
    // Again from frame 0, forgetting the frame taken.
    expect(h.atlas.seeks.at(-1)).toBeCloseTo(atlasFrameTime(0, 5), 9)
    expect(h.resetAssembly).toHaveBeenCalledTimes(2)
    expect(h.failures).toEqual([])
    h.atlas.land()
    h.atlas.land()
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
  })

  it('gives up on a paused timestep whose seek never lands', async () => {
    vi.useFakeTimers()
    const h = harness({ ...twoFrames(), loadTimeoutMs: 1000 })
    await h.stream.start()
    expect(h.atlas.seeks).toHaveLength(1)
    vi.advanceTimersByTime(999)
    expect(h.failures).toEqual([])
    vi.advanceTimersByTime(1)
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
  })

  it('does not blame a hidden page for a seek it held back, and assembles again when it shows', async () => {
    vi.useFakeTimers()
    let hidden = false
    const h = harness({ ...twoFrames(), loadTimeoutMs: 1000, pageHidden: () => hidden })
    await h.stream.start()
    hidden = true
    vi.advanceTimersByTime(1000)
    expect(h.failures).toEqual([])
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    expect(h.atlas.seeks).toHaveLength(2)
    h.stream.dispose()
  })

  it('stops the deadline once the timestep is shown', async () => {
    vi.useFakeTimers()
    const h = harness({ ...twoFrames(), loadTimeoutMs: 1000 })
    h.offer.mockReturnValueOnce(copy(false)).mockReturnValueOnce(copy(true))
    await h.stream.start()
    h.atlas.land()
    h.atlas.land()
    vi.advanceTimersByTime(5000)
    expect(h.failures).toEqual([])
  })

  it('shows a timestep whose second try assembles', async () => {
    const h = harness(twoFrames())
    h.offer
      .mockReturnValueOnce(copy(false))
      .mockReturnValueOnce({ kind: 'skip', reason: 'held-copy' })
      .mockReturnValueOnce(copy(false))
      .mockReturnValueOnce(copy(true))
    await h.stream.start()
    for (let i = 0; i < 4; i++) h.atlas.land()
    expect(h.offer).toHaveBeenCalledTimes(4)
    expect(h.failures).toEqual([])
    // Shown: a later look at the same timestep asks nothing.
    h.clock.fire('seeking')
    expect(h.atlas.seeks).toHaveLength(4)
  })
})

describe('VolumeStream: a playing clock', () => {
  it('seeks a far atlas to the clock, and forgets the timestep in progress', async () => {
    const h = harness({ clock: playingClock(4) })
    await h.stream.start()
    expect(h.atlas.seeks).toEqual([4])
    expect(h.resetAssembly).toHaveBeenCalledTimes(1)
  })

  it('runs a two-frame atlas ahead by one held frame', async () => {
    const h = harness({ clock: playingClock(4), ...twoFrames() })
    await h.stream.start()
    expect(h.atlas.seeks[0]).toBeCloseTo(4 + 5 / 30, 9)
  })

  it('does not chase its own seek: a costly one raises the threshold and aims the next ahead', async () => {
    const h = harness({ clock: playingClock(4) })
    await h.stream.start()
    // The seek takes 0.3 s; the clock plays on meanwhile.
    h.ms.now = 300
    h.clock.at(4.3)
    h.atlas.land()
    h.clock.fire('timeupdate')
    expect(h.atlas.seeks).toHaveLength(1)
    expect(h.atlas.playbackRate).toBeGreaterThan(1)
    // Past the settle window too, the cost holds the threshold up: 0.3 s
    // behind is a trim, where the sibling's 0.15 s would seek again.
    h.ms.now = 2000
    h.clock.at(4.6)
    h.atlas.at(4.3)
    h.clock.fire('timeupdate')
    expect(h.atlas.seeks).toHaveLength(1)
    // Well past the settle window, a gap the trim cannot close is sought,
    // aimed where the clock will be when it lands.
    h.ms.now = 5000
    h.clock.at(6)
    h.atlas.at(4.5)
    h.clock.fire('timeupdate')
    expect(h.atlas.seeks).toHaveLength(2)
    expect(h.atlas.seeks[1]).toBeCloseTo(6.3, 6)
  })

  it('holds the atlas still while the clock seeks, waits or cannot play on, and seeks it when it lands', async () => {
    const h = harness({ clock: playingClock(4) })
    await h.stream.start()
    h.atlas.land()
    h.clock.fire('timeupdate')
    expect(h.atlas.paused).toBe(false)
    h.clock.fire('waiting')
    expect(h.atlas.paused).toBe(true)
    h.clock.fire('playing')
    expect(h.atlas.paused).toBe(false)
    h.clock.readyState = 2
    h.clock.fire('timeupdate')
    expect(h.atlas.paused).toBe(true)
    h.clock.readyState = 4
    h.ms.now = 5000
    h.clock.at(8).seeking = true
    h.clock.fire('seeking')
    expect(h.atlas.paused).toBe(true)
    h.clock.seeking = false
    h.clock.fire('seeked')
    expect(h.atlas.seeks.at(-1)).toBeCloseTo(8, 6)
  })

  it('follows a scrub of the playing clock with a seek, however small', async () => {
    const h = harness({ clock: playingClock(4) })
    await h.stream.start()
    // A costly first seek raises the threshold to 0.45 s.
    h.ms.now = 300
    h.clock.at(4.3)
    h.atlas.land()
    h.ms.now = 5000
    h.clock.at(4.5)
    h.atlas.at(4.5)
    h.clock.fire('timeupdate')
    expect(h.atlas.seeks).toHaveLength(1)
    h.clock.at(4.8).seeking = true
    h.clock.fire('seeking')
    h.clock.seeking = false
    h.clock.fire('seeked')
    expect(h.atlas.seeks).toHaveLength(2)
    expect(h.atlas.seeks[1]).toBeCloseTo(4.8 + 0.3, 6)
  })

  it('re-aims the atlas when the clock resumes from a paused timestep', async () => {
    const h = harness(twoFrames())
    await h.stream.start()
    h.atlas.land()
    h.atlas.land()
    const before = h.atlas.seeks.length
    h.clock.at(2.05)
    h.clock.paused = false
    h.clock.fire('play')
    expect(h.atlas.seeks).toHaveLength(before + 1)
    expect(h.atlas.seeks.at(-1)).toBeCloseTo(2.05 + 5 / 30, 6)
  })

  it('assembles the last timestep on demand, where the lead would aim past the end', async () => {
    const h = harness({ clock: playingClock(9.9), ...twoFrames() })
    h.offer.mockReturnValueOnce(copy(false)).mockReturnValueOnce(copy(true))
    await h.stream.start()
    expect(h.atlas.seeks).toEqual([atlasFrameTime(58, 5)])
    h.atlas.land()
    expect(h.atlas.seeks.at(-1)).toBeCloseTo(atlasFrameTime(59, 5), 9)
    h.atlas.land()
    // Shown: nothing more is asked, and the atlas waits at its end.
    h.clock.at(9.95)
    h.clock.fire('timeupdate')
    expect(h.atlas.seeks).toHaveLength(2)
    expect(h.failures).toEqual([])
  })

  it('holds the atlas still in a hidden page, and re-aims it when the page shows', async () => {
    let hidden = false
    const h = harness({ clock: playingClock(4), pageHidden: () => hidden })
    await h.stream.start()
    h.atlas.land()
    h.atlas.frame(4)
    h.clock.fire('timeupdate')
    expect(h.atlas.paused).toBe(false)
    hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    expect(h.atlas.paused).toBe(true)
    // The clock plays on in the background; no frame callback comes.
    for (let t = 4; t < 9.5; t += 0.25) {
      h.clock.at(t)
      h.clock.fire('timeupdate')
    }
    expect(h.failures).toEqual([])
    const before = h.atlas.seeks.length
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    expect(h.atlas.seeks).toHaveLength(before + 1)
    expect(h.atlas.paused).toBe(false)
    h.stream.dispose()
  })

  it('leaves an atlas at its end for the clock’s loop to seek', async () => {
    const h = harness({ clock: playingClock(9.99) })
    await h.stream.start()
    h.atlas.land()
    h.atlas.ended = true
    h.atlas.paused = true
    h.atlas.play.mockClear()
    h.clock.fire('timeupdate')
    expect(h.atlas.play).not.toHaveBeenCalled()
  })

  it('holds the atlas still while suspended', async () => {
    let vr = false
    const h = harness({ clock: playingClock(4), suspended: () => vr })
    await h.stream.start()
    h.atlas.land()
    h.clock.fire('timeupdate')
    vr = true
    for (let t = 4; t < 30; t += 0.25) {
      h.clock.at(t)
      h.clock.fire('timeupdate')
    }
    expect(h.atlas.paused).toBe(true)
    expect(h.failures).toEqual([])
  })

  it('reports a refused play as blocked', async () => {
    const h = harness({ clock: playingClock(0) })
    h.atlas.play.mockRejectedValue(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    h.atlas.at(0)
    await h.stream.start()
    h.atlas.land()
    h.clock.fire('timeupdate')
    await until(() => h.failures.length > 0, 'a failure')
    expect(h.failures.map((f) => f.reason)).toEqual(['blocked'])
  })
})

describe('VolumeStream: handing frames over', () => {
  /** A stream playing from 0 with its first seek landed. */
  async function playing(over: Omit<Partial<VolumeStreamOptions>, 'clock'> = {}) {
    const h = harness({ clock: playingClock(0), ...over })
    h.atlas.at(0)
    await h.stream.start()
    if (h.atlas.seeking) h.atlas.land()
    h.offer.mockClear()
    return h
  }

  it('offers each atlas frame once, skipping its held copies', async () => {
    const h = await playing()
    h.atlas.frame(0)
    h.atlas.frame(1 / 30)
    h.atlas.frame(2 / 30)
    expect(h.offer).toHaveBeenCalledTimes(1)
    h.atlas.frame(3 / 30)
    expect(h.offer).toHaveBeenCalledTimes(2)
    expect(h.atlas.pendingFrames).toBe(1)
  })

  it('offers nothing a frame callback names while a seek lands', async () => {
    const h = await playing()
    h.atlas.seeking = true
    h.atlas.frame(3 / 30)
    expect(h.offer).not.toHaveBeenCalled()
    expect(h.atlas.pendingFrames).toBe(1)
  })

  it('offers again after a held answer, since nothing was taken', async () => {
    const h = await playing()
    h.offer.mockReturnValueOnce({ kind: 'held' })
    h.atlas.frame(0)
    h.atlas.frame(1 / 30)
    expect(h.offer).toHaveBeenCalledTimes(2)
  })

  it('reports an upload that threw as a frame failure, and goes quiet', async () => {
    const h = await playing()
    h.offer.mockImplementationOnce(() => {
      throw new DOMException('tainted', 'SecurityError')
    })
    h.atlas.frame(3 / 30)
    expect(h.failures.map((f) => f.reason)).toEqual(['frame'])
    expect(h.atlas.pendingFrames).toBe(0)
  })

  it('reports a lost context', async () => {
    const h = await playing()
    h.offer.mockReturnValueOnce({ kind: 'skip', reason: 'context-lost' })
    h.atlas.frame(3 / 30)
    expect(h.failures.map((f) => f.reason)).toEqual(['context-lost'])
  })

  it('calls itself stalled when the globe keeps an old timestep while the clock plays on', async () => {
    const h = await playing({ ...twoFrames() })
    // One timestep completes, then none does.
    h.offer.mockReturnValueOnce(copy(false)).mockReturnValueOnce(copy(true)).mockReturnValue(copy(false))
    h.ms.now = 5000
    const step = (n: number) => {
      h.clock.at(n / 30)
      h.atlas.at(n / 30 + 5 / 30).frame(n / 30 + 5 / 30)
    }
    // Timestep 1 shows as the clock enters it; from timestep 2, at
    // 20/30 s, the globe is behind, and four seconds is the limit.
    let n = 0
    for (; n <= 138; n++) step(n)
    expect(h.offer.mock.calls.length).toBeGreaterThan(20)
    expect(h.failures).toEqual([])
    for (; n <= 144; n++) step(n)
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
  })

  it('is not reset by timesteps that complete behind the clock', async () => {
    const h = await playing({ ...twoFrames() })
    h.ms.now = 5000
    // Caught up at timestep 1, then the atlas falls a few timesteps
    // behind and keeps completing old ones.
    h.offer.mockReturnValueOnce(copy(false)).mockReturnValueOnce(copy(true))
    let n = 0
    for (; n <= 10; n++) {
      h.clock.at(n / 30)
      h.atlas.at(n / 30 + 5 / 30).frame(n / 30 + 5 / 30)
    }
    let k = 0
    h.offer.mockImplementation(() => copy(k++ % 2 === 1))
    for (; n <= 30 * 6; n++) {
      h.clock.at(n / 30)
      // Three timesteps (a second) behind the clock, and never seeking.
      const at = Math.max(0, n / 30 - 1)
      h.atlas.at(at).frame(at)
      if (h.atlas.seeking) h.atlas.at(at).land()
      if (h.failures.length) break
    }
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
    // Four seconds after it fell behind, give or take a timestep.
    expect(n / 30).toBeGreaterThan(4)
    expect(n / 30).toBeLessThan(5.5)
  })

  it('waits out the load deadline before the first timestep shows, while the companion still draws', async () => {
    const h = harness({ clock: playingClock(0), ...twoFrames(), loadTimeoutMs: 6000 })
    h.offer.mockReturnValue(copy(false))
    h.atlas.at(0)
    await h.stream.start()
    if (h.atlas.seeking) h.atlas.land()
    h.ms.now = 5000
    let n = 0
    for (; n <= 30 * 5.5; n++) {
      h.clock.at(n / 30)
      h.atlas.at(n / 30 + 5 / 30).frame(n / 30 + 5 / 30)
    }
    expect(h.failures).toEqual([])
    for (; n <= 30 * 6.5; n++) {
      h.clock.at(n / 30)
      h.atlas.at(n / 30 + 5 / 30).frame(n / 30 + 5 / 30)
    }
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
  })

  it('calls an atlas starved of data stalled, though its own seek never lands', async () => {
    const h = await playing()
    h.atlas.frame(0)
    expect(h.offer).toHaveBeenCalledTimes(1)
    h.ms.now = 5000
    // The atlas stops where it is; the clock plays on and its updates
    // keep coming. The correction seeks, and the seek hangs.
    for (let t = 0.25; t <= 4.5; t += 0.25) {
      h.clock.at(t)
      h.clock.fire('timeupdate')
    }
    expect(h.atlas.seeking).toBe(true)
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
  })

  it('does not call a pass still being built a stall', async () => {
    const h = await playing()
    h.atlas.frame(0)
    h.offer.mockReturnValue({ kind: 'held' })
    h.ms.now = 5000
    for (let n = 1; n < 30 * 9; n++) {
      h.clock.at(n / 30)
      h.atlas.at(n / 30).frame(n / 30)
    }
    expect(h.failures).toEqual([])
  })

  it('never calls ordinary playback stalled', async () => {
    const h = await playing({ ...twoFrames() })
    let k = 0
    h.offer.mockImplementation(() => copy(k++ % 2 === 1))
    h.ms.now = 5000
    // Most of the ten-second fake: well past the four-second limit.
    for (let n = 0; n < 30 * 9; n++) {
      h.clock.at(n / 30)
      h.atlas.at(n / 30 + 5 / 30).frame(n / 30 + 5 / 30)
    }
    // One offer per atlas frame, six a second, less the first, offered
    // when the start's seek landed.
    expect(h.offer.mock.calls.length).toBe(53)
    expect(h.atlas.seeks).toHaveLength(1)
    expect(h.failures).toEqual([])
  })

  /** The playback loop's restart (`playbackController`): a pause at
   *  the end, then a seek to the start and `play()` in one task, so every
   *  event after the pause finds the clock playing. Engines queue
   *  `seeking` before or after `play` and `playing`. */
  function loopClock(clock: FakeVideo, order: 'seeking-first' | 'play-first' = 'seeking-first'): void {
    clock.paused = true
    clock.fire('pause')
    clock.at(0)
    clock.seeking = true
    clock.paused = false
    if (order === 'play-first') {
      clock.fire('play')
      clock.fire('playing')
      clock.fire('seeking')
    } else {
      clock.fire('seeking')
      clock.fire('play')
    }
    clock.seeking = false
    clock.fire('seeked')
    if (order === 'seeking-first') clock.fire('playing')
  }

  it.each(['seeking-first', 'play-first'] as const)('counts a frozen volume across a short clock’s loops, and calls it stalled (%s)', async (order) => {
    const clock = playingClock(0)
    clock.duration = 3.6
    const h = harness({ clock, heldCopies: 6 })
    h.atlas.at(0)
    await h.stream.start()
    if (h.atlas.seeking) h.atlas.land()
    h.atlas.frame(0)
    h.ms.now = 5000
    // The atlas stops where it is and its seeks hang, on a clock shorter
    // than the four-second limit: the count carries across the loop.
    for (let t = 0.05; t < 3.55; t += 0.05) {
      h.clock.at(t)
      h.clock.fire('timeupdate')
    }
    expect(h.failures).toEqual([])
    loopClock(h.clock, order)
    let t = 0.05
    for (; t < 3.55; t += 0.05) {
      h.clock.at(t)
      h.clock.fire('timeupdate')
      if (h.failures.length) break
    }
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
    // Behind from 0.2 s to 3.5 s on the first pass (3.3 s), so 0.7 s
    // more after the second pass's own timestep 0: about 0.9 s in.
    expect(t).toBeGreaterThan(0.8)
    expect(t).toBeLessThan(1.05)
  })

  it('still starts the count again at a scrub of the playing clock, after a pause that was not at the end', async () => {
    const clock = playingClock(0)
    clock.duration = 3.6
    const h = harness({ clock, heldCopies: 6 })
    h.atlas.at(0)
    await h.stream.start()
    if (h.atlas.seeking) h.atlas.land()
    h.atlas.frame(0)
    h.ms.now = 5000
    for (let t = 0.05; t < 1.5; t += 0.05) {
      h.clock.at(t)
      h.clock.fire('timeupdate')
    }
    expect(h.stream.diagnostics().stalledS).toBeGreaterThan(1)
    // Paused mid-clip and played again, then scrubbed while playing.
    h.clock.paused = true
    h.clock.fire('pause')
    h.clock.paused = false
    h.clock.fire('play')
    h.clock.fire('playing')
    h.clock.currentTime = 2
    h.clock.fire('seeking')
    expect(h.stream.diagnostics().stalledS).toBe(0)
  })

  /** A frozen volume on a short clock, its count built up to `toS` of
   *  the clock's playing. */
  async function frozen(over: Omit<Partial<VolumeStreamOptions>, 'clock'> = {}, duration = 3.6, toS = 1.5) {
    const clock = playingClock(0)
    clock.duration = duration
    const h = harness({ clock, heldCopies: 6, ...over })
    h.atlas.at(0)
    await h.stream.start()
    if (h.atlas.seeking) h.atlas.land()
    h.atlas.frame(0)
    h.ms.now = 5000
    for (let t = 0.05; t < toS; t += 0.05) {
      h.clock.at(t)
      h.clock.fire('timeupdate')
    }
    return h
  }

  it('takes the loop’s pause for one where a timestep is a single output frame', async () => {
    // One frame a timestep held one copy: a timestep is 1/30 s, inside
    // the loop's own 0.05 s from the end.
    const h = await frozen({ heldCopies: 1 }, 1.6, 1.55)
    const before = h.stream.diagnostics().stalledS
    expect(before).toBeGreaterThan(1)
    h.clock.at(1.6 - 0.04)
    loopClock(h.clock, 'play-first')
    expect(h.stream.diagnostics().stalledS).toBeGreaterThanOrEqual(before)
  })

  it('takes only the seek that follows the loop’s pause for its restart', async () => {
    const h = await frozen({}, 3.6, 3.55)
    loopClock(h.clock, 'play-first')
    expect(h.stream.diagnostics().stalledS).toBeGreaterThan(3)
    // A scrub of the playing clock after the restart starts the count again.
    h.clock.at(0.5)
    h.clock.currentTime = 2
    h.clock.fire('seeking')
    expect(h.stream.diagnostics().stalledS).toBe(0)
  })

  it('takes a scrub after playing on from a pause at the end for a scrub', async () => {
    const h = await frozen({}, 3.6, 3.5)
    expect(h.stream.diagnostics().stalledS).toBeGreaterThan(3)
    // Paused in the last timestep and played on by hand, no seek under way.
    h.clock.paused = true
    h.clock.fire('pause')
    h.clock.paused = false
    h.clock.fire('play')
    h.clock.fire('playing')
    h.clock.currentTime = 1
    h.clock.fire('seeking')
    expect(h.stream.diagnostics().stalledS).toBe(0)
  })

  it('is not cleared by the clock passing the timestep the globe is stuck on', async () => {
    // The globe shows timestep 9 (1.8-2.0 s) and never another; the
    // clock passes it on every loop.
    const clock = playingClock(1.85)
    clock.duration = 3.6
    const h = harness({ clock, heldCopies: 6 })
    h.atlas.at(1.85)
    await h.stream.start()
    if (h.atlas.seeking) h.atlas.at(1.85).land()
    h.atlas.frame(1.85)
    h.ms.now = 5000
    for (let t = 1.9; t < 3.55; t += 0.05) {
      h.clock.at(t)
      h.clock.fire('timeupdate')
    }
    loopClock(h.clock)
    let t = 0.05
    for (; t < 3.55; t += 0.05) {
      h.clock.at(t)
      h.clock.fire('timeupdate')
      if (h.failures.length) break
    }
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
    // 2.0-3.5 s (1.5 s), then 0-1.8 s (1.8 s), then 0.7 s past 2.0 s.
    expect(t).toBeGreaterThan(2.6)
    expect(t).toBeLessThan(2.85)
  })

  it.each(['seeking-first', 'play-first'] as const)('never calls a healthy short clip stalled over its loops, though its seeks grow costly (%s)', async (order) => {
    const clock = playingClock(0)
    clock.duration = 3.6
    const h = harness({ clock, heldCopies: 6 })
    // An element that plays at its rate and lands each seek `cost` s
    // after it was written; frame callbacks at every output frame.
    let atlasTime = 0
    let seekAt: number | null = null
    let target = 0
    let cost = 0.15
    const seeksBefore = () => h.atlas.seeks.length
    let seen = 0
    h.atlas.at(0)
    await h.stream.start()
    const dt = 1 / 30
    for (let loop = 0; loop < 5; loop++) {
      for (let t = 0; t < 3.55; t += dt) {
        h.ms.now += dt * 1000
        h.clock.at(t)
        if (seeksBefore() > seen) {
          seen = seeksBefore()
          seekAt = h.ms.now
          target = h.atlas.seeks[seen - 1]
        }
        if (h.atlas.seeking && seekAt !== null && h.ms.now - seekAt >= cost * 1000) {
          atlasTime = target
          seekAt = null
          h.atlas.at(atlasTime).land()
        } else if (!h.atlas.seeking && !h.atlas.paused) {
          atlasTime += dt * h.atlas.playbackRate
          h.atlas.at(atlasTime).frame(atlasTime)
        }
        if (Math.round(t / dt) % 8 === 0) h.clock.fire('timeupdate')
      }
      loopClock(h.clock, order)
      // Seeks cost more after the first loop, as a phone's may.
      cost = 0.8
    }
    expect(h.failures).toEqual([])
  })

  it('ignores a frame when no volume is on the globe', async () => {
    const h = await playing()
    h.offer.mockReturnValue(null)
    h.atlas.frame(3 / 30)
    expect(h.failures).toEqual([])
  })

  it('stops listening to the clock once disposed', async () => {
    const h = await playing()
    h.stream.dispose()
    h.clock.at(6)
    h.clock.fire('seeking')
    h.clock.fire('timeupdate')
    expect(h.atlas.seeks).toHaveLength(0)
    expect(h.loader.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('VolumeStream: an engine that never calls back', () => {
  /** A stream playing from 0 with its first seek landed, its frames held
   *  six copies each (5 fps), as HRRR's are. */
  async function playing(over: Omit<Partial<VolumeStreamOptions>, 'clock'> = {}) {
    const h = harness({ clock: playingClock(0), heldCopies: 6, ...over })
    h.atlas.at(0)
    await h.stream.start()
    if (h.atlas.seeking) h.atlas.land()
    h.offer.mockClear()
    return h
  }

  /** Both videos play on to `t`, an animation frame at a time, with no
   *  frame callback. */
  function playTo(h: Harness, from: number, to: number): void {
    for (let t = from; t <= to + 1e-9; t += 1 / 60) {
      h.clock.at(t)
      h.atlas.at(t)
      h.frames.tick()
    }
  }

  it('reads a playing atlas at the animation frame once it has played half a second with no callback', async () => {
    const h = await playing()
    // Where the atlas stood at each offer.
    const at: number[] = []
    h.offer.mockImplementation((video) => {
      at.push(video.currentTime)
      return copy()
    })
    expect(h.atlas.paused).toBe(false)
    playTo(h, 0, 0.45)
    expect(h.stream.readsAtAnimationFrame).toBe(false)
    expect(h.offer).not.toHaveBeenCalled()
    playTo(h, 0.45 + 1 / 60, 3)
    expect(h.stream.readsAtAnimationFrame).toBe(true)
    // Atlas frames 2 (0.4 s, where reads began) to 14, once each, five
    // a second, each from the middle of its six copies.
    expect(at.map((t) => Math.floor(outputFrameAt(t) / 6))).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14])
    for (const t of at) expect(outputFrameAt(t) % 6).toBeGreaterThanOrEqual(3)
    expect(h.failures).toEqual([])
    expect(h.frames.pending).toBe(1)
    expect(h.stream.diagnostics()).toMatchObject({ readsAtAnimationFrame: true, pollingReason: 'silence', callbacks: 0, offers: 13 })
    expect(h.stream.diagnostics().pollingAfterS).toBeGreaterThan(0.5)
  })

  it('cancels the frame callback once it reads at the animation frame, and asks for none again', async () => {
    const h = await playing()
    expect(h.atlas.pendingFrames).toBe(1)
    playTo(h, 0, 1)
    expect(h.stream.readsAtAnimationFrame).toBe(true)
    // WebKit pins an upload to the frame gathered for a pending callback.
    expect(h.atlas.pendingFrames).toBe(0)
    playTo(h, 1, 3)
    h.atlas.land()
    expect(h.atlas.pendingFrames).toBe(0)
    expect(h.stream.readsAtAnimationFrame).toBe(true)
  })

  it('steers the atlas it reads at the animation frame', async () => {
    const h = await playing()
    playTo(h, 0, 1)
    expect(h.stream.readsAtAnimationFrame).toBe(true)
    const seeks = h.atlas.seeks.length
    // The atlas falls a second behind, with no clock event to say so.
    h.ms.now = 5000
    h.clock.at(2)
    h.atlas.at(1)
    h.frames.tick()
    expect(h.atlas.seeks.length).toBe(seeks + 1)
    expect(h.atlas.seeks.at(-1)).toBeCloseTo(2, 1)
  })

  it('reads a two-frame atlas at the animation frame, each frame once and in order', async () => {
    const h = await playing({ ...twoFrames() })
    const at: number[] = []
    h.offer.mockImplementation((video) => {
      at.push(video.currentTime)
      return copy(at.length % 2 === 0)
    })
    playTo(h, 0, 3)
    expect(h.stream.readsAtAnimationFrame).toBe(true)
    const frames = at.map((t) => Math.floor(outputFrameAt(t) / 5))
    expect(frames.length).toBeGreaterThan(10)
    frames.forEach((f, i) => {
      if (i > 0) expect(f).toBe(frames[i - 1] + 1)
    })
    expect(h.failures).toEqual([])
  })

  it('never reads at the animation frame while callbacks arrive', async () => {
    const h = await playing()
    for (let n = 0; n < 90; n++) {
      h.clock.at(n / 30)
      h.atlas.at(n / 30).frame(n / 30)
      h.frames.tick()
      h.frames.tick()
    }
    expect(h.stream.readsAtAnimationFrame).toBe(false)
    // Once per atlas frame: three seconds at five a second.
    expect(h.offer).toHaveBeenCalledTimes(15)
  })

  it('does not take an atlas that is not moving, or is held, for a silent one', async () => {
    let vr = false
    let hidden = false
    const h = await playing({ suspended: () => vr, pageHidden: () => hidden })
    // Not moving: a stall, or a slow start.
    for (let i = 0; i < 120; i++) h.frames.tick()
    // Each held state, for two seconds of the atlas's own playing (an
    // element may run on a moment before the correction pauses it).
    const held: Array<[string, () => void, () => void]> = [
      ['the atlas paused', () => { h.atlas.paused = true }, () => { h.atlas.paused = false }],
      ['the atlas seeking', () => { h.atlas.seeking = true }, () => { h.atlas.seeking = false }],
      ['the clock paused', () => { h.clock.paused = true }, () => { h.clock.paused = false }],
      ['the clock seeking', () => { h.clock.seeking = true }, () => { h.clock.seeking = false }],
      ['the clock short of data', () => { h.clock.readyState = 2 }, () => { h.clock.readyState = 4 }],
      ['a VR session', () => { vr = true }, () => { vr = false }],
      ['a hidden page', () => { hidden = true }, () => { hidden = false }],
    ]
    let t = 0
    for (const [, hold, release] of held) {
      hold()
      for (const end = t + 2; t < end; t += 1 / 60) {
        h.atlas.at(t)
        h.frames.tick()
      }
      release()
      // A jump back to playing, which is not played time either.
      h.frames.tick()
    }
    expect(h.stream.readsAtAnimationFrame).toBe(false)
    expect(h.stream.diagnostics().silentS).toBe(0)
  })

  it('does not count a seek’s jump as silence, and carries the silence across it', async () => {
    const h = await playing()
    playTo(h, 0, 0.3)
    // The atlas jumps ahead and lands.
    h.atlas.currentTime = 2
    h.frames.tick()
    h.atlas.land()
    playTo(h, 2, 2.1)
    expect(h.stream.readsAtAnimationFrame).toBe(false)
    playTo(h, 2.1 + 1 / 60, 2.3)
    expect(h.stream.readsAtAnimationFrame).toBe(true)
  })

  it('stops reading once disposed', async () => {
    const h = await playing()
    playTo(h, 0, 1)
    h.stream.dispose()
    expect(h.frames.pending).toBe(0)
  })
})

describe('isAppleWebKit', () => {
  it('names Apple’s WebKit, and not Blink or WebKitGTK, whose user agents name WebKit too', () => {
    const agents: Array<[string, boolean]> = [
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1', true],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1', true],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15', true],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/131.0.2903.68 Mobile/15E148 Safari/605.1.15', true],
      ['Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1', true],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 360.0.0.0', true],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15', true],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)', true],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', false],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', false],
      ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36', false],
      ['Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 (KHTML, like Gecko) OculusBrowser/36.0 Chrome/130.0.0.0 VR Safari/537.36', false],
      ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', false],
      ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/131.0.0.0 Safari/537.36', false],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0', false],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:133.0) Gecko/20100101 Firefox/133.0', false],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', false],
      ['Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 Epiphany/46', false],
      ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)', false],
      ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HappyDOM/21.0.4', false],
      ['', false],
    ]
    for (const [agent, pinned] of agents) expect(isAppleWebKit(agent), agent).toBe(pinned)
  })
})

describe('VolumeStream: on WebKit', () => {
  /** A stream playing from 0 with its first seek landed, its frames
   *  held six copies each, read at the animation frame from the start. */
  async function playing(over: Omit<Partial<VolumeStreamOptions>, 'clock'> & { atlas?: FakeVideo } = {}) {
    const h = harness({ clock: playingClock(0), heldCopies: 6, readAtAnimationFrame: true, ...over })
    h.atlas.at(0)
    await h.stream.start()
    if (h.atlas.seeking) h.atlas.land()
    h.offer.mockClear()
    return h
  }

  function playTo(h: Harness, from: number, to: number): void {
    for (let t = from; t <= to + 1e-9; t += 1 / 60) {
      h.clock.at(t)
      h.atlas.at(t)
      h.frames.tick()
    }
  }

  it('reads a playing atlas at the animation frame from its first frame, asking for no frame callback', async () => {
    const h = await playing()
    const at: number[] = []
    h.offer.mockImplementation((video) => {
      at.push(video.currentTime)
      return copy()
    })
    expect(h.stream.readsAtAnimationFrame).toBe(true)
    expect(h.atlas.pendingFrames).toBe(0)
    playTo(h, 0, 2)
    // Atlas frames 0 to 9, once each, from the middle of their copies.
    expect(at.map((t) => Math.floor(outputFrameAt(t) / 6))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    for (const t of at) expect(outputFrameAt(t) % 6).toBeGreaterThanOrEqual(3)
    expect(h.atlas.pendingFrames).toBe(0)
    expect(h.stream.diagnostics()).toMatchObject({
      readsAtAnimationFrame: true, pollingReason: 'webkit', pollingAfterS: null, silentS: 0, callbacks: 0, offers: 10,
    })
    expect(h.failures).toEqual([])
  })

  it('asks for no frame callback across a pause, a paused scrub and a resume', async () => {
    const h = await playing()
    playTo(h, 0, 1)
    h.clock.paused = true
    h.clock.fire('pause')
    // The paused timestep is assembled by seeks, offered as each lands.
    h.offer.mockClear()
    for (let i = 0; i < 4 && h.atlas.seeking; i++) h.atlas.land()
    expect(h.offer).toHaveBeenCalled()
    h.clock.currentTime = 2.5
    h.clock.fire('seeking')
    h.clock.land()
    for (let i = 0; i < 4 && h.atlas.seeking; i++) h.atlas.land()
    h.clock.paused = false
    h.clock.fire('play')
    h.clock.fire('playing')
    if (h.atlas.seeking) h.atlas.land()
    h.atlas.paused = false
    playTo(h, 2.5, 3.5)
    expect(h.atlas.pendingFrames).toBe(0)
    expect(h.stream.diagnostics().callbacks).toBe(0)
    expect(h.failures).toEqual([])
  })

  it('steers the atlas it reads', async () => {
    const h = await playing()
    playTo(h, 0, 1)
    const seeks = h.atlas.seeks.length
    h.ms.now = 5000
    h.clock.at(2)
    h.atlas.at(1)
    h.frames.tick()
    expect(h.atlas.seeks.length).toBe(seeks + 1)
    expect(h.atlas.seeks.at(-1)).toBeCloseTo(2, 1)
  })

  it('asks for one frame callback at load, as the companion gets, and none after', async () => {
    const h = harness({ clock: playingClock(0), heldCopies: 6, readAtAnimationFrame: true, waitForFrame: undefined })
    const started = h.stream.start()
    await until(() => h.atlas.pendingFrames === 1, 'the load callback')
    expect(h.atlas.paused).toBe(false)
    h.atlas.frame(0)
    await started
    expect(h.stream.diagnostics()).toMatchObject({ loadCallback: 'fired', pollingReason: 'webkit' })
    expect(h.atlas.pendingFrames).toBe(0)
    expect(h.failures).toEqual([])
    // Off Apple's WebKit, no such callback: the stream asks for its own.
    const other = harness({ clock: playingClock(0), waitForFrame: undefined })
    await other.stream.start()
    expect(other.stream.diagnostics().loadCallback).toBeNull()
  })

  it('asks the engine for no frame callback while it follows, at all', async () => {
    const atlas = new FakeVideo()
    const ask = vi.spyOn(atlas, 'requestVideoFrameCallback')
    const h = await playing({ atlas })
    playTo(h, 0, 1)
    h.clock.paused = true
    h.clock.fire('pause')
    h.clock.paused = false
    h.clock.fire('play')
    playTo(h, 1, 2)
    expect(ask).not.toHaveBeenCalled()
  })

  it('needs no frame callback from the engine', async () => {
    const atlas = new FakeVideo() as FakeVideo & { requestVideoFrameCallback?: unknown }
    Object.defineProperty(atlas, 'requestVideoFrameCallback', { value: undefined })
    const h = await playing({ atlas: atlas as FakeVideo })
    expect(h.failures).toEqual([])
    playTo(h, 0, 1)
    expect(h.offer).toHaveBeenCalled()
    // Elsewhere it is a failure, as before.
    const other = harness({ clock: playingClock(0), atlas: (() => {
      const a = new FakeVideo()
      Object.defineProperty(a, 'requestVideoFrameCallback', { value: undefined })
      return a
    })() })
    await other.stream.start()
    expect(other.failures.map((f) => f.reason)).toEqual(['no-frame-callback'])
  })

  it('takes the browser’s user agent when not told', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get')
    try {
      agent.mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1')
      const iphone = await playing({ readAtAnimationFrame: undefined })
      expect(iphone.stream.diagnostics().pollingReason).toBe('webkit')
      agent.mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')
      const chrome = await playing({ readAtAnimationFrame: undefined })
      expect(chrome.stream.readsAtAnimationFrame).toBe(false)
      expect(chrome.atlas.pendingFrames).toBe(1)
    } finally {
      agent.mockRestore()
    }
  })
})

describe('primeFrameCallback', () => {
  it('plays until one frame callback fires, then pauses again, leaving none pending', async () => {
    const video = new FakeVideo()
    const done = primeFrameCallback(video as unknown as HTMLVideoElement, 1000)
    await until(() => video.pendingFrames === 1, 'the callback asked for')
    expect(video.paused).toBe(false)
    video.frame(0.1)
    await expect(done).resolves.toBe('fired')
    expect(video.paused).toBe(true)
    expect(video.pendingFrames).toBe(0)
  })

  it('cancels a callback that does not come, and leaves a playing element playing', async () => {
    vi.useFakeTimers()
    const video = new FakeVideo()
    video.paused = false
    const done = primeFrameCallback(video as unknown as HTMLVideoElement, 1000)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(done).resolves.toBe('timed-out')
    expect(video.pendingFrames).toBe(0)
    expect(video.paused).toBe(false)
  })

  it('says when it could not ask', async () => {
    const refused = new FakeVideo()
    refused.play.mockImplementation(() => Promise.reject(new DOMException('no', 'NotAllowedError')) as never)
    await expect(primeFrameCallback(refused as unknown as HTMLVideoElement)).resolves.toBe('refused')
    expect(refused.pendingFrames).toBe(0)
    const old = new FakeVideo()
    Object.defineProperty(old, 'requestVideoFrameCallback', { value: undefined })
    await expect(primeFrameCallback(old as unknown as HTMLVideoElement)).resolves.toBe('unsupported')
  })
})

describe('VolumeStream: healthy playback, simulated', () => {
  /**
   * A picture assembly as the globe's would answer, from the frame the
   * atlas's picture is (its position here: no decode lag): frame 0 of a
   * timestep starts it, each next frame in order adds to it, and the
   * last completes it; anything else is out of order, and the same
   * frame twice is a held copy.
   */
  function fakeAssembly(F: number, H: number) {
    let last: number | null = null
    let filling: { step: number; next: number } | null = null
    return {
      reset(): void {
        last = null
        filling = null
      },
      offer(video: HTMLVideoElement): VolumeFrameResult {
        const index = Math.floor(outputFrameAt(video.currentTime) / H)
        if (index === last) return { kind: 'skip', reason: 'held-copy' }
        last = index
        const step = Math.floor(index / F)
        const frame = index % F
        if (frame === 0) filling = { step, next: 0 }
        if (!filling || filling.step !== step || filling.next !== frame) {
          filling = null
          return { kind: 'skip', reason: 'out-of-order' }
        }
        filling.next++
        const completes = filling.next === F
        if (completes) filling = null
        return { kind: 'copy', frame, step: F > 1 ? step : null, completes }
      },
    }
  }

  interface Sim {
    h: Harness
    /** What the atlas's next seek costs, in seconds. */
    cost: () => number
    /** Whether the atlas's engine calls back at each frame it shows. */
    callsBack: boolean
    /** How much faster than asked the atlas plays. */
    bias?: number
    /** Whether the clock loops, as `playbackController` does. */
    loop?: boolean
  }

  /** A stream on a clock of `duration` s at `rate`, its pictures
   *  answered by `fakeAssembly`. */
  async function simulated(options: {
    duration: number
    heldCopies: number
    twoFrame?: boolean
    rate?: number
    paused?: boolean
    /** Read at the animation frame from the start, as on WebKit. */
    webkit?: boolean
  }) {
    const clock = options.paused ? new FakeVideo() : playingClock(0)
    clock.duration = options.duration
    clock.playbackRate = options.rate ?? 1
    const F = options.twoFrame ? 2 : 1
    const assembly = fakeAssembly(F, options.heldCopies)
    const h = harness({
      clock,
      heldCopies: options.heldCopies,
      ...(options.twoFrame ? { layout: layout(twoFrameLayoutJson()) } : {}),
      resetAssembly: () => assembly.reset(),
      readAtAnimationFrame: options.webkit ?? false,
    })
    h.atlas.duration = options.duration
    h.offer.mockImplementation((video) => assembly.offer(video))
    h.atlas.at(0)
    await h.stream.start()
    return h
  }

  /**
   * Run `seconds` of wall time at 60 animation frames a second: the
   * clock plays at its rate (`timeupdate` four times a second) and loops
   * with a two-second pause; the atlas plays at the rate it is given,
   * lands each seek `cost()` after it was written, and calls back at each
   * output frame if its engine does. `each` runs every animation frame,
   * with the wall time, for a scrub.
   */
  function run(sim: Sim, seconds: number, each?: (wallS: number) => void): void {
    const { h } = sim
    const dt = 1 / 60
    let atlasTime = h.atlas.currentTime
    let seen = h.atlas.seeks.length
    let atlasLands: { at: number; target: number } | null = h.atlas.seeking
      ? { at: h.ms.now + sim.cost() * 1000, target: h.atlas.currentTime }
      : null
    let clockLands: number | null = null
    let loopAt: number | null = null
    let lastFrame = -1
    for (let i = 0; i < seconds * 60; i++) {
      h.ms.now += dt * 1000
      const { clock, atlas } = h
      // The clock.
      if (clock.seeking && clockLands !== null && h.ms.now >= clockLands) {
        clockLands = null
        clock.land()
        if (!clock.paused) clock.fire('playing')
      } else if (loopAt !== null && h.ms.now >= loopAt) {
        loopAt = null
        // A seek and `play()` in one task: the events find it playing,
        // and it lands (and fires `playing`) once the seek has cost.
        clock.currentTime = 0
        clock.paused = false
        clock.fire('seeking')
        clock.fire('play')
      } else if (!clock.paused && !clock.seeking) {
        const t = clock.currentTime + dt * clock.playbackRate
        if (t >= clock.duration - 1 / 30) {
          clock.at(clock.duration - 1 / 30)
          if (sim.loop) {
            clock.paused = true
            clock.fire('pause')
            loopAt = h.ms.now + 2000
          }
        } else {
          clock.at(t)
          if (i % 15 === 0) clock.fire('timeupdate')
        }
      }
      if (clock.seeking && clockLands === null) clockLands = h.ms.now + 50
      // The atlas.
      if (atlas.seeks.length > seen) {
        seen = atlas.seeks.length
        atlasLands = { at: h.ms.now + sim.cost() * 1000, target: atlas.seeks[seen - 1] }
      }
      if (atlas.seeking && atlasLands && h.ms.now >= atlasLands.at) {
        atlasTime = atlasLands.target
        atlasLands = null
        lastFrame = -1
        atlas.at(atlasTime).land()
      } else if (!atlas.seeking && !atlas.paused) {
        atlasTime = Math.min(atlas.duration - 0.5 / 30, atlasTime + dt * atlas.playbackRate * (1 + (sim.bias ?? 0)))
        atlas.at(atlasTime)
        const frame = Math.floor(atlasTime * 30)
        if (sim.callsBack && frame !== lastFrame) {
          lastFrame = frame
          atlas.frame(frame / 30)
        }
      }
      h.frames.tick()
      each?.(i * dt)
      if (h.failures.length) return
    }
  }

  /** Seek the playing clock to `t`, as the scrubber does. */
  function scrub(h: Harness, t: number): void {
    h.clock.currentTime = t
    h.clock.fire('seeking')
  }

  it('never calls an atlas that runs a little ahead stalled', async () => {
    // A ticket's worth of drift: the trim settles the atlas some tens of
    // milliseconds ahead, so each timestep completes just before the
    // clock enters it, and no completion matches by itself.
    for (const bias of [0.03, 0.05, 0.08]) {
      const h = await simulated({ duration: 100, heldCopies: 6 })
      run({ h, cost: () => 0.2, callsBack: true, bias }, 75)
      expect(h.failures, `bias ${bias}`).toEqual([])
      expect(h.stream.diagnostics().completions).toBeGreaterThan(300)
    }
  })

  it('never calls an atlas a little behind stalled, read at the animation frame', async () => {
    // A decoder six percent slower than real time: the trim holds the
    // atlas some 0.12 s behind, and a read waits 0.1 s into each frame,
    // so the globe shows each timestep after the clock has left it.
    const h = await simulated({ duration: 100, heldCopies: 6 })
    run({ h, cost: () => 0.2, callsBack: false, bias: -0.06 }, 60)
    expect(h.stream.readsAtAnimationFrame).toBe(true)
    expect(h.clock.currentTime - h.atlas.currentTime).toBeGreaterThan(0.1)
    expect(h.failures).toEqual([])
  })

  it('never calls repeated scrubs of a playing two-frame atlas stalled', async () => {
    const h = await simulated({ duration: 30, heldCopies: 3, twoFrame: true })
    const costs = [0.3, 0.5, 0.8, 0.4, 0.6]
    const gaps = [0.4, 0.9, 0.6, 0.7, 0.5]
    let k = 0
    let next = 1
    run({ h, cost: () => costs[k % costs.length], callsBack: true }, 30, (wallS) => {
      if (wallS < next) return
      k++
      next = wallS + gaps[k % gaps.length]
      scrub(h, (k * 7.3) % 25)
    })
    expect(k).toBeGreaterThan(40)
    expect(h.failures).toEqual([])
  })

  it('never calls one costly scrub stalled, by frame callbacks or reads at the animation frame', async () => {
    for (const callsBack of [true, false]) {
      const h = await simulated({ duration: 60, heldCopies: 6 })
      let scrubbed = false
      run({ h, cost: () => (scrubbed ? 0.9 : 0.1), callsBack }, 30, (wallS) => {
        if (scrubbed || wallS < 5) return
        scrubbed = true
        scrub(h, 30)
      })
      expect(scrubbed).toBe(true)
      expect(h.stream.readsAtAnimationFrame, `calls back: ${callsBack}`).toBe(!callsBack)
      expect(h.failures, `calls back: ${callsBack}`).toEqual([])
    }
  })

  it('never calls the first play stalled on a phone whose seeks are slow and whose engine is silent', async () => {
    const h = await simulated({ duration: 20, heldCopies: 6, paused: true })
    const sim = { h, cost: () => 0.7, callsBack: false }
    run(sim, 2)
    expect(h.stream.diagnostics().shownStep).toBe(0)
    h.clock.paused = false
    h.clock.fire('play')
    h.clock.fire('playing')
    run(sim, 18)
    expect(h.stream.readsAtAnimationFrame).toBe(true)
    expect(h.failures).toEqual([])
  })

  it('never calls a scrub stalled at a tour’s rate of four', async () => {
    const h = await simulated({ duration: 60, heldCopies: 6, rate: 4 })
    let scrubbed = false
    run({ h, cost: () => 0.2, callsBack: true }, 12, (wallS) => {
      if (scrubbed || wallS < 2) return
      scrubbed = true
      scrub(h, 40)
    })
    expect(scrubbed).toBe(true)
    expect(h.failures).toEqual([])
  })

  it('reads from the start on WebKit, with no frame callback ever pending, through scrubs, loops and pauses', async () => {
    const h = await simulated({ duration: 12, heldCopies: 6, webkit: true })
    expect(h.stream.diagnostics()).toMatchObject({ readsAtAnimationFrame: true, pollingReason: 'webkit', pollingAfterS: null })
    let pending = 0
    let next = 3
    let k = 0
    // The engine would call back: nothing has asked it to.
    run({ h, cost: () => 0.3, callsBack: true, loop: true }, 45, (wallS) => {
      pending = Math.max(pending, h.atlas.pendingFrames)
      if (wallS < next) return
      k++
      next = wallS + 4.7
      scrub(h, (k * 3.1) % 10)
    })
    expect(k).toBeGreaterThan(5)
    expect(pending).toBe(0)
    expect(h.stream.diagnostics()).toMatchObject({ callbacks: 0, readsAtAnimationFrame: true })
    expect(h.stream.diagnostics().completions).toBeGreaterThan(100)
    expect(h.failures).toEqual([])
  })

  it('never calls a two-frame atlas stalled on WebKit, through scrubs, a loop and a tour’s rate', async () => {
    for (const [bias, rate] of [[-0.04, 1], [0, 1], [0.05, 1], [0, 4]]) {
      const h = await simulated({ duration: 20, heldCopies: 3, twoFrame: true, webkit: true, rate })
      let next = 2
      let k = 0
      run({ h, cost: () => 0.25, callsBack: false, bias, loop: true }, 40, (wallS) => {
        if (wallS < next) return
        k++
        next = wallS + 6.1
        scrub(h, (k * 4.3) % 16)
      })
      const label = `bias ${bias}, rate ${rate}`
      expect(h.failures, label).toEqual([])
      expect(h.stream.diagnostics().completions, label).toBeGreaterThan(100)
      expect(h.atlas.pendingFrames, label).toBe(0)
    }
  })

  it('never calls an atlas a little behind or ahead stalled on WebKit', async () => {
    for (const bias of [-0.06, 0.05]) {
      const h = await simulated({ duration: 100, heldCopies: 6, webkit: true })
      run({ h, cost: () => 0.2, callsBack: false, bias }, 60)
      expect(h.failures, `bias ${bias}`).toEqual([])
      expect(h.stream.diagnostics().completions, `bias ${bias}`).toBeGreaterThan(250)
    }
  })

  it('still calls a volume stalled whose seeks hang, though its limit grew with what seeks cost', async () => {
    const h = await simulated({ duration: 60, heldCopies: 6 })
    let hung = false
    // Seeks cost a second, then a scrub's never lands.
    run({ h, cost: () => (hung ? 1e9 : 1), callsBack: true }, 40, (wallS) => {
      if (hung || wallS < 10) return
      hung = true
      scrub(h, 30)
    })
    expect(h.failures.map((f) => f.reason)).toEqual(['stalled'])
  })
})

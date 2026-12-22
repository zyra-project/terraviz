// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HLSService, capLevelForWidth, measuredBandwidthBps, playerFromTap, selectRendition } from './hlsService'
import { until } from '../test-utils'

// ---------------------------------------------------------------------------
// Mock hls.js — we test HLSService logic, not the HLS library itself
// ---------------------------------------------------------------------------
// `on` records its handlers rather than discarding them, so a test can
// drive the real event order — MANIFEST_PARSED (which settles the load
// promise) and only then ERROR — which is the whole subject below.
const hlsMock = vi.hoisted(() => ({
  handlers: new Map<string, (e: string, d: unknown) => void>(),
  instance: null as null | {
    startLoad: ReturnType<typeof vi.fn>
    loadSource: ReturnType<typeof vi.fn>
    recoverMediaError: ReturnType<typeof vi.fn>
    destroy: ReturnType<typeof vi.fn>
    levels: Array<{ width: number; height: number; bitrate: number; details?: { totalduration: number } }>
    currentLevel: number
    nextLevel: number
    autoLevelCapping: number
    bufferingEnabled: boolean
  },
  reset(): void {
    this.handlers.clear()
    this.instance = null
  },
  fire(event: string, data?: unknown): void {
    this.handlers.get(event)?.(event, data)
  },
}))

vi.mock('hls.js', () => {
  const MockHls = Object.assign(
    // A `function` expression, not an arrow: this mock is constructed
    // with `new`, and an arrow has no [[Construct]]. No test reached
    // this path before, so the original arrow was never exercised.
    vi.fn(function () {
      const inst = {
        loadSource: vi.fn(),
        attachMedia: vi.fn(),
        destroy: vi.fn(),
        on: vi.fn((event: string, cb: (e: string, d: unknown) => void) => {
          hlsMock.handlers.set(event, cb)
        }),
        levels: [] as Array<{ width: number; height: number; bitrate: number; details?: { totalduration: number } }>,
        currentLevel: 0,
        nextLevel: -1,
        autoLevelCapping: -1,
        bufferingEnabled: true,
        audioTracks: [],
        startLoad: vi.fn(),
        recoverMediaError: vi.fn(),
      }
      hlsMock.instance = inst
      return inst
    }),
    {
      isSupported: vi.fn().mockReturnValue(true),
      Events: {
        MANIFEST_PARSED: 'hlsManifestParsed',
        LEVEL_LOADED: 'hlsLevelLoaded',
        LEVEL_SWITCHED: 'hlsLevelSwitched',
        FRAG_LOADED: 'hlsFragLoaded',
        MEDIA_ATTACHED: 'hlsMediaAttached',
        FRAG_LOADING: 'hlsFragLoading',
        FRAG_PARSED: 'hlsFragParsed',
        ERROR: 'hlsError',
      },
      ErrorTypes: {
        NETWORK_ERROR: 'networkError',
        MEDIA_ERROR: 'mediaError',
      },
    }
  )

  return { default: MockHls }
})

// The Tier A `error` report a fatal stream error makes. Mocked so a test
// can tell the default reporter from an injected one.
const analyticsMock = vi.hoisted(() => ({ reportError: vi.fn() }))
vi.mock('../analytics', () => analyticsMock)

// ---------------------------------------------------------------------------
// HLSService — property defaults and lifecycle
// ---------------------------------------------------------------------------
describe('HLSService', () => {
  let svc: HLSService

  beforeEach(() => {
    svc = new HLSService()
  })

  it('getVideo() returns null before createVideo()', () => {
    expect(svc.getVideo()).toBeNull()
  })

  it('duration returns 0 when no video', () => {
    expect(svc.duration).toBe(0)
  })

  it('currentTime returns 0 when no video', () => {
    expect(svc.currentTime).toBe(0)
  })

  it('paused returns true when no video', () => {
    expect(svc.paused).toBe(true)
  })

  it('playbackRate returns 1 when no video', () => {
    expect(svc.playbackRate).toBe(1)
  })

  it('destroy() does not throw when nothing is loaded', () => {
    expect(() => svc.destroy()).not.toThrow()
  })

  it('setting currentTime on null video is a no-op', () => {
    expect(() => { svc.currentTime = 30 }).not.toThrow()
  })

  it('setting playbackRate on null video is a no-op', () => {
    expect(() => { svc.playbackRate = 2 }).not.toThrow()
  })

  it('pause() on null video is a no-op', () => {
    expect(() => svc.pause()).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// HLSService.createVideo — DOM interaction
// ---------------------------------------------------------------------------
describe('HLSService.createVideo', () => {
  it('creates and returns an HTMLVideoElement', () => {
    const svc = new HLSService()
    const video = svc.createVideo()
    expect(video).toBeInstanceOf(HTMLVideoElement)
    expect(video.muted).toBe(true)
    expect(video.playsInline).toBe(true)
  })

  it('returns the same element on repeated calls', () => {
    const svc = new HLSService()
    const v1 = svc.createVideo()
    const v2 = svc.createVideo()
    expect(v1).toBe(v2)
  })

  it('getVideo() returns the element after createVideo()', () => {
    const svc = new HLSService()
    const video = svc.createVideo()
    expect(svc.getVideo()).toBe(video)
  })
})

describe('playerFromTap', () => {
  it('plays its element in the same task, and lets the stream interrupt it', async () => {
    const interrupted = Promise.reject(Object.assign(new Error('interrupted'), { name: 'AbortError' }))
    const played = vi.spyOn(HTMLMediaElement.prototype, 'play').mockReturnValue(interrupted)
    try {
      const player = playerFromTap()
      // Asserted before anything is awaited: the tap counts only for so long.
      expect(played).toHaveBeenCalledTimes(1)
      expect(played.mock.contexts[0]).toBe(player.getVideo())
      // An unhandled rejection here would fail the run.
      await interrupted.catch(() => {})
      player.destroy()
    } finally {
      played.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// HLSService.destroy — cleans up the video element
// ---------------------------------------------------------------------------
describe('HLSService.destroy', () => {
  it('sets getVideo() back to null after destroy()', () => {
    const svc = new HLSService()
    svc.createVideo()
    expect(svc.getVideo()).not.toBeNull()
    svc.destroy()
    expect(svc.getVideo()).toBeNull()
  })

  it('resets property defaults after destroy()', () => {
    const svc = new HLSService()
    svc.createVideo()
    svc.destroy()
    expect(svc.duration).toBe(0)
    expect(svc.paused).toBe(true)
    expect(svc.playbackRate).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// HLSService.getSourceUrl
//
// The multi-monitor output is told which URL to fetch by the *control*
// window, because that window owns variant choice and offline-cache
// lookup (`MirroredDataset.url`). It cannot be recovered from the
// element afterwards: on the hls.js path `video.src` is a `blob:`
// MediaSource handle, so the service has to remember what it was given.
// ---------------------------------------------------------------------------

describe('HLSService.getSourceUrl', () => {
  it('is null before any load', () => {
    expect(new HLSService().getSourceUrl()).toBeNull()
  })

  it('reports the manifest a stream load was pointed at', async () => {
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValueOnce(false)

    const svc = new HLSService()
    const video = document.createElement('video')
    // Rejects (no HLS support here), which is the point: the URL is
    // recorded on entry, so a load that never succeeds still says what
    // it was asked for.
    await expect(svc.loadStream('https://example.com/stream.m3u8', video)).rejects.toThrow()

    expect(svc.getSourceUrl()).toBe('https://example.com/stream.m3u8')
  })

  it('reports the MP4 a fallback landed on, not the manifest that failed', async () => {
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValueOnce(false)

    const svc = new HLSService()
    const video = document.createElement('video')
    await expect(svc.loadStream('https://example.com/stream.m3u8', video)).rejects.toThrow()
    // `datasetLoader` catches that rejection and retries direct MP4 on
    // the same service. An output told the manifest URL here would
    // fetch the thing this window just proved it could not play.
    void svc.loadDirect('https://example.com/fallback.mp4', video)

    expect(svc.getSourceUrl()).toBe('https://example.com/fallback.mp4')
  })
})

// ---------------------------------------------------------------------------
// HLSService.loadStream — rejects when HLS is unsupported
// ---------------------------------------------------------------------------
describe('HLSService.loadStream — unsupported browser', () => {
  it('rejects when neither hls.js nor native HLS is available', async () => {
    // Dynamically re-import after overriding isSupported
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValueOnce(false)

    const svc = new HLSService()
    const video = document.createElement('video')
    // canPlayType returns '' for mpegurl in happy-dom, triggering the else branch
    await expect(svc.loadStream('https://example.com/stream.m3u8', video))
      .rejects.toThrow('HLS is not supported')
  })
})

// ---------------------------------------------------------------------------
// The playlist's own length, which a web output's copies all loop on
// ---------------------------------------------------------------------------

describe('HLSService.playlistDurationS', () => {
  beforeEach(async () => {
    hlsMock.reset()
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValue(true)
  })

  const level = (totalduration: number, live = false) => ({ details: { totalduration, live } })

  it('is the first VOD level\'s total, held when another rendition loads', async () => {
    const svc = new HLSService()
    const p = svc.loadStream('https://example.com/s.m3u8', document.createElement('video'))
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await p
    expect(svc.playlistDurationS()).toBeNull()
    // hls.js's own float sum, kept to the microsecond as the card sends it.
    hlsMock.fire('hlsLevelLoaded', level(143.76667199999997))
    expect(svc.playlistDurationS()).toBe(143.766672)
    // A switch must not change the period mid-play.
    hlsMock.fire('hlsLevelLoaded', level(143.8))
    expect(svc.playlistDurationS()).toBe(143.766672)
  })

  it('passes over a level that states no length, so a later one can', async () => {
    const svc = new HLSService()
    const p = svc.loadStream('https://example.com/s.m3u8', document.createElement('video'))
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await p
    hlsMock.fire('hlsLevelLoaded', level(0))
    hlsMock.fire('hlsLevelLoaded', level(Number.NaN))
    expect(svc.playlistDurationS()).toBeNull()
    hlsMock.fire('hlsLevelLoaded', level(12.1))
    expect(svc.playlistDurationS()).toBe(12.1)
  })

  it('takes nothing from a stream it has since replaced', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const first = svc.loadStream('https://example.com/a.m3u8', video)
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await first
    const stale = hlsMock.handlers.get('hlsLevelLoaded')!
    void svc.loadStream('https://example.com/b.m3u8', video)
    stale('hlsLevelLoaded', level(99))
    expect(svc.playlistDurationS()).toBeNull()
  })

  it('is null on the single-file path, whose length only the element knows', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await p
    hlsMock.fire('hlsLevelLoaded', level(12.1))
    void svc.loadDirect('https://example.com/s.mp4', video).catch(() => {})
    expect(svc.playlistDurationS()).toBeNull()
  })

  it('is null for a live playlist, whose total is a window', async () => {
    const svc = new HLSService()
    const p = svc.loadStream('https://example.com/s.m3u8', document.createElement('video'))
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await p
    hlsMock.fire('hlsLevelLoaded', level(30, true))
    expect(svc.playlistDurationS()).toBeNull()
  })

  it('forgets the last stream\'s on a new load and on destroy', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const first = svc.loadStream('https://example.com/a.m3u8', video)
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await first
    hlsMock.fire('hlsLevelLoaded', level(12.1))
    void svc.loadStream('https://example.com/b.m3u8', video)
    expect(svc.playlistDurationS()).toBeNull()
    hlsMock.fire('hlsLevelLoaded', level(10.8))
    expect(svc.playlistDurationS()).toBe(10.8)
    svc.destroy()
    expect(svc.playlistDurationS()).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Fatal errors after the load promise has settled
//
// `loadStream` resolves on MANIFEST_PARSED, which fires long before
// playback. Fatal errors after that were rejecting a promise nobody was
// holding — a silent no-op — so a stream that died mid-playback spent
// its retries and went quiet. These pin the two halves: before the
// promise settles it still rejects (the progressive-MP4 fallback in
// `datasetLoader` depends on that), and after, the failure reaches a
// handler instead of vanishing.
// ---------------------------------------------------------------------------

describe('HLSService fatal errors after load', () => {
  const NETWORK = { fatal: true, type: 'networkError', details: 'fragLoadError' }
  const MEDIA = { fatal: true, type: 'mediaError', details: 'bufferStalledError' }

  beforeEach(async () => {
    hlsMock.reset()
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValue(true)
  })

  /** Load a stream and settle it, returning the service and the load promise. */
  function loadAndSettle(svc: HLSService): Promise<void> {
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    return p
  }

  it('reports a post-load fatal error to the handler once retries are spent', async () => {
    const svc = new HLSService()
    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    await loadAndSettle(svc)

    // Three recoveries, then the failure is terminal.
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)

    expect(hlsMock.instance?.startLoad).toHaveBeenCalledTimes(3)
    expect(seen).toEqual([{ type: 'networkError', details: 'fragLoadError' }])
  })

  it('stays silent while retries remain', async () => {
    const svc = new HLSService()
    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    await loadAndSettle(svc)

    for (let i = 0; i < 3; i++) hlsMock.fire('hlsError', NETWORK)

    // Recovery is in progress — not something to report yet.
    expect(hlsMock.instance?.startLoad).toHaveBeenCalledTimes(3)
    expect(seen).toEqual([])
  })

  it('reports a terminal error as telemetry by default', async () => {
    // Its own details string: earlier tests' reports resolve late, and
    // must not be mistaken for this one.
    const OWN = { fatal: true, type: 'networkError', details: 'defaultReporterCase' }
    analyticsMock.reportError.mockClear()
    const svc = new HLSService()
    await loadAndSettle(svc)
    hlsMock.fire('hlsError', OWN)
    // Asynchronous: the analytics package is imported when a stream
    // fails, not with this module.
    const mine = () =>
      analyticsMock.reportError.mock.calls.some(([, e]) => (e as Error).message === 'networkError: defaultReporterCase')
    await until(mine, 'the error report')
    expect(analyticsMock.reportError).toHaveBeenCalledWith('hls', new Error('networkError: defaultReporterCase'))
  })

  it('reports to the injected reporter instead, when given one', async () => {
    // The multi-monitor output's case: it emits no telemetry.
    analyticsMock.reportError.mockClear()
    const reported: Error[] = []
    const svc = new HLSService({ reportError: err => reported.push(err) })
    await loadAndSettle(svc)
    hlsMock.fire('hlsError', { fatal: true, type: 'networkError', details: 'injectedCase' })
    expect(reported.map(e => e.message)).toEqual(['networkError: injectedCase'])
    // The default report is asynchronous, so "not called" needs an
    // anchor: a service on the default reporter fails too, and once its
    // report has arrived the injected one's would have as well. Both use
    // details strings of their own, since earlier tests' reports can
    // still be landing.
    const anchor = new HLSService()
    await loadAndSettle(anchor)
    hlsMock.fire('hlsError', { fatal: true, type: 'mediaError', details: 'anchorCase' })
    const messages = () => analyticsMock.reportError.mock.calls.map(([, e]) => (e as Error).message)
    await until(() => messages().includes('mediaError: anchorCase'), 'the default report')
    expect(messages()).not.toContain('networkError: injectedCase')
  })

  it('reports a terminal media error too', async () => {
    const svc = new HLSService()
    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    await loadAndSettle(svc)

    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', MEDIA)

    expect(hlsMock.instance?.recoverMediaError).toHaveBeenCalledTimes(3)
    expect(seen).toEqual([{ type: 'mediaError', details: 'bufferStalledError' }])
  })

  it('still rejects when the failure lands before the promise settles', async () => {
    // The load-time contract `datasetLoader`'s MP4 fallback rests on.
    const svc = new HLSService()
    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))

    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)

    await expect(p).rejects.toThrow('HLS network error after 3 retries')
    // Rejecting *is* the report at this point; it must not double up.
    expect(seen).toEqual([])
  })

  it('does not report a stream failure to a disposed panel', async () => {
    // An `error` arriving after `destroy()`, whatever raised it, belongs
    // to a stream nobody is watching.
    const svc = new HLSService()
    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    await loadAndSettle(svc)

    svc.destroy()
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)

    expect(seen).toEqual([])
  })

  it('keeps reporting later failures, not just the first', async () => {
    // A panel that recovers and dies again is still a dead panel.
    const svc = new HLSService()
    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    await loadAndSettle(svc)

    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)
    hlsMock.fire('hlsError', NETWORK)

    expect(seen).toHaveLength(2)
  })

  it('is inert when no handler is registered', async () => {
    const svc = new HLSService()
    await loadAndSettle(svc)

    expect(() => {
      for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)
    }).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// The handler is registered late, so a failure can precede it
//
// `onFatalError` cannot be called until `loadVideoDataset` returns, and
// that is well after the load promise settles — the loader still waits
// for `canplay` first. A stream dying on its first fragment dies inside
// that window.
// ---------------------------------------------------------------------------

describe('HLSService fatal errors before a handler exists', () => {
  const NETWORK = { fatal: true, type: 'networkError', details: 'fragLoadError' }

  beforeEach(async () => {
    hlsMock.reset()
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValue(true)
  })

  it('delivers a failure that landed before the handler was registered', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await p

    // The window: settled, but the caller is still awaiting `canplay`.
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    expect(seen).toEqual([{ type: 'networkError', details: 'fragLoadError' }])
  })

  it('holds the first failure, not the last', async () => {
    // Later terminal errors are usually cascades of the first.
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await p

    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)
    hlsMock.fire('hlsError', { fatal: true, type: 'mediaError', details: 'later' })

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    expect(seen).toEqual([{ type: 'networkError', details: 'fragLoadError' }])
  })

  it('delivers a held failure only once', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await p
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)

    svc.onFatalError(() => { /* first registration drains it */ })
    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    expect(seen).toEqual([])
  })

  it('does not deliver a held failure to a disposed panel', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    hlsMock.fire('hlsManifestParsed', { levels: [] })
    await p
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)

    svc.destroy()
    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    expect(seen).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Safari's native HLS path
//
// A different lifecycle from hls.js: a persistent DOM listener rather
// than a library callback. It is also the iOS path, so it carries the
// devices least able to absorb a stream failure quietly.
// ---------------------------------------------------------------------------

describe('HLSService native HLS path', () => {
  /** Force the native branch: hls.js unsupported, canPlayType truthy. */
  async function nativeVideo(): Promise<HTMLVideoElement> {
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValue(false)
    const video = document.createElement('video')
    video.canPlayType = () => 'maybe'
    return video
  }

  it('reports an error that arrives after the stream loaded', async () => {
    const svc = new HLSService()
    const video = await nativeVideo()
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await p

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    video.dispatchEvent(new Event('error'))

    expect(seen).toEqual([{ type: 'native', details: 'nativeHlsError' }])
  })

  it('still rejects when the error arrives before load', async () => {
    const svc = new HLSService()
    const video = await nativeVideo()
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    video.dispatchEvent(new Event('error'))

    await expect(p).rejects.toThrow('Native HLS load failed')
  })

  it('keeps listening past the first error, unlike a `once` listener', async () => {
    // The listener is deliberately not `once`: on this path it is the
    // only report a dying stream has.
    const svc = new HLSService()
    const video = await nativeVideo()
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await p

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    video.dispatchEvent(new Event('error'))
    video.dispatchEvent(new Event('error'))

    expect(seen).toHaveLength(2)
  })

  it('goes quiet once the panel is disposed', async () => {
    const svc = new HLSService()
    const video = await nativeVideo()
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await p

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    svc.destroy()
    video.dispatchEvent(new Event('error'))

    expect(seen).toEqual([])
  })

  // A measured globe's telemetry is its reporter (`datasetMirror`), and
  // this path once reached only the handler, so a native stream that
  // died after loading sent no error row (found in review).
  it('reports an error after load to the reporter, as hls.js reports its fatal errors', async () => {
    const reported: Error[] = []
    const svc = new HLSService({ reportError: err => reported.push(err) })
    const video = await nativeVideo()
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await p

    video.dispatchEvent(new Event('error'))
    expect(reported.map(e => e.message)).toEqual(['native: nativeHlsError'])
  })

  it('leaves an error before load to the rejection', async () => {
    const reported: Error[] = []
    const svc = new HLSService({ reportError: err => reported.push(err) })
    const video = await nativeVideo()
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    video.dispatchEvent(new Event('error'))

    await expect(p).rejects.toThrow('Native HLS load failed')
    expect(reported).toEqual([])
  })

  it('reports the single file a rejected stream fell back to, once', async () => {
    // `datasetLoader`'s fallback on this path: the stream rejects before
    // load and the same service and element take the MP4. Two `error`
    // listeners then share one element, the abandoned stream's and the
    // file's, and only the file's may speak. This pins the outcome: the
    // abandoned stream never loaded, so it could not report even without
    // the generation guard.
    const reported: Error[] = []
    const svc = new HLSService({ reportError: err => reported.push(err) })
    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    const video = await nativeVideo()
    const stream = svc.loadStream('https://example.com/s.m3u8', video)
    video.dispatchEvent(new Event('error'))
    await expect(stream).rejects.toThrow('Native HLS load failed')

    const file = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await file
    video.dispatchEvent(new Event('error'))

    expect(reported.map(e => e.message)).toEqual(['progressive: mp4ErrorAfterLoad'])
    expect(seen).toEqual([{ type: 'native', details: 'mp4ErrorAfterLoad' }])
  })

  it('reports nothing for a stream disposed or replaced', async () => {
    // The element here is the caller's, not the service's own, so
    // `destroy()` leaves its source in place and it can still fail: the
    // asset uploader's case. A disposed panel's telemetry must not hear
    // that. Nor must a stream's, once the element has been handed to the
    // next load, whose failure every earlier listener hears.
    const reported: Error[] = []
    const svc = new HLSService({ reportError: err => reported.push(err) })
    const video = await nativeVideo()
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await p
    svc.destroy()
    video.dispatchEvent(new Event('error'))
    expect(reported).toEqual([])

    const other = await nativeVideo()
    const first = svc.loadStream('https://example.com/a.m3u8', other)
    other.dispatchEvent(new Event('loadedmetadata'))
    await first
    const second = svc.loadStream('https://example.com/b.m3u8', other)
    other.dispatchEvent(new Event('loadedmetadata'))
    await second
    other.dispatchEvent(new Event('error'))
    // One report, the current stream's, not one for each listener.
    expect(reported.map(e => e.message)).toEqual(['native: nativeHlsError'])
  })
})

// ---------------------------------------------------------------------------
// loadDirect — the progressive MP4 a failed HLS stream falls back *to*
// ---------------------------------------------------------------------------

describe('HLSService.loadDirect', () => {
  it('reports an error that arrives after the file loaded', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await p

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    video.dispatchEvent(new Event('error'))

    expect(seen).toEqual([{ type: 'native', details: 'mp4ErrorAfterLoad' }])
  })

  it('still rejects when the error arrives before load', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('error'))

    await expect(p).rejects.toThrow('Failed to load MP4 directly')
  })

  it('holds a post-load failure until a handler arrives', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await p
    video.dispatchEvent(new Event('error'))

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    expect(seen).toEqual([{ type: 'native', details: 'mp4ErrorAfterLoad' }])
  })

  it('reports a failure after load, and nothing once disposed', async () => {
    const reported: Error[] = []
    const svc = new HLSService({ reportError: err => reported.push(err) })
    const video = document.createElement('video')
    const p = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await p
    video.dispatchEvent(new Event('error'))
    expect(reported.map(e => e.message)).toEqual(['progressive: mp4ErrorAfterLoad'])

    svc.destroy()
    video.dispatchEvent(new Event('error'))
    expect(reported).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// A rejected load is the caller's failure, not a later one
//
// `datasetLoader` catches a `loadStream` rejection and falls back to the
// progressive MP4 through the *same* service and video. `loadDirect`
// tears the hls.js instance down on the way in, but the native path's
// `error` listener stays on the element, and anything the abandoned
// stream still emits must not condemn a healthy fallback.
// ---------------------------------------------------------------------------

describe('HLSService after a rejected load', () => {
  const NETWORK = { fatal: true, type: 'networkError', details: 'fragLoadError' }

  beforeEach(async () => {
    hlsMock.reset()
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValue(true)
  })

  it('ignores later errors from a stream whose load already rejected', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)

    // Never reaches MANIFEST_PARSED — the load fails outright.
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)
    await expect(p).rejects.toThrow('HLS network error')

    // The abandoned instance is still attached and still emitting.
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    expect(seen).toEqual([])
  })

  it('still reports a failure of the MP4 the caller fell back to', async () => {
    // The fallback itself dying is a real terminal failure.
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)
    await expect(p).rejects.toThrow('HLS network error')

    const direct = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await direct

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    video.dispatchEvent(new Event('error'))

    expect(seen).toEqual([{ type: 'native', details: 'mp4ErrorAfterLoad' }])
  })
})

// ---------------------------------------------------------------------------
// measuredBandwidthBps — reading a transfer rate off one fragment
// ---------------------------------------------------------------------------
// The figures below are the ones measured in the browser against a
// reproduction of the catalog's fragment layout (a 0.2 s leading
// fragment ahead of a 2.23 s one). They are what hls.js's own sampler
// gets wrong, so they are worth pinning down here.
describe('measuredBandwidthBps', () => {
  const stats = (loaded: number, first: number, end: number) =>
    ({ loaded, loading: { start: 0, first, end } })

  it('measures from first byte to last, not from request start', () => {
    // 100_000 B over 100 ms of transfer = 8 Mbps. Counting the 400 ms
    // of latency ahead of it would report 1.6 Mbps instead.
    expect(measuredBandwidthBps(stats(100_000, 400, 500))).toBeCloseTo(8_000_000, 0)
  })

  it('reports the real rate where hls.js’s 50 ms floor would not', () => {
    // The reproduction: a 49_258 B probe fragment that transferred in
    // 4 ms. hls.js records 49_258 * 8 / 0.05 = 7.88 Mbps and pins the
    // stream to the lowest rung; the transfer actually ran at ~98 Mbps.
    const measured = measuredBandwidthBps(stats(49_258, 0, 4))!
    expect(measured).toBeCloseTo(98_516_000, 0)
    expect(measured).toBeGreaterThan(49_258 * 8 / 0.05)
  })

  it('clamps a cached sub-millisecond load rather than discarding it', () => {
    // The reported bug was measured with the asset already cached, so
    // this path has to yield a fast answer, not no answer.
    const measured = measuredBandwidthBps(stats(49_258, 12, 12))
    expect(measured).not.toBeNull()
    expect(measured!).toBeGreaterThan(100_000_000)
  })

  it('falls back to request start when no first-byte time was recorded', () => {
    expect(measuredBandwidthBps(stats(100_000, 0, 100))).toBeCloseTo(8_000_000, 0)
  })

  it('returns null when there is nothing to measure', () => {
    expect(measuredBandwidthBps(stats(0, 0, 100))).toBeNull()
    expect(measuredBandwidthBps(stats(NaN, 0, 100))).toBeNull()
    expect(measuredBandwidthBps(stats(100, 0, NaN))).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// selectRendition — which rung the measured rate can afford
// ---------------------------------------------------------------------------
describe('selectRendition', () => {
  // The ladder from the reported dataset, cheapest first.
  const LADDER = [4_000_000, 8_000_000, 25_000_000]

  it('takes the top rung on a fast link', () => {
    expect(selectRendition(LADDER, 400_000_000, -1)).toBe(2)
  })

  it('takes the floor on a link that affords nothing above it', () => {
    // ~3 Mbps measured: even the 4 Mbps rung is unaffordable, but
    // playing the cheapest is better than playing nothing.
    expect(selectRendition(LADDER, 2_800_000, -1)).toBe(0)
  })

  it('leaves headroom rather than picking a rung it exactly matches', () => {
    // 25 Mbps measured cannot carry the 25 Mbps rung with margin.
    expect(selectRendition(LADDER, 25_000_000, -1)).toBe(1)
    expect(selectRendition(LADDER, 31_250_000, -1)).toBe(2)
  })

  it('never exceeds the mobile screen-size cap', () => {
    // A fast phone still must not decode the 4K rung.
    expect(selectRendition(LADDER, 400_000_000, 1)).toBe(1)
    expect(selectRendition(LADDER, 400_000_000, 0)).toBe(0)
  })

  it('falls back to the cheapest rung within the cap', () => {
    expect(selectRendition(LADDER, 1_000, 1)).toBe(0)
  })

  it('picks by bitrate, not by array position', () => {
    // Guards the selection against an unsorted level array.
    expect(selectRendition([25_000_000, 4_000_000, 8_000_000], 400_000_000, -1)).toBe(0)
    expect(selectRendition([25_000_000, 4_000_000, 8_000_000], 12_000_000, -1)).toBe(2)
  })

  it('returns -1 when there are no levels', () => {
    expect(selectRendition([], 400_000_000, -1)).toBe(-1)
  })
})

// ---------------------------------------------------------------------------
// Holding a rendition for a short looping asset
//
// The defect this covers: a 4096x2048 source decoding at 1440x720 on a
// gigabit link with the asset cached, and never stepping up — because
// hls.js's ABR cannot converge on a 2-3 s loop of one or two fragments.
// ---------------------------------------------------------------------------

describe('HLSService rendition hold', () => {
  // The ladder and fragment layout from the reported dataset.
  const LADDER = [
    { width: 1440, height: 720, bitrate: 4_000_000 },
    { width: 2160, height: 1080, bitrate: 8_000_000 },
    { width: 4096, height: 2048, bitrate: 25_000_000 },
  ]
  const SHORT = { totalduration: 2.433 }

  /** A FRAG_LOADED payload for the throwaway probe fragment. */
  const probe = (loaded: number, ms: number, level = 0) => ({
    frag: { level, stats: { loaded, loading: { start: 0, first: 0, end: ms } } },
  })

  const armed = async (
    levels: Array<{ width: number; height: number; bitrate: number }>,
    details: { totalduration: number } | undefined,
    cap = -1
  ) => {
    hlsMock.reset()
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValue(true)
    const svc = new HLSService()
    const p = svc.loadStream('https://example.com/s.m3u8', document.createElement('video'))
    hlsMock.instance!.levels = levels.map(l => ({ ...l, details }))
    hlsMock.instance!.autoLevelCapping = cap
    hlsMock.fire('hlsManifestParsed', { levels })
    await p
    return svc
  }

  it('holds the top rung when the probe transferred fast', async () => {
    await armed(LADDER, SHORT)
    // 49_258 B in 4 ms — the measurement hls.js floors to 7.9 Mbps.
    hlsMock.fire('hlsFragLoaded', probe(49_258, 4))
    expect(hlsMock.instance!.nextLevel).toBe(2)
  })

  it('holds the floor when the probe transferred slowly', async () => {
    await armed(LADDER, SHORT)
    // The same fragment over a ~3 Mbps link.
    hlsMock.fire('hlsFragLoaded', probe(49_258, 145))
    expect(hlsMock.instance!.nextLevel).toBe(0)
  })

  it('respects the mobile screen-size cap', async () => {
    await armed(LADDER, SHORT, 1)
    hlsMock.fire('hlsFragLoaded', probe(49_258, 4))
    expect(hlsMock.instance!.nextLevel).toBe(1)
  })

  it('keeps the held rung when the confirming transfer carries it', async () => {
    await armed(LADDER, SHORT)
    hlsMock.fire('hlsFragLoaded', probe(49_258, 4))
    expect(hlsMock.instance!.nextLevel).toBe(2)
    // The first real fragment, also fast: nothing to correct.
    hlsMock.fire('hlsFragLoaded', probe(292_344, 4, 2))
    expect(hlsMock.instance!.nextLevel).toBe(2)
  })

  it('settles after one correction and ignores everything later', async () => {
    await armed(LADDER, SHORT)
    hlsMock.fire('hlsFragLoaded', probe(49_258, 4))
    hlsMock.fire('hlsFragLoaded', probe(292_344, 4, 2))
    // Once settled the decision is final: the asset is buffered by now
    // and a further switch would only flip resolution mid-loop.
    hlsMock.fire('hlsFragLoaded', probe(49_258, 5_000))
    expect(hlsMock.instance!.nextLevel).toBe(2)
  })

  it('never corrects upward', async () => {
    await armed(LADDER, SHORT)
    // A slow probe holds the floor...
    hlsMock.fire('hlsFragLoaded', probe(49_258, 145))
    expect(hlsMock.instance!.nextLevel).toBe(0)
    // ...and a fast confirming transfer does not raise it. Going up
    // would cost a second resolution flip to gain quality on an asset
    // that is nearly buffered already.
    hlsMock.fire('hlsFragLoaded', probe(1_103_952, 4, 0))
    expect(hlsMock.instance!.nextLevel).toBe(0)
  })

  // The regression a reviewer caught: a cache hit measures cache speed,
  // not link speed. Before this fix every visitor was pinned to the
  // floor, so a returning viewer has the probe's rung cached and
  // nothing above it — the probe reads hundreds of Mbps on a link that
  // cannot carry the top rung, and playback stalls.
  it('corrects down when a cached probe overstated a slow link', async () => {
    await armed(LADDER, SHORT)
    // 49_258 B out of cache in 4 ms reads as ~98 Mbps.
    hlsMock.fire('hlsFragLoaded', probe(49_258, 4))
    expect(hlsMock.instance!.nextLevel).toBe(2)
    // The first uncached fragment tells the truth: ~3 Mbps.
    hlsMock.fire('hlsFragLoaded', probe(292_344, 790, 2))
    expect(hlsMock.instance!.nextLevel).toBe(0)
  })

  it('leaves a long asset to hls.js', async () => {
    // Long streams have the fragments ABR needs, so nothing is held.
    await armed(LADDER, { totalduration: 3600 })
    hlsMock.fire('hlsFragLoaded', probe(49_258, 4))
    expect(hlsMock.instance!.nextLevel).toBe(-1)
  })

  it('leaves the stream alone when the duration is unknown', async () => {
    await armed(LADDER, undefined)
    hlsMock.fire('hlsFragLoaded', probe(49_258, 4))
    expect(hlsMock.instance!.nextLevel).toBe(-1)
  })

  it('leaves the stream alone when the fragment yields no measurement', async () => {
    await armed(LADDER, SHORT)
    hlsMock.fire('hlsFragLoaded', probe(0, 4))
    expect(hlsMock.instance!.nextLevel).toBe(-1)
  })

  it('drops a rung on a media error instead of capping a disabled ABR', async () => {
    // Holding a rendition turns hls.js's auto mode off, and
    // `autoLevelCapping` only constrains auto mode — so the old cap
    // would have been a silent no-op and the decode wall would repeat.
    await armed(LADDER, SHORT)
    hlsMock.fire('hlsFragLoaded', probe(49_258, 4))
    hlsMock.fire('hlsFragLoaded', probe(292_344, 4, 2))
    expect(hlsMock.instance!.nextLevel).toBe(2)

    hlsMock.instance!.currentLevel = 2
    hlsMock.fire('hlsError', { fatal: true, type: 'mediaError', details: 'bufferAppendError' })
    expect(hlsMock.instance!.nextLevel).toBe(1)
    expect(hlsMock.instance!.recoverMediaError).toHaveBeenCalled()

    hlsMock.fire('hlsError', { fatal: true, type: 'mediaError', details: 'bufferAppendError' })
    expect(hlsMock.instance!.nextLevel).toBe(0)
  })

  it('still caps ABR on a media error when no rendition is held', async () => {
    await armed(LADDER, { totalduration: 3600 })
    hlsMock.instance!.currentLevel = 2
    hlsMock.fire('hlsError', { fatal: true, type: 'mediaError', details: 'bufferAppendError' })
    expect(hlsMock.instance!.autoLevelCapping).toBe(1)
    expect(hlsMock.instance!.nextLevel).toBe(-1)
  })
})

// ---------------------------------------------------------------------------
// What tells a slow download from a stuck player
// ---------------------------------------------------------------------------
describe('HLSService: how far a load has got', () => {
  beforeEach(() => hlsMock.reset())

  const frag = (type: 'main' | 'audio' = 'main') => ({
    frag: { type, level: 0, stats: { loaded: 1000, loading: { start: 0, first: 1, end: 2 } } },
  })

  async function settled(promise: Promise<void>): Promise<boolean> {
    let yes = false
    void promise.then(() => { yes = true })
    await Promise.resolve()
    await Promise.resolve()
    return yes
  }

  it('says whose turn it is, from a closed player to video in hand', async () => {
    const svc = new HLSService()
    expect(svc.getStreamStage()).toBeNull()
    void svc.loadStream('https://example.com/s.m3u8', document.createElement('video'))
    expect(svc.getStreamStage()).toBe('closed')
    expect(await settled(svc.mediaOpened)).toBe(false)

    hlsMock.fire('hlsMediaAttached')
    expect(svc.getStreamStage()).toBe('open')
    expect(await settled(svc.mediaOpened)).toBe(true)

    hlsMock.fire('hlsFragLoading', frag())
    expect(svc.getStreamStage()).toBe('asked')
    // The bandwidth probe gets this far and no further: hls.js loads it
    // and throws it away.
    hlsMock.fire('hlsFragLoaded', frag())
    expect(await settled(svc.mediaArrived)).toBe(false)

    hlsMock.fire('hlsFragParsed', frag())
    expect(svc.getStreamStage()).toBe('arrived')
    expect(await settled(svc.mediaArrived)).toBe(true)

    // The next fragment, and a recovery that attaches again.
    hlsMock.fire('hlsFragLoading', frag())
    hlsMock.fire('hlsMediaAttached')
    expect(svc.getStreamStage()).toBe('arrived')
  })

  // The iPhone's ManagedMediaSource can tell hls.js to stop before the
  // first fragment. Nothing is then on its way, and the network is not
  // why.
  it('says when the browser has told it to stop downloading', () => {
    const svc = new HLSService()
    void svc.loadStream('https://example.com/s.m3u8', document.createElement('video'))
    hlsMock.instance!.bufferingEnabled = false
    expect(svc.getStreamStage()).toBe('closed')
    hlsMock.fire('hlsMediaAttached')
    expect(svc.getStreamStage()).toBe('held')
    hlsMock.fire('hlsFragLoading', frag())
    expect(svc.getStreamStage()).toBe('held')
    hlsMock.instance!.bufferingEnabled = true
    expect(svc.getStreamStage()).toBe('asked')
    // Once a buffer is full enough it stops too, which is ordinary.
    hlsMock.fire('hlsFragParsed', frag())
    hlsMock.instance!.bufferingEnabled = false
    expect(svc.getStreamStage()).toBe('arrived')
  })

  it('does not take a separate audio track for the video', async () => {
    const svc = new HLSService()
    void svc.loadStream('https://example.com/s.m3u8', document.createElement('video'))
    hlsMock.fire('hlsMediaAttached')
    hlsMock.fire('hlsFragLoading', frag('audio'))
    hlsMock.fire('hlsFragParsed', frag('audio'))
    expect(svc.getStreamStage()).toBe('open')
    expect(await settled(svc.mediaArrived)).toBe(false)
  })

  it('has no player to open for a single file', async () => {
    const svc = new HLSService()
    void svc.loadDirect('https://example.com/v.mp4', document.createElement('video'))
    expect(svc.getStreamStage()).toBeNull()
    expect(await settled(svc.mediaOpened)).toBe(true)
  })

  // hls.js's `startLoad` never asks for the manifest again, so a load
  // that recovered with it here sat waiting for good.
  describe('when the manifest will not load', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })
    const failManifest = (): void =>
      hlsMock.fire('hlsError', { fatal: true, type: 'networkError', details: 'manifestLoadError' })

    it('asks again, waiting longer each time, and rejects once retries are spent', async () => {
      const svc = new HLSService({ reportError: () => {} })
      const failed = expect(svc.loadStream('https://example.com/s.m3u8', document.createElement('video')))
        .rejects.toThrow('HLS network error after 3 retries: manifestLoadError')
      const hls = hlsMock.instance!
      for (const [wait, asked] of [[500, 2], [1000, 3], [2000, 4]]) {
        failManifest()
        vi.advanceTimersByTime(wait - 1)
        expect(hls.loadSource.mock.calls.length).toBe(asked - 1)
        vi.advanceTimersByTime(1)
        expect(hls.loadSource.mock.calls.length).toBe(asked)
      }
      failManifest()
      await failed
      expect(hls.startLoad).not.toHaveBeenCalled()
    })

    it('takes a 4xx for an answer, so that the caller\'s MP4 is not kept waiting', async () => {
      const svc = new HLSService({ reportError: () => {} })
      const failed = expect(svc.loadStream('https://example.com/s.m3u8', document.createElement('video')))
        .rejects.toThrow('HLS manifest error: 404')
      hlsMock.fire('hlsError', { fatal: true, type: 'networkError', details: 'manifestLoadError', response: { code: 404 } })
      await failed
      vi.advanceTimersByTime(10_000)
      expect(hlsMock.instance!.loadSource).toHaveBeenCalledTimes(1)
    })

    it('asks for nothing once the player has gone, or moved to a file', () => {
      for (const leave of [
        (svc: HLSService) => svc.destroy(),
        (svc: HLSService) => { void svc.loadDirect('https://example.com/v.mp4', document.createElement('video')) },
        (svc: HLSService) => { void svc.loadStream('https://example.com/other.m3u8', document.createElement('video')) },
      ]) {
        const svc = new HLSService({ reportError: () => {} })
        void svc.loadStream('https://example.com/s.m3u8', document.createElement('video'))
        const first = hlsMock.instance!
        failManifest()
        leave(svc)
        vi.advanceTimersByTime(10_000)
        expect(first.loadSource).toHaveBeenCalledTimes(1)
        if (hlsMock.instance !== first) expect(hlsMock.instance!.loadSource).toHaveBeenCalledTimes(1)
      }
    })
  })

  // `recoverMediaError` never asks for the manifest again either.
  it('rejects at once when the browser can decode none of the levels', async () => {
    const svc = new HLSService({ reportError: () => {} })
    const failed = expect(svc.loadStream('https://example.com/s.m3u8', document.createElement('video')))
      .rejects.toThrow('manifestIncompatibleCodecsError')
    hlsMock.fire('hlsError', { fatal: true, type: 'mediaError', details: 'manifestIncompatibleCodecsError' })
    await failed
    expect(hlsMock.instance!.recoverMediaError).not.toHaveBeenCalled()
  })

  it('keeps the latest error, one hls.js retries in silence included', () => {
    const svc = new HLSService()
    expect(svc.getLastStreamError()).toBeNull()
    void svc.loadStream('https://example.com/s.m3u8', document.createElement('video'))
    hlsMock.fire('hlsError', { fatal: false, type: 'mediaError', details: 'bufferAppendError' })
    expect(svc.getLastStreamError()).toBe('bufferAppendError')
  })

  it('names what is playing, and forgets the last stream\'s error with it', () => {
    const svc = new HLSService()
    expect(svc.getPlayerPath()).toBeNull()
    const video = document.createElement('video')
    void svc.loadStream('https://example.com/s.m3u8', video)
    expect(svc.getPlayerPath()).toBe('mse')
    hlsMock.fire('hlsError', { fatal: false, type: 'mediaError', details: 'bufferAppendError' })
    void svc.loadDirect('https://example.com/v.mp4', video)
    expect(svc.getPlayerPath()).toBe('file')
    expect(svc.getLastStreamError()).toBeNull()
  })
})


// ---------------------------------------------------------------------------
// The fallback takes the element over cleanly
//
// `attachMedia` runs before the manifest is parsed and `loadStream` only
// rejects before that, so on the fallback path hls.js reliably owns a
// MediaSource attached to the element `loadDirect` is about to point at
// an MP4. Leaving it behind orphans it.
// ---------------------------------------------------------------------------

describe('HLSService.loadDirect teardown', () => {
  const NETWORK = { fatal: true, type: 'networkError', details: 'fragLoadError' }

  beforeEach(async () => {
    hlsMock.reset()
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValue(true)
  })

  it('destroys the abandoned instance the fallback inherits', async () => {
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)
    await expect(p).rejects.toThrow('HLS network error')

    const instance = hlsMock.instance
    expect(instance?.destroy).not.toHaveBeenCalled()

    const direct = svc.loadDirect('https://example.com/v.mp4', video)
    expect(instance?.destroy).toHaveBeenCalledTimes(1)

    video.dispatchEvent(new Event('loadedmetadata'))
    await expect(direct).resolves.toBeUndefined()
  })

  it('points the element at the MP4 after tearing hls.js down, not before', async () => {
    // Ordering matters: `destroy()` detaches media, which clears `src`.
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)
    await expect(p).rejects.toThrow()

    const order: string[] = []
    hlsMock.instance!.destroy.mockImplementation(() => order.push('destroy'))
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')
    Object.defineProperty(video, 'src', {
      configurable: true,
      set(v: string) { order.push('src'); src?.set?.call(this, v) },
      get() { return src?.get?.call(this) },
    })

    svc.loadDirect('https://example.com/v.mp4', video)
    expect(order).toEqual(['destroy', 'src'])
  })

  it('is a no-op when there is no instance to tear down', async () => {
    // The other two callers: a local file and a manifest with no HLS.
    const svc = new HLSService()
    const video = document.createElement('video')
    const direct = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await expect(direct).resolves.toBeUndefined()
  })

  it('still reports a failure of the MP4 it fell back to', async () => {
    // Regression guard: tearing hls.js down must not take the
    // fallback's own error reporting with it.
    const svc = new HLSService()
    const video = document.createElement('video')
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)
    await expect(p).rejects.toThrow()

    const direct = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await direct

    const seen: unknown[] = []
    svc.onFatalError((e) => seen.push(e))
    video.dispatchEvent(new Event('error'))
    expect(seen).toEqual([{ type: 'native', details: 'mp4ErrorAfterLoad' }])
  })

  it('leaves destroy() safe to call afterwards', async () => {
    const svc = new HLSService()
    const video = svc.createVideo()
    const p = svc.loadStream('https://example.com/s.m3u8', video)
    for (let i = 0; i < 4; i++) hlsMock.fire('hlsError', NETWORK)
    await expect(p).rejects.toThrow()

    const direct = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('loadedmetadata'))
    await direct

    // `this.hls` is already null — destroy must not double-tear it.
    expect(() => svc.destroy()).not.toThrow()
    expect(hlsMock.instance?.destroy).toHaveBeenCalledTimes(1)
  })

  it('does not announce a load that already failed', async () => {
    // `error` rejects, then `loadedmetadata` arrives late. The log is a
    // diagnostic surface; claiming success there is worse than silence.
    const svc = new HLSService()
    const video = document.createElement('video')
    const logged: unknown[] = []
    const { logger } = await import('../utils/logger')
    const spy = vi.spyOn(logger, 'info').mockImplementation((...a) => { logged.push(a) })

    const p = svc.loadDirect('https://example.com/v.mp4', video)
    video.dispatchEvent(new Event('error'))
    await expect(p).rejects.toThrow('Failed to load MP4 directly')
    video.dispatchEvent(new Event('loadedmetadata'))

    expect(logged.flat().some((x) => String(x).includes('Direct MP4 loaded'))).toBe(false)
    spy.mockRestore()
  })
})

describe('capLevelForWidth', () => {
  // TerraViz's own ladder for a data video (docs/SECOND_LIFE_COMPAT.md §11).
  const WIDTHS = [1440, 2160, 4096]

  it('stops at the narrowest level still as wide as the frame', () => {
    expect(capLevelForWidth(WIDTHS, 2048)).toBe(1)
    expect(capLevelForWidth(WIDTHS, 2160)).toBe(1)
    expect(capLevelForWidth(WIDTHS, 1024)).toBe(0)
    expect(capLevelForWidth(WIDTHS, 4096)).toBe(2)
  })

  it('does not cap when every level is narrower than the frame', () => {
    expect(capLevelForWidth(WIDTHS, 8192)).toBe(-1)
  })

  // No test for unordered levels: hls.js sorts them by height before
  // this runs, and an index cap on an unordered ladder would still let
  // wider levels below it through. The one that stood here passed on a
  // property the cap does not have (found in review).

  it('ignores levels that state no width', () => {
    expect(capLevelForWidth([0, NaN], 2048)).toBe(-1)
  })
})

describe('HLSService.loadStream — maxWidth', () => {
  const LADDER = [
    { width: 1440, height: 720, bitrate: 4_000_000 },
    { width: 2160, height: 1080, bitrate: 8_000_000 },
    { width: 4096, height: 2048, bitrate: 25_000_000 },
  ]

  async function load(maxWidth: number | undefined, startingCap = -1): Promise<number> {
    hlsMock.reset()
    const { default: Hls } = await import('hls.js')
    vi.mocked(Hls.isSupported).mockReturnValue(true)
    const p = new HLSService().loadStream('https://example.com/s.m3u8', document.createElement('video'), false, maxWidth)
    hlsMock.instance!.levels = LADDER
    hlsMock.instance!.autoLevelCapping = startingCap
    hlsMock.fire('hlsManifestParsed', { levels: LADDER })
    await p
    return hlsMock.instance!.autoLevelCapping
  }

  it('caps a 2048-wide frame at the 2160x1080 rung', async () => {
    expect(await load(2048)).toBe(1)
  })

  it('leaves the cap alone without a frame width', async () => {
    expect(await load(undefined)).toBe(-1)
  })

  it('leaves the cap alone when every rung is narrower than the frame', async () => {
    expect(await load(8192)).toBe(-1)
  })

  it('keeps a tighter cap that was already set', async () => {
    expect(await load(4096, 0)).toBe(0)
  })
})

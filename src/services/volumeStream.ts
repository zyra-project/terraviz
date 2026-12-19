// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A published volume's atlas, played beside its companion and handed to
 * the globe a frame at a time (`docs/VOLUMETRIC_PHASE4_PLAN.md` §4d, the
 * load path; `docs/protocol/VOLUME.md` §The atlas).
 *
 * **The companion stays the clock.** A volume dataset loads as the 2D
 * data-encoded video it always was, and that element stays the panel's:
 * the transport, the time label, the value readout's probe, Analyze, a
 * VR session's 2D globe, captions and the multi-monitor outputs all
 * read a 2D field they understand. The atlas plays in a second, hidden
 * element that follows it. The protocol makes the two share `startTime`,
 * `period` and duration (timestep *k* of the atlas is frame *k* of the
 * companion), so following is a position ratio of one, steered by the
 * multi-globe sibling's own control law (`computeSiblingSyncCorrection`:
 * a rate trim for small drift, a seek past 0.15 s), not a date mapping.
 * The cost is a second decoder while a volume plays. The alternative,
 * handing the panel over to the atlas once it drew, would have put
 * every 2D consumer above in front of a picture of tiles.
 *
 * **Frames go to the globe at the frame callback**, where the decoded
 * picture is the one the callback names (`requestVideoFrameCallback`),
 * and after a seek lands, where a paused element fires none on some
 * engines. Each output frame of a data-encoded video is one of
 * `heldCopies` identical copies (§Timing), so a frame whose atlas index
 * (`atlasFrameIndex`) matches the last one offered is not offered again:
 * an upload of the same picture changes nothing, and on `F > 1` costs a
 * `readPixels` too. The assembly's own held-copy rule stays the gate on
 * what is shown; this only spares it the work.
 *
 * **Every failure ends the stream and says why, once** (`onFailure`):
 * the playlist or a segment would not load, the decoded size is not the
 * layout's frame (§The atlas: a reader refuses it whatever the playlist
 * claims), an upload threw (a host that serves no CORS headers taints
 * the element, and the upload throws a `SecurityError`), the context is
 * lost, no frame callback exists, or the assembly stopped completing
 * timesteps (`stalled`: a device whose callbacks keep missing the same
 * frame of every timestep, which `VolumeAtlas.framesSinceShown`
 * describes). The owner then shows the companion again. What the pass
 * itself could not do (its module, `OUT_OF_MEMORY`) is the globe's to
 * report (`MapRenderer.setVolume`'s state), not this module's.
 *
 * Not here: whether the device can decode the codec at all, which is
 * asked before a stream is made (`canDecodeVolumeCodec`), so a device
 * that cannot never fetches a playlist.
 */

import type { VolumeLayout } from '../types/volume-layout'
import { DATA_VIDEO_OUTPUT_FPS } from '../types/volume-wire'
import { computeSiblingSyncCorrection, SIBLING_HARD_SEEK_THRESHOLD_S, SIBLING_SEEK_EPS_S } from '../utils/time'
import { waitForDecodableFrame } from '../utils/mediaReadiness'
import type { VolumeFrameResult } from './earthTileLayer'
import { HLSService } from './hlsService'

// --- the codec -----------------------------------------------------------------

/** The MIME type a decoder is asked about for an atlas in `codec`: MP4,
 *  the container hls.js hands Media Source Extensions whatever the
 *  segments are, and the one a native HLS player reports through
 *  `canPlayType`. */
export function volumeCodecMime(codec: string): string {
  return `video/mp4; codecs="${codec}"`
}

/** What the browser offers for the question, injectable so the rule is
 *  tested without one. */
export interface CodecSupport {
  /** `MediaSource.isTypeSupported`, or `ManagedMediaSource`'s, where one exists. */
  isTypeSupported?: ((mime: string) => boolean) | null
  /** A video element's `canPlayType`, for an engine that plays HLS natively. */
  canPlayType?: ((mime: string) => string) | null
}

/**
 * Whether this device says it can decode an atlas in `codec`. Either
 * path will do, since `HLSService` takes whichever the engine has: Media
 * Source Extensions answer `isTypeSupported`, and a native HLS player
 * answers `canPlayType` with `maybe` or `probably`. An answer of yes
 * is a claim, not a promise; a decoder that then fails is the stream's
 * `load` or `size` failure, and the companion stays either way.
 */
export function canDecodeVolumeCodec(codec: string, support: CodecSupport = browserCodecSupport()): boolean {
  const mime = volumeCodecMime(codec)
  try {
    if (support.isTypeSupported?.(mime)) return true
  } catch {
    // A throwing implementation answers nothing; the other path may.
  }
  try {
    const answer = support.canPlayType?.(mime) ?? ''
    return answer === 'probably' || answer === 'maybe'
  } catch {
    return false
  }
}

/** This browser's answers, read when asked. */
export function browserCodecSupport(): CodecSupport {
  const g = globalThis as {
    MediaSource?: { isTypeSupported?: (mime: string) => boolean }
    ManagedMediaSource?: { isTypeSupported?: (mime: string) => boolean }
  }
  const source = g.MediaSource?.isTypeSupported ? g.MediaSource : g.ManagedMediaSource
  const isTypeSupported = source?.isTypeSupported ? (mime: string) => source.isTypeSupported!(mime) : null
  let canPlayType: ((mime: string) => string) | null = null
  if (typeof document !== 'undefined') {
    const probe = document.createElement('video')
    canPlayType = (mime) => probe.canPlayType(mime)
  }
  return { isTypeSupported, canPlayType }
}

// --- the frames ----------------------------------------------------------------

/**
 * The atlas frame a decoded picture belongs to, counting each held frame
 * once: output frame `n` (at `n / 30` s) is atlas frame
 * `floor(n / heldCopies)`. The output frame is rounded from the media
 * time rather than floored, so a timestamp a hair before its frame
 * (rounding in the container, an engine's microseconds) lands on it.
 * `null` for a time that is not a number of seconds.
 */
export function atlasFrameIndex(mediaTime: number, heldCopies: number): number | null {
  if (!Number.isFinite(mediaTime) || mediaTime < 0) return null
  if (!Number.isSafeInteger(heldCopies) || heldCopies < 1) return null
  return Math.floor(Math.round(mediaTime * DATA_VIDEO_OUTPUT_FPS) / heldCopies)
}

/**
 * How many distinct frames may be offered without a timestep completing
 * before the stream calls itself stalled: eight timesteps' worth. A seek
 * abandons the timestep in progress and costs at most one; a device that
 * misses the same frame of every timestep never completes one, and would
 * otherwise sit on the last one shown with nothing said
 * (`VolumeAtlas.framesSinceShown`). With one frame a timestep every
 * frame completes one, so this never fires there.
 */
export function stallLimit(framesPerStep: number): number {
  return 8 * Math.max(1, framesPerStep)
}

// --- following the clock -------------------------------------------------------

/** Where the atlas should be and how fast it should run, given the clock. */
export interface AtlasSync {
  targetTime: number
  rate: number
  shouldSeek: boolean
}

/** A range for the sibling law to map through. Any length works: both
 *  ends are the same instants for the clock and the atlas. */
const SHARED_RANGE = { start: new Date(0), end: new Date(86_400_000) }

/**
 * The atlas's correction for one look at the clock: the sibling law
 * (`computeSiblingSyncCorrection`) with both elements on one range, so
 * the target is the clock's position as a fraction of its duration
 * carried onto the atlas's, and the rate the clock's, trimmed. The
 * durations agree by the protocol; the ratio absorbs what an HLS
 * playlist's rounding leaves between them. With either duration unknown
 * the atlas is put at the clock's time.
 */
export function atlasSync(clock: { time: number; duration: number; rate: number }, atlas: { time: number; duration: number }): AtlasSync {
  const known = (d: number) => Number.isFinite(d) && d > 0
  if (!known(clock.duration) || !known(atlas.duration)) {
    const shouldSeek = Math.abs(atlas.time - clock.time) > SIBLING_HARD_SEEK_THRESHOLD_S
    return { targetTime: Math.max(0, clock.time), rate: clock.rate, shouldSeek }
  }
  const fraction = Math.min(1, Math.max(0, clock.time / clock.duration))
  const date = new Date(SHARED_RANGE.start.getTime() + fraction * (SHARED_RANGE.end.getTime() - SHARED_RANGE.start.getTime()))
  const { targetTime, rate, shouldSeek } = computeSiblingSyncCorrection({
    date,
    sibCurrentTime: atlas.time,
    sibDuration: atlas.duration,
    sibStart: SHARED_RANGE.start,
    sibEnd: SHARED_RANGE.end,
    primaryDuration: clock.duration,
    primaryRangeMs: SHARED_RANGE.end.getTime() - SHARED_RANGE.start.getTime(),
    primaryPlaybackRate: clock.rate,
    hardSeekThresholdS: SIBLING_HARD_SEEK_THRESHOLD_S,
  })
  return { targetTime, rate, shouldSeek }
}

// --- the stream ----------------------------------------------------------------

/** Why a stream stopped. */
export type VolumeStreamFailure =
  /** The playlist or its segments would not load, or never gave a frame. */
  | 'load'
  /** The decoded picture is not `layout.frame`. */
  | 'size'
  /** An upload threw: most often a host serving no CORS headers. */
  | 'frame'
  /** The globe's WebGL context is lost. */
  | 'context-lost'
  /** The engine has no frame callback to hand frames over at. */
  | 'no-frame-callback'
  /** Frames arrive and no timestep completes. */
  | 'stalled'

/** What the stream needs of `HLSService`, so a test can stand in for it. */
export type AtlasLoader = Pick<HLSService, 'createVideo' | 'loadStream' | 'onFatalError' | 'destroy'>

export interface VolumeStreamOptions {
  /** The companion's element: the clock the atlas follows. */
  clock: HTMLVideoElement
  /** The atlas's HLS master playlist, absolute (`ParsedVolume.atlasLink`). */
  atlasLink: string
  layout: VolumeLayout
  /** Copies each atlas frame is held for (`volumeHeldCopies`). */
  heldCopies: number
  /** Offer the atlas's current picture to the globe (`MapRenderer.addVolumeFrame`). */
  offer: (video: HTMLVideoElement) => VolumeFrameResult
  /** Forget the timestep in progress, after a seek (`MapRenderer.resetVolumeAssembly`). */
  resetAssembly: () => void
  /** Called once, with why, when the stream stops itself. Not called by `dispose`. */
  onFailure: (reason: VolumeStreamFailure, detail?: unknown) => void
  /** Test seam: the HLS loader. */
  createLoader?: () => AtlasLoader
  /** Test seam: the wait for a first frame (`waitForDecodableFrame`). */
  waitForFrame?: (video: HTMLVideoElement) => Promise<void>
}

/** The clock's events the atlas follows. */
const CLOCK_EVENTS = ['play', 'pause', 'seeking', 'ratechange', 'timeupdate'] as const

/**
 * The atlas's element, following the companion and feeding the globe.
 * `start` loads it; `dispose` stops it, from any state, and is the
 * owner's to call on every path that drops the volume.
 */
export class VolumeStream {
  private loader: AtlasLoader | null = null
  private video: HTMLVideoElement | null = null
  private disposed = false
  private failed = false
  private following = false
  private frameRequest: number | null = null
  /** The atlas frame last offered, so its held copies are not. */
  private lastOffered: number | null = null
  /** Distinct frames offered since a timestep last completed. */
  private sinceComplete = 0
  private readonly limit: number

  constructor(private readonly options: VolumeStreamOptions) {
    this.limit = stallLimit(options.layout.framesPerStep)
  }

  /** The atlas's element, once made: for a test, or a VR session later. */
  get element(): HTMLVideoElement | null {
    return this.video
  }

  /** Load the atlas and start following the clock. Settles once the
   *  first frame is offered or the stream has failed; never rejects. */
  async start(): Promise<void> {
    if (this.disposed || this.loader) return
    const { createLoader, waitForFrame, atlasLink, layout } = this.options
    const loader = createLoader ? createLoader() : new HLSService()
    this.loader = loader
    const video = loader.createVideo()
    this.video = video
    if (typeof video.requestVideoFrameCallback !== 'function') {
      this.fail('no-frame-callback')
      return
    }
    loader.onFatalError((error) => this.fail('load', error))
    try {
      // Never the phone's capped ladder: the atlas has one rendition,
      // and a lower one would move every tile.
      await loader.loadStream(atlasLink, video, false)
      if (this.disposed || this.failed) return
      await (waitForFrame ?? ((v) => waitForDecodableFrame(v, { pauseWhenReady: true })))(video)
    } catch (e) {
      this.fail('load', e)
      return
    }
    if (this.disposed || this.failed) return
    if (video.videoWidth !== layout.frame.width || video.videoHeight !== layout.frame.height) {
      this.fail('size', `${video.videoWidth}x${video.videoHeight} for a ${layout.frame.width}x${layout.frame.height} layout`)
      return
    }
    this.follow()
  }

  /** Stop: the element, its loader and every listener. Safe to call twice. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unfollow()
    this.loader?.onFatalError(null)
    this.loader?.destroy()
    this.loader = null
    this.video = null
  }

  private fail(reason: VolumeStreamFailure, detail?: unknown): void {
    if (this.disposed || this.failed) return
    this.failed = true
    this.unfollow()
    this.options.onFailure(reason, detail)
  }

  private follow(): void {
    const { clock } = this.options
    const video = this.video
    if (!video) return
    this.following = true
    for (const type of CLOCK_EVENTS) clock.addEventListener(type, this.onClock)
    video.addEventListener('seeked', this.onAtlasSeeked)
    video.playbackRate = clock.playbackRate
    this.align()
    // An element the align left where it was has no seek to land, so
    // its picture is offered now; one that is seeking offers on `seeked`.
    if (!video.seeking) this.offerAt(video.currentTime)
    if (!clock.paused) void video.play().catch(() => {})
    this.requestFrame()
  }

  private unfollow(): void {
    if (!this.following) return
    this.following = false
    const { clock } = this.options
    for (const type of CLOCK_EVENTS) clock.removeEventListener(type, this.onClock)
    const video = this.video
    if (!video) return
    video.removeEventListener('seeked', this.onAtlasSeeked)
    if (this.frameRequest !== null) video.cancelVideoFrameCallback?.(this.frameRequest)
    this.frameRequest = null
    video.pause()
  }

  private requestFrame(): void {
    const video = this.video
    if (!video || !this.following) return
    this.frameRequest = video.requestVideoFrameCallback((_now, metadata) => {
      this.frameRequest = null
      if (!this.following) return
      this.offerAt(metadata.mediaTime)
      this.correct()
      this.requestFrame()
    })
  }

  private onClock = (e: Event): void => {
    const video = this.video
    if (!video || !this.following) return
    const { clock } = this.options
    switch (e.type) {
      case 'play':
        void video.play().catch(() => {})
        return
      case 'pause':
        video.pause()
        this.align()
        return
      case 'seeking':
        this.align()
        return
      default:
        // `ratechange` and `timeupdate`: the second keeps correcting at
        // a few hertz while the atlas's own callbacks have stopped (a
        // stall), when the correction is most needed.
        if (!clock.paused) this.correct()
    }
  }

  private onAtlasSeeked = (): void => {
    const video = this.video
    if (!video || !this.following) return
    this.offerAt(video.currentTime)
  }

  /** Put the atlas on the clock's frame, as a paused or seeking clock
   *  needs: a seek only when it is not there already. */
  private align(): void {
    const video = this.video
    if (!video) return
    const { clock } = this.options
    const { targetTime } = atlasSync(
      { time: clock.currentTime, duration: clock.duration, rate: clock.playbackRate },
      { time: video.currentTime, duration: video.duration },
    )
    if (Math.abs(video.currentTime - targetTime) <= SIBLING_SEEK_EPS_S) return
    this.seek(targetTime)
  }

  /** Steer a playing atlas back to the clock: a rate trim, or a seek. */
  private correct(): void {
    const video = this.video
    if (!video) return
    const { clock } = this.options
    if (clock.paused || clock.seeking || clock.readyState < 2) return
    const { targetTime, rate, shouldSeek } = atlasSync(
      { time: clock.currentTime, duration: clock.duration, rate: clock.playbackRate },
      { time: video.currentTime, duration: video.duration },
    )
    video.playbackRate = rate
    // One seek at a time: a second write restarts the fetch the first
    // began, which is how a stall is made longer (`correctSiblingDrift`).
    if (shouldSeek && !video.seeking) this.seek(targetTime)
    if (video.paused) void video.play().catch(() => {})
  }

  private seek(time: number): void {
    const video = this.video
    if (!video) return
    video.currentTime = time
    // The timestep in progress belongs to where the atlas was.
    this.options.resetAssembly()
    this.lastOffered = null
  }

  private offerAt(mediaTime: number): void {
    const video = this.video
    if (!video || this.failed || this.disposed) return
    const index = atlasFrameIndex(mediaTime, this.options.heldCopies)
    if (index !== null && index === this.lastOffered) return
    let result: VolumeFrameResult
    try {
      result = this.options.offer(video)
    } catch (e) {
      this.fail('frame', e)
      return
    }
    // No volume on the globe (yet, or any more): nothing was taken, and
    // the globe reports its own state.
    if (result === null) return
    // Held until the pass is built, which offers the element's picture
    // then: the next frame is offered again rather than taken as done.
    if (result.kind === 'held') {
      this.lastOffered = null
      return
    }
    this.lastOffered = index
    if (result.kind === 'skip' && result.reason === 'context-lost') {
      this.fail('context-lost')
      return
    }
    if (result.kind === 'copy' && result.completes) {
      this.sinceComplete = 0
      return
    }
    // A held copy the assembly recognised is routine, not a missed frame.
    if (result.kind === 'skip' && result.reason === 'held-copy') return
    if (++this.sinceComplete > this.limit) this.fail('stalled')
  }
}

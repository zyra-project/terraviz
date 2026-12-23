// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A published volume's atlas, played beside its companion and handed to
 * the globe a frame at a time (`docs/VOLUMETRIC_PHASE4_PLAN.md` §4d, the
 * load path; `docs/protocol/VOLUME.md` §The atlas and §Timing).
 *
 * **The companion stays the clock.** A volume dataset loads as the 2D
 * data-encoded video it always was, and that element stays the panel's:
 * the transport, the time label, a VR session's 2D globe, captions and
 * the multi-monitor outputs all read a 2D field they understand. The
 * atlas plays in a second, hidden element that follows it. The cost is
 * a second decoder while a volume plays, which the owner counts against
 * the device's decoder budget. The alternative, handing the panel over
 * to the atlas once it drew, would have put every 2D consumer above in
 * front of a picture of tiles.
 *
 * **Time is shared, not mapped.** The protocol gives both videos the
 * same start, period and duration, at 30 output frames a second, so
 * timestep *k* spans the same seconds in both: `k·F·H / 30` onward,
 * with `F` frames a timestep and each atlas frame held `H` copies
 * (`volumeHeldCopies`). A timestep is drawn only once its last frame
 * has arrived, so the atlas runs `(F − 1)·H / 30` s **ahead** of the
 * clock (`atlasLeadS`): timestep *k* then completes as the clock enters
 * it, and the volume shows the timestep the label names for the whole
 * of it rather than trailing by most of one. With one frame a timestep
 * the lead is zero.
 *
 * **Playing**, the atlas is steered by the multi-globe sibling's law
 * (`computeSiblingSyncCorrection`: a rate trim for small drift, a seek
 * past the threshold), with the threshold raised the way a multi-monitor
 * output raises it (`outputSync.ts`): for a second after a seek, and
 * permanently to what the last seek cost, since a seek costing `C`
 * lands `C × rate` behind a moving clock and a threshold below that
 * makes every landing earn another seek. Each seek is aimed ahead by
 * the last one's cost. A seek or a resume of the clock is followed by a
 * seek of the atlas whatever the threshold, since a scrub smaller than
 * the raised threshold would otherwise be closed by the rate trim over
 * seconds. A clock that stalls (`waiting`, or not enough data to play)
 * pauses the atlas rather than leaving it to run on, and so does a
 * hidden page, whose frame callbacks stop while its clock may not.
 *
 * **Paused**, the atlas is assembled on demand: a paused element shows
 * one frame and a timestep needs all `F` of them in order, so the
 * stream seeks to the clock timestep's frame 0 and then to each next
 * frame as the last one lands, until the timestep completes. A paused
 * scrub therefore shows the timestep the label names, not the last one
 * that happened to finish. A frame refused on the way (a seek that
 * landed beside its frame) starts the timestep again once, then ends
 * the stream. A playing clock in the last timestep, where the lead
 * would aim past the atlas's end, is assembled the same way.
 *
 * **Frames go to the globe at the frame callback**, where the decoded
 * picture is the one the callback names (`requestVideoFrameCallback`),
 * and when a seek lands. A frame whose atlas index matches the last one
 * offered is a held copy and is not offered again: an upload of the
 * same picture changes nothing, and on `F > 1` costs a `readPixels`
 * too. The assembly's own rules stay the gate on what is shown.
 *
 * **On Apple's WebKit the atlas is read at the animation frame**, from
 * the start, and no frame callback is asked for while it follows. An
 * iPhone played the atlas with its callbacks arriving at the full rate,
 * every timestep counted as shown, and the picture never changed (iOS
 * Safari and Chrome, 21 December 2026, `docs/VOLUMETRIC_PHASE4_PLAN.md`
 * §As built (4f-3)). What did draw there was taken with no callback
 * pending: a paused volume's first frame, and the companion, which
 * reaches the globe by an upload each animation frame from an element
 * hidden the same way, after one callback at load. The stream now does
 * as the companion does: one callback at load (`primeFrameCallback`),
 * then a read each animation frame while the atlas plays, offering the
 * frame `currentTime` falls in (`polledAtlasFrame`) from the middle of
 * its held copies, where the picture an upload takes is that frame and
 * not the one before. Why the callback path froze is a hypothesis until
 * the readout's picture line has been read on a device: WebKit returns
 * the frame gathered for a pending callback to an upload, and the
 * stream asked for the next callback from inside each one, but on
 * WebKit main that frame is replaced at each callback, and a display
 * layer that draws nothing would freeze both paths alike
 * (`isAppleWebKit` says which engines; `readAtAnimationFrame`
 * overrides it).
 *
 * **Another engine that plays the atlas without calling back** is read
 * the same way once it is found out. A Media Source element's callback
 * has waited on a frame its display layer drew (WebKit bug 282797), and
 * an engine may tear that layer down for an element outside the
 * viewport. Once the atlas has played `FRAME_CALLBACK_SILENCE_S` of
 * media time with no callback, the stream cancels its callback and
 * reads the atlas each animation frame for the rest of its life. A
 * callback is asked for only while the clock plays: a paused volume is
 * assembled by seeks, offered as each lands, with no callback pending.
 *
 * **Every failure ends the stream and says why, once** (`onFailure`),
 * and the owner shows the companion again: the device says it cannot
 * decode the atlas at its size (`codec`, asked before the playlist is
 * fetched); the playlist or a first frame did not arrive in time, or
 * hls.js gave up (`load`: on the hls.js path a host that serves no CORS
 * headers fails here, at the playlist); the decoded picture is not the
 * layout's frame (`size`); an upload threw (`frame`: the atlas's size
 * check, or on a native HLS player an element tainted by a host without
 * CORS headers); the context is lost; the engine has no frame callback
 * (not asked of Apple's WebKit, which reads at the animation frame);
 * playback was refused (`blocked`); or the clock played on for eight
 * timesteps (and at least four seconds, or eight times what the last
 * correction seek cost) of media time while the globe showed some
 * other timestep than the one it names, with no timestep the clock
 * named completed meanwhile (`stalled`), which covers an atlas that
 * never assembles, one starved of data, and one that decodes slower
 * than real time. The count adds up the clock's own playing, through
 * the atlas's own seeks, however long. While the atlas is read at the
 * animation frame, a timestep counts as shown for the moment a read
 * waits after the clock enters it (`polledAtlasFrame`). The globe
 * showing the clock's timestep ends the count if some timestep has
 * completed since it began (an atlas running a little ahead completes
 * each one just before the clock enters it), and so does a pass still
 * being built, or no volume on the globe. A seek of the playing clock
 * (a scrub) and the page showing again start it again, since each
 * forces the atlas to seek, and the seek lands behind by its cost. The
 * clock's pause, a wait for data, a hidden page, a VR session and a
 * clock short of data clear it only if the globe has completed some
 * timestep since it began: a volume that has shown nothing new
 * carries its count across them, the clock's loop included (a pause at
 * the end, then a seek to the start that arrives with the clock already
 * playing, told by that pause), so a volume whose seeks hang on a
 * clock shorter than the limit (HRRR's eighteen hours at five a second
 * last 3.6 s) still reaches it, where a volume still catching up from
 * a costly seek starts again with the loop. The clock passing the
 * timestep the globe is stuck on clears nothing. With one frame a
 * timestep (HRRR), every picture offered completes a timestep by its
 * index, so a stale picture, or a seek that lands with no new one,
 * looks caught up: only a volume whose offers stop is caught there.
 * Before the first timestep is shown, while the companion still draws,
 * the count runs to the load deadline instead. A paused timestep that
 * will not assemble ends the stream too (`stalled`). What the pass
 * itself could not do (its module, `OUT_OF_MEMORY`) is the globe's to report
 * (`MapRenderer.setVolume`'s state), not this module's.
 */

import type { VolumeLayout } from '../types/volume-layout'
import { DATA_VIDEO_OUTPUT_FPS } from '../types/volume-wire'
import { computeSiblingSyncCorrection, SIBLING_HARD_SEEK_THRESHOLD_S } from '../utils/time'
import { VIDEO_END_THRESHOLD, VIDEO_LOAD_TIMEOUT_MS, waitForDecodableFrame } from '../utils/mediaReadiness'
import { OUTPUT_SEEK_SETTLE_MS, seekCostFloorS, SETTLING_SEEK_THRESHOLD_S } from '../output/outputSync'
import type { VolumeFrameResult } from './earthTileLayer'
import { HLSService } from './hlsService'
import { logger } from '../utils/logger'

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
  /** `MediaSource.isTypeSupported`, or `ManagedMediaSource`'s, where one
   *  exists: the path `HLSService` takes whenever it can (hls.js). */
  isTypeSupported?: ((mime: string) => boolean) | null
  /** A video element's `canPlayType`, asked only when there is no Media
   *  Source, since only then does a native HLS player decode the atlas. */
  canPlayType?: ((mime: string) => string) | null
  /** `navigator.mediaCapabilities.decodingInfo`, which, unlike either
   *  of the above, is told the frame's size. */
  decodingInfo?: ((config: MediaDecodingConfiguration) => Promise<DecodingAnswer>) | null
}

/** What `decodingInfo` answers, as far as the stream reads it. */
export interface DecodingAnswer {
  supported: boolean
  smooth?: boolean
  powerEfficient?: boolean
}

/**
 * Whether this device says it can decode an atlas in `codec`, without
 * its size. Asked of the path `HLSService` will take: Media Source
 * Extensions where they exist (hls.js), and only otherwise a native HLS
 * player's `canPlayType`, whose `maybe` would let an MSE browser through
 * to a decoder it is not going to use. A yes is a claim, not a promise;
 * a decoder that then fails is the stream's `load`, `size` or `stalled`,
 * and the companion stays either way.
 */
export function canDecodeVolumeCodec(codec: string, support: CodecSupport = browserCodecSupport()): boolean {
  const mime = volumeCodecMime(codec)
  if (support.isTypeSupported) {
    try {
      return support.isTypeSupported(mime)
    } catch {
      return false
    }
  }
  try {
    const answer = support.canPlayType?.(mime) ?? ''
    return answer === 'probably' || answer === 'maybe'
  } catch {
    return false
  }
}

/**
 * Whether this device says it can decode an atlas in `codec` at `frame`.
 * The type question first (`canDecodeVolumeCodec`), then, where the
 * browser has it, `mediaCapabilities.decodingInfo` with the frame's
 * width and height at 30 frames a second: `isTypeSupported` hears only
 * a profile and level, and a phone that says yes to level 5.1 may still
 * have no decoder for 4096 × 2048. Engines mostly answer `supported`
 * from the codec alone, so on a phone (`mobile`) a decoder that is not
 * `powerEfficient`, a software one, is a no as well: a second 4K stream
 * in software beside the companion's would starve both. A `decodingInfo`
 * that throws or is missing leaves the type answer standing. Never
 * rejects.
 */
export async function volumeDecodable(
  codec: string,
  frame: { width: number; height: number },
  support: CodecSupport = browserCodecSupport(),
  options: { mobile?: boolean } = {},
): Promise<boolean> {
  if (!canDecodeVolumeCodec(codec, support)) return false
  if (!support.decodingInfo) return true
  try {
    const info = await support.decodingInfo({
      type: support.isTypeSupported ? 'media-source' : 'file',
      video: {
        contentType: volumeCodecMime(codec),
        width: frame.width,
        height: frame.height,
        framerate: DATA_VIDEO_OUTPUT_FPS,
        // A data-encoded atlas at CRF 12 is a dense stream; the figure is
        // a ceiling for the question, not a measurement.
        bitrate: 40_000_000,
      },
    })
    if (!info.supported) return false
    return !(options.mobile && info.powerEfficient === false)
  } catch {
    return true
  }
}

/** This browser's answers, read when asked. */
export function browserCodecSupport(): CodecSupport {
  const g = globalThis as {
    MediaSource?: { isTypeSupported?: (mime: string) => boolean }
    ManagedMediaSource?: { isTypeSupported?: (mime: string) => boolean }
    navigator?: { mediaCapabilities?: { decodingInfo?: (c: MediaDecodingConfiguration) => Promise<DecodingAnswer> } }
  }
  const source = g.MediaSource?.isTypeSupported ? g.MediaSource : g.ManagedMediaSource
  const isTypeSupported = source?.isTypeSupported ? (mime: string) => source.isTypeSupported!(mime) : null
  let canPlayType: ((mime: string) => string) | null = null
  if (typeof document !== 'undefined') {
    const probe = document.createElement('video')
    canPlayType = (mime) => probe.canPlayType(mime)
  }
  const capabilities = g.navigator?.mediaCapabilities
  const decodingInfo = capabilities?.decodingInfo ? (c: MediaDecodingConfiguration) => capabilities.decodingInfo!(c) : null
  return { isTypeSupported, canPlayType, decodingInfo }
}

// --- the frames ----------------------------------------------------------------

/**
 * The output frame on screen at `time`, a position read from an element
 * (`currentTime`): the frame whose interval holds it, so floored, with a
 * thousandth of a frame's grace for a position written as a frame's
 * start and read back a hair before it.
 */
export function outputFrameAt(time: number): number {
  return Math.floor(time * DATA_VIDEO_OUTPUT_FPS + 1e-3)
}

/**
 * The atlas frame a decoded picture belongs to, from the media time a
 * frame callback reports (a frame's own timestamp), counting each held
 * frame once: output frame `n` is atlas frame `floor(n / heldCopies)`.
 * Rounded rather than floored, so a timestamp a hair before its frame
 * (rounding in the container, an engine's microseconds) lands on it; a
 * position read from `currentTime` is not a timestamp and goes through
 * `outputFrameAt` instead. `null` for a time that is not a number of
 * seconds.
 */
export function atlasFrameIndex(mediaTime: number, heldCopies: number): number | null {
  if (!Number.isFinite(mediaTime) || mediaTime < 0) return null
  if (!Number.isSafeInteger(heldCopies) || heldCopies < 1) return null
  return Math.floor(Math.round(mediaTime * DATA_VIDEO_OUTPUT_FPS) / heldCopies)
}

/** How far ahead of the clock the atlas runs, in seconds: the frames of
 *  a timestep before its last, so that it completes as the clock enters
 *  it. Zero with one frame a timestep. */
export function atlasLeadS(framesPerStep: number, heldCopies: number): number {
  return (Math.max(1, framesPerStep) - 1) * heldCopies / DATA_VIDEO_OUTPUT_FPS
}

/** Where to seek the atlas to show atlas frame `index`: the middle of its
 *  held copies, so a seek that lands up to half of them early or late (a
 *  container whose first frame is not at 0, an engine that rounds) still
 *  lands on it. Half an output frame in, with one copy. */
export function atlasFrameTime(index: number, heldCopies: number): number {
  return (index * heldCopies + heldCopies / 2) / DATA_VIDEO_OUTPUT_FPS
}

/**
 * How much of the clock's media time may play while the globe shows a
 * timestep other than the one the clock is in, before the stream calls
 * itself stalled: eight timesteps, and never under four seconds. A seek
 * costs at most the timestep in progress, well inside it; an atlas that
 * cannot keep up, or whose callbacks keep missing the same frame of
 * every timestep, would otherwise freeze on its last timestep while the
 * label ran on (`VolumeAtlas.framesSinceShown` describes the second).
 */
export function stallLimitS(framesPerStep: number, heldCopies: number): number {
  const step = Math.max(1, framesPerStep) * Math.max(1, heldCopies) / DATA_VIDEO_OUTPUT_FPS
  return Math.max(8 * step, 4)
}

/** The most media time the seek-cost term below may raise the stall
 *  limit to: a seek measured long once (an engine that held it while
 *  the page was hidden) would otherwise excuse a frozen volume for
 *  minutes. */
const STALL_SEEK_LIMIT_MAX_S = 20

/**
 * The stall limit for a playing clock, in its media time: `stallLimitS`,
 * or eight times what the last correction seek cost (`lastSeekCostS`, in
 * seconds) in the clock's media time at `rate`, whichever is more, up to
 * `STALL_SEEK_LIMIT_MAX_S`. A seek lands behind by its cost, since the
 * last seek's cost is all it can be aimed with, and the rate trim, which
 * moves the atlas a quarter faster at most, takes four times that gap of
 * the clock's playing to close it, all of it counted: on a phone whose
 * seeks cost most of a second, or at a tour's rate of four, a fixed four
 * seconds would call healthy playback stalled after a single scrub.
 */
export function playingStallLimitS(limitS: number, lastSeekCostS: number, rate: number): number {
  const seekS = 8 * Math.max(0, lastSeekCostS) * Math.max(1, rate)
  return Math.max(limitS, Math.min(seekS, STALL_SEEK_LIMIT_MAX_S))
}

/** Media time, in seconds, a playing atlas may run with no frame
 *  callback before the stream reads its frames at the animation frame
 *  instead: fifteen output frames, where an engine that calls back
 *  would have called back fifteen times. Counted in media time the atlas
 *  played, so an atlas that stalls, is slow to start, or is held is not
 *  mistaken for one whose engine is silent. */
export const FRAME_CALLBACK_SILENCE_S = 0.5

/**
 * Whether `userAgent` is Apple's WebKit, whose atlas the stream reads at
 * the animation frame from the start: every browser on iOS and iPadOS
 * (iPadOS's desktop mode names a Mac), Safari, and a WebKit webview on a
 * Mac. Not Blink, whose user agent names WebKit too but also Chrome or
 * Chromium (Chrome, Edge, a Quest, headless Chrome, an Android webview,
 * WebView2), and not WebKitGTK or WPE (Tauri on Linux), whose media path
 * is GStreamer, not the Cocoa code the iPhone ran: it keeps the frame
 * callback, with the silence fallback. Seen on iOS; macOS Safari is
 * included for its shared Cocoa media and WebGL code, not a measurement,
 * and reading at the animation frame costs an engine that would have
 * called back only a slightly later change.
 */
export function isAppleWebKit(userAgent: string): boolean {
  return /AppleWebKit\//.test(userAgent)
    && /\b(?:iPhone|iPad|iPod|Macintosh)\b/.test(userAgent)
    && !/(?:Chrome|Chromium)\//.test(userAgent)
}

/** How long a new atlas on Apple's WebKit waits for its one frame
 *  callback before reads at the animation frame begin anyway. */
export const LOAD_CALLBACK_WAIT_MS = 1000

/** What came of the one frame callback asked for at load. */
export type LoadCallback = 'fired' | 'timed-out' | 'unsupported' | 'refused'

/**
 * Play `video` until one frame callback fires (or `waitMs` passes, when
 * the callback is cancelled), then pause it again if it was paused: what
 * `datasetLoader` does to every companion before its first upload, and
 * the companion is what drew on the iPhone whose atlas froze. Whether it
 * is the callback itself that matters there (WebKit main switches a Media
 * Source player that has been asked for one to decoding frames itself,
 * and keeps it so) is not settled; it costs one frame's wait. No callback
 * is left pending either way. Never rejects.
 */
export async function primeFrameCallback(video: HTMLVideoElement, waitMs = LOAD_CALLBACK_WAIT_MS): Promise<LoadCallback> {
  if (typeof video.requestVideoFrameCallback !== 'function') return 'unsupported'
  const wasPaused = video.paused
  try {
    await video.play()
  } catch {
    return 'refused'
  }
  const result = await new Promise<LoadCallback>((resolve) => {
    let id: number | null = null
    const timer = setTimeout(() => {
      if (id !== null) video.cancelVideoFrameCallback?.(id)
      id = null
      resolve('timed-out')
    }, waitMs)
    id = video.requestVideoFrameCallback(() => {
      id = null
      clearTimeout(timer)
      resolve('fired')
    })
  })
  if (wasPaused) video.pause()
  return result
}

function currentUserAgent(): string {
  return typeof navigator === 'undefined' ? '' : navigator.userAgent ?? ''
}

/** The most media time one look may add to a count of time played
 *  (the silence above, a stall), at a rate of 1: a larger step between
 *  two looks is a jump, not playing. Scaled by a faster rate. */
const MAX_PLAYED_STEP_S = 1

/** `to - from` if it is a step of playing at `rate`, otherwise 0. */
function playedStep(from: number | null, to: number, rate: number): number {
  if (from === null) return 0
  const step = to - from
  return step > 0 && step <= MAX_PLAYED_STEP_S * Math.max(1, rate) ? step : 0
}

/**
 * The atlas frame to offer for a playing atlas read at the animation
 * frame rather than at a frame callback: the one whose held copies
 * `time`, a `currentTime`, falls in, once it is past the first half of
 * them (`floor(heldCopies / 2)` copies in, as `atlasFrameTime` aims a
 * seek at the middle). Earlier, the picture an upload takes may still
 * be the frame before: an element's `currentTime` runs ahead of its
 * decoded picture by the decode, and in WebKit it is extrapolated from
 * another process's clock. `null` before then, and for a time that is
 * not a number of seconds. With one copy a frame there is nothing to
 * wait for, and a frame may arrive one late. HRRR's six copies put the
 * volume's change 0.1 s after the label's.
 */
export function polledAtlasFrame(time: number, heldCopies: number): number | null {
  if (!Number.isFinite(time) || time < 0) return null
  if (!Number.isSafeInteger(heldCopies) || heldCopies < 1) return null
  const output = outputFrameAt(time)
  if (output % heldCopies < Math.floor(heldCopies / 2)) return null
  return Math.floor(output / heldCopies)
}

// --- following the clock -------------------------------------------------------

/** Where the atlas should be and how fast it should run, given the clock. */
export interface AtlasSync {
  targetTime: number
  rate: number
  shouldSeek: boolean
}

/**
 * The atlas's correction for one look at a playing clock: the sibling
 * law (`computeSiblingSyncCorrection`) on one range of the atlas's own
 * length, so the target is the clock's time plus `leadS` (clamped half a
 * frame inside the atlas, when its duration is known) and the base rate
 * is the clock's. The same law the multi-globe siblings run, fed an
 * identity mapping because the protocol makes the two times one time.
 */
export function atlasSync(
  clock: { time: number; rate: number },
  atlas: { time: number; duration: number },
  options: { leadS: number; thresholdS: number },
): AtlasSync {
  const known = Number.isFinite(atlas.duration) && atlas.duration > 0
  let target = Math.max(0, clock.time + options.leadS)
  if (known) target = Math.min(target, Math.max(0, atlas.duration - 0.5 / DATA_VIDEO_OUTPUT_FPS))
  // Any range works for the law as long as both ends are the atlas's:
  // its duration when known, otherwise one long enough to hold both.
  const length = known ? atlas.duration : Math.max(target, atlas.time, 1) * 2
  const rangeMs = 86_400_000
  const start = new Date(0)
  const end = new Date(rangeMs)
  const { targetTime, rate, shouldSeek } = computeSiblingSyncCorrection({
    date: new Date((target / length) * rangeMs),
    sibCurrentTime: atlas.time,
    sibDuration: length,
    sibStart: start,
    sibEnd: end,
    primaryDuration: length,
    primaryRangeMs: rangeMs,
    primaryPlaybackRate: clock.rate,
    hardSeekThresholdS: options.thresholdS,
  })
  return { targetTime, rate, shouldSeek }
}

/**
 * The seek threshold for a playing atlas: the sibling's 0.15 s, raised
 * for a second after a seek (`SETTLING_SEEK_THRESHOLD_S`) and to what
 * the last seek cost (`seekCostFloorS`), as an output's is. A seek's
 * cost is the time from the `currentTime` write to `seeked`.
 */
export function atlasSeekThresholdS(sinceLastSeekMs: number, lastSeekCostS: number, rate: number): number {
  const base = sinceLastSeekMs < OUTPUT_SEEK_SETTLE_MS ? SETTLING_SEEK_THRESHOLD_S : SIBLING_HARD_SEEK_THRESHOLD_S
  return Math.max(base, seekCostFloorS(lastSeekCostS, rate))
}

// --- the stream ----------------------------------------------------------------

/** Why a stream stopped. */
export type VolumeStreamFailure =
  /** The device says it cannot decode the atlas's codec at its size. */
  | 'codec'
  /** The playlist or a first frame did not arrive in time, or hls.js
   *  gave up on the stream. */
  | 'load'
  /** The decoded picture is not `layout.frame`. */
  | 'size'
  /** An upload threw. */
  | 'frame'
  /** The globe's WebGL context is lost. */
  | 'context-lost'
  /** The engine has no frame callback to hand frames over at (not
   *  asked of an atlas read at the animation frame from the start). */
  | 'no-frame-callback'
  /** The browser refused to play the atlas (`NotAllowedError`). */
  | 'blocked'
  /** The clock played on and no timestep completed. */
  | 'stalled'

/** What the stream needs of `HLSService`, so a test can stand in for it. */
export type AtlasLoader = Pick<HLSService, 'createVideo' | 'loadStream' | 'onFatalError' | 'destroy'>

export interface VolumeStreamOptions {
  /** The companion's element: the clock the atlas follows. */
  clock: HTMLVideoElement
  /** The atlas's HLS master playlist, absolute (`ParsedVolume.atlasLink`). */
  atlasLink: string
  /** Its RFC 6381 codec (`ParsedVolume.codec`). */
  codec: string
  layout: VolumeLayout
  /** Copies each atlas frame is held for (`volumeHeldCopies`). */
  heldCopies: number
  /** A phone: the atlas gets `HLSService`'s phone buffer, which a
   *  second 4K stream beside the companion's needs more than either. */
  mobile: boolean
  /** Offer the atlas's current picture to the globe (`MapRenderer.addVolumeFrame`). */
  offer: (video: HTMLVideoElement) => VolumeFrameResult
  /** Forget the timestep in progress, after a seek (`MapRenderer.resetVolumeAssembly`). */
  resetAssembly: () => void
  /** Called once, with why, when the stream stops itself. Not called by `dispose`. */
  onFailure: (reason: VolumeStreamFailure, detail?: unknown) => void
  /** A player the visitor's tap has allowed to play (`playerFromTap`).
   *  The stream owns it from here, started or not. */
  player?: AtlasLoader | null
  /** Whether to hold the atlas still: a VR session, which shows the
   *  companion and stops frame callbacks. Asked at each correction. */
  suspended?: () => boolean
  /** Test seam: whether the page is hidden (`document.visibilityState`),
   *  which stops frame callbacks but not necessarily the clock. */
  pageHidden?: () => boolean
  /** Test seam: the HLS loader. */
  createLoader?: () => AtlasLoader
  /** Test seam: the wait for a first frame (`waitForDecodableFrame`). */
  waitForFrame?: (video: HTMLVideoElement) => Promise<void>
  /** Test seam: whether the device can decode the atlas (`volumeDecodable`). */
  decodable?: () => Promise<boolean>
  /** Test seam: the deadline on the playlist and first frame together. */
  loadTimeoutMs?: number
  /** Test seam: a clock in milliseconds, for a seek's cost. */
  now?: () => number
  /** Test seam: the animation frame, at which an atlas whose engine
   *  never calls back is read (`requestAnimationFrame`). */
  animationFrames?: AnimationFrames
  /** Read the atlas at the animation frame from the start, never asking
   *  for a frame callback while following. Defaults to `isAppleWebKit`
   *  of the browser's user agent; a test must say, since happy-dom's
   *  names WebKit. Ignored with no animation frame to read at. */
  readAtAnimationFrame?: boolean
}

/** What `VolumeStream.diagnostics` reports. */
export interface VolumeStreamDiagnostics {
  /** Frame callbacks the atlas's engine made. */
  callbacks: number
  /** Animation frames the stream looked at the atlas in. */
  animationFrames: number
  /** Pictures offered to the globe, and timesteps they completed. */
  offers: number
  completions: number
  /** Seeks the stream wrote to the atlas. */
  seeks: number
  /** What the globe did with the last offer (`copy`, `copy+` for one
   *  that completed a timestep, `held`, `skip:<reason>`, `none`). */
  lastResult: string | null
  readsAtAnimationFrame: boolean
  /** Why: the engine is Apple's WebKit (`webkit`, from the start) or
   *  played the atlas silently (`silence`); `null` while it does not. */
  pollingReason: PollingReason | null
  /** What came of the one frame callback asked for at load on Apple's
   *  WebKit (`primeFrameCallback`), or `null` where none was. */
  loadCallback: LoadCallback | null
  /** Media time the atlas has played with no frame callback, since the
   *  last one: it stops counting once reads at the animation frame
   *  begin. */
  silentS: number
  /** How much it had played silently when reads at the animation
   *  frame began, or `null` if they have not or began with the stream
   *  (Apple's WebKit). */
  pollingAfterS: number | null
  /** The stall count and its limit, in seconds of the clock's playing. */
  stalledS: number
  stallLimitS: number
  shownStep: number | null
  clockStep: number | null
  lastSeekCostS: number
  failed: boolean
  disposed: boolean
}

/** Why a stream reads its atlas at the animation frame. */
export type PollingReason = 'webkit' | 'silence'

/** `requestAnimationFrame` and its cancel, injectable for a test. */
export interface AnimationFrames {
  request: (callback: () => void) => number
  cancel: (id: number) => void
}

function browserAnimationFrames(): AnimationFrames | null {
  if (typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function') return null
  return {
    request: (callback) => requestAnimationFrame(() => callback()),
    cancel: (id) => cancelAnimationFrame(id),
  }
}

/** The clock's events the atlas follows. */
const CLOCK_EVENTS = ['play', 'playing', 'pause', 'waiting', 'seeking', 'seeked', 'ratechange', 'timeupdate'] as const

/** How far the atlas's rate may differ from the one asked before it is
 *  written: a sibling companion's rate changes every animation frame. */
const RATE_EPS = 0.002

/** How long to wait before assembling a paused timestep again, when the
 *  globe held the last frame because its pass was still being built:
 *  doubled at each try, up to `HELD_RETRY_MAX_MS`, since each try seeks a
 *  4K element. */
const HELD_RETRY_MS = 250
const HELD_RETRY_MAX_MS = 4000

/** A timestep being assembled on demand: which, the frame asked for,
 *  and whether it has been started again after a refused frame. */
interface Stepping {
  step: number
  frame: number
  retried: boolean
}

function hiddenPage(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

/**
 * The atlas's element, following the companion and feeding the globe.
 * `start` loads it; `dispose` stops it, from any state, and is the
 * owner's to call on every path that drops the volume.
 */
export class VolumeStream {
  private loader: AtlasLoader | null = null
  private started = false
  private video: HTMLVideoElement | null = null
  private disposed = false
  private failed = false
  private following = false
  private frameRequest: number | null = null
  private animationRequest: number | null = null
  /** Media time the atlas has played since the last frame callback,
   *  and its position at the last animation frame it played through
   *  (`null` after one where it did not). */
  private silentS = 0
  private silentAt: number | null = null
  /** Whether the atlas is read at the animation frame (its engine is
   *  Apple's WebKit, or played it without calling back), and why. */
  private polling = false
  private pollingReason: PollingReason | null = null
  /** Whether it is from the start (Apple's WebKit). */
  private readonly readsFromStart: boolean
  private loadCallback: LoadCallback | null = null
  /** What the stream has seen, for a diagnostic readout. */
  private readonly counts = { callbacks: 0, animationFrames: 0, offers: 0, completions: 0, seeks: 0 }
  private lastResult: string | null = null
  private pollingAfterS: number | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /** The atlas frame last offered, so its held copies are not. */
  private lastOffered: number | null = null
  /** The timestep last seen to complete. */
  private shownStep: number | null = null
  /** Whether the globe has ever shown the timestep the clock was in:
   *  until then the stall limit is the load deadline. */
  private caughtUp = false
  /** The deadline on a timestep assembled on demand, whose seeks may
   *  never land. */
  private stepTimer: ReturnType<typeof setTimeout> | null = null
  /** A paused timestep being assembled. */
  private stepping: Stepping | null = null
  /** When the stream last wrote a seek, and whether it is landing. */
  private lastSeekAt = Number.NEGATIVE_INFINITY
  private seekWrittenAt: number | null = null
  /** What the last correction seek cost, in seconds. */
  private lastSeekCostS = 0
  /** The clock was seeked or resumed: the next correction seeks the atlas
   *  whatever the threshold. */
  private mustSeek = false
  /** Tries made to assemble a timestep into a pass not yet built. */
  private heldRetries = 0
  /** The clock's media time played since a timestep it named last
   *  completed, while the globe showed another, and the clock's time
   *  at the last look that counted (`null` to start again at the next:
   *  the clock jumped, or was held). */
  private stalledS = 0
  private stallAt: number | null = null
  /** Whether the globe has completed any timestep since the count began. */
  private progressed = false
  /** The clock last paused in its last timestep, where the playback loop
   *  pauses before it seeks to the start and plays again. */
  private pausedAtEnd = false
  private loadTimer: ReturnType<typeof setTimeout> | null = null
  private endLoad: (() => void) | null = null
  private readonly F: number
  private readonly H: number
  private readonly leadS: number
  private readonly limitS: number
  private readonly loadTimeoutMs: number
  private readonly now: () => number
  private readonly pageHidden: () => boolean
  private readonly animationFrames: AnimationFrames | null

  constructor(private readonly options: VolumeStreamOptions) {
    this.loader = options.player ?? null
    this.F = Math.max(1, options.layout.framesPerStep)
    this.H = options.heldCopies
    this.leadS = atlasLeadS(this.F, this.H)
    this.limitS = stallLimitS(this.F, this.H)
    this.loadTimeoutMs = options.loadTimeoutMs ?? VIDEO_LOAD_TIMEOUT_MS
    this.now = options.now ?? (() => performance.now())
    this.pageHidden = options.pageHidden ?? hiddenPage
    this.animationFrames = options.animationFrames ?? browserAnimationFrames()
    this.readsFromStart = this.animationFrames !== null
      && (options.readAtAnimationFrame ?? isAppleWebKit(currentUserAgent()))
  }

  /** Whether the stream reads the atlas at the animation frame: its
   *  engine is Apple's WebKit, or played it without calling back. */
  get readsAtAnimationFrame(): boolean {
    return this.polling
  }

  /** What the stream has seen so far, for a diagnostic readout
   *  (`?volumeDebug`): counts since it started, and its state now. */
  diagnostics(): VolumeStreamDiagnostics {
    const { clock } = this.options
    return {
      ...this.counts,
      lastResult: this.lastResult,
      readsAtAnimationFrame: this.polling,
      pollingReason: this.pollingReason,
      loadCallback: this.loadCallback,
      silentS: this.silentS,
      pollingAfterS: this.pollingAfterS,
      stalledS: this.stalledS,
      stallLimitS: this.stallLimit(),
      shownStep: this.shownStep,
      clockStep: this.stepAt(clock.currentTime, clock.duration),
      lastSeekCostS: this.lastSeekCostS,
      failed: this.failed,
      disposed: this.disposed,
    }
  }

  /** The atlas's element, once made: for a test, or a VR session later. */
  get element(): HTMLVideoElement | null {
    return this.video
  }

  /** Load the atlas and start following the clock. Settles once the
   *  first frame is asked for or the stream has failed; never rejects. */
  async start(): Promise<void> {
    if (this.disposed || this.started) return
    this.started = true
    const { createLoader, waitForFrame, decodable, atlasLink, codec, layout, mobile } = this.options
    const canDecode = await (decodable ?? (() => volumeDecodable(codec, layout.frame, undefined, { mobile })))()
    if (this.disposed) return
    if (!canDecode) {
      this.fail('codec', codec)
      return
    }
    // Before an element is made and put in the page, where the engine can
    // say so: the element's own method is checked again below. An atlas
    // read at the animation frame from the start needs none.
    if (!this.readsFromStart && !createLoader && typeof HTMLVideoElement !== 'undefined'
      && typeof HTMLVideoElement.prototype.requestVideoFrameCallback !== 'function') {
      this.fail('no-frame-callback')
      return
    }
    const loader = this.loader ?? (createLoader ? createLoader() : new HLSService())
    this.loader = loader
    const video = loader.createVideo()
    this.video = video
    if (!this.readsFromStart && typeof video.requestVideoFrameCallback !== 'function') {
      this.fail('no-frame-callback')
      return
    }
    loader.onFatalError((error) => this.fail('load', error))
    try {
      // One deadline over both: a playlist hls.js cannot fetch (a 404, a
      // host without CORS headers) can leave `loadStream` unsettled. And
      // a way out for `dispose`, after which a destroyed loader may never
      // settle either.
      const deadline = new Promise<never>((_, reject) => {
        this.loadTimer = setTimeout(() => reject(new Error('the atlas did not load in time')), this.loadTimeoutMs)
      })
      const ended = new Promise<void>((resolve) => { this.endLoad = resolve })
      await Promise.race([
        (async () => {
          await loader.loadStream(atlasLink, video, mobile)
          if (this.disposed || this.failed) return
          await (waitForFrame ?? ((v) => this.firstFrame(v)))(video)
        })(),
        deadline,
        ended,
      ])
    } catch (e) {
      this.fail('load', e)
      return
    } finally {
      if (this.loadTimer !== null) clearTimeout(this.loadTimer)
      this.loadTimer = null
      this.endLoad = null
    }
    if (this.disposed || this.failed) return
    if (video.videoWidth !== layout.frame.width || video.videoHeight !== layout.frame.height) {
      this.fail('size', `${video.videoWidth}x${video.videoHeight} for a ${layout.frame.width}x${layout.frame.height} layout`)
      return
    }
    this.follow()
  }

  /** The first decoded frame, paused; on Apple's WebKit then one frame
   *  callback, as the companion gets (`primeFrameCallback`). */
  private async firstFrame(video: HTMLVideoElement): Promise<void> {
    await waitForDecodableFrame(video, { pauseWhenReady: true })
    if (!this.readsFromStart || this.disposed || this.failed) return
    this.loadCallback = await primeFrameCallback(video)
  }

  /** Stop: the element, its loader and every listener. Safe to call twice. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.loadTimer !== null) clearTimeout(this.loadTimer)
    this.loadTimer = null
    this.endLoad?.()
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
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility)
    video.playbackRate = clock.playbackRate
    if (this.readsFromStart) this.startPolling('webkit')
    if (clock.paused) this.settlePaused()
    else this.correct()
    this.requestFrame()
    this.requestAnimation()
  }

  private unfollow(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
    if (this.animationRequest !== null) this.animationFrames?.cancel(this.animationRequest)
    this.animationRequest = null
    this.endStepping()
    if (!this.following) return
    this.following = false
    const { clock } = this.options
    for (const type of CLOCK_EVENTS) clock.removeEventListener(type, this.onClock)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility)
    const video = this.video
    if (!video) return
    video.removeEventListener('seeked', this.onAtlasSeeked)
    this.cancelFrame()
    video.pause()
  }

  /** Ask for the atlas's next frame callback: only while the clock plays
   *  (a paused volume's frames are offered as its seeks land), one at a
   *  time, and never while the atlas is read at the animation frame (on
   *  Apple's WebKit, or once its engine has been found silent). */
  private requestFrame(): void {
    const video = this.video
    if (!video || !this.following || this.polling || this.frameRequest !== null) return
    if (this.options.clock.paused) return
    this.frameRequest = video.requestVideoFrameCallback((_now, metadata) => {
      this.frameRequest = null
      if (!this.following) return
      this.counts.callbacks++
      this.silentS = 0
      this.silentAt = null
      // A frame presented while a seek lands is from before it, and the
      // assembly has just been told to forget that place; while a paused
      // timestep is assembled, its frames are offered as each seek lands.
      if (!video.seeking && !this.stepping) {
        const index = atlasFrameIndex(metadata.mediaTime, this.H)
        if (index !== null) this.offerAt(index)
        if (!this.following) return
        this.correct()
      }
      this.requestFrame()
    })
  }

  /** No frame callback pending any more. */
  private cancelFrame(): void {
    if (this.frameRequest !== null) this.video?.cancelVideoFrameCallback?.(this.frameRequest)
    this.frameRequest = null
  }

  private requestAnimation(): void {
    if (!this.animationFrames || !this.following || this.animationRequest !== null) return
    this.animationRequest = this.animationFrames.request(this.onAnimationFrame)
  }

  /**
   * Each animation frame while following: how much media time a playing
   * atlas has run with no frame callback, and once the atlas is read
   * here (on Apple's WebKit from the start, elsewhere once that passes
   * `FRAME_CALLBACK_SILENCE_S`), its frame offered as a callback would
   * offer it. Only while it plays and the stream would let it: a
   * paused, seeking or stepping atlas has its frames offered as its
   * seeks land, and one held for the clock, a VR session or a hidden
   * page is about to be paused by the correction.
   */
  private onAnimationFrame = (): void => {
    this.animationRequest = null
    const video = this.video
    if (!video || !this.following) return
    this.counts.animationFrames++
    if (this.playingFreely(video)) {
      const time = video.currentTime
      if (!this.polling) {
        this.silentS += playedStep(this.silentAt, time, video.playbackRate)
        this.silentAt = time
        if (this.silentS > FRAME_CALLBACK_SILENCE_S) this.startPolling('silence')
      }
      if (this.polling) {
        const index = polledAtlasFrame(time, this.H)
        if (index !== null) this.offerAt(index)
        if (!this.following) return
        this.correct()
      }
    } else {
      this.silentAt = null
    }
    this.requestAnimation()
  }

  /** Whether the atlas is playing and the stream lets it: neither it
   *  nor the clock is paused, seeking, stepping or held. */
  private playingFreely(video: HTMLVideoElement): boolean {
    const { clock, suspended } = this.options
    return !video.paused && !video.seeking && !this.stepping
      && !clock.paused && !clock.seeking && clock.readyState >= 3
      && !suspended?.() && !this.pageHidden()
  }

  /** From now on, read the atlas at the animation frame. Any frame
   *  callback is cancelled: WebKit returns the frame gathered for a
   *  pending callback to an upload (`videoFrameForCurrentTime`), so one
   *  pending could give every read the same picture. */
  private startPolling(reason: PollingReason): void {
    if (this.polling) return
    this.polling = true
    this.pollingReason = reason
    this.cancelFrame()
    if (reason === 'silence') {
      this.pollingAfterS = this.silentS
      logger.info(`[volumeStream] the atlas played ${this.silentS.toFixed(2)} s with no frame callback; reading it at the animation frame`)
    }
  }

  private onClock = (e: Event): void => {
    const video = this.video
    if (!video || !this.following) return
    const { clock } = this.options
    switch (e.type) {
      case 'pause':
        video.pause()
        this.cancelFrame()
        this.clockJumped()
        this.pausedAtEnd = this.inLastStep()
        this.settlePaused()
        return
      case 'seeking': {
        // A playing clock's seek lands somewhere the atlas must seek to
        // as well; hold it still until then rather than let it run on.
        // That seek lands behind by its cost and catches up from there,
        // so a scrub starts the stall count again; a paused clock's
        // carries it, as its pause did, and so does the playback loop's
        // restart. That one (`playbackController`) pauses in the last
        // timestep, then seeks to the start and calls `play()` in one
        // task, so this event arrives with the clock already playing,
        // before or after `play` and `playing` by engine: it is told by
        // the pause at the end, not by the clock's state now.
        const restart = this.pausedAtEnd
        this.pausedAtEnd = false
        if (clock.paused) {
          this.clockJumped()
          this.settlePaused()
        } else {
          if (restart) this.clockJumped()
          else this.clearStall()
          this.mustSeek = true
          this.endStepping()
          video.pause()
        }
        return
      }
      case 'waiting':
        // The clock is starving: the atlas waits with it rather than run
        // on. (A paused element still fills its buffer; this does not
        // give the companion the bandwidth.)
        video.pause()
        this.clockJumped()
        return
      case 'play':
        // Played on from a pause at the end, rather than by the loop's
        // restart (whose seek is still under way): a later seek is a scrub.
        if (!clock.seeking) this.pausedAtEnd = false
        // From a paused timestep, assembled where the clock stood, to the
        // lead the playing atlas keeps.
        this.mustSeek = true
        this.endStepping()
        this.requestFrame()
        this.correct()
        return
      case 'playing':
      case 'seeked':
        if (clock.paused) {
          if (e.type === 'seeked') this.settlePaused()
          return
        }
        this.correct()
        return
      default:
        // `ratechange` and `timeupdate`: the second keeps correcting at
        // a few hertz while the atlas's own callbacks have stopped (a
        // stall), which is when the correction, and the stall rule,
        // are most needed.
        if (!clock.paused) this.correct()
    }
  }

  private onVisibility = (): void => {
    const video = this.video
    if (!video || !this.following) return
    if (this.pageHidden()) {
      this.clockJumped()
      if (!video.paused) video.pause()
      return
    }
    // Shown again: the atlas seeks back to the clock, as after a scrub.
    this.clearStall()
    this.mustSeek = true
    if (this.options.clock.paused) this.settlePaused()
    else this.correct()
  }

  private onAtlasSeeked = (): void => {
    const video = this.video
    if (!video || !this.following) return
    this.silentAt = null
    if (this.seekWrittenAt !== null) {
      this.lastSeekCostS = Math.max(0, (this.now() - this.seekWrittenAt) / 1000)
      this.seekWrittenAt = null
    }
    const index = Math.floor(outputFrameAt(video.currentTime) / this.H)
    const result = this.offerAt(index)
    if (this.stepping) this.continueStepping(result)
  }

  /** The timestep a clock position falls in, the last frame's for a
   *  position at the very end (where the scrubber's end puts it). */
  private stepAt(time: number, duration: number): number {
    const t = Number.isFinite(duration) && duration > 0
      ? Math.min(time, duration - 0.5 / DATA_VIDEO_OUTPUT_FPS)
      : time
    return Math.floor(outputFrameAt(Math.max(0, t)) / (this.F * this.H))
  }

  /**
   * A paused clock's timestep on the globe: nothing if it is the one
   * shown, otherwise assembled frame by frame from its frame 0. With one
   * frame a timestep that is a single seek.
   */
  private settlePaused(): void {
    const video = this.video
    if (!video || !this.following) return
    const { clock } = this.options
    if (!clock.paused) return
    if (!video.paused) video.pause()
    this.assemble(this.stepAt(clock.currentTime, clock.duration))
  }

  /** Assemble timestep `step` on demand, unless it is shown or under way. */
  private assemble(step: number): void {
    if (this.stepping?.step === step) return
    if (!this.stepping && this.shownStep === step) return
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.endStepping()
    this.stepping = { step, frame: 0, retried: false }
    // A seek that never lands (a segment that never arrives) would leave
    // the last timestep under the label for good. Held as long as a load:
    // a paused seek may fetch a cold segment.
    this.stepTimer = setTimeout(() => {
      this.stepTimer = null
      if (!this.stepping || !this.following) return
      // A VR session or a hidden page may hold seeks back: assembled
      // again when it ends (`onVisibility`, the next correction).
      if (this.options.suspended?.() || this.pageHidden()) {
        this.endStepping()
        return
      }
      const { step: late } = this.stepping
      this.endStepping()
      this.fail('stalled', `timestep ${late} was not assembled in ${this.loadTimeoutMs} ms`)
    }, this.loadTimeoutMs)
    this.seekTo(atlasFrameTime(step * this.F, this.H), { reset: true, measure: false })
  }

  /** No timestep is being assembled on demand any more. */
  private endStepping(): void {
    if (this.stepTimer !== null) clearTimeout(this.stepTimer)
    this.stepTimer = null
    this.stepping = null
  }

  /** The timestep the clock is in now. */
  private clockStep(): number {
    const { clock } = this.options
    return this.stepAt(clock.currentTime, clock.duration)
  }

  /** After a stepping seek lands and its frame was offered: the next
   *  frame, done, or the timestep again. */
  private continueStepping(result: VolumeFrameResult | undefined): void {
    const stepping = this.stepping
    if (!stepping) return
    // Nothing to show it on: the globe reports its own state.
    if (result === null) {
      this.endStepping()
      return
    }
    if (result?.kind === 'held') {
      // The pass is still being built and keeps only the latest frame,
      // so a timestep cannot be assembled into it yet: try again later.
      this.endStepping()
      const delay = Math.min(HELD_RETRY_MS * 2 ** this.heldRetries, HELD_RETRY_MAX_MS)
      this.heldRetries++
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        if (this.options.clock.paused) this.settlePaused()
        else this.correct()
      }, delay)
      return
    }
    if (result?.kind === 'copy') {
      if (result.completes) {
        this.endStepping()
        return
      }
      if (stepping.frame + 1 < this.F) {
        stepping.frame++
        this.seekTo(atlasFrameTime(stepping.step * this.F + stepping.frame, this.H), { reset: false, measure: false })
        return
      }
    }
    // Refused: a seek that landed beside its frame (out of order, a held
    // copy, the frame already offered) or a header that did not read.
    // Once more from frame 0, then the volume cannot be trusted here.
    if (!stepping.retried) {
      stepping.retried = true
      stepping.frame = 0
      this.seekTo(atlasFrameTime(stepping.step * this.F, this.H), { reset: true, measure: false })
      return
    }
    this.endStepping()
    this.fail('stalled', `timestep ${stepping.step} could not be assembled on demand`)
  }

  /** Steer a playing atlas back to the clock: a rate trim, or a seek. */
  private correct(): void {
    const video = this.video
    if (!video || !this.following) return
    const { clock, suspended } = this.options
    if (clock.paused) return
    if (suspended?.() || this.pageHidden() || clock.seeking || clock.readyState < 3) {
      // Held still: a VR session, a hidden page whose frame callbacks
      // have stopped, or a clock that cannot play on yet.
      if (!video.paused) video.pause()
      this.clockJumped()
      return
    }
    // The stall rule looks at what the globe shows against what the
    // clock names, so the atlas's own seeks, however long, do not hide
    // an atlas that never catches up. It adds up the clock's playing
    // while the two differ. The globe showing the clock's timestep ends
    // the count if any timestep completed since it began: an atlas
    // running a little ahead completes each one just before the clock
    // enters it, so the completion itself seldom matches (`offerAt`).
    // With nothing completed, the clock passing the timestep the globe
    // is stuck on clears nothing.
    const clockStep = this.clockStep()
    if (this.showsClockStep()) {
      if (this.progressed) this.clearStall()
      else this.stallAt = null
      this.caughtUp = true
    } else {
      this.stalledS += playedStep(this.stallAt, clock.currentTime, clock.playbackRate)
      this.stallAt = clock.currentTime
      const limit = this.stallLimit()
      if (this.stalledS > limit) {
        this.fail('stalled', `${this.stalledS.toFixed(1)} s of playback without the clock's timestep`)
        return
      }
    }
    // Mid-seek, `currentTime` reads the target while the picture is the
    // old one, so any error measured now is fiction. A timestep being
    // assembled on demand runs its own seeks.
    if (video.seeking || this.stepping) return
    // In the last timestep, the lead aims past the atlas's end, and a
    // seek there would land on its last frame with nothing before it.
    if (this.F > 1 && this.shownStep !== clockStep && this.pastAtlasEnd(clock.currentTime + this.leadS)) {
      if (!video.paused) video.pause()
      this.assemble(clockStep)
      return
    }
    const sinceSeekMs = this.now() - this.lastSeekAt
    const { targetTime, rate, shouldSeek } = atlasSync(
      { time: clock.currentTime, rate: clock.playbackRate },
      { time: video.currentTime, duration: video.duration },
      { leadS: this.leadS, thresholdS: atlasSeekThresholdS(sinceSeekMs, this.lastSeekCostS, clock.playbackRate) },
    )
    if (Math.abs(video.playbackRate - rate) > RATE_EPS) video.playbackRate = rate
    const forced = this.mustSeek && Math.abs(video.currentTime - targetTime) > 0.5 / DATA_VIDEO_OUTPUT_FPS
    this.mustSeek = false
    if (shouldSeek || forced) {
      // Aimed where the clock will be when it lands.
      this.seekTo(this.clampToAtlas(targetTime + this.lastSeekCostS * clock.playbackRate), { reset: true, measure: true })
    }
    // An atlas at its end waits for the clock's loop to seek it: `play()`
    // on an ended element would restart it from 0 behind our back.
    if (video.paused && !this.atEnd(video)) this.play(video)
  }

  private play(video: HTMLVideoElement): void {
    void video.play().catch((e: unknown) => {
      if ((e as { name?: string } | null)?.name === 'NotAllowedError') this.fail('blocked', e)
    })
  }

  private atEnd(video: HTMLVideoElement): boolean {
    return video.ended || (Number.isFinite(video.duration) && video.currentTime >= video.duration - 0.5 / DATA_VIDEO_OUTPUT_FPS)
  }

  /** Whether `time` is past the atlas's last frame, when its length is known. */
  private pastAtlasEnd(time: number): boolean {
    const duration = this.video?.duration ?? Number.NaN
    return Number.isFinite(duration) && duration > 0 && time > duration - 0.5 / DATA_VIDEO_OUTPUT_FPS
  }

  private clampToAtlas(time: number): number {
    const duration = this.video?.duration ?? Number.NaN
    const top = Number.isFinite(duration) && duration > 0 ? duration - 0.5 / DATA_VIDEO_OUTPUT_FPS : Number.POSITIVE_INFINITY
    return Math.max(0, Math.min(time, top))
  }

  /** Move the atlas. `reset` forgets the timestep in progress, which
   *  belongs to where the atlas was; a step within one timestep keeps it.
   *  `measure` records what the seek cost, for the playing threshold: a
   *  correction's, not an on-demand step's, which may be a cold fetch. */
  private seekTo(time: number, options: { reset: boolean; measure: boolean }): void {
    const video = this.video
    if (!video) return
    if (options.reset) {
      this.options.resetAssembly()
      this.lastOffered = null
    }
    this.counts.seeks++
    const at = this.now()
    if (options.measure) {
      this.lastSeekAt = at
      // A write to the time it already holds still seeks, and lands.
      this.seekWrittenAt = at
    } else {
      this.seekWrittenAt = null
    }
    video.currentTime = time
  }

  /** Offer atlas frame `index`, unless it is the one last offered.
   *  Returns what the globe did with it, or nothing if not offered. */
  private offerAt(index: number): VolumeFrameResult | undefined {
    const video = this.video
    if (!video || this.failed || this.disposed) return undefined
    if (index === this.lastOffered) return undefined
    let result: VolumeFrameResult
    try {
      result = this.options.offer(video)
    } catch (e) {
      this.fail('frame', e)
      return undefined
    }
    this.counts.offers++
    this.lastResult = result === null ? 'none'
      : result.kind === 'copy' ? (result.completes ? 'copy+' : 'copy')
        : result.kind === 'skip' ? `skip:${result.reason}` : result.kind
    // No volume on the globe (yet, or any more): nothing was taken, and
    // the globe reports its own state. Nor is anything stalled meanwhile.
    if (result === null) {
      this.clearStall()
      return result
    }
    // Held until the pass is built, which offers the element's picture
    // then: the next frame is offered again rather than taken as done.
    // A pass that takes seconds to build is not a stall.
    if (result.kind === 'held') {
      this.lastOffered = null
      this.clearStall()
      return result
    }
    this.heldRetries = 0
    if (result.kind === 'skip' && result.reason === 'context-lost') {
      this.fail('context-lost')
      return result
    }
    // A held copy the assembly recognised means this index was not the
    // new frame it looked like; the next one is offered whatever it is.
    this.lastOffered = result.kind === 'skip' && result.reason === 'held-copy' ? null : index
    if (result.kind === 'copy' && result.completes) {
      this.counts.completions++
      this.progressed = true
      // The header's timestep, which the assembly checked; the index,
      // read from media time, only where there is no header (F = 1).
      this.shownStep = result.step ?? Math.floor(index / this.F)
      // Only the clock's own timestep ends a stall: an atlas that keeps
      // completing timesteps behind the clock is still showing the wrong
      // time (the correction measures the rest).
      if (this.showsClockStep()) {
        this.clearStall()
        this.caughtUp = true
      }
    }
    return result
  }

  /** Whether the globe shows the timestep the clock is in. While the
   *  atlas is read at the animation frame, also the one the clock was in
   *  as long ago as a read waits (`polledAtlasFrame`, half a frame's held
   *  copies): the globe shows each timestep that much after the atlas
   *  enters it, which would otherwise leave an atlas a little behind the
   *  clock (HRRR: a tenth of a second) never matching. */
  private showsClockStep(): boolean {
    if (this.shownStep === null) return false
    if (this.shownStep === this.clockStep()) return true
    if (!this.polling) return false
    const { clock } = this.options
    const waitS = Math.floor(this.H / 2) / DATA_VIDEO_OUTPUT_FPS
    return this.shownStep === this.stepAt(Math.max(0, clock.currentTime - waitS * Math.max(1, clock.playbackRate)), clock.duration)
  }

  /** The stall limit now (`playingStallLimitS`). Until the globe first
   *  shows the clock's own timestep (the first seeks are cold, and before
   *  the reveal the companion still draws), at least the load deadline. */
  private stallLimit(): number {
    const limit = playingStallLimitS(this.limitS, this.lastSeekCostS, this.options.clock.playbackRate)
    return this.caughtUp ? limit : Math.max(limit, this.loadTimeoutMs / 1000)
  }

  /** The stall count starts again. */
  private clearStall(): void {
    this.stalledS = 0
    this.stallAt = null
    this.progressed = false
  }

  /** Whether the clock stands in its last timestep, or where the
   *  playback loop pauses (within `VIDEO_END_THRESHOLD` of the end, read
   *  an output frame late), whichever is wider: one output frame a
   *  timestep is narrower than that. */
  private inLastStep(): boolean {
    const { clock } = this.options
    const stepS = (this.F * this.H) / DATA_VIDEO_OUTPUT_FPS
    const windowS = Math.max(stepS, VIDEO_END_THRESHOLD + 1 / DATA_VIDEO_OUTPUT_FPS)
    return Number.isFinite(clock.duration) && clock.duration - clock.currentTime <= windowS
  }

  /** The clock was paused, waited, or was held (a hidden page, a VR
   *  session, a clock short of data, its own seek under way): its next
   *  position is not played time. The count starts again if the globe
   *  has completed a timestep since it began, and a volume that has
   *  shown nothing new carries it on, so one whose seeks hang is called
   *  stalled even on a clock that loops sooner than the limit. */
  private clockJumped(): void {
    if (this.progressed) this.clearStall()
    else this.stallAt = null
  }
}

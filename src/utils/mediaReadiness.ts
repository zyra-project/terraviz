// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * When can a `<video>` actually show something, and where.
 *
 * Two questions with the same root, both answered wrong by the obvious
 * code, and both first reached on WebKitGTK — the engine Linux SOS
 * installations run. They live here rather than in `datasetLoader.ts`,
 * where they were written, for two reasons that arrived together:
 * `playbackController` needs `playableStart` on its restart path and
 * `datasetLoader` already imports `playbackController`, so keeping them
 * there closes a cycle; and the multi-monitor output needs
 * `waitForDecodableFrame` in a bundle deliberately kept clear of the
 * SPA's loader graph. This module imports nothing, which is what makes
 * it safe for both.
 */

/**
 * How long to wait for a first decodable frame before giving up.
 *
 * Generous because the alternative is abandoning a load that was going
 * to succeed: a cold CDN fragment on a conference network is slow, not
 * broken.
 */
export const VIDEO_LOAD_TIMEOUT_MS = 20000

/**
 * How far from its end a playing video is taken to have reached it: the
 * playback loop (`playbackController`) pauses there before it seeks to
 * the start and plays again, and fast-forward seeks there. Shared so a
 * published volume's atlas (`volumeStream`) can tell that pause.
 */
export const VIDEO_END_THRESHOLD = 0.05

/**
 * How long the player may owe the next step (open its MediaSource, or
 * show a frame of data it has) before it, rather than the connection, is
 * taken to be the problem.
 *
 * Counted from when that step became its to take, not from the start of
 * the load, so a slow connection never trips it. Of 153 video loads the
 * app reported in the 90 days to 2026-12-22, 95% took under 6.4 s from
 * the click to the picture, download included, so 8 s after the download
 * is well past an ordinary start.
 */
export const VIDEO_STUCK_AFTER_MS = 8000

/**
 * How long a player may stay shut once the browser has refused `play()`
 * for want of a tap or a click (`NotAllowedError`).
 *
 * Some browsers load a video they refuse to play, so the refusal alone
 * ends nothing. One that keeps the player shut has not been seen to
 * relent: on 2026-12-22 an iPhone refused both of a load's tries, twice,
 * without opening a player, and loaded in 1.8 s once "Try again" was
 * tapped. So the visitor is asked for the tap early. A player that did
 * open keeps `VIDEO_STUCK_AFTER_MS` for its first frame: nothing says a
 * slow phone needs less, and giving up ends a player about to work.
 */
export const VIDEO_REFUSED_AFTER_MS = 2000

/**
 * Why a wait for a first frame ended without one: `slow`, no video data
 * arrived in time; `stuck`, the browser never opened the player for the
 * data, told it to stop downloading, or never made a frame of it; or
 * `refused`, the same after the browser would not play it without a tap
 * or a click, which is what it needs.
 */
export type VideoWaitFailure = 'slow' | 'stuck' | 'refused'

const FAILURE_MESSAGES: Record<VideoWaitFailure, string> = {
  slow: 'Video took too long to load — check your connection and try again',
  stuck: 'Video player stuck: the browser never showed a frame',
  refused: 'Video not started: the browser wants a tap or a click first',
}

/** A wait for a first frame that ended without one. */
export class VideoWaitError extends Error {
  constructor(
    readonly kind: VideoWaitFailure,
    /** The name of the error the nudge's `play()` was refused with, or null. */
    readonly playRefusal: string | null = null,
    /** Whether the page was out of sight at any point in the wait. */
    readonly wasHidden = false,
  ) {
    super(FAILURE_MESSAGES[kind])
    this.name = 'VideoWaitError'
  }
}

export interface WaitForFrameOptions {
  timeoutMs?: number
  pauseWhenReady?: boolean
  /**
   * Settles when the player can take data (`HLSService.mediaOpened`).
   * Until then nothing has been asked of the network, so a wait that
   * ends there is `stuck`.
   */
  mediaOpened?: Promise<void>
  /**
   * Settles when the first of the video's data has arrived
   * (`HLSService.mediaArrived`). Without it, as on the native and
   * progressive paths, which never say, data counts as arrived if the
   * element has any of it buffered when the wait gives up, or if the
   * browser refused to play it, since it may then never ask for any.
   */
  mediaArrived?: Promise<void>
  /**
   * Whether the browser has told the player not to download, asked when
   * the wait gives up. Nothing arriving is then the player's doing, not
   * the connection's (`StreamStage`'s `held`).
   */
  downloadHeld?: () => boolean
  /**
   * With `mediaOpened` and `mediaArrived`: give up as `stuck` once the
   * player has owed the next step for this long. `timeoutMs` then limits
   * only the download: it counts from when the player opened, and data
   * that arrives in its last second still gets this long to show. A
   * player the browser refused to play is `refused` instead, and gets
   * `VIDEO_REFUSED_AFTER_MS` at most to open.
   */
  stuckAfterMs?: number
  /**
   * Count only an unbroken stretch of the page being in sight. A browser
   * may hold back a hidden page's media, and iOS suspends the page
   * outright, so a visitor who follows a link and goes back to the app
   * it came from would otherwise return to a failure nothing caused.
   * Off by default: an output window may never report itself visible,
   * and must still fail.
   */
  onlyWhileVisible?: boolean
}

/** Call `onExpire` after `ms`; with `onlyWhileVisible`, after `ms` of the
 *  page being in sight without a break; with `receiving`, after `ms` in
 *  which that element received nothing. Returns the cancel. */
function startDeadline(
  ms: number,
  onlyWhileVisible: boolean,
  onExpire: () => void,
  receiving?: HTMLVideoElement,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const restart = (): void => {
    clearTimeout(timer)
    if (onlyWhileVisible && document.visibilityState === 'hidden') return
    timer = setTimeout(onExpire, ms)
  }
  restart()
  if (onlyWhileVisible) document.addEventListener('visibilitychange', restart)
  receiving?.addEventListener('progress', restart)
  return () => {
    clearTimeout(timer)
    if (onlyWhileVisible) document.removeEventListener('visibilitychange', restart)
    receiving?.removeEventListener('progress', restart)
  }
}

/** Notes whether the page is ever out of sight, until told to stop. */
function watchHidden(): { wasHidden: () => boolean; stop: () => void } {
  if (typeof document === 'undefined') return { wasHidden: () => false, stop: () => {} }
  let hidden = document.visibilityState === 'hidden'
  const note = (): void => {
    if (document.visibilityState === 'hidden') hidden = true
  }
  document.addEventListener('visibilitychange', note)
  return { wasHidden: () => hidden, stop: () => document.removeEventListener('visibilitychange', note) }
}

/**
 * `opening` (an `HLSService.loadStream` or `loadDirect` for `video`), or
 * a `slow` failure when it has not settled in time.
 *
 * Neither has a limit of its own, and each waits on an answer that may
 * never come: a manifest, or the element's `loadedmetadata`. Without
 * this the visitor watches "Loading…" for as long as they care to.
 * The time counts from the last data `video` itself received: a single
 * file with its index at the end has to arrive whole before it opens.
 */
export function openInTime(
  opening: Promise<void>,
  video: HTMLVideoElement,
  options: Pick<WaitForFrameOptions, 'timeoutMs' | 'onlyWhileVisible'> = {},
): Promise<void> {
  const { timeoutMs = VIDEO_LOAD_TIMEOUT_MS, onlyWhileVisible = false } = options
  return new Promise<void>((resolve, reject) => {
    const hidden = watchHidden()
    const cancel = startDeadline(timeoutMs, onlyWhileVisible, () => {
      hidden.stop()
      cancel()
      reject(new VideoWaitError('slow', null, hidden.wasHidden()))
    }, video)
    opening.then(resolve, reject).finally(() => {
      hidden.stop()
      cancel()
    })
  })
}

/**
 * Wait until `video` holds a frame the texture path can upload.
 *
 * The obvious shape — listen for `canplay`, time out — **deadlocks on
 * WebKitGTK**, which is the whole reason this is a named function
 * rather than an inline promise. Chrome, Firefox and Safari preroll a
 * media pipeline as soon as data is appended, so `canplay` arrives
 * unprompted; WebKitGTK waits to be asked, so an element nobody has
 * played never leaves `HAVE_METADATA` and this wait waits for
 * something its own caller was going to trigger a few lines later.
 * Measured on Ubuntu under WSLg: `readyState` 1 with 88 s buffered, a
 * known duration, no media error and no fatal hls.js event — and
 * `readyState` 4 with frames decoding the moment `play()` was called
 * by hand. It presents as a connection failure and is an ordering
 * bug.
 *
 * So the pipeline is **nudged**: muted playback is started and the
 * element is left running, because the SPA's caller plays it
 * immediately afterwards to capture a first frame, then pauses and
 * rewinds. A rejected `play()` costs the nudge and ends nothing by
 * itself, since most engines that refuse a muted element preroll on
 * their own. An iPhone can refuse one and then never open its player
 * either, so with `stuckAfterMs` a refusal shortens the wait for it to
 * open, and a wait that then fails is `refused`, for the caller to ask
 * for a tap.
 *
 * `readyState >= 3` is checked first because an already-decodable
 * element must not be played at all: the fast path is a dataset
 * switching back to media still warm in the element.
 *
 * A caller that must not be left with a playing element — the
 * multi-monitor output, whose playhead is steered from elsewhere —
 * passes `pauseWhenReady`. It pauses on the *resolve* path only: a
 * rejection means the nudge never took, and pausing there would be
 * pausing an element that is not playing while hiding the throw behind
 * a second operation that can fail.
 */
export function waitForDecodableFrame(
  video: HTMLVideoElement,
  options: WaitForFrameOptions = {},
): Promise<void> {
  const {
    timeoutMs = VIDEO_LOAD_TIMEOUT_MS,
    pauseWhenReady = false,
    mediaOpened,
    mediaArrived,
    downloadHeld,
    stuckAfterMs,
    onlyWhileVisible = false,
  } = options
  if (video.readyState >= 3) return Promise.resolve()

  return new Promise<void>((resolve, reject) => {
    let settled = false
    let opened = !mediaOpened
    let arrived = false
    let playRefusal: string | null = null
    const refused = (): boolean => playRefusal === 'NotAllowedError'
    const hidden = watchHidden()
    const cancels: Array<() => void> = [hidden.stop]
    /** Start a clock that ends the wait. Returns its cancel. */
    const giveUpAfter = (ms: number): (() => void) => {
      const cancel = startDeadline(ms, onlyWhileVisible, giveUp)
      cancels.push(cancel)
      return cancel
    }

    // Every timer and listener goes on either outcome, rather than being
    // left to fire into a settled promise: the reject is harmless by
    // then, but a live 20 s timer per load is not nothing on a tour
    // stepping through datasets.
    const settle = (): void => {
      settled = true
      video.removeEventListener('canplay', onCanPlay)
      for (const cancel of cancels) cancel()
    }
    function giveUp(): void {
      if (settled) return
      settle()
      const playersTurn = !opened || arrived || video.buffered.length > 0 || downloadHeld?.()
        || (refused() && !mediaArrived)
      const kind = !playersTurn ? 'slow' : refused() ? 'refused' : 'stuck'
      reject(new VideoWaitError(kind, playRefusal, hidden.wasHidden()))
    }

    function onCanPlay(): void {
      settle()
      if (pauseWhenReady) video.pause()
      resolve()
    }

    // One clock at a time, each for whoever owes the next step: the
    // player to open, the download, then the player to show a frame.
    let stopClock = giveUpAfter(opened ? timeoutMs : stuckAfterMs ?? timeoutMs)
    const nextClock = (ms: number): void => {
      stopClock()
      stopClock = giveUpAfter(ms)
    }
    void mediaOpened?.then(() => {
      if (settled) return
      opened = true
      if (!arrived) nextClock(timeoutMs)
    })
    void mediaArrived?.then(() => {
      if (settled) return
      arrived = true
      if (stuckAfterMs !== undefined) nextClock(stuckAfterMs)
    })

    video.addEventListener('canplay', onCanPlay)
    // Muted so no autoplay policy has grounds to refuse. Sound is the
    // caller's to turn on afterwards: the web output's address may.
    video.muted = true
    void video.play().catch((e: unknown) => {
      playRefusal = e instanceof Error && e.name ? e.name : 'unknown'
      if (settled || !refused() || stuckAfterMs === undefined) return
      if (!opened) nextClock(Math.min(stuckAfterMs, VIDEO_REFUSED_AFTER_MS))
      else if (!mediaArrived) nextClock(stuckAfterMs)
    })
  })
}

/**
 * The earliest instant this element can actually show.
 *
 * Normally `0`, and on every engine that buffers from the start of the
 * asset this is `0` by construction — which is what makes it safe to
 * rewind through rather than to a literal zero. WebKitGTK measured
 * `buffered [6.0, 94.1]` against a 94.1 s asset: the first six seconds
 * never appended, and `readyState` is defined at the *playback
 * position*, so parking the playhead at 0 leaves a decodable element
 * stalled on a hole with nothing to show and no error to report. That
 * is the same failure `waitForDecodableFrame` exists for, reached from
 * the other side — a load that now succeeds and then rewinds into the
 * gap it just played out of.
 *
 * Six seconds into a 24-hour animation is a visible offset and a far
 * better answer than a frozen first frame. The cause of the hole is
 * unestablished (`buffered` is the browser's intersection across
 * source buffers, so a misaligned audio track is the first suspect),
 * and this does not pretend to fix it — it declines to park where
 * nothing can be decoded, which is correct whatever the cause.
 *
 * **Every rewind has to go through this, not just the load**, and an
 * earlier version of this note got that wrong: it said the restart was
 * a native `loop` the app could not intercept. Nothing in the app sets
 * `video.loop`. The restarts are `playbackController`'s own — the
 * auto-loop at the end of a clip and the rewind button — both plain
 * assignments to `currentTime`, both of which parked the playhead back
 * in the hole a load had just correctly stepped over. So a fix applied
 * only at load time held for exactly one pass of the asset.
 */
export function playableStart(buffered: TimeRanges): number {
  let earliest = Number.POSITIVE_INFINITY
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i)
    const end = buffered.end(i)
    // An empty range holds no frame, so it is not somewhere to park —
    // and skipping it *before* the comparisons is the correctness: a
    // zero-length range at the origin otherwise wins `earliest` and
    // this returns the exact spot it exists to avoid.
    if (end <= start) continue
    // Zero is inside a real range: the ordinary case on every engine
    // that buffers from the start, and the one not to perturb.
    if (start <= 0) return 0
    earliest = Math.min(earliest, start)
  }
  return Number.isFinite(earliest) ? earliest : 0
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tour Engine — executes a sequence of tour tasks against the globe.
 *
 * Design:
 * - Each task is async; the engine awaits it before moving to the next.
 * - `pauseForInput` resolves only when the user presses play / spacebar.
 * - The engine exposes play/pause/next/prev/stop controls.
 * - It communicates with the rest of the app through {@link TourCallbacks}.
 */

import { logger } from '../utils/logger'
import { getCloudTextureUrl } from '../utils/deviceCapability'
import { setBordersVisible } from '../utils/viewPreferences'
import { getSunPosition } from '../utils/time'
import { flyToOnGlobe, isVrActive } from './vrSession'
import type {
  TourFile, TourTaskDef, TourState, TourCallbacks, TourViewLayout,
  LoadDatasetTaskParams,
  FlyToTaskParams, ShowRectTaskParams, DatasetAnimationTaskParams,
  SetTimeTaskParams,
  TiltRotateCameraTaskParams, QuestionTaskParams,
  PlayAudioTaskParams, PlayVideoTaskParams, ShowImageTaskParams,
  ShowPopupHtmlTaskParams, AddPlacemarkTaskParams,
} from '../types'
import { syncToolsMenuState } from '../ui/toolsMenuUI'
import { t } from '../i18n'
import {
  showTourTextBox, hideTourTextBox, hideAllTourTextBoxes, updateTourProgress,
  tourCaptionText, tourStepCounterText,
  showTourImage, hideTourImage, hideAllTourImages,
  showTourVideo, hideTourVideo, hideAllTourVideos,
  showTourPopup, hideTourPopup, hideAllTourPopups,
  showTourQuestion, hideAllTourQuestions,
  showTourControls as showControls, hideTourControls as hideControls,
  updateTourPlayState,
  showTourLegend, hideTourLegend,
} from '../ui/tourUI'
import { emit } from '../analytics'

/** Telemetry context for a tour run. The engine treats this as
 * opaque metadata used only when constructing analytics events;
 * it does not affect tour execution. Optional so existing tests
 * that don't care about analytics can still construct an engine. */
export interface TourTelemetryMeta {
  tourId: string
  tourTitle: string
  /** `'auto'` is reserved for `runTourOnLoad` auto-tours, which carry
   * no user intent and are excluded from completion-rate analytics. */
  source: 'browse' | 'orbit' | 'deeplink' | 'auto'
}

// Miles → kilometres
const MI_TO_KM = 1.60934

/**
 * The advance rate assumed for a dataset that does not declare one.
 *
 * Matches `OUTPUT_FRAME_RATE` in `cli/lib/ffmpeg-hls.ts`: one source
 * frame per output frame at the catalog's encode rate, which is what
 * every dataset published before `playback_fps` existed does.
 */
const DEFAULT_DATASET_FPS = 30

/**
 * The dataset's advance rate, or 30 when it does not have a usable one.
 *
 * The write-side validator holds `playback_fps` to `(0, 30]`, but this
 * value has travelled: it arrives from a catalog response, which may be
 * a static snapshot, a federated peer's feed, or a node running an
 * older validator. It is data, not a promise. And it lands in a
 * *divisor*, which is the one position where a bad number does not
 * announce itself — zero yields Infinity and clamps the rate to 4x, a
 * negative clamps it to 0.03x, and both look like a tour that was
 * authored strangely rather than like a value that should have been
 * rejected.
 *
 * So anything outside the contract is treated as absent, which is
 * exactly what a dataset that never set the field means.
 */
function usableDatasetFps(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_DATASET_FPS
  if (value <= 0 || value > MAX_DATASET_FPS) return DEFAULT_DATASET_FPS
  return value
}

/** Upper bound the publish-side validator enforces on `playback_fps`
 *  (`validatePlaybackFps` in `functions/api/v1/_lib/validators.ts`).
 *  Duplicated rather than imported: the SPA must not depend on
 *  `functions/`. */
const MAX_DATASET_FPS = 30

/**
 * Parse a legacy SOS `setEnvView` view-name string into an internal
 * {@link TourViewLayout}. Case-insensitive; tolerates whitespace.
 *
 * Verified legacy values (from a reference tour):
 *   `1globe`   → single globe
 *   `2globes`  → two globes
 *   `4globes`  → four globes (inferred by extrapolation, not yet
 *               seen in a reference tour — safe to guess)
 *
 * Legacy flat-map names (`FLAT`, `FLAT_1`, etc.) all collapse to
 * single-globe because MapLibre doesn't offer an equal-area
 * projection that's usable for polar Earth-science data. See
 * docs/SETVIEW_IMPLEMENTATION_PLAN.md for the rationale.
 *
 * Returns `null` for unknown values so the caller can log + default.
 */
export function parseSetEnvView(raw: string): TourViewLayout | null {
  const v = raw.trim().toLowerCase()
  switch (v) {
    case '1globe':
    case 'globe':
    case 'sphere':
      return '1'
    case '2globes':
      return '2h'
    case '4globes':
      return '4'
    case 'flat':
    case 'flat_1':
    case 'flat_2':
    case 'flat_4':
      // Legacy single flat map (and its variants). No true flat
      // projection available — fall back to single-globe.
      return '1'
    default:
      return null
  }
}

// SOS altitude values are camera-distance parameters for the Unity renderer,
// not true orbital altitudes. They need to be scaled down to produce
// equivalent MapLibre zoom levels. Empirically, 0.2 maps SOS altitudes
// to views that match the legacy app (e.g., 4200 mi → zoom ~3.2 continent view).
const SOS_ALTITUDE_SCALE = 0.2

/**
 * Determine which task key is present in a TourTaskDef and return [key, value].
 */
function identifyTask(def: TourTaskDef): [string, unknown] {
  const keys = Object.keys(def)
  if (keys.length !== 1) {
    logger.warn('[Tour] Invalid task definition: expected exactly one key', def)
    return ['', undefined]
  }
  const key = keys[0]
  return [key, (def as Record<string, unknown>)[key]]
}

export class TourEngine {
  private tasks: TourTaskDef[]
  private index = 0
  private _state: TourState = 'stopped'
  private callbacks: TourCallbacks

  // Used to resolve `pauseForInput` / `pauseSeconds` from outside
  private resumeResolver: (() => void) | null = null
  private pauseTimer: ReturnType<typeof setTimeout> | null = null
  private pauseTimerResolver: (() => void) | null = null

  // When next/prev changes the index during a task, this flag tells the
  // loop to skip its normal index++ at the bottom of the iteration.
  private indexOverridden = false

  // The position Previous or Next owes the visitor, waiting to be said
  // unless the section it resumed says something first.
  private owedPosition: ReturnType<typeof setTimeout> | null = null

  // Whether a run loop is alive, so play() never starts a second.
  private loopRunning = false

  // Releases an in-flight `question` task. A question resolves only
  // through its overlay's Continue button, so when prev() or cleanup()
  // takes the overlay away, this is what lets the run loop move on.
  private abandonQuestion: (() => void) | null = null


  // Active audio element for playAudio/stopAudio
  private activeAudio: HTMLAudioElement | null = null

  // Active placemarks keyed by ID for cleanup
  private activePlacemarks = new Map<string, unknown>()

  // Set to true when the tour calls setGlobeRotationRate, so cleanup can
  // reset rotation and avoid leaving the globe spinning after the tour ends.
  private rotationRateModified = false

  /**
   * Per-run map from local `datasetID` handle → the panel slot the
   * tour loaded that dataset into. Populated by `loadDataset` tasks
   * that supply a `datasetID`, consumed by `unloadDataset` to find
   * which slot to clear. Cleared on `unloadAllDatasets`.
   *
   * Scoped per TourEngine instance — a fresh tour run starts with
   * an empty map.
   */
  private datasetHandleMap = new Map<string, number>()

  /**
   * One-shot flag so we only log the "flat view remapped to globe"
   * deprecation warning once per tour run, even if the tour issues
   * multiple `setEnvView: "flat_*"` tasks.
   */
  private flatDeprecationLogged = false

  /**
   * Slot this tour is anchored to, if any. Set by `runTourOnLoad`
   * flows: the tour is scoped to the panel whose dataset triggered
   * it, and the legacy SOS `worldIndex: 1` convention (meaning "the
   * current globe") should route to that anchor panel — not slot 0.
   * `null` for standalone tours, where `worldIndex` is interpreted
   * as an absolute 1-indexed panel selector.
   */
  private anchorSlot: number | null

  /** Telemetry context — captured at construction, used as the
   * basis for every tour_* event. Null in tests / call sites that
   * don't supply meta; in that case the events still fire with
   * `'unknown'` placeholders so the schema stays satisfied. */
  private meta: TourTelemetryMeta | null

  /** Wall-clock timestamps for tour-event payloads. */
  private tourStartedAt: number = 0
  private taskStartedAt: number = 0
  private pauseStartedAt: number | null = null
  /** Whether `tour_started` has fired yet. The first play() call
   * emits it; subsequent play() calls (resume from pause) emit
   * `tour_resumed` instead. */
  private startedEmitted = false
  /** Whether `tour_ended` has already been emitted. Prevents
   * double-counting when stop() runs as part of natural-end
   * cleanup. */
  private endedEmitted = false

  constructor(
    tourFile: TourFile,
    callbacks: TourCallbacks,
    options?: { anchorSlot?: number | null; meta?: TourTelemetryMeta },
  ) {
    this.tasks = tourFile.tourTasks
    this.callbacks = callbacks
    this.anchorSlot = options?.anchorSlot ?? null
    this.meta = options?.meta ?? null
  }

  get state(): TourState { return this._state }
  get currentIndex(): number { return this.index }
  get totalSteps(): number { return this.tasks.length }

  // ── Playback controls ──────────────────────────────────────────────

  /** Start or resume the tour from the current index. */
  async play(): Promise<void> {
    if (this._state === 'paused' && this.resumeResolver) {
      // Resume from a pauseForInput / pauseSeconds
      this._state = 'playing'
      updateTourPlayState(true)
      this.emitResumed()
      this.resumeResolver()
      this.resumeResolver = null
      return
    }

    if (this._state === 'playing') return

    const wasPaused = this._state === 'paused'
    this._state = 'playing'
    updateTourPlayState(true)
    if (wasPaused) {
      this.emitResumed()
    } else {
      this.tourStartedAt = Date.now()
      this.taskStartedAt = this.tourStartedAt
      this.emitStarted()
    }
    // Paused with no waiter means pause() landed while a task was still
    // running, and the loop that started it is awaiting it. That loop
    // reads the state when the task lands, and honours any index
    // next() or prev() set meanwhile, so it is the one to resume.
    // Starting another here ran every later task twice: each caption
    // shown and said twice, and, once resume waits were released
    // together (`waitForResume`), two loops to the end of the tour and
    // two `onTourEnd` calls.
    if (this.loopRunning) return
    this.loopRunning = true
    try {
      await this.runLoop()
    } finally {
      this.loopRunning = false
    }
  }

  /** Pause the tour. If currently executing a flyTo or timed pause, it will
   *  finish the current task but stop before the next one. */
  pause(): void {
    if (this._state !== 'playing') return
    this._state = 'paused'
    this.pauseStartedAt = Date.now()
    this.emitPaused('user')
    updateTourPlayState(false)
  }

  /**
   * Wait for play / next / prev / stop to release the tour.
   *
   * Two waits can stand at once. An `asynchronous` playAudio is not
   * awaited, so when the browser blocks it, its `pauseAndWait` and the
   * run loop's own paused wait both sit on the one resolver. Each used
   * to overwrite the other: Continue then released only the last, so
   * the blocked audio was never retried, or the run loop never woke
   * and the tour hung. Releasing them together keeps both.
   */
  private waitForResume(): Promise<void> {
    return new Promise<void>(resolve => {
      const earlier = this.resumeResolver
      this.resumeResolver = earlier ? () => { earlier(); resolve() } : resolve
    })
  }

  /** Cancel any active pauseSeconds timer and resolve its promise. */
  private cancelPauseTimer(): void {
    if (this.pauseTimer) {
      clearTimeout(this.pauseTimer)
      this.pauseTimer = null
    }
    if (this.pauseTimerResolver) {
      this.pauseTimerResolver()
      this.pauseTimerResolver = null
    }
  }

  /** Check if a task key is a pause-type task. */
  private static isPauseTask(key: string): boolean {
    return key === 'pauseForInput' || key === 'pauseSeconds' || key === 'pauseSec'
  }

  /** Advance past the current pause and resume playing from the next task. */
  next(): void {
    if (this.index >= this.tasks.length - 1) return

    this.cancelPauseTimer()

    this.index++
    this.indexOverridden = true
    updateTourProgress(this.index, this.tasks.length)
    this.owePosition()

    if (this.resumeResolver) {
      this._state = 'playing'
      updateTourPlayState(true)
      this.resumeResolver()
      this.resumeResolver = null
    } else if (this._state === 'stopped') {
      // Stopped — user can call play() to start from the new index
    }
  }

  /**
   * Go back to the previous "segment" — find the pause point before
   * the current one and replay from the segment start (the pause before
   * that, or the beginning of the tour).
   */
  prev(): void {
    if (this.index <= 0) return

    this.cancelPauseTimer()

    // Find the previous pause point before our current position
    let prevPause = -1
    for (let i = this.index - 1; i >= 0; i--) {
      const [key] = identifyTask(this.tasks[i])
      if (TourEngine.isPauseTask(key)) {
        prevPause = i
        break
      }
    }

    // Find the segment start: the pause before prevPause, or index 0
    let segmentStart = 0
    if (prevPause > 0) {
      for (let i = prevPause - 1; i >= 0; i--) {
        const [key] = identifyTask(this.tasks[i])
        if (TourEngine.isPauseTask(key)) {
          segmentStart = i + 1
          break
        }
      }
    }

    // Clean up existing overlays before replaying the segment
    hideAllTourTextBoxes()
    hideAllTourImages()
    hideAllTourVideos()
    hideAllTourPopups()
    hideAllTourQuestions()

    this.index = segmentStart
    this.indexOverridden = true
    updateTourProgress(this.index, this.tasks.length)
    this.owePosition()
    // The overlays just went, a question's with them. Without this the
    // run loop kept awaiting an answer nobody could give: before the
    // loop guard in play(), a second loop papered over it when the
    // tour was paused; with it, or while playing, the tour stalled.
    this.abandonQuestion?.()

    if (this.resumeResolver) {
      this._state = 'playing'
      updateTourPlayState(true)
      this.resumeResolver()
      this.resumeResolver = null
    } else if (this._state === 'stopped') {
      // Stopped — user can call play() to start from the new index
    }
  }

  /** Stop and reset the tour. Does NOT call onTourEnd — caller handles cleanup. */
  stop(): void {
    this._state = 'stopped'
    this.cancelPauseTimer()
    if (this.resumeResolver) {
      this.resumeResolver()
      this.resumeResolver = null
    }
    this.emitEnded('abandoned')
    this.cleanup()
  }

  /** Clean up all tour-created overlays and media. */
  private cleanup(): void {
    this.cancelOwedPosition()
    this.abandonQuestion?.()
    hideAllTourTextBoxes()
    hideAllTourImages()
    hideAllTourVideos()
    hideAllTourPopups()
    hideAllTourQuestions()
    hideTourLegend()
    this.stopActiveAudio()
    this.clearPlacemarks()
    // If the tour drove the rotation rate, stop it so the globe doesn't
    // keep spinning at the tour-specified speed after "Stop tour". Tours
    // that never called setGlobeRotationRate leave the user's pre-tour
    // rotation state untouched.
    if (this.rotationRateModified) {
      this.callbacks.getRenderer().setRotationRate?.(0)
      this.rotationRateModified = false
    }
  }

  /** Read current state without TS narrowing (state can change during awaits). */
  private isStopped(): boolean { return this._state === 'stopped' }

  // ── Main execution loop ────────────────────────────────────────────

  private async runLoop(): Promise<void> {
    while (this.index < this.tasks.length) {
      if (this.isStopped()) return
      if (this._state === 'paused') {
        // Wait for resume (next/prev/play will resolve this)
        await this.waitForResume()
        if (this.isStopped()) return
        // next()/prev() already set the index — restart iteration
        if (this.indexOverridden) {
          this.indexOverridden = false
          continue
        }
        continue
      }

      this.indexOverridden = false
      const task = this.tasks[this.index]
      updateTourProgress(this.index, this.tasks.length)
      logger.debug(`[Tour] Step ${this.index + 1}/${this.tasks.length}:`, task)
      this.emitTaskFired(task)

      try {
        await this.executeTask(task)
      } catch (err) {
        if (this.isStopped()) return
        logger.warn('[Tour] Task failed, skipping:', err)
      }

      if (this.isStopped()) return

      // If next()/prev() changed the index during task execution
      // (e.g. during pauseForInput), don't auto-advance.
      if (this.indexOverridden) {
        this.indexOverridden = false
      } else {
        this.index++
      }
    }

    // Reached the end
    logger.info('[Tour] Tour complete')
    this._state = 'stopped'
    this.emitEnded('completed')
    this.cleanup()
    this.callbacks.onTourEnd()
  }

  // ── Screen-reader announcements ────────────────────────────────────
  //
  // What a screen-reader user hears while a tour plays, through the
  // host's polite live region (`callbacks.announce`):
  //
  // - each caption as it appears, since the overlay container is not
  //   a live region and nothing moves focus to it;
  // - the position and the pause together at each pause that waits
  //   for the Continue button (`pauseForInput`, and audio the browser
  //   would not start without a press). A `question` task also waits
  //   for the visitor and says nothing yet;
  // - the new position after Previous or Next, unless the section it
  //   resumed says something first (`owePosition`).
  //
  // Never the position from the run loop's per-task updates. The
  // counter counts tasks, including camera moves and loads nobody
  // sees, so announcing those would read "Step 4 of 42, Step 5 of
  // 42…" over the captions. Any position said is read when it is
  // said, so it is the one the visible counter shows at that moment.

  /** The step counter's spoken form ("Step 5 of 42") for now. */
  private spokenStep(): string {
    return tourStepCounterText(this.index, this.tasks.length).spoken
  }

  /** Say a caption the tour just put on screen, as plain words. It
   *  answers a press of Previous or Next, so it settles the position
   *  that press owes. */
  private announceCaption(caption: string): void {
    const text = tourCaptionText(caption)
    if (!text) return
    this.cancelOwedPosition()
    this.callbacks.announce(text)
  }

  /**
   * After Previous or Next, owe the visitor their new position: the
   * status message WCAG 2.1 SC 4.1.3 asks for after their own action.
   * Only `next()` and `prev()` call this, and only the tour controls
   * call those (the 2D bar's Previous / Next, the VR strip's).
   *
   * Owed rather than said at the press, because the section a press
   * resumes often opens with a caption and a pause that run in the
   * same turn. Said at once, a press there read "Step 18 of 93", the
   * caption, then "… Step 20 of 93": two numbers for one press, the
   * first never painted. So the position waits until the resumed
   * section has run everything it can without waiting (a timer, which
   * runs after those promise turns), and is dropped if a caption or a
   * pause line has spoken by then. A section that opens with a camera
   * move or a load still gets it.
   */
  private owePosition(): void {
    this.cancelOwedPosition()
    this.owedPosition = setTimeout(() => {
      this.owedPosition = null
      const step = this.spokenStep()
      if (step) this.callbacks.announce(step)
    }, 0)
  }

  private cancelOwedPosition(): void {
    if (this.owedPosition === null) return
    clearTimeout(this.owedPosition)
    this.owedPosition = null
  }

  // ── Telemetry helpers ──────────────────────────────────────────────

  /** Emit `tour_started` once per run. The first play() call hits
   * this; subsequent play() (resume) calls emit `tour_resumed`
   * instead. */
  private emitStarted(): void {
    if (this.startedEmitted) return
    this.startedEmitted = true
    emit({
      event_type: 'tour_started',
      tour_id: this.meta?.tourId ?? 'unknown',
      tour_title: this.meta?.tourTitle ?? 'unknown',
      source: this.meta?.source ?? 'browse',
      task_count: this.tasks.length,
    })
  }

  /** Emit `tour_task_fired` for the task we're about to run, with
   * the dwell time spent on the previous task. The first task's
   * `task_dwell_ms` is 0 by definition — the user hasn't dwelled
   * on anything yet — and dashboards rely on that invariant. Note
   * `startedEmitted` flips to true *before* the run loop reaches
   * task 0, so we can't gate on it; key off `task_index === 0`
   * instead. Resets the per-task clock. */
  private emitTaskFired(task: TourTaskDef): void {
    const now = Date.now()
    const isFirstTask = this.index === 0
    const dwell = isFirstTask
      ? 0
      : this.taskStartedAt > 0
        ? Math.max(0, now - this.taskStartedAt)
        : 0
    this.taskStartedAt = now
    emit({
      event_type: 'tour_task_fired',
      tour_id: this.meta?.tourId ?? 'unknown',
      task_type: identifyTask(task)[0],
      task_index: this.index,
      task_dwell_ms: dwell,
    })
  }

  /** Emit `tour_paused`. Caller picks the reason (`'user'` for the
   * pause button, `'pauseForInput'` for tour-driven pauses, `'error'`
   * for runtime failures that halt the tour). Caller is responsible
   * for setting `pauseStartedAt` so the matching `tour_resumed` can
   * compute `pause_ms`. */
  private emitPaused(reason: 'user' | 'pauseForInput' | 'error'): void {
    emit({
      event_type: 'tour_paused',
      tour_id: this.meta?.tourId ?? 'unknown',
      reason,
      task_index: this.index,
    })
  }

  /** Emit `tour_resumed` with the elapsed pause duration. */
  private emitResumed(): void {
    const pauseMs = this.pauseStartedAt !== null
      ? Math.max(0, Date.now() - this.pauseStartedAt)
      : 0
    this.pauseStartedAt = null
    emit({
      event_type: 'tour_resumed',
      tour_id: this.meta?.tourId ?? 'unknown',
      task_index: this.index,
      pause_ms: pauseMs,
    })
  }

  /** Emit `tour_ended`. Coalesced — natural-completion + stop()
   * during the same run is one event, not two. */
  private emitEnded(outcome: 'completed' | 'abandoned' | 'error'): void {
    if (this.endedEmitted) return
    if (!this.startedEmitted) return
    this.endedEmitted = true
    const duration = this.tourStartedAt > 0
      ? Math.max(0, Date.now() - this.tourStartedAt)
      : 0
    emit({
      event_type: 'tour_ended',
      tour_id: this.meta?.tourId ?? 'unknown',
      outcome,
      task_index: this.index,
      duration_ms: duration,
      was_auto: this.meta?.source === 'auto',
    })
  }

  // ── Task dispatch ──────────────────────────────────────────────────

  private async executeTask(def: TourTaskDef): Promise<void> {
    const [key, value] = identifyTask(def)

    switch (key) {
      // Camera
      case 'flyTo':
        return this.execFlyTo(value as FlyToTaskParams)
      case 'tiltRotateCamera':
        return this.execTiltRotateCamera(value as TiltRotateCameraTaskParams)
      case 'resetCameraZoomOut':
      case 'resetCameraAndZoomOut':
        return this.execResetCameraZoomOut()

      // Flow
      case 'pauseForInput':
        return this.execPauseForInput()
      case 'pauseSeconds':
      case 'pauseSec':
        return this.execPauseSeconds(value as number)
      case 'loopToBeginning':
        return this.execLoopToBeginning()
      case 'enableTourPlayer':
      case 'tourPlayerWindow':
        return this.execEnableTourPlayer(value as 'on' | 'off')
      case 'question':
        return this.execQuestion(value as QuestionTaskParams)

      // Dataset
      case 'loadDataset':
        return this.execLoadDataset(value as LoadDatasetTaskParams)
      case 'unloadAllDatasets':
        return this.execUnloadAll()
      case 'unloadDataset':
        return this.execUnloadDataset(value as string)
      case 'datasetAnimation':
        return this.execDatasetAnimation(value as DatasetAnimationTaskParams)
      case 'setTime':
        return this.execSetTime(value as SetTimeTaskParams)

      // Multi-viewport layout
      case 'setEnvView':
        return this.execSetEnvView(value as string)

      // Environment
      case 'envShowDayNightLighting':
        return this.execDayNight(value as 'on' | 'off')
      case 'envShowClouds':
        return this.execClouds(value as 'on' | 'off')
      case 'envShowEarth':
        // Toggle globe visibility — 'off' hides for full-screen media overlays
        logger.info(`[Tour] Earth visibility: ${value}`)
        return
      case 'envShowWorldBorder':
        return this.execWorldBorder(value as 'on' | 'off')
      case 'worldBorder':
        return this.execWorldBorderObj(value as { worldBorders: 'on' | 'off' })
      case 'envShowStars':
        // Stars aren't rendered in the web app — log and skip
        logger.info('[Tour] Stars toggle not supported in web player')
        return
      case 'setGlobeRotationRate':
        return this.execRotationRate(value as number)

      // Media
      case 'playAudio':
        return this.execPlayAudio(value as PlayAudioTaskParams)
      case 'stopAudio':
        this.stopActiveAudio()
        return
      case 'playVideo':
      case 'showVideo':
        return this.execPlayVideo(value as PlayVideoTaskParams)
      case 'hideVideo':
      case 'hidePlayVideo':
      case 'stopVideo': {
        const raw = value as string
        if (!raw) {
          // Empty string means hide all videos (SOS convention)
          hideAllTourVideos()
        } else {
          hideTourVideo(this.callbacks.resolveMediaUrl(raw))
        }
        return
      }
      case 'showImage':
      case 'showImg':
        return this.execShowImage(value as ShowImageTaskParams)
      case 'hideImage':
      case 'hideImg':
        hideTourImage(value as string)
        return
      case 'showPopupHtml':
        return this.execShowPopupHtml(value as ShowPopupHtmlTaskParams)
      case 'hidePopupHtml':
        hideTourPopup(value as string)
        return

      // Resources
      case 'showRect': {
        const params = value as ShowRectTaskParams
        showTourTextBox(params)
        this.announceCaption(params.caption)
        return
      }
      case 'hideRect':
        hideTourTextBox(value as string)
        return
      case 'addPlacemark':
        return this.execAddPlacemark(value as AddPlacemarkTaskParams)
      case 'hidePlacemark':
        this.execHidePlacemark(value as string)
        return

      default:
        logger.info(`[Tour] Skipping unknown task: ${key}`)
    }
  }

  // ── Camera executors ───────────────────────────────────────────────

  private async execFlyTo(params: FlyToTaskParams): Promise<void> {
    const renderer = this.callbacks.getRenderer()
    const altKm = params.altmi * MI_TO_KM * SOS_ALTITUDE_SCALE

    if (params.animated === false) {
      // Instant jump — use map.jumpTo if available
      const map = renderer.getMap?.() as any
      if (map?.jumpTo) {
        const zoom = Math.log2(6371 * 2 / Math.max(altKm, 1))
        map.jumpTo({ center: [params.lon, params.lat], zoom })
      }
      // VR path snaps the same way the 2D `map.jumpTo` does above —
      // duration 0 means the first frame after the call slerps all
      // the way to the target quaternion, so the rotation is
      // effectively instant with no pacing. Matches the `animated:
      // false` contract the tour JSON is asking for.
      if (isVrActive()) {
        await flyToOnGlobe(params.lat, params.lon, 0)
      }
      return
    }

    // Animated path: run 2D MapLibre flyTo and the VR globe
    // rotation in parallel. Promise.all resolves when both settle
    // so the tour's next task waits on the longer of the two.
    // VR defaults to this app's configured 2.5 s fly-to duration,
    // matching MapRenderer.flyTo's easeTo duration (see
    // FLY_TO_DEFAULT_DURATION_MS in vrSession.ts).
    await Promise.all([
      renderer.flyTo(params.lat, params.lon, altKm),
      isVrActive() ? flyToOnGlobe(params.lat, params.lon) : Promise.resolve(),
    ])
  }

  private async execTiltRotateCamera(params: TiltRotateCameraTaskParams): Promise<void> {
    const renderer = this.callbacks.getRenderer()
    // tiltRotateCamera sets pitch and bearing via the underlying map
    const map = renderer.getMap?.() as any
    if (!map) return

    if (params.animated) {
      await new Promise<void>(resolve => {
        map.once('moveend', () => resolve())
        map.easeTo({
          pitch: params.tilt,
          bearing: params.rotate,
          duration: 2500,
        })
      })
    } else {
      map.jumpTo({ pitch: params.tilt, bearing: params.rotate })
    }
  }

  private async execResetCameraZoomOut(): Promise<void> {
    const renderer = this.callbacks.getRenderer()
    const map = renderer.getMap?.() as any
    if (!map) return

    await new Promise<void>(resolve => {
      map.once('moveend', () => resolve())
      map.flyTo({
        center: [-95, 38],
        zoom: 2.3,
        pitch: 0,
        bearing: 0,
        duration: 2000,
      })
    })
  }

  // ── Flow executors ─────────────────────────────────────────────────

  private async execPauseForInput(): Promise<void> {
    await this.pauseAndWait('tour.announce.paused')
  }

  /**
   * Pause the tour and wait for the user to resume via play(). Used by
   * pauseForInput and by media executors that need a user gesture to
   * unblock browser autoplay policies. `announcement` says why, and
   * carries the position as its `{step}`.
   */
  private async pauseAndWait(
    announcement: 'tour.announce.paused' | 'tour.announce.audioBlocked',
  ): Promise<void> {
    this._state = 'paused'
    this.pauseStartedAt = Date.now()
    this.emitPaused('pauseForInput')
    updateTourPlayState(false)
    // One line with the position inside it, not two. A pause usually
    // follows its captions in the same frame, and the host's live
    // region keeps only the last few lines one frame says
    // (`announcePolite`), so a separate position line would cost a
    // caption on a pause that shows several. It also settles any
    // position Previous or Next still owes.
    this.cancelOwedPosition()
    this.callbacks.announce(t(announcement, { step: this.spokenStep() }))
    await this.waitForResume()
  }

  private async execPauseSeconds(seconds: number): Promise<void> {
    await new Promise<void>(resolve => {
      this.pauseTimerResolver = resolve
      this.pauseTimer = setTimeout(() => {
        this.pauseTimer = null
        this.pauseTimerResolver = null
        resolve()
      }, seconds * 1000)
    })
  }

  private execLoopToBeginning(): void {
    // Set index to -1 because the loop will increment it to 0
    this.index = -1
    logger.info('[Tour] Looping to beginning')
  }

  private execEnableTourPlayer(state: 'on' | 'off'): void {
    if (state === 'on') {
      showControls(this, () => this.callbacks.onStop())
    } else {
      hideControls()
    }
  }

  private async execQuestion(params: QuestionTaskParams): Promise<void> {
    const questionUrl = this.callbacks.resolveMediaUrl(params.imgQuestionFilename)
    const answerUrl = this.callbacks.resolveMediaUrl(params.imgAnswerFilename)

    // Capture wall-clock so onAnswered can compute response_ms.
    const shownAt = Date.now()
    let answeredEmitted = false
    const onAnswered = (chosenIndex: number): void => {
      // 2D + VR both call this — dedupe so a user who answers in
      // VR while the 2D panel is also visible (or vice versa)
      // produces exactly one telemetry event.
      if (answeredEmitted) return
      answeredEmitted = true
      emit({
        event_type: 'tour_question_answered',
        tour_id: this.meta?.tourId ?? 'unknown',
        question_id: params.id,
        task_index: this.index,
        choice_count: params.numberOfAnswers,
        chosen_index: chosenIndex,
        correct_index: params.correctAnswerIndex,
        was_correct: chosenIndex === params.correctAnswerIndex,
        response_ms: Math.max(0, Date.now() - shownAt),
      })
    }

    return new Promise<void>(resolve => {
      const finish = (): void => {
        if (this.abandonQuestion === finish) this.abandonQuestion = null
        resolve()
      }
      this.abandonQuestion = finish
      showTourQuestion({
        ...params,
        imgQuestionFilename: questionUrl,
        imgAnswerFilename: answerUrl,
        onComplete: finish,
        onAnswered,
      })
    })
  }

  // ── Dataset executors ──────────────────────────────────────────────

  private async execLoadDataset(params: LoadDatasetTaskParams): Promise<void> {
    // Route the load. Three cases:
    //
    // 1. `anchorSlot` is set — this tour was triggered by
    //    `runTourOnLoad` on that panel. Legacy SOS tour JSON uses
    //    `"worldIndex": 1` to mean "the current globe"; in a
    //    multi-globe comparison that convention would clobber slot 0
    //    instead of staying on the panel the user loaded into. So
    //    anchor wins and worldIndex is ignored for runTourOnLoad.
    //
    // 2. Explicit `worldIndex` in a standalone tour — 1-indexed,
    //    translated to a 0-indexed slot. Out-of-range values are
    //    clamped to the last active panel so the load doesn't silently
    //    no-op when a tour specifies worldIndex before the matching
    //    setEnvView expands the layout.
    //
    // 3. No `worldIndex` — default to the current primary panel.
    //    Matches the TourCallbacks contract.
    const panelCount = this.callbacks.getAllRenderers().length || 1
    let slot: number
    if (this.anchorSlot !== null) {
      slot = Math.max(0, Math.min(panelCount - 1, this.anchorSlot))
    } else if (typeof params.worldIndex === 'number') {
      slot = Math.max(0, Math.min(panelCount - 1, Math.round(params.worldIndex) - 1))
      if (Math.round(params.worldIndex) - 1 >= panelCount) {
        logger.warn(`[Tour] loadDataset: worldIndex ${params.worldIndex} exceeds panel count ${panelCount}, clamped to slot ${slot}`)
      }
    } else {
      slot = Math.max(0, Math.min(panelCount - 1, this.callbacks.getPrimarySlot()))
    }

    await this.callbacks.loadDataset(params.id, { slot })

    // Record the local handle → slot mapping so a later
    // unloadDataset task can find this panel again.
    if (params.datasetID) {
      this.datasetHandleMap.set(params.datasetID, slot)
    }

    hideTourLegend() // clear any previous legend

    if (params.showLegend) {
      const isMobile = window.innerWidth <= 768
      if (isMobile) {
        // On mobile, show a floating legend thumbnail (info panel is hidden)
        const legendEl = document.querySelector('.info-legend-thumb') as HTMLImageElement | null
        if (legendEl?.src) {
          showTourLegend(legendEl.src)
        }
      } else {
        // On desktop, expand the info panel so the legend is visible
        const infoPanel = document.getElementById('info-panel')
        const infoHeader = document.getElementById('info-header')
        if (infoPanel && !infoPanel.classList.contains('expanded')) {
          infoPanel.classList.add('expanded')
          infoHeader?.setAttribute('aria-expanded', 'true')
        }
      }
    }
  }

  /**
   * Unload a specific dataset identified by its local tour handle.
   * Handles are recorded by `loadDataset` tasks that supply a
   * `datasetID`. If the handle isn't found we log and skip — the
   * tour author may have typo'd or issued `unloadDataset` before the
   * matching `loadDataset`.
   */
  private async execUnloadDataset(handle: string): Promise<void> {
    const slot = this.datasetHandleMap.get(handle)
    if (slot === undefined) {
      logger.warn('[Tour] unloadDataset: unknown handle', handle)
      return
    }
    await this.callbacks.unloadDatasetAt(slot)
    this.datasetHandleMap.delete(handle)
  }

  private async execUnloadAll(): Promise<void> {
    hideTourLegend()
    this.datasetHandleMap.clear()
    await this.callbacks.unloadAllDatasets()
  }

  /**
   * Switch the multi-viewport layout in response to a legacy
   * `setEnvView` task. Parses the view name, logs a one-time
   * deprecation warning when a legacy flat view is silently
   * remapped to single-globe, and defaults unknown values to
   * single-globe so tours don't error on unexpected strings.
   */
  private async execSetEnvView(raw: string): Promise<void> {
    const layout = parseSetEnvView(raw)
    if (!layout) {
      logger.warn(`[Tour] setEnvView: unknown view name "${raw}", defaulting to single globe`)
      await this.callbacks.setEnvView({ layout: '1' })
      return
    }
    if (/^flat/i.test(raw.trim()) && !this.flatDeprecationLogged) {
      this.flatDeprecationLogged = true
      logger.info(`[Tour] setEnvView: legacy flat view "${raw}" rendered as single globe (flat projection not supported)`)
    }
    await this.callbacks.setEnvView({ layout })
  }

  private execSetTime(params: SetTimeTaskParams): void {
    // Best-effort: the host seeks the loaded dataset when it can (a
    // seekable video within range); otherwise the tour just plays on.
    if (!params?.time || typeof params.time !== 'string') return
    if (!this.callbacks.setTime) {
      // debug, not info — a tour with several setTime stops on a host
      // that intentionally doesn't wire the callback would spam the log.
      logger.debug('[Tour] setTime task skipped — host provides no setTime callback')
      return
    }
    this.callbacks.setTime(params.time)
  }

  private execDatasetAnimation(params: DatasetAnimationTaskParams): void {
    // Apply requested frame rate as a playback speed ratio.
    //
    // The task asks for a rate in *dataset* frames per second, so the
    // divisor is what the dataset already advances at — not the
    // container's frame rate, and not a constant. Those coincide only
    // for a dataset with one source frame per output frame.
    //
    // They stopped coinciding when `playback_fps` arrived. A dataset
    // published at 2 fps is already advancing at 2, whether the file
    // holds each frame across a 30 fps container or is encoded at 2 fps
    // outright; dividing by 30 asked such a tour for 0.167x and got
    // 0.33 fps out of a request for 5 — wrong by the ratio between the
    // two rates, silently, and worst on exactly the slow datasets the
    // field exists to serve.
    if (params.frameRate) {
      const match = params.frameRate.match(/^(\d+(?:\.\d+)?)\s*fps$/i)
      if (match) {
        const requestedFps = parseFloat(match[1])
        const datasetFps = usableDatasetFps(this.callbacks.getPlaybackFps?.())
        const rate = Math.max(0.03, Math.min(4, requestedFps / datasetFps))
        logger.info(
          `[Tour] Setting playback rate: ${requestedFps} fps of a `
          + `${datasetFps} fps dataset → ${rate.toFixed(3)}x`)
        this.callbacks.setPlaybackRate(rate)
      }
    }

    if (params.animation === 'on' && !this.callbacks.isPlaying()) {
      this.callbacks.togglePlayPause()
    } else if (params.animation === 'off' && this.callbacks.isPlaying()) {
      this.callbacks.togglePlayPause()
    }
  }

  // ── Environment executors ──────────────────────────────────────────

  private execDayNight(state: 'on' | 'off'): void {
    if (state === 'on') {
      const sun = getSunPosition(new Date())
      for (const renderer of this.callbacks.getAllRenderers()) {
        renderer.enableSunLighting(sun.lat, sun.lng)
      }
    } else {
      for (const renderer of this.callbacks.getAllRenderers()) {
        renderer.disableSunLighting()
      }
    }
  }

  private async execClouds(state: 'on' | 'off'): Promise<void> {
    if (state !== 'on') {
      for (const renderer of this.callbacks.getAllRenderers()) {
        renderer.removeCloudOverlay()
      }
      return
    }
    const cloudUrl = getCloudTextureUrl()
    for (const renderer of this.callbacks.getAllRenderers()) {
      await renderer.loadCloudOverlay(cloudUrl)
    }
  }

  private execWorldBorder(state: 'on' | 'off'): void {
    const on = state === 'on'
    for (const renderer of this.callbacks.getAllRenderers()) {
      renderer.toggleBoundaries?.(on)
      // Labels (text place names) are a separate concept from
      // borders (boundary lines). The legacy SOS "worldBorder"
      // command controls only the lines, not labels.
    }
    syncToolsMenuState({ borders: on })
    // Mirror to the shared preference so a VR session running
    // alongside this tour picks up the toggle on its next frame.
    // In a VR-only (non-tour) session the flag is written by the
    // Tools-menu button instead.
    setBordersVisible(on)
  }

  private execWorldBorderObj(params: { worldBorders: 'on' | 'off' }): void {
    this.execWorldBorder(params.worldBorders)
  }

  private execRotationRate(rate: number): void {
    const renderer = this.callbacks.getRenderer()
    if (renderer.setRotationRate) {
      renderer.setRotationRate(rate)
      this.rotationRateModified = true
    }
    // No fallback to toggleAutoRotate — it's not idempotent and can't
    // represent specific rates. setRotationRate is always available on
    // MapRenderer, the only GlobeRenderer implementation.
  }

  // ── Media executors ────────────────────────────────────────────────

  private async execPlayAudio(params: PlayAudioTaskParams): Promise<void> {
    this.stopActiveAudio()
    const url = this.callbacks.resolveMediaUrl(params.filename)
    const audio = new Audio(url)
    this.activeAudio = audio

    // Start playback. If autoplay is blocked by browser policy, pause the
    // tour so the user's subsequent play-button click provides a gesture,
    // then retry once. A second failure is reported normally.
    const startPlayback = async (): Promise<void> => {
      try {
        await audio.play()
      } catch (err) {
        if (err instanceof DOMException && err.name === 'NotAllowedError') {
          // An asynchronous playAudio's refusal can land after the tour
          // was stopped or moved on; it must not pause a stopped engine
          // or say the line after "Tour ended".
          if (this.isStopped() || audio !== this.activeAudio) return
          logger.warn('[Tour] Audio autoplay blocked — pausing for user gesture')
          await this.pauseAndWait('tour.announce.audioBlocked')
          if (this.isStopped() || audio !== this.activeAudio) return
          await audio.play()
        } else {
          throw err
        }
      }
    }

    if (params.asynchronous) {
      // Fire and forget — don't wait for completion
      startPlayback().catch(err => logger.warn('[Tour] Audio play failed:', err))
    } else {
      await startPlayback()
      if (this.isStopped() || audio !== this.activeAudio) return
      // Wait for audio to finish
      await new Promise<void>((resolve, reject) => {
        audio.addEventListener('ended', () => resolve(), { once: true })
        audio.addEventListener('error', () => reject(new Error('Audio playback failed')), { once: true })
      })
    }
  }

  private stopActiveAudio(): void {
    if (this.activeAudio) {
      this.activeAudio.pause()
      this.activeAudio.src = ''
      this.activeAudio = null
    }
  }

  private execPlayVideo(params: PlayVideoTaskParams): void {
    const url = this.callbacks.resolveMediaUrl(params.filename)
    showTourVideo({
      ...params,
      filename: url,
    })
  }

  private execShowImage(params: ShowImageTaskParams): void {
    const url = this.callbacks.resolveMediaUrl(params.filename)
    showTourImage({
      ...params,
      filename: url,
    })
  }

  private execShowPopupHtml(params: ShowPopupHtmlTaskParams): void {
    const resolved = params.url
      ? { ...params, url: this.callbacks.resolveMediaUrl(params.url) }
      : params
    showTourPopup(resolved)
  }

  // ── Placemark executors ────────────────────────────────────────────

  private execAddPlacemark(params: AddPlacemarkTaskParams): void {
    const renderer = this.callbacks.getRenderer()
    if (renderer.addMarker) {
      const marker = renderer.addMarker(params.lat, params.lon, params.name)
      if (marker) {
        this.activePlacemarks.set(params.placemarkID, marker)
      }
    }
  }

  private execHidePlacemark(id: string): void {
    const marker = this.activePlacemarks.get(id)
    if (marker && typeof (marker as any).remove === 'function') {
      (marker as any).remove()
      this.activePlacemarks.delete(id)
    }
  }

  private clearPlacemarks(): void {
    for (const [, marker] of this.activePlacemarks) {
      if (typeof (marker as any).remove === 'function') {
        (marker as any).remove()
      }
    }
    this.activePlacemarks.clear()
  }
}

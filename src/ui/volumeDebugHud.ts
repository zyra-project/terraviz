// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * An on-screen readout of a published volume's atlas stream, for a
 * device with no console to hand: `?volumeDebug` in the address (any
 * value). A phone shows no developer tools without a computer beside
 * it, and the first time a volume misbehaved on one (a playing volume
 * frozen under a moving label on an iPhone, 21 December 2026,
 * `docs/VOLUMETRIC_PHASE4_PLAN.md` §As built (4f-3)) the question was
 * which of several engine behaviors was doing it. This puts the
 * stream's own counts beside what each element reports, twice a
 * second, so a screenshot answers it.
 *
 * Developer output, English and not translated, like the multi-monitor
 * output's debug HUD. Unlike that one it is also hidden from assistive
 * technology: it changes twice a second at the end of the page, which
 * in a screen reader's browse mode rebuilds the page and can move the
 * reading position, and it is there to be photographed. It takes no
 * taps, sits under the top controls rather than over the play button
 * and the info panel (and under any dialog), and wraps a long line
 * rather than cutting it, since the failure line is the one a
 * screenshot most needs. Nothing is shown without the parameter.
 *
 * Read with care (`docs/VOLUMETRIC_PHASE4_PLAN.md` §As built (4f-3)):
 * an element's decoded frames a second come from a count WebKit pushes
 * on its own interval, so average several lines; the dropped count is
 * cumulative; and with one frame a timestep (HRRR) `shown` keeping up
 * with `clock` says nothing of whether the picture changed. The
 * `picture` line is for that: at each refresh the atlas's picture is
 * drawn into a 32 by 16 canvas and hashed, the way a page reads it
 * (WebKit's 2D draw of a video and its upload of one to a
 * single-channel texture both take the frame from
 * `nativeImageForCurrentTime`), and the line counts how many looks saw
 * a new one. Read it while the atlas plays: a paused one has no new
 * picture to show. An atlas that plays with its picture never new is
 * stale at the element; one whose picture changes under a volume that
 * does not points at the upload or the pass. The draw converts a whole
 * 4K frame twice a second, which only this readout pays, and which can
 * nudge the very counts it sits beside: a reading with it is not quite
 * a reading without.
 */

import type { VolumeStreamDiagnostics } from '../services/volumeStream'

/** Whether the address asks for the readout. */
export function volumeDebugRequested(search: string = typeof location === 'undefined' ? '' : location.search): boolean {
  return new URLSearchParams(search).has('volumeDebug')
}

/** What the readout watches: a stream, the clock it follows, and the
 *  panel it is on (from 0). */
export interface VolumeDebugSource {
  stream: { diagnostics(): VolumeStreamDiagnostics; readonly element: HTMLVideoElement | null }
  clock: HTMLVideoElement
  slot?: number
}

/** One element, as the readout reads it. */
export interface ElementReading {
  time: number
  rate: number
  paused: boolean
  seeking: boolean
  readyState: number
  /** `getVideoPlaybackQuality()`, where the engine has it. */
  decoded: number | null
  dropped: number | null
}

/** Everything one line of the readout needs, at one moment. */
export interface VolumeDebugSnapshot {
  atS: number
  clock: ElementReading
  atlas: ElementReading | null
  stream: VolumeStreamDiagnostics
  failure: string | null
  /** The panel the stream is on, from 0, if the owner said. */
  slot?: number
  /** The atlas's picture at the last looks, oldest first, if sampled. */
  pictures?: readonly PictureSample[]
}

/** What the page sees of the atlas's picture: a short hash of a small
 *  copy, or why there is none. */
export type PictureSample = { hash: string } | { why: string }

/** The size the picture is drawn at before it is hashed. */
const PICTURE_WIDTH = 32
const PICTURE_HEIGHT = 16

/** How many looks the picture line counts over. */
export const PICTURE_LOOKS = 8

/**
 * Draw `video`'s picture into `canvas` at 32 by 16 and hash it (FNV-1a
 * over each pixel's red byte; the atlas is gray). `no frame` before the
 * element has one, `no 2D canvas` where the engine gives none,
 * `tainted` for a picture the page may not read, and `unreadable` for
 * any other refusal.
 */
export function samplePicture(video: HTMLVideoElement, canvas: HTMLCanvasElement): PictureSample {
  if (video.readyState < 2) return { why: 'no frame' }
  canvas.width = PICTURE_WIDTH
  canvas.height = PICTURE_HEIGHT
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return { why: 'no 2D canvas' }
  try {
    context.drawImage(video, 0, 0, PICTURE_WIDTH, PICTURE_HEIGHT)
    const { data } = context.getImageData(0, 0, PICTURE_WIDTH, PICTURE_HEIGHT)
    let hash = 0x811c9dc5
    for (let i = 0; i < data.length; i += 4) {
      hash ^= data[i]
      hash = Math.imul(hash, 0x01000193)
    }
    return { hash: (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6) }
  } catch (e) {
    return { why: (e as { name?: unknown } | null)?.name === 'SecurityError' ? 'tainted' : 'unreadable' }
  }
}

/** The picture line: the last look's hash (or why there is none) and,
 *  of the looks before it that had a hash, how many saw a new one. */
export function pictureLine(samples: readonly PictureSample[]): string {
  const last = samples.at(-1)
  if (!last) return 'picture –'
  if (!('hash' in last)) return `picture ${last.why}`
  let pairs = 0
  let changed = 0
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]
    const b = samples[i]
    if (!('hash' in a) || !('hash' in b)) continue
    pairs++
    if (a.hash !== b.hash) changed++
  }
  return `picture ${last.hash}, new in ${changed} of ${pairs} looks`
}

/** Read an element without touching it. */
export function readElement(video: HTMLVideoElement): ElementReading {
  const quality = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null
  return {
    time: video.currentTime,
    rate: video.playbackRate,
    paused: video.paused,
    seeking: video.seeking,
    readyState: video.readyState,
    decoded: quality ? quality.totalVideoFrames : null,
    dropped: quality ? quality.droppedVideoFrames : null,
  }
}

function perSecond(now: number, before: number | null | undefined, seconds: number): string {
  if (before === null || before === undefined || seconds <= 0) return '–'
  return ((now - before) / seconds).toFixed(1)
}

function elementLine(name: string, now: ElementReading, before: ElementReading | null, seconds: number): string {
  const state = now.seeking ? 'seek' : now.paused ? 'pause' : 'play'
  const frames = now.decoded === null
    ? 'no quality'
    : `${perSecond(now.decoded, before?.decoded, seconds)} fr/s drop ${now.dropped ?? 0}`
  return `${name} t ${now.time.toFixed(2)} x${now.rate.toFixed(2)} ${state} rs${now.readyState} ${frames}`
}

/**
 * The readout's lines for `now`, with rates measured from `before`
 * (`null` the first time). Pure, so the wording is tested without a
 * page.
 */
export function formatVolumeDebug(now: VolumeDebugSnapshot, before: VolumeDebugSnapshot | null): string[] {
  const seconds = before ? now.atS - before.atS : 0
  const s = now.stream
  const b = before?.stream
  // Once reads at the animation frame begin, the callback is cancelled
  // (on WebKit, never asked for), so its rate reads 0 by construction:
  // the total says whether the engine ever called back.
  const reads = !s.readsAtAnimationFrame
    ? `frame callback (silent ${s.silentS.toFixed(2)} s)`
    : s.pollingReason === 'webkit'
      ? `animation frame (WebKit, load callback ${s.loadCallback ?? '–'})`
      : s.pollingAfterS !== null
        ? `animation frame (after ${s.pollingAfterS.toFixed(2)} s silent)`
        : 'animation frame'
  const failure = now.failure ?? (s.failed ? 'yes' : s.disposed ? 'stopped' : 'none')
  return [
    volumeDebugTitle(now.slot),
    elementLine('clock', now.clock, before?.clock ?? null, seconds),
    now.atlas ? elementLine('atlas', now.atlas, before?.atlas ?? null, seconds) : 'atlas none',
    `callbacks ${s.callbacks} (${perSecond(s.callbacks, b?.callbacks, seconds)}/s) offers ${perSecond(s.offers, b?.offers, seconds)}/s steps ${perSecond(s.completions, b?.completions, seconds)}/s`,
    `reads ${reads}, refresh ${perSecond(s.animationFrames, b?.animationFrames, seconds)}/s`,
    `shown ${s.shownStep ?? '–'} clock ${s.clockStep ?? '–'} stall ${s.stalledS.toFixed(1)}/${s.stallLimitS.toFixed(1)} s`,
    `seeks ${s.seeks} last ${s.lastSeekCostS.toFixed(2)} s, offer ${s.lastResult ?? '–'}`,
    ...(now.pictures ? [pictureLine(now.pictures)] : []),
    `failure ${failure}`,
  ]
}

/** The readout's first line, naming the panel (counted from 1) when
 *  known. */
export function volumeDebugTitle(slot?: number): string {
  return slot === undefined ? '3D volume debug' : `3D volume debug, panel ${slot + 1}`
}

/**
 * A failure's detail as one line: an Error's message, an hls.js error's
 * type and details (an object, which would print as `[object Object]`),
 * or the value itself.
 */
export function describeVolumeFailure(detail: unknown): string {
  if (detail instanceof Error) return detail.message
  if (typeof detail === 'string') return detail
  if (detail && typeof detail === 'object') {
    const { type, details } = detail as { type?: unknown; details?: unknown }
    if (typeof details === 'string') return typeof type === 'string' ? `${type}/${details}` : details
    try {
      return JSON.stringify(detail).slice(0, 200)
    } catch {
      return String(detail)
    }
  }
  return String(detail)
}

/** The readout: one element, refreshed twice a second while watching. */
export class VolumeDebugHud {
  private readonly element: HTMLPreElement
  private source: VolumeDebugSource | null = null
  private failure: string | null = null
  private before: VolumeDebugSnapshot | null = null
  /** The last lines drawn from a stream, kept once it stops. */
  private lines: string[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number
  /** The atlas's picture at the last looks, oldest first. */
  private pictures: PictureSample[] = []
  private readonly sample: (video: HTMLVideoElement) => PictureSample

  constructor(options: {
    parent?: HTMLElement
    now?: () => number
    /** Test seam: how the atlas's picture is read (`samplePicture`). */
    samplePicture?: (video: HTMLVideoElement) => PictureSample
  } = {}) {
    this.now = options.now ?? (() => performance.now())
    let canvas: HTMLCanvasElement | null = null
    this.sample = options.samplePicture ?? ((video) => {
      const sample = samplePicture(video, canvas ??= document.createElement('canvas'))
      // A canvas once tainted stays so, whatever is drawn next.
      if ('why' in sample && sample.why === 'tainted') canvas = null
      return sample
    })
    const pre = document.createElement('pre')
    pre.className = 'volume-debug-hud'
    pre.setAttribute('aria-hidden', 'true')
    Object.assign(pre.style, {
      position: 'fixed',
      // Under the top row and the pointer readout's row beneath it on a
      // phone, clear of the notch, and away from the play button, the
      // info panel and Orbit's trigger at the bottom.
      insetBlockStart: 'calc(8.5rem + env(safe-area-inset-top, 0px))',
      insetInlineStart: 'max(0.5rem, env(safe-area-inset-left, 0px))',
      // Over the panels, under the browse overlay and every dialog.
      zIndex: '450',
      margin: '0',
      padding: '0.35rem 0.5rem',
      maxInlineSize: 'calc(100vw - 1rem)',
      font: '11px/1.35 ui-monospace, Menlo, Consolas, monospace',
      color: '#e8f4ff',
      background: 'rgba(0, 0, 0, 0.72)',
      borderRadius: '4px',
      pointerEvents: 'none',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
    } satisfies Partial<CSSStyleDeclaration>)
    ;(options.parent ?? document.body).appendChild(pre)
    this.element = pre
  }

  /** Watch a new stream; the last one's counts and failure go. */
  watch(source: VolumeDebugSource): void {
    this.source = source
    this.failure = null
    this.before = null
    this.pictures = []
    if (this.timer === null) this.timer = setInterval(() => this.refresh(), 500)
    this.refresh()
  }

  /** The stream is going (before it is disposed): its last reading stays
   *  on screen, marked stopped, and the readout stops reading. Another
   *  stream than the one watched is ignored. */
  unwatch(stream: VolumeDebugSource['stream']): void {
    const source = this.source
    if (!source || source.stream !== stream) return
    this.refresh()
    this.source = null
    this.stopTimer()
    this.lines[0] = `${volumeDebugTitle(source.slot)} (stopped)`
    this.draw()
  }

  /** The owner's word on why the volume is not shown, or what it chose,
   *  for the panel `slot` (from 0) if given. With no stream watched, it
   *  is all the readout says. */
  note(text: string, slot?: number): void {
    const source = this.source
    this.failure = slot !== undefined && source && source.slot !== slot ? `panel ${slot + 1}: ${text}` : text
    if (source) {
      this.refresh()
      return
    }
    this.lines = [volumeDebugTitle(slot), this.failure]
    this.draw()
  }

  /** Read and draw now. */
  refresh(): void {
    const source = this.source
    if (!source) {
      if (this.lines.length === 0) this.lines = ['3D volume debug', 'no volume']
      this.draw()
      return
    }
    const atlas = source.stream.element
    if (atlas) {
      this.pictures.push(this.sample(atlas))
      if (this.pictures.length > PICTURE_LOOKS) this.pictures.shift()
    }
    const snapshot: VolumeDebugSnapshot = {
      atS: this.now() / 1000,
      clock: readElement(source.clock),
      atlas: atlas ? readElement(atlas) : null,
      stream: source.stream.diagnostics(),
      failure: this.failure,
      slot: source.slot,
      ...(atlas ? { pictures: [...this.pictures] } : {}),
    }
    this.lines = formatVolumeDebug(snapshot, this.before)
    this.before = snapshot
    this.draw()
  }

  dispose(): void {
    this.stopTimer()
    this.source = null
    this.element.remove()
  }

  private draw(): void {
    this.element.textContent = this.lines.join('\n') // i18n-exempt: developer diagnostic behind ?volumeDebug
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }
}

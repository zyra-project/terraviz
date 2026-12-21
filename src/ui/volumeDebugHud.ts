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
 * Developer output, like the multi-monitor output's debug HUD: English,
 * not translated, hidden from assistive technology, and never in the
 * way of a tap. Nothing is shown without the parameter.
 */

import type { VolumeStreamDiagnostics } from '../services/volumeStream'

/** Whether the address asks for the readout. */
export function volumeDebugRequested(search: string = typeof location === 'undefined' ? '' : location.search): boolean {
  return new URLSearchParams(search).has('volumeDebug')
}

/** What the readout watches: a stream and the clock it follows. */
export interface VolumeDebugSource {
  stream: { diagnostics(): VolumeStreamDiagnostics; readonly element: HTMLVideoElement | null }
  clock: HTMLVideoElement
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
  const reads = s.readsAtAnimationFrame
    ? `animation frame (after ${(s.pollingAfterS ?? 0).toFixed(2)} s silent)`
    : `frame callback (silent ${s.silentS.toFixed(2)} s)`
  return [
    '3D volume debug',
    elementLine('clock', now.clock, before?.clock ?? null, seconds),
    now.atlas ? elementLine('atlas', now.atlas, before?.atlas ?? null, seconds) : 'atlas none',
    `callbacks ${perSecond(s.callbacks, b?.callbacks, seconds)}/s offers ${perSecond(s.offers, b?.offers, seconds)}/s steps ${perSecond(s.completions, b?.completions, seconds)}/s`,
    `reads ${reads}`,
    `shown ${s.shownStep ?? '–'} clock ${s.clockStep ?? '–'} stall ${s.stalledS.toFixed(1)}/${s.stallLimitS.toFixed(1)} s`,
    `seeks ${s.seeks} last ${s.lastSeekCostS.toFixed(2)} s, offer ${s.lastResult ?? '–'}`,
    `failure ${now.failure ?? (s.failed ? 'yes' : 'none')}`,
  ]
}

/** The readout: one element, refreshed twice a second while watching. */
export class VolumeDebugHud {
  private readonly element: HTMLPreElement
  private source: VolumeDebugSource | null = null
  private failure: string | null = null
  private before: VolumeDebugSnapshot | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number

  constructor(options: { parent?: HTMLElement; now?: () => number } = {}) {
    this.now = options.now ?? (() => performance.now())
    const pre = document.createElement('pre')
    pre.className = 'volume-debug-hud'
    pre.setAttribute('aria-hidden', 'true')
    Object.assign(pre.style, {
      position: 'fixed',
      insetBlockEnd: '0.5rem',
      insetInlineStart: '0.5rem',
      zIndex: '10000',
      margin: '0',
      padding: '0.35rem 0.5rem',
      maxInlineSize: 'calc(100vw - 1rem)',
      overflow: 'hidden',
      font: '10px/1.35 ui-monospace, Menlo, Consolas, monospace',
      color: '#e8f4ff',
      background: 'rgba(0, 0, 0, 0.72)',
      borderRadius: '4px',
      pointerEvents: 'none',
      whiteSpace: 'pre',
    } satisfies Partial<CSSStyleDeclaration>)
    ;(options.parent ?? document.body).appendChild(pre)
    this.element = pre
  }

  /** Watch a new stream; the last one's counts and failure go. */
  watch(source: VolumeDebugSource): void {
    this.source = source
    this.failure = null
    this.before = null
    if (this.timer === null) this.timer = setInterval(() => this.refresh(), 500)
    this.refresh()
  }

  /** The owner's word on why the volume is not shown, or what it chose. */
  note(failure: string): void {
    this.failure = failure
    this.refresh()
  }

  /** Read and draw now. */
  refresh(): void {
    const source = this.source
    if (!source) {
      this.element.textContent = this.failure ? `3D volume debug\n${this.failure}` : '3D volume debug\nno volume' // i18n-exempt: developer diagnostic behind ?volumeDebug
      return
    }
    const atlas = source.stream.element
    const snapshot: VolumeDebugSnapshot = {
      atS: this.now() / 1000,
      clock: readElement(source.clock),
      atlas: atlas ? readElement(atlas) : null,
      stream: source.stream.diagnostics(),
      failure: this.failure,
    }
    this.element.textContent = formatVolumeDebug(snapshot, this.before).join('\n') // i18n-exempt: developer diagnostic behind ?volumeDebug
    this.before = snapshot
  }

  dispose(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    this.source = null
    this.element.remove()
  }
}

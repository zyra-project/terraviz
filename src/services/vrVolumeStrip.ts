// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The 3D volume's strip on the VR HUD (`docs/VOLUMETRIC_DATA_PLAN.md`
 * Part 5): its disclosure and its controls, on a bar just above the HUD
 * whenever the primary globe shows a volume.
 *
 * **Disclosure first** (Phase 3a). Exaggeration is to a 3D view what
 * colour limits are to a 2D one, so the headset says it as the flat
 * screen does, at every factor, 1× included: "Heights ×50 · 0–12 km",
 * the chip's own words with no terrain, since the VR globe draws none.
 * The opacity sits beside it, "Opacity ×1" included, since it carries
 * buttons too.
 *
 * **Stepped controls** (Phase 3b), a − and a + either side of each: the
 * flat globe's sliders have no equivalent a controller ray can hold
 * steady on, so each press moves to the next of a few round factors
 * (`VOLUME_HEIGHT_STOPS`, `VOLUME_OPACITY_STOPS`), 1-2-5 steps that the
 * disclosure then prints exactly. A factor set between stops on the
 * flat screen steps to the next stop either way. A button at the end of
 * its range has no box and a hollow glyph, a shape apart from a live
 * one's as well as a colour, and takes no press; the strip is solid to
 * the controller (`vrInteraction`), so a press on it never reaches the
 * globe behind. With the controller's ray on the strip, a thumbstick
 * push steps the half it is on (`vrInteraction`), as it scrolls the
 * browse panel it points at; over the globe it still zooms, which the
 * plan's "thumbstick when the pointer is over the volume" would have
 * taken from it.
 *
 * **Sizes** (`docs/VOLUMETRIC_DATA_PLAN.md`, As built (3b)): the strip
 * is 7.5 cm tall, and each button's collider is its full height and
 * reaches past the drawn 4.2 cm box into the words and the gap between
 * the halves, 7.5 cm wide: 2.5 degrees from a standing eye 1.7 m away,
 * Meta's minimum for a ray, with 1.2 cm between the halves. The button
 * under each ray is lit, since a collider wider than its box needs to
 * show what a press will hit.
 *
 * A bar of its own rather than a line in the HUD's title column, for
 * the reason the data notice gives (`vrDataNotice.ts`): with a video
 * loaded that column is a third of the HUD wide, and the value readout
 * takes its second line whenever the controller aims at the globe. The
 * words are 34 px on a 1024 px canvas 0.6 m wide, about 0.7 degrees at
 * the HUD's distance, and shrink to 30 px, then wrap where the language
 * allows (the notice's `wrapNoticeText`) rather than lose any of the
 * disclosure to an ellipsis. In a right-to-left layout the two halves
 * swap, heights first from the right; each − stays left of its +, as
 * on a number line.
 *
 * **The reading** (Phase 3d) has a bar of its own above the controls,
 * the whole HUD wide: what a controller's ray reads in the smoke
 * (`vrVolumeReadout.ts`), the value over its level's height, the words
 * for a value that could not be read, or, while no ray reads anything,
 * a dimmed hint to point at the smoke. It is always there while the
 * strip is, so nothing above it moves as a ray crosses the smoke's edge
 * and the HUD's title keeps its place. Its text is 48 px at the least,
 * above Meta's 14 sp minimum (0.875 degrees, about 44 px from a standing
 * eye 1.7 m away) and near its 18 sp comfortable size, at weight 600;
 * the value is 56 px when it fits, which a reading does across the
 * bar's 1000 px. The words for a value not read, and the hint, wrap to
 * a second line before they shrink further; a line that would not fit
 * even then is narrowed by the canvas rather than cut. The bar takes a
 * ray as the strip does, so a press on it does nothing rather than grab
 * a globe hidden behind it, the thumbstick there does nothing either,
 * and its own ray reads nothing. A ray on the bar keeps the reading up
 * (`holdVolumeReadout`), since a viewer may point at what they read.
 */

import type * as THREE from 'three'
import { twoFigures, type VolumeView, VOLUME_EXAGGERATION_RANGE } from './volumeView'
import { wrapNoticeText } from './vrDataNotice'

/** The heights factors a press steps through: 1-2-5, true scale to the
 *  flat globe's 200× (`VOLUME_EXAGGERATION_RANGE`). */
export const VOLUME_HEIGHT_STOPS: readonly number[] = Object.freeze([1, 2, 5, 10, 20, 50, 100, 200])
/** The opacity gains a press steps through: the flat globe's tenth to
 *  ten times (`VOLUME_OPACITY_RANGE` in `volumeControlsUI.ts`). */
export const VOLUME_OPACITY_STOPS: readonly number[] = Object.freeze([0.1, 0.2, 0.5, 1, 2, 5, 10])

/** A button on the strip. */
export type VrVolumeControl = 'heights-down' | 'heights-up' | 'opacity-down' | 'opacity-up'
/** A half of the strip, for the thumbstick. */
export type VrVolumeControlGroup = 'heights' | 'opacity'

const CONTROLS: readonly string[] = ['heights-down', 'heights-up', 'opacity-down', 'opacity-up'] satisfies readonly VrVolumeControl[]
/** Whether `name` is one of the strip's buttons. */
export const isVolumeControl = (name: string): name is VrVolumeControl => CONTROLS.includes(name)

/**
 * The stop after `value` in `direction` (+1 up, −1 down), or `null` at
 * the end. A value between stops goes to the nearer one that way, so a
 * factor set on the flat screen is never stepped past a stop.
 */
export function nextStop(stops: readonly number[], value: number, direction: 1 | -1): number | null {
  const eps = 1e-9 * Math.max(1, Math.abs(value))
  if (direction > 0) {
    for (const s of stops) if (s > value + eps) return s
    return null
  }
  for (let i = stops.length - 1; i >= 0; i--) if (stops[i] < value - eps) return stops[i]
  return null
}

/** A view's opacity gain on the extinction its volume opened with, as
 *  the flat controls read it. */
const gainOf = (view: VolumeView, baseDensityPerKm: number) =>
  baseDensityPerKm > 0 ? twoFigures(view.densityPerKm / baseDensityPerKm) : 1

/** The view a press on `control` makes of `view`, or `null` where the
 *  button is at the end of its range. Opacity is a gain on
 *  `baseDensityPerKm`, as on the flat globe. */
export function steppedVolumeView(view: VolumeView, baseDensityPerKm: number, control: VrVolumeControl): VolumeView | null {
  const direction = control.endsWith('-up') ? 1 : -1
  if (control.startsWith('heights')) {
    const next = nextStop(VOLUME_HEIGHT_STOPS, view.exaggeration, direction)
    if (next === null) return null
    const { min, max } = VOLUME_EXAGGERATION_RANGE
    return { ...view, exaggeration: Math.min(max, Math.max(min, next)) }
  }
  if (!(baseDensityPerKm > 0)) return null
  const next = nextStop(VOLUME_OPACITY_STOPS, gainOf(view, baseDensityPerKm), direction)
  if (next === null) return null
  return { ...view, densityPerKm: Number((baseDensityPerKm * next).toPrecision(12)) }
}

/** What the strip shows. */
export interface VrVolumeStripState {
  /** The disclosure: "Heights ×50 · 0–12 km". */
  heights: string
  /** "Opacity ×1". */
  opacity: string
  /** Which buttons move anything: false at the end of a range. */
  enabled: Readonly<Record<VrVolumeControl, boolean>>
}

/** The strip's state for a view, with the words the host translated. */
export function volumeStripState(view: VolumeView, baseDensityPerKm: number, words: { heights: string; opacity: string }): VrVolumeStripState {
  const can = (c: VrVolumeControl) => steppedVolumeView(view, baseDensityPerKm, c) !== null
  return {
    heights: words.heights,
    opacity: words.opacity,
    enabled: { 'heights-down': can('heights-down'), 'heights-up': can('heights-up'), 'opacity-down': can('opacity-down'), 'opacity-up': can('opacity-up') },
  }
}

/**
 * What the reading bar shows (Phase 3d): a cell's value over its level's
 * height; the flat globe's words for a value that may show but could
 * not be read (`formatVolumeUnread`); or, while no ray reads anything,
 * the hint to point at the smoke.
 */
export type VrVolumeReadout = { value: string; level: string } | { unavailable: string } | { hint: string }

/** Whether two readings draw the same. */
export function sameVolumeReadout(a: VrVolumeReadout | null | undefined, b: VrVolumeReadout | null | undefined): boolean {
  if (!a || !b) return !a === !b
  if ('value' in a) return 'value' in b && a.value === b.value && a.level === b.level
  if ('unavailable' in a) return 'unavailable' in b && a.unavailable === b.unavailable
  return 'hint' in b && a.hint === b.hint
}

/** The canvas: the HUD's width in pixels, one row of buttons high. */
const CANVAS_W = 1024
/** 7.5 cm, 2.5 degrees from a standing eye 1.7 m from the HUD (2.9
 *  seated, at 1.46 m): the strip's whole height takes a press, so this
 *  is each button's height to the ray, which Meta's guidance puts at
 *  2.5 to 3 degrees at least. */
const CANVAS_H = 128
/** Pixels a metre, as the HUD and the notice bar are drawn. */
const PX_PER_M = CANVAS_W / 0.6
/** Between the HUD's top edge and the strip. */
const GAP_M = 0.008
/** A button as drawn, 4.2 cm square. Its collider is wider (`hits`). */
const BUTTON = 72
const PAD = 12
const GROUP_GAP = 40
/** How far a button's collider reaches past its drawn edge: into the
 *  gap between the halves, leaving 20 px (1.2 cm, Meta's 12 mm) between
 *  them, and into its own words, which are never narrower than two such
 *  reaches. 128 px wide with the button's own 72, 7.5 cm, as tall. */
const HIT_OUTER = (GROUP_GAP - 20) / 2
const HIT_INTO_WORDS = 34
const FONT_MAX = 34
/** The words never shrink below this on one line (the notice bar's
 *  floor is 32 px at a closer distance); past it they wrap instead of
 *  being cut, and shrink further only if the lines would not fit. */
const FONT_MIN = 30
const FONT_WRAPPED_MIN = 22
const LINE = 1.15
const font = (px: number) => `500 ${px}px system-ui, -apple-system, sans-serif`

/** A rectangle on the canvas, in pixels from its top left. */
interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** Where the strip's parts are drawn: each button and its collider,
 *  each half's extent (words and its two buttons), and each half's
 *  words, one line or wrapped. */
export interface VolumeStripLayout {
  font: number
  buttons: Record<VrVolumeControl, Rect>
  /** What takes a press for each button: the strip's full height, and
   *  wider than drawn (`HIT_OUTER`, `HIT_INTO_WORDS`). */
  hits: Record<VrVolumeControl, Rect>
  groups: Record<VrVolumeControlGroup, Rect>
  text: Record<VrVolumeControlGroup, { x: number; width: number; lines: string[] }>
}

/** Lay the strip out with `measure` (the canvas's, at a font size): the
 *  two halves centred, the words shrunk to `FONT_MIN` and then wrapped,
 *  each half given room in proportion to its words, so nothing of the
 *  disclosure is ever cut. Right to left the halves swap. */
export function layoutVolumeStrip(
  measure: (text: string, px: number) => number,
  state: Pick<VrVolumeStripState, 'heights' | 'opacity'>,
  rtl = false,
): VolumeStripLayout {
  const fixed = 4 * BUTTON + 4 * PAD + GROUP_GAP
  const room = CANVAS_W - 2 * PAD - fixed
  const words: Record<VrVolumeControlGroup, string> = { heights: state.heights, opacity: state.opacity }
  let px = FONT_MAX
  const oneLine = () => measure(words.heights, px) + measure(words.opacity, px)
  while (oneLine() > room && px > FONT_MIN) px -= 2
  const lines = {} as Record<VrVolumeControlGroup, string[]>
  const widths = {} as Record<VrVolumeControlGroup, number>
  if (oneLine() <= room) {
    for (const g of ['heights', 'opacity'] as const) {
      lines[g] = [words[g]]
      widths[g] = measure(words[g], px)
    }
  } else {
    // Wrapped, each half in a share of the room as wide as its words
    // are long. The canvas's own measure, through the notice's wrap,
    // which breaks where the language allows; smaller only while the
    // lines would run off the strip.
    const shim = { measureText: (text: string) => ({ width: measure(text, px) }) } as unknown as CanvasRenderingContext2D
    for (;;) {
      const total = oneLine()
      for (const g of ['heights', 'opacity'] as const) {
        const share = Math.floor((room * measure(words[g], px)) / total)
        lines[g] = wrapNoticeText(shim, words[g], share)
        widths[g] = Math.min(share, Math.max(0, ...lines[g].map(l => measure(l, px))))
      }
      const tallest = Math.max(lines.heights.length, lines.opacity.length)
      if (tallest * px * LINE <= CANVAS_H - 2 * PAD || px <= FONT_WRAPPED_MIN) break
      px -= 2
    }
  }
  // Never narrower than both buttons' reach into them, so − and + keep
  // their full colliders beside short words.
  for (const g of ['heights', 'opacity'] as const) widths[g] = Math.max(widths[g], 2 * HIT_INTO_WORDS)
  const groupW = (textW: number) => BUTTON + PAD + textW + PAD + BUTTON
  const span = groupW(widths.heights) + GROUP_GAP + groupW(widths.opacity)
  let x = Math.max(PAD, (CANVAS_W - span) / 2)
  const y = (CANVAS_H - BUTTON) / 2
  const order: VrVolumeControlGroup[] = rtl ? ['opacity', 'heights'] : ['heights', 'opacity']
  const buttons = {} as Record<VrVolumeControl, Rect>
  const hits = {} as Record<VrVolumeControl, Rect>
  const groups = {} as Record<VrVolumeControlGroup, Rect>
  const text = {} as VolumeStripLayout['text']
  order.forEach((g, i) => {
    const tw = widths[g]
    const w = groupW(tw)
    groups[g] = { x, y: 0, w, h: CANVAS_H }
    buttons[`${g}-down`] = { x, y, w: BUTTON, h: BUTTON }
    buttons[`${g}-up`] = { x: x + w - BUTTON, y, w: BUTTON, h: BUTTON }
    text[g] = { x: x + BUTTON + PAD, width: tw, lines: lines[g] }
    // Into the words no further than their middle, so − and + never
    // meet; at the strip's own ends, out to its edge.
    const inner = PAD + HIT_INTO_WORDS
    const left = i === 0 ? 0 : x - HIT_OUTER
    const right = i === order.length - 1 ? CANVAS_W : x + w + HIT_OUTER
    hits[`${g}-down`] = { x: left, y: 0, w: x + BUTTON + inner - left, h: CANVAS_H }
    hits[`${g}-up`] = { x: x + w - BUTTON - inner, y: 0, w: right - (x + w - BUTTON - inner), h: CANVAS_H }
    x += w + GROUP_GAP
  })
  return { font: px, buttons, hits, groups, text }
}

const ACCENT = 'rgba(77, 166, 255, 0.95)' // --color-accent
const DIMMED = 'rgba(232, 234, 240, 0.45)' // --color-text, faded

/** Draw the strip as `layout` places it, the buttons in `hover` lit. */
function drawVolumeStrip(
  ctx: CanvasRenderingContext2D,
  state: VrVolumeStripState,
  layout: VolumeStripLayout,
  rtl: boolean,
  hover: readonly VrVolumeControl[],
): void {
  const w = CANVAS_W
  const h = CANVAS_H
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = 'rgba(13, 13, 18, 0.85)'
  ctx.fillRect(0, 0, w, h)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)'
  ctx.lineWidth = 2
  ctx.strokeRect(1, 1, w - 2, h - 2)
  for (const [control, r] of Object.entries(layout.buttons) as Array<[VrVolumeControl, Rect]>) {
    const on = state.enabled[control]
    const cx = r.x + r.w / 2
    const cy = r.y + r.h / 2
    // The glyph as bars, crisper than a font's at this size.
    const bars: Rect[] = [{ x: cx - 18, y: cy - 4, w: 36, h: 8 }]
    if (control.endsWith('-up')) bars.push({ x: cx - 4, y: cy - 18, w: 8, h: 36 })
    if (on) {
      // A live button: a filled box and a solid glyph, the box brighter
      // and ringed under the ray, so a press's target shows before it.
      const lit = hover.includes(control)
      ctx.fillStyle = lit ? 'rgba(77, 166, 255, 0.4)' : 'rgba(77, 166, 255, 0.18)'
      ctx.fillRect(r.x, r.y, r.w, r.h)
      if (lit) {
        ctx.strokeStyle = ACCENT
        ctx.lineWidth = 4
        ctx.strokeRect(r.x + 2, r.y + 2, r.w - 4, r.h - 4)
      }
      ctx.fillStyle = lit ? '#ffffff' : ACCENT
      for (const b of bars) ctx.fillRect(b.x, b.y, b.w, b.h)
    } else {
      // At the end of its range: no box and a hollow glyph, a shape
      // apart from a live button's as well as a colour.
      // 4 px, so the outline survives the canvas's scaling to the
      // headset's pixels rather than read as a faint bar.
      ctx.strokeStyle = DIMMED
      ctx.lineWidth = 4
      if (bars.length === 1) {
        const b = bars[0]
        ctx.strokeRect(b.x + 2, b.y + 2, b.w - 4, b.h - 4)
      } else {
        // The plus as one outline, not two crossed rectangles.
        const s = 18
        const t = 4
        ctx.beginPath()
        ctx.moveTo(cx - t, cy - s)
        ctx.lineTo(cx + t, cy - s)
        ctx.lineTo(cx + t, cy - t)
        ctx.lineTo(cx + s, cy - t)
        ctx.lineTo(cx + s, cy + t)
        ctx.lineTo(cx + t, cy + t)
        ctx.lineTo(cx + t, cy + s)
        ctx.lineTo(cx - t, cy + s)
        ctx.lineTo(cx - t, cy + t)
        ctx.lineTo(cx - s, cy + t)
        ctx.lineTo(cx - s, cy - t)
        ctx.lineTo(cx - t, cy - t)
        ctx.closePath()
        ctx.stroke()
      }
    }
  }
  ctx.fillStyle = '#e8eaf0' // --color-text
  ctx.font = font(layout.font)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ;(ctx as CanvasRenderingContext2D & { direction?: string }).direction = rtl ? 'rtl' : 'ltr'
  const lineH = layout.font * LINE
  for (const g of ['heights', 'opacity'] as const) {
    const t = layout.text[g]
    const top = h / 2 - ((t.lines.length - 1) * lineH) / 2
    t.lines.forEach((line, i) => ctx.fillText(line, t.x + t.width / 2, top + i * lineH))
  }
}

/** The reading bar's canvas: the HUD's width, two lines of text high.
 *  9.4 cm. */
const READ_H = 160
/** Its lines' sizes, largest first. The smallest, 48 px, is above
 *  Meta's 14 sp minimum at the HUD's distance (about 44 px) and near its
 *  18 sp comfortable size, since the level says where the value is and
 *  is not a footnote; the value, a number in a fixed pitch, larger. */
const READ_VALUE_SIZES: readonly number[] = [56, 52, 48]
const READ_LEVEL_SIZES: readonly number[] = [52, 48]
/** The words for a value not read, and the hint: one line, or two at
 *  the smallest size. */
const READ_PROSE_SIZES: readonly number[] = [52, 48]
const READ_PAD = 14
/** Heavier than the strip's words: the canvas is drawn at about twice
 *  the pixels the headset gives it, and thin strokes fade first. */
const READ_WEIGHT = 600
const READ_LINE = 1.15
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace'
const PROSE = 'system-ui, -apple-system, sans-serif'
/** The hint: the text colour, dimmed, 6:1 or better on the bar over
 *  dark space or bright passthrough. */
const HINT = 'rgba(232, 234, 240, 0.7)'

/**
 * The largest of `sizes` (pixels, largest first) at which `measure`
 * finds `text` no wider than `maxWidth`, or the smallest, with `fits`
 * false, where none is: the caller then wraps or narrows the line
 * rather than cut it, since the end of a reading is its units or its
 * height.
 */
export function fitReadingLine(
  measure: (text: string, px: number) => number,
  text: string,
  maxWidth: number,
  sizes: readonly number[],
): { px: number; fits: boolean } {
  for (const px of sizes) {
    if (measure(text, px) <= maxWidth) return { px, fits: true }
  }
  return { px: sizes[sizes.length - 1], fits: false }
}

/**
 * `text` in at most two lines, broken where the language allows
 * (`wrapNoticeText`): as many as fit `maxWidth` by `measure`, or, past
 * two, two as even as the breaks allow, which the caller narrows to the
 * width. Nothing is dropped.
 */
export function readingLines(measure: (text: string) => number, text: string, maxWidth: number): string[] {
  const shim = { measureText: (t: string) => ({ width: measure(t) }) } as unknown as CanvasRenderingContext2D
  const lines = wrapNoticeText(shim, text, maxWidth)
  if (lines.length <= 2) return lines
  // The narrowest width that wraps it in two, by halving.
  let lo = maxWidth
  let hi = measure(text)
  for (let i = 0; i < 16 && hi - lo > 1; i++) {
    const mid = (lo + hi) / 2
    if (wrapNoticeText(shim, text, mid).length <= 2) hi = mid
    else lo = mid
  }
  return wrapNoticeText(shim, text, hi)
}

/** Draw the reading bar: its lines centred, each at the first size
 *  that fits. */
function drawVolumeReading(ctx: CanvasRenderingContext2D, reading: VrVolumeReadout | null, rtl: boolean): void {
  const w = CANVAS_W
  const h = READ_H
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = 'rgba(13, 13, 18, 0.85)'
  ctx.fillRect(0, 0, w, h)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)'
  ctx.lineWidth = 2
  ctx.strokeRect(1, 1, w - 2, h - 2)
  if (!reading) return
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ;(ctx as CanvasRenderingContext2D & { direction?: string }).direction = rtl ? 'rtl' : 'ltr'
  const room = w - 2 * READ_PAD
  const measureAt = (face: string) => (t: string, px: number) => {
    ctx.font = `${READ_WEIGHT} ${px}px ${face}`
    return ctx.measureText(t).width
  }
  /** One line at `y`, narrowed rather than cut where even the smallest
   *  size is too wide. */
  const draw = (text: string, px: number, face: string, y: number) => {
    ctx.font = `${READ_WEIGHT} ${px}px ${face}`
    if (ctx.measureText(text).width <= room) ctx.fillText(text, w / 2, y)
    else ctx.fillText(text, w / 2, y, room)
  }
  if ('value' in reading) {
    // The number in the readout's colour, as the surface's is; its
    // level in the text's, beneath: the value says what, the level where.
    ctx.fillStyle = ACCENT
    draw(reading.value, fitReadingLine(measureAt(MONO), reading.value, room, READ_VALUE_SIZES).px, MONO, READ_PAD + 32)
    ctx.fillStyle = '#e8eaf0' // --color-text
    draw(reading.level, fitReadingLine(measureAt(PROSE), reading.level, room, READ_LEVEL_SIZES).px, PROSE, h - READ_PAD - 30)
    return
  }
  // Prose: the words for a value not read in the readout's colour, as
  // they stand where a value would; the hint dimmed. One line, or two
  // at the smallest size.
  const text = 'unavailable' in reading ? reading.unavailable : reading.hint
  ctx.fillStyle = 'unavailable' in reading ? ACCENT : HINT
  const measure = measureAt(PROSE)
  const fit = fitReadingLine(measure, text, room, READ_PROSE_SIZES)
  const lines = fit.fits ? [text] : readingLines(t => measure(t, fit.px), text, room)
  const lineH = fit.px * READ_LINE
  const top = h / 2 - ((lines.length - 1) * lineH) / 2
  lines.forEach((line, i) => draw(line, fit.px, PROSE, top + i * lineH))
}

export interface VrVolumeStripHandle {
  readonly mesh: THREE.Mesh
  /** What to show, or `null` to hide the strip. Redraws only on a
   *  change. */
  setState(state: VrVolumeStripState | null): void
  /** Light the buttons under these points (UV), the rays': each
   *  controller's, so a press's target shows before it whichever hand
   *  makes it. Redraws only on a change. */
  setHover(uvs: ReadonlyArray<{ x: number; y: number }>): void
  /** The reading bar above the controls (Phase 3d), a child of `mesh`:
   *  a ray stops on it, and it takes no press. */
  readonly readingMesh: THREE.Mesh
  /** What the reading bar shows, `null` for nothing. Redraws only on a
   *  change. */
  setReading(reading: VrVolumeReadout | null): void
  /** How far above the HUD's top edge the strip reaches, with its gaps
   *  and the reading bar: 0 while hidden. */
  heightAboveHud(): number
  /** The button under a point of the strip (its mesh's UV), or `null`
   *  off the buttons and on a dimmed one. Its collider is the strip's
   *  full height and wider than drawn, so a ray need not be exact. */
  hitTest(uv: { x: number; y: number }): VrVolumeControl | null
  /** The half of the strip nearer a point, anywhere on it, for the
   *  thumbstick. */
  groupAt(uv: { x: number; y: number }): VrVolumeControlGroup | null
  dispose(): void
}

/** Build the strip for a HUD `hudHeight` metres tall; add `mesh` to the
 *  HUD's mesh. Starts hidden. */
export function createVrVolumeStrip(THREE_: typeof THREE, hudHeight: number): VrVolumeStripHandle {
  const canvas = document.createElement('canvas')
  canvas.width = CANVAS_W
  canvas.height = CANVAS_H
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('[VR volume strip] 2D canvas context unavailable')
  const texture = new THREE_.CanvasTexture(canvas)
  texture.colorSpace = THREE_.SRGBColorSpace
  texture.generateMipmaps = true
  texture.minFilter = THREE_.LinearMipmapLinearFilter
  texture.magFilter = THREE_.LinearFilter
  texture.anisotropy = 4
  // Over the globe and the volume, as the HUD is.
  const material = new THREE_.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false })
  const heightM = CANVAS_H / PX_PER_M
  const geometry = new THREE_.PlaneGeometry(CANVAS_W / PX_PER_M, heightM)
  const mesh = new THREE_.Mesh(geometry, material)
  mesh.name = 'vr-volume-strip'
  mesh.renderOrder = 10
  mesh.visible = false
  mesh.position.set(0, hudHeight / 2 + GAP_M + heightM / 2, 0)
  // The reading bar, over the controls with the same gap. A child, so
  // it shows and hides with them.
  const readCanvas = document.createElement('canvas')
  readCanvas.width = CANVAS_W
  readCanvas.height = READ_H
  const readCtx = readCanvas.getContext('2d')
  if (!readCtx) throw new Error('[VR volume strip] 2D canvas context unavailable')
  const readTexture = new THREE_.CanvasTexture(readCanvas)
  readTexture.colorSpace = THREE_.SRGBColorSpace
  readTexture.generateMipmaps = true
  readTexture.minFilter = THREE_.LinearMipmapLinearFilter
  readTexture.magFilter = THREE_.LinearFilter
  readTexture.anisotropy = 4
  const readMaterial = new THREE_.MeshBasicMaterial({ map: readTexture, transparent: true, depthTest: false, depthWrite: false })
  const readHeightM = READ_H / PX_PER_M
  const readGeometry = new THREE_.PlaneGeometry(CANVAS_W / PX_PER_M, readHeightM)
  const readingMesh = new THREE_.Mesh(readGeometry, readMaterial)
  readingMesh.name = 'vr-volume-reading'
  readingMesh.renderOrder = 10
  readingMesh.position.set(0, heightM / 2 + GAP_M + readHeightM / 2, 0)
  mesh.add(readingMesh)
  let reading: VrVolumeReadout | null = null
  let readDrawn: string | null = null
  const redrawReading = () => {
    const key = JSON.stringify([reading, rtl])
    if (key === readDrawn) return
    drawVolumeReading(readCtx, reading, rtl)
    readTexture.needsUpdate = true
    readDrawn = key
  }
  let state: VrVolumeStripState | null = null
  let hover: VrVolumeControl[] = []
  let drawn: string | null = null
  let layout: VolumeStripLayout | null = null
  let rtl = false

  const measure = (text: string, px: number) => {
    ctx.font = font(px)
    return ctx.measureText(text).width
  }
  /** The point under `uv`, in canvas pixels; the canvas's top is v = 1. */
  const pointAt = (uv: { x: number; y: number }) => ({ x: uv.x * CANVAS_W, y: (1 - uv.y) * CANVAS_H })
  const within = (p: { x: number; y: number }, r: Rect) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h
  const controlAt = (uv: { x: number; y: number }): VrVolumeControl | null => {
    if (!state || !layout || !mesh.visible) return null
    const p = pointAt(uv)
    for (const [control, r] of Object.entries(layout.hits) as Array<[VrVolumeControl, Rect]>) {
      if (within(p, r)) return state.enabled[control] ? control : null
    }
    return null
  }
  /** Draw if anything drawn has changed. */
  const redraw = () => {
    if (!state) return
    const key = [state.heights, state.opacity, rtl, hover, ...Object.values(state.enabled)].join('\u0002')
    if (key === drawn) return
    drawVolumeStrip(ctx, state, layout!, rtl, hover)
    texture.needsUpdate = true
    drawn = key
  }

  return {
    mesh,
    setState(next) {
      const was = state
      state = next
      mesh.visible = next !== null
      if (!next) {
        hover = []
        return
      }
      const nowRtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl'
      if (!layout || !was || was.heights !== next.heights || was.opacity !== next.opacity || nowRtl !== rtl) {
        rtl = nowRtl
        layout = layoutVolumeStrip(measure, next, rtl)
        redrawReading()
      }
      // A button that just dimmed is no longer a target.
      hover = hover.filter(c => next.enabled[c])
      redraw()
    },
    setHover(uvs) {
      const next: VrVolumeControl[] = []
      for (const uv of uvs) {
        const c = controlAt(uv)
        if (c && !next.includes(c)) next.push(c)
      }
      next.sort()
      if (next.length === hover.length && next.every((c, i) => c === hover[i])) return
      hover = next
      redraw()
    },
    readingMesh,
    setReading(next) {
      if (sameVolumeReadout(next, reading)) return
      reading = next
      redrawReading()
    },
    heightAboveHud: () => (mesh.visible ? GAP_M + heightM + GAP_M + readHeightM : 0),
    hitTest: controlAt,
    groupAt(uv) {
      if (!layout || !mesh.visible) return null
      const p = pointAt(uv)
      // The half nearer the point: anywhere on the strip is one or the
      // other, so its empty ends never hand the stick to the globe.
      const [a, b] = rtl ? (['opacity', 'heights'] as const) : (['heights', 'opacity'] as const)
      const split = (layout.groups[a].x + layout.groups[a].w + layout.groups[b].x) / 2
      return p.x < split ? a : b
    },
    dispose() {
      texture.dispose()
      material.dispose()
      geometry.dispose()
      readTexture.dispose()
      readMaterial.dispose()
      readGeometry.dispose()
    },
  }
}

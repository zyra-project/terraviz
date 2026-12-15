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
 * its range is drawn dimmed and takes no press. With the controller's
 * ray on the strip, the thumbstick steps the half it is on
 * (`vrInteraction`), as it scrolls the browse panel it points at; over
 * the globe it still zooms, which the plan's "thumbstick when the
 * pointer is over the volume" would have taken from it.
 *
 * A bar of its own rather than a line in the HUD's title column, for
 * the reason the data notice gives (`vrDataNotice.ts`): with a video
 * loaded that column is a third of the HUD wide, and the value readout
 * takes its second line whenever the controller aims at the globe. The
 * words are 34 px on a 1024 px canvas 0.6 m wide, about 0.7 degrees at
 * the HUD's distance, and shrink to 26 px before the heights are cut
 * with an ellipsis; the buttons are 56 px, about 3.3 cm. In a
 * right-to-left layout the two halves swap, heights first from the
 * right; each − stays left of its +, as on a number line.
 */

import type * as THREE from 'three'
import { twoFigures, type VolumeView, VOLUME_EXAGGERATION_RANGE } from './volumeView'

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

/** The canvas: the HUD's width in pixels, one row of buttons high. */
const CANVAS_W = 1024
const CANVAS_H = 72
/** Pixels a metre, as the HUD and the notice bar are drawn. */
const PX_PER_M = CANVAS_W / 0.6
/** Between the HUD's top edge and the strip. */
const GAP_M = 0.008
const BUTTON = 56
const PAD = 12
const GROUP_GAP = 40
const FONT_MAX = 34
const FONT_MIN = 26
const font = (px: number) => `500 ${px}px system-ui, -apple-system, sans-serif`

/** A rectangle on the canvas, in pixels from its top left. */
interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** Where the strip's parts are drawn: each button, and each half's
 *  extent (text and its two buttons), for hit-testing. */
export interface VolumeStripLayout {
  font: number
  heightsText: string
  buttons: Record<VrVolumeControl, Rect>
  groups: Record<VrVolumeControlGroup, Rect>
  text: Record<VrVolumeControlGroup, { x: number; width: number }>
}

/** Lay the strip out with `measure` (the canvas's, at a font size): the
 *  two halves centred, the words shrunk and then the heights cut until
 *  they fit. */
export function layoutVolumeStrip(
  measure: (text: string, px: number) => number,
  state: Pick<VrVolumeStripState, 'heights' | 'opacity'>,
  rtl = false,
): VolumeStripLayout {
  const room = CANVAS_W - 2 * PAD
  const fixed = 4 * BUTTON + 4 * PAD + GROUP_GAP
  let px = FONT_MAX
  let heightsText = state.heights
  const width = () => measure(heightsText, px) + measure(state.opacity, px) + fixed
  while (width() > room && px > FONT_MIN) px -= 2
  while (width() > room && heightsText.length > 4) heightsText = heightsText.slice(0, -2) + '…'
  const hw = measure(heightsText, px)
  const ow = measure(state.opacity, px)
  const groupW = (textW: number) => BUTTON + PAD + textW + PAD + BUTTON
  const total = groupW(hw) + GROUP_GAP + groupW(ow)
  let x = Math.max(PAD, (CANVAS_W - total) / 2)
  const y = (CANVAS_H - BUTTON) / 2
  const order: VrVolumeControlGroup[] = rtl ? ['opacity', 'heights'] : ['heights', 'opacity']
  const buttons = {} as Record<VrVolumeControl, Rect>
  const groups = {} as Record<VrVolumeControlGroup, Rect>
  const text = {} as Record<VrVolumeControlGroup, { x: number; width: number }>
  for (const g of order) {
    const tw = g === 'heights' ? hw : ow
    const w = groupW(tw)
    groups[g] = { x, y: 0, w, h: CANVAS_H }
    buttons[`${g}-down`] = { x, y, w: BUTTON, h: BUTTON }
    text[g] = { x: x + BUTTON + PAD, width: tw }
    buttons[`${g}-up`] = { x: x + w - BUTTON, y, w: BUTTON, h: BUTTON }
    x += w + GROUP_GAP
  }
  return { font: px, heightsText, buttons, groups, text }
}

/** Draw the strip as `layout` places it. */
function drawVolumeStrip(ctx: CanvasRenderingContext2D, state: VrVolumeStripState, layout: VolumeStripLayout, rtl: boolean): void {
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
    ctx.fillStyle = on ? 'rgba(77, 166, 255, 0.18)' : 'rgba(255, 255, 255, 0.05)'
    ctx.fillRect(r.x, r.y, r.w, r.h)
    // The glyph as bars, crisper than a font's at this size.
    ctx.fillStyle = on ? 'rgba(77, 166, 255, 0.95)' : 'rgba(232, 234, 240, 0.3)' // --color-accent
    const cx = r.x + r.w / 2
    const cy = r.y + r.h / 2
    ctx.fillRect(cx - 14, cy - 3, 28, 6)
    if (control.endsWith('-up')) ctx.fillRect(cx - 3, cy - 14, 6, 28)
  }
  ctx.fillStyle = '#e8eaf0' // --color-text
  ctx.font = font(layout.font)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ;(ctx as CanvasRenderingContext2D & { direction?: string }).direction = rtl ? 'rtl' : 'ltr'
  const words: Record<VrVolumeControlGroup, string> = { heights: layout.heightsText, opacity: state.opacity }
  for (const g of ['heights', 'opacity'] as const) {
    const t = layout.text[g]
    ctx.fillText(words[g], t.x + t.width / 2, h / 2)
  }
}

export interface VrVolumeStripHandle {
  readonly mesh: THREE.Mesh
  /** What to show, or `null` to hide the strip. Redraws only on a
   *  change. */
  setState(state: VrVolumeStripState | null): void
  /** How far above the HUD's top edge the strip reaches, with its gap:
   *  0 while hidden. */
  heightAboveHud(): number
  /** The button under a point of the strip (its mesh's UV), or `null`
   *  off the buttons and on a dimmed one. A little wider than drawn and
   *  the strip's full height, so a ray need not be exact. */
  hitTest(uv: { x: number; y: number }): VrVolumeControl | null
  /** The half of the strip under a point, for the thumbstick. */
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
  let state: VrVolumeStripState | null = null
  let drawn: string | null = null
  let layout: VolumeStripLayout | null = null

  const measure = (text: string, px: number) => {
    ctx.font = font(px)
    return ctx.measureText(text).width
  }
  const keyOf = (s: VrVolumeStripState, rtl: boolean) =>
    [s.heights, s.opacity, rtl, ...Object.values(s.enabled)].join('\u0002')
  /** The point under `uv`, in canvas pixels; the canvas's top is v = 1. */
  const pointAt = (uv: { x: number; y: number }) => ({ x: uv.x * CANVAS_W, y: (1 - uv.y) * CANVAS_H })

  return {
    mesh,
    setState(next) {
      state = next
      mesh.visible = next !== null
      if (!next) return
      const rtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl'
      const key = keyOf(next, rtl)
      if (key === drawn) return
      layout = layoutVolumeStrip(measure, next, rtl)
      drawVolumeStrip(ctx, next, layout, rtl)
      texture.needsUpdate = true
      drawn = key
    },
    heightAboveHud: () => (mesh.visible ? GAP_M + heightM : 0),
    hitTest(uv) {
      if (!state || !layout || !mesh.visible) return null
      const p = pointAt(uv)
      if (p.y < 0 || p.y > CANVAS_H) return null
      const slack = PAD / 2
      for (const [control, r] of Object.entries(layout.buttons) as Array<[VrVolumeControl, Rect]>) {
        if (p.x >= r.x - slack && p.x <= r.x + r.w + slack) return state.enabled[control] ? control : null
      }
      return null
    },
    groupAt(uv) {
      if (!layout || !mesh.visible) return null
      const p = pointAt(uv)
      for (const [group, r] of Object.entries(layout.groups) as Array<[VrVolumeControlGroup, Rect]>) {
        if (p.x >= r.x - GROUP_GAP / 2 && p.x <= r.x + r.w + GROUP_GAP / 2) return group
      }
      return null
    },
    dispose() {
      texture.dispose()
      material.dispose()
      geometry.dispose()
    },
  }
}

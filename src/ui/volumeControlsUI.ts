// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A volume's disclosure chip and its 3D view controls
 * (`docs/VOLUMETRIC_DATA_PLAN.md` Part 4, Phase 2d).
 *
 * **The chip is disclosure first.** Exaggeration is to a 3D view what
 * colour limits are to a 2D one, and a screenshot without it misleads,
 * so while a volume is visible the chip stays on screen whatever the
 * Legend toggle says. It reads "Heights ×50 · 0–12 km": the factor and
 * the span it applies to, since a factor alone gives a reader nothing
 * to recover a real height from. "Opacity ×2" joins it whenever the
 * opacity is not the volume's own. Its description says the heights are
 * above ground. It is also the button that opens the controls, the way
 * the colorbar opens the colour ones, and it toggles them.
 *
 * **Opacity, not "density".** The plan names the extinction gain
 * "density"; on screen that reads as more of the field, a claim about
 * the data. The gain changes how it is drawn, and its label says so.
 *
 * Both sliders are logarithmic: a factor of two costs the same travel at
 * 2× as at 100×. Values are rounded to two significant figures before
 * they reach the globe (`twoFigures`, which `volumeViewFor` applies to
 * a sidecar's default too), so the number the chip shows is the number
 * the shader draws with. An arrow key moves to the next value that
 * rounds differently, so no press is silent. Every control writes
 * through at once, as the colour controls do: each is one uniform.
 *
 * The popover is a non-modal dialog, opened above the chip so the chip
 * and the Tools bar stay in sight. It closes when focus leaves it for
 * another control, so a keyboard user who tabs on does not travel the
 * page with it standing over what they reach; focus moving to
 * the globe keeps it open, so a drag to tilt does not close what is
 * being adjusted. Escape closes it only from inside, so it does not
 * take the key from another panel.
 */

import { plural, t } from '../i18n'
import { formatNumber } from '../i18n/format'
import { isolate } from '../i18n/rtl'
import type { VolumeExtinction, VolumeLayout } from '../types/volume-layout'
import { VOLUME_EXAGGERATION_RANGE, twoFigures, type VolumeView } from '../services/volumeView'
import { formatProbeReading } from '../services/datasetProbe'
import type { VolumePick } from '../services/volumePass'
import { closeDisplayControls } from './colorbarUI'
import { announcePolite } from './domUtils'

/** The opacity gain a viewer can choose, on the extinction the volume
 *  opened with: a tenth to ten times. */
export const VOLUME_OPACITY_RANGE = Object.freeze({ min: 0.1, max: 10 })

/** A slider's travel per step; positions are kept on this grid. */
const STEP = 0.005

function logAt(range: { min: number; max: number }, position: number): number {
  const p = Math.min(1, Math.max(0, position))
  const raw = range.min * (range.max / range.min) ** p
  return Math.min(range.max, Math.max(range.min, twoFigures(raw)))
}

function positionOf(range: { min: number; max: number }, value: number): number {
  if (!(value > 0)) return 0
  const p = Math.log(value / range.min) / Math.log(range.max / range.min)
  return Math.min(1, Math.max(0, p))
}

/** The exaggeration at a slider position in [0, 1], and back. */
export const exaggerationAt = (position: number) => logAt(VOLUME_EXAGGERATION_RANGE, position)
export const exaggerationPosition = (exaggeration: number) => positionOf(VOLUME_EXAGGERATION_RANGE, exaggeration)

/** The opacity gain at a slider position in [0, 1], and back. */
export const opacityAt = (position: number) => logAt(VOLUME_OPACITY_RANGE, position)
export const opacityPosition = (gain: number) => positionOf(VOLUME_OPACITY_RANGE, gain)

/** A view's opacity gain on the extinction its volume opened with. */
export function opacityGain(view: VolumeView, baseDensityPerKm: number): number {
  return baseDensityPerKm > 0 ? twoFigures(view.densityPerKm / baseDensityPerKm) : 1
}

/**
 * The slider position an arrow key should land on: the browser's own
 * step, carried on in the same direction until the value rounds to
 * something new, so a press at the low end of a log slider is never
 * silent. The direction comes from where the browser put the slider,
 * which keeps right-to-left pages and vertical keys the browser's.
 */
export function nextDistinctPosition(valueAt: (p: number) => number, from: number, to: number): number {
  const dir = Math.sign(to - from)
  const before = valueAt(from)
  let p = to
  while (dir !== 0 && valueAt(p) === before && p > 0 && p < 1) {
    p = Math.min(1, Math.max(0, Math.round((p + dir * STEP) / STEP) * STEP))
  }
  return p
}

const factor = (x: number) => formatNumber(x, { maximumSignificantDigits: 2 })
const km = (m: number) => formatNumber(m / 1000, { maximumFractionDigits: 1 })

/** The heights a volume spans, above ground. */
export interface VolumeHeights {
  bottomM: number
  topM: number
  /** From a standard atmosphere, so approximate (`heightSource`): the
   *  chip hedges its span as the strip hedges each height, and its
   *  description and the controls' note say why. */
  approximate?: boolean
}

export function volumeHeights(layout: Pick<VolumeLayout, 'levels'> & Partial<Pick<VolumeLayout, 'heightSource'>>): VolumeHeights {
  const lv = layout.levels
  const heights: VolumeHeights = { bottomM: lv[0]?.heightM ?? 0, topM: lv[lv.length - 1]?.heightM ?? 0 }
  if (layout.heightSource === 'standard-atmosphere') heights.approximate = true
  return heights
}

/**
 * The pointer readout over a volume (`docs/VOLUMETRIC_DATA_PLAN.md`
 * Part 6): the reported voxel's place (`coords`, already formatted),
 * its level's height above ground (`formatVolumeLevel`), then its value
 * as the 2D readout words one.
 */
export function formatVolumeReading(
  pick: Pick<VolumePick, 'heightM' | 'approximate' | 'nearSurface' | 'reading'>,
  coords: string,
): string {
  return t('volume.readout.reading', { coords, level: formatVolumeLevel(pick), value: formatProbeReading(pick.reading) })
}

/**
 * The height of a reading's level above ground, as the readout says it,
 * and as the VR HUD shows it on a line of its own under the value
 * (Part 5, Phase 3d). The height is rounded to the metre before the unit
 * is chosen, so 999.6 m reads 1 km rather than 1,000 m. Below a
 * kilometre in metres, since the low levels are a hundred metres or so
 * apart and a tenth of a kilometre would merge them; above it to two
 * decimals, so a level at 1,250 m is named as itself. A level at the
 * ground (one that rounds to 0 m) reads "near the ground", with no
 * hedge, since the ground's own height is not in doubt, and says so when
 * the pipeline filled the air below the lowest real level above the
 * ground by holding that level's value down (`nearSurface: 'held'`): its
 * value is that level's, from a little higher up (about 10 m for HRRR;
 * for a pressure-level source, the lowest level above the ground in
 * that column, not the model's lowest). `spoken` gives that one without
 * its parentheses, which some screen readers say aloud. Otherwise
 * "about" when the heights came from a standard atmosphere rather than
 * the model's own. A lowest level above the ground is named by its
 * height like any other, and is not marked held: whether it lies in the
 * gap differs from column to column, which the layout does not record,
 * so the colorbar's caption says it instead (`renderVolumeBar`).
 */
export function formatVolumeLevel(pick: Pick<VolumePick, 'heightM' | 'approximate' | 'nearSurface'>, spoken = false): string {
  const m = Math.round(pick.heightM)
  if (m === 0) {
    if (pick.nearSurface !== 'held') return t('volume.readout.ground')
    return spoken ? t('volume.readout.spoken.groundHeld') : t('volume.readout.groundHeld')
  }
  if (m < 1000) {
    return t(pick.approximate ? 'volume.readout.heightMAbout' : 'volume.readout.heightM', { height: formatNumber(m) })
  }
  const height = formatNumber(m / 1000, { maximumFractionDigits: 2 })
  return t(pick.approximate ? 'volume.readout.heightKmAbout' : 'volume.readout.heightKm', { height })
}

/** What a readout says of the 3D layer (`formatReadout`): one cell of
 *  it; that it could not be read; at the center of the view, that it
 *  draws nothing visible there; or nothing of it (the surface). */
export type ReadoutKind = 'volume' | 'unread' | 'none-visible' | 'surface'

/** A readout as the strip shows it (`text`, its place and value each
 *  isolated for bidi) and as a screen reader is told it (`spoken`, in
 *  words, with commas where the strip has middle dots). */
export interface Readout {
  text: string
  spoken: string
  kind: ReadoutKind
}

/** A place as the strip writes it: one decimal, hemisphere letters. */
function stripCoords(lat: number, lng: number): string {
  const ns = lat >= 0 ? 'N' : 'S'
  const ew = lng >= 0 ? 'E' : 'W'
  return `${Math.abs(lat).toFixed(1)}° ${ns}, ${Math.abs(lng).toFixed(1)}° ${ew}` // i18n-exempt: coordinate notation, said in words by spokenCoords
}

/** A place as a screen reader is told it: degrees and hemispheres in
 *  words, which a symbol and a letter are not reliably read as. */
function spokenCoords(lat: number, lng: number): string {
  const degrees = (x: number) => formatNumber(Math.abs(x), { minimumFractionDigits: 1, maximumFractionDigits: 1 })
  return t('volume.readout.spoken.coords', {
    lat: t(lat >= 0 ? 'volume.readout.spoken.north' : 'volume.readout.spoken.south', { degrees: degrees(lat) }),
    lon: t(lng >= 0 ? 'volume.readout.spoken.east' : 'volume.readout.spoken.west', { degrees: degrees(lng) }),
  })
}

/**
 * What the readout strip says (`main.ts`): the place and, over a volume,
 * the voxel's height and value (`formatVolumeReading`); `'unread'`
 * without a place (`formatVolumeUnread`); otherwise the place and what
 * the 2D data says there, which `surfaceValue` words or leaves out.
 *
 * A keyboard reading, taken at the center of the view (`at` is
 * `'center'`), says so first, since a screen reader hears it with
 * nothing on screen to point at. Where the 3D layer draws nothing
 * visible on the center's line of sight it says that, and no value of
 * the 2D map: a place alone would not say why it has no value, and the
 * layer showing nothing is not a reading of zero (the line may miss the
 * layer, or what it crosses is too faint to show). `kind` says which,
 * for the strip's tag (Orbit's picture of the screen).
 */
export function formatReadout(
  lat: number,
  lng: number,
  volume: Pick<VolumePick, 'heightM' | 'approximate' | 'nearSurface' | 'reading'> | 'unread' | null | undefined,
  at: 'pointer' | 'center' | undefined,
  surfaceValue: (lat: number, lng: number) => string | null,
): Readout {
  let kind: ReadoutKind
  let text: string
  let spoken: string
  if (volume === 'unread') {
    kind = 'unread'
    text = spoken = formatVolumeUnread()
  } else if (volume) {
    kind = 'volume'
    // The full wording, never `compact`: a screen reader hears this.
    const value = formatProbeReading(volume.reading)
    text = t('volume.readout.reading', { coords: isolate(stripCoords(lat, lng)), level: formatVolumeLevel(volume), value: isolate(value) })
    spoken = t('volume.readout.spoken.reading', { coords: spokenCoords(lat, lng), level: formatVolumeLevel(volume, true), value })
  } else if (at === 'center') {
    kind = 'none-visible'
    text = t('volume.readout.nothingShown', { coords: isolate(stripCoords(lat, lng)) })
    spoken = t('volume.readout.spoken.nothingShown', { coords: spokenCoords(lat, lng) })
  } else {
    kind = 'surface'
    const coords = stripCoords(lat, lng)
    const value = surfaceValue(lat, lng)
    text = value ? `${isolate(coords)} · ${isolate(value)}` : isolate(coords) // i18n-exempt: separator only
    spoken = value ? `${spokenCoords(lat, lng)}, ${value}` : spokenCoords(lat, lng) // i18n-exempt: separator only
  }
  if (at === 'center') {
    text = t('volume.readout.atCenter', { reading: text })
    spoken = t('volume.readout.atCenter', { reading: spoken })
  }
  return { text, spoken, kind }
}

/**
 * The readout where a volume is drawn but its value could not be read
 * (`VolumeReadout`'s `'unread'`). Without coordinates: the surface
 * point under the pointer is not where the smoke being pointed at is.
 */
export function formatVolumeUnread(): string {
  return t('volume.readout.unavailable')
}

/** The 3D terrain a volume is drawn over, as its chip discloses it. */
export interface VolumeTerrain {
  /** The factor the globe draws its 3D terrain at; 0 with terrain off. */
  factor: number
  /** Whether the volume's floor stands on that terrain (its layout has a
   *  surface tile). Only then do the two factors compare. A floor left
   *  at sea level is disclosed instead: the chip's span says "from sea
   *  level" and its description says what that does near mountains
   *  (open question 15 in docs/VOLUMETRIC_DATA_PLAN.md, decided). */
  lifted: boolean
}

/** Whether there is 3D terrain to disclose. */
const terrainShown = (terrain?: VolumeTerrain): terrain is VolumeTerrain =>
  !!terrain && Number.isFinite(terrain.factor) && terrain.factor > 0

/** Whether 3D terrain is on under a volume that cannot stand on it: its
 *  heights are drawn from sea level, so the mountains rise through its
 *  lowest levels. */
const unliftedOverTerrain = (terrain?: VolumeTerrain): boolean =>
  terrainShown(terrain) && !terrain.lifted

/** The chip's parts, each said whole: the exaggeration and the span it
 *  applies to, the terrain's factor while 3D terrain is on (the other
 *  half of the vertical scale, true of the ground on screen whether or
 *  not the volume's floor follows it), and the opacity when it is not
 *  the volume's own. */
function chipParts(view: VolumeView, baseDensityPerKm: number, heights: VolumeHeights, terrain: VolumeTerrain | undefined, spoken: boolean) {
  const span = { factor: factor(view.exaggeration), bottom: km(heights.bottomM), top: km(heights.topM) }
  const gain = opacityGain(view, baseDensityPerKm)
  // Hedged as the strip hedges each height, since a span from a standard
  // atmosphere is no more exact than the heights it is made of.
  const key = heights.approximate
    ? (spoken ? 'volume.chip.heightsAboutSpoken' : 'volume.chip.heightsAbout')
    : (spoken ? 'volume.chip.heightsSpoken' : 'volume.chip.heights')
  return {
    heights: t(key, span),
    // A part of its own, so the chip can wrap before it in a narrow
    // panel, and worded as how the picture is drawn: the data's heights
    // are still above ground.
    seaLevel: unliftedOverTerrain(terrain) ? t('volume.chip.drawnFromSeaLevel') : null,
    terrain: terrainShown(terrain) ? t('volume.chip.terrain', { factor: factor(terrain.factor) }) : null,
    opacity: gain === 1 ? null : t('volume.chip.opacity', { factor: factor(gain) }),
  }
}

/** The parts joined by the translated joins, as text or, for the chip
 *  itself, as nodes. */
function joinChip<T>(
  parts: ReturnType<typeof chipParts>,
  spoken: boolean,
  join: (key: 'volume.chip.withSeaLevel' | 'volume.chip.withSeaLevelSpoken' | 'volume.chip.withTerrain' | 'volume.chip.withTerrainSpoken' | 'volume.chip.both' | 'volume.chip.bothSpoken', slots: Record<string, T>) => T,
  part: (text: string) => T,
): T {
  let main = part(parts.heights)
  if (parts.seaLevel !== null) {
    main = join(spoken ? 'volume.chip.withSeaLevelSpoken' : 'volume.chip.withSeaLevel', { heights: main, seaLevel: part(parts.seaLevel) })
  }
  if (parts.terrain !== null) {
    main = join(spoken ? 'volume.chip.withTerrainSpoken' : 'volume.chip.withTerrain', { heights: main, terrain: part(parts.terrain) })
  }
  if (parts.opacity === null) return main
  return join(spoken ? 'volume.chip.bothSpoken' : 'volume.chip.both', { heights: main, opacity: part(parts.opacity) })
}

/** The chip's visible words. */
export function volumeChipLabel(view: VolumeView, baseDensityPerKm: number, heights: VolumeHeights, terrain?: VolumeTerrain): string {
  return joinChip(chipParts(view, baseDensityPerKm, heights, terrain, false), false, (key, slots) => t(key, slots), (x) => x)
}

/** The exaggeration and the span it applies to, alone: the VR strip's
 *  disclosure, which draws no terrain (`vrVolumeStrip.ts`). */
export function volumeHeightsLabel(view: VolumeView, heights: VolumeHeights): string {
  return chipParts(view, view.densityPerKm, heights, undefined, false).heights
}

/** The opacity gain in the chip's words, 1× included: the VR strip
 *  carries buttons beside it, so it is said at every gain. */
export function volumeOpacityLabel(view: VolumeView, baseDensityPerKm: number): string {
  return t('volume.chip.opacity', { factor: factor(opacityGain(view, baseDensityPerKm)) })
}

/** The chip's visible words with the span spelled out, for its name. */
export function volumeChipSpokenLabel(view: VolumeView, baseDensityPerKm: number, heights: VolumeHeights, terrain?: VolumeTerrain): string {
  return joinChip(chipParts(view, baseDensityPerKm, heights, terrain, true), true, (key, slots) => t(key, slots), (x) => x)
}

/** Stand-ins for nodes inside a translated join: private-use characters,
 *  which no translation carries. */
const SLOT_BASE = 0xe000

/**
 * A translated join with its placeholders filled by nodes. The words
 * the translation puts between them stay text, so the chip wraps there
 * and nowhere inside a part: a chip that cannot wrap is cut off from its
 * start in a narrow panel, losing the exaggeration first.
 */
function joinNodes(key: Parameters<typeof t>[0], slots: Record<string, Node>): Node {
  const names = Object.keys(slots)
  const text = t(key, Object.fromEntries(names.map((n, i) => [n, String.fromCharCode(SLOT_BASE + i)])))
  const out = document.createDocumentFragment()
  let from = 0
  for (let i = 0; i < text.length; i++) {
    const slot = text.charCodeAt(i) - SLOT_BASE
    if (slot < 0 || slot >= names.length) continue
    if (i > from) out.append(text.slice(from, i))
    out.append(slots[names[slot]])
    from = i + 1
  }
  if (from < text.length) out.append(text.slice(from))
  const wrap = document.createElement('span')
  wrap.append(out)
  return wrap
}

function chipPart(text: string): Node {
  const el = document.createElement('span')
  el.className = 'panel-volume-chip-part'
  el.textContent = text
  return el
}

/** A ratio of two factors as the chip prints them, to three figures: a
 *  ratio of two-figure factors near 1 (5.2 over 5) is not printed as 1. */
const ratioFigures = (x: number) => Number(x.toPrecision(3))

/**
 * What the two vertical factors do together, for a volume whose floor
 * stands on 3D terrain: the layer's heights above the ground are
 * stretched by its factor and the ground by the terrain's, so against
 * the terrain the layer is stretched by the ratio, and a layer deeper
 * than the ridge's relief over that ratio is drawn above a ridge it
 * sits below (or, stretched less, below one it rises above). Decided on
 * the factors as the chip prints them, so two factors that read alike
 * are the same scale and two that read differently are not. `null`
 * with nothing to compare.
 */
export function volumeTerrainComparison(view: VolumeView, terrain?: VolumeTerrain): string | null {
  if (!terrainShown(terrain) || !terrain.lifted) return null
  const e = twoFigures(view.exaggeration)
  const g = twoFigures(terrain.factor)
  if (!(Number.isFinite(e) && e > 0)) return null
  if (factor(e) === factor(g)) return t('volume.chip.description.sameScale')
  const ratio = ratioFigures(e / g)
  if (ratio > 1) {
    return plural(
      ratio,
      { one: 'volume.chip.description.higher.one', other: 'volume.chip.description.higher.other' },
      { ratio: formatNumber(ratio, { maximumSignificantDigits: 3 }) },
    )
  }
  return t('volume.chip.description.lower', { percent: formatNumber(ratio, { style: 'percent', maximumSignificantDigits: 3 }) })
}

/** The terrain's own sentence and the comparison, for the chip's
 *  description and the controls' note; `null` with terrain off. A
 *  volume with no ground height gets, in the comparison's place, what
 *  terrain does to it: there is nothing to compare, since its floor is
 *  not the terrain's. */
export function volumeTerrainNote(view: VolumeView, terrain?: VolumeTerrain): string | null {
  if (!terrainShown(terrain)) return null
  const ground = plural(
    terrain.factor,
    { one: 'volume.chip.description.terrain.one', other: 'volume.chip.description.terrain.other' },
    { factor: factor(terrain.factor) },
  )
  const comparison = terrain.lifted
    ? volumeTerrainComparison(view, terrain)
    : t('volume.chip.description.seaLevel')
  return comparison === null ? ground : t('volume.chip.description.terrainAndComparison', { terrain: ground, comparison })
}

/** The chip's description: what the factor applies to, in words, with
 *  the datum the visible text leaves out for room, and that the heights
 *  are approximate where they came from a standard atmosphere; over 3D
 *  terrain the terrain's factor and what the two do together; then that
 *  pointing reads one cell, which these settings can change. The chip
 *  is the one disclosure shown whenever a volume is, legend or no
 *  legend, so it says what a reading is as well as what the picture
 *  is. Its description is a title, which a pointer's hover and a screen
 *  reader get and touch and a sighted keyboard user do not: for them the
 *  controls it opens carry the approximate heights and the terrain in a
 *  note, and their hints say a setting can change the cell read. */
export function volumeChipDescription(view: VolumeView, heights: VolumeHeights, terrain?: VolumeTerrain): string {
  let main = plural(
    view.exaggeration,
    { one: 'volume.chip.description.one', other: 'volume.chip.description.other' },
    { factor: factor(view.exaggeration), bottom: km(heights.bottomM), top: km(heights.topM) },
  )
  if (heights.approximate) {
    main = t('volume.chip.description.withApproximate', { heights: main, approximate: t('volume.chip.description.approximate') })
  }
  const note = volumeTerrainNote(view, terrain)
  const description = note === null ? main : t('volume.chip.description.withTerrain', { heights: main, terrain: note })
  return t('volume.chip.description.withReading', { description, reading: t('volume.chip.description.reading') })
}

export interface VolumeChipOptions {
  view: VolumeView
  /** The extinction the volume opened with: opacity is a gain on it. */
  baseDensityPerKm: number
  heights: VolumeHeights
  /** The 3D terrain under the volume; absent or factor 0 with terrain
   *  off. */
  terrain?: VolumeTerrain
  /** Opens the controls. Omit to render a chip that only discloses. */
  onOpen?: () => void
}

/** The disclosure chip, a button that toggles the controls when it can
 *  open them. */
export function renderVolumeChip(options: VolumeChipOptions): HTMLElement {
  const { view, baseDensityPerKm, heights, terrain, onOpen } = options
  const el = document.createElement(onOpen ? 'button' : 'div')
  el.className = 'panel-volume-chip'
  // Each part whole, wrapping only between them (`joinNodes`); the text
  // is `volumeChipLabel`'s exactly.
  el.append(joinChip(chipParts(view, baseDensityPerKm, heights, terrain, false), false, joinNodes, chipPart))
  // A description rather than more name: hovering shows it, and a screen
  // reader reads it after the name. Over terrain its comparison is also
  // shown in the controls, which touch and keyboard reach and a title
  // does not.
  el.title = volumeChipDescription(view, heights, terrain)
  if (el instanceof HTMLButtonElement) {
    el.type = 'button'
    // The visible words lead the name, so a voice user can say them, with
    // the span spelled out: the dot and the dash are dropped at a screen
    // reader's usual punctuation level.
    el.setAttribute('aria-label', t('volume.chip.ariaAdjust', { label: volumeChipSpokenLabel(view, baseDensityPerKm, heights, terrain) }))
    el.setAttribute('aria-haspopup', 'dialog')
    el.setAttribute('aria-expanded', String(isVolumeControlsOpen()))
    el.addEventListener('click', (ev) => {
      ev.stopPropagation()
      if (isVolumeControlsOpen()) closeVolumeControls()
      else onOpen?.()
    })
  }
  return el
}

/**
 * One colorbar under the chip, named on screen, since the volume's and a
 * surface dataset's can stack there. The volume's is captioned: a pixel
 * blends the colours along its line of sight and the ground behind, so
 * it cannot be read against the bar as a 2D one can; and, for a volume
 * whose air below the source's lowest real level was filled by holding
 * that level down (`nearSurface: 'held'`), that its lowest levels can
 * repeat one value, which the strip says only of the level at the
 * ground. The name sits outside the bar so a bar that is a button keeps
 * its own name.
 */
export function renderVolumeBar(
  kind: 'volume' | 'surface',
  title: string,
  colorbar: HTMLElement,
  extinction: VolumeExtinction = 'value',
  nearSurface?: VolumeLayout['nearSurface'],
): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'panel-volume-bar'
  const name = document.createElement('span')
  name.className = 'panel-volume-bar-label'
  name.textContent = kind === 'volume' ? t('volume.colorbar.volume', { title }) : t('volume.colorbar.surface', { title })
  wrap.append(name, colorbar)
  if (kind === 'volume') {
    // What the bar's colours mean for how solid the volume looks, then
    // why a pixel need not match the bar.
    for (const text of [
      extinction === 'palette' ? t('volume.colorbar.opacityPalette') : t('volume.colorbar.opacityValue'),
      t('volume.colorbar.blends'),
      ...(nearSurface === 'held' ? [t('volume.colorbar.held')] : []),
    ]) {
      const note = document.createElement('p')
      note.className = 'panel-volume-bar-caption'
      note.textContent = text
      wrap.appendChild(note)
    }
  }
  return wrap
}

/**
 * A picture dataset's legend image under a volume: a button that opens
 * it full size. It goes in the volume's stack as a surface card rather
 * than in the panel's legend corner, which the stack also anchors to,
 * so the two cannot cover each other.
 */
export function renderLegendImageButton(
  src: string,
  title: string,
  /** Receives the button, so the legend modal can return focus to it. */
  onOpen: (button: HTMLButtonElement) => void,
): HTMLElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'panel-volume-legend-image'
  btn.setAttribute('aria-label', t('volume.colorbar.legendImage', { title }))
  const img = document.createElement('img')
  // The button's name says what it is; the picture repeats it.
  img.alt = ''
  img.src = src
  btn.appendChild(img)
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation()
    onOpen(btn)
  })
  // The legend modal returns focus here when it closes, so a held Enter
  // that closed it repeats onto this button, which would open it again.
  btn.addEventListener('keydown', (ev) => {
    if (ev.repeat && (ev.key === 'Enter' || ev.key === ' ')) ev.preventDefault()
  })
  return btn
}

export interface VolumeLegendOptions extends VolumeChipOptions {
  /** The volume's colorbar, or `null` when the Legend toggle is off: the
   *  chip stays either way. */
  colorbar: HTMLElement | null
}

/** The chip over the volume's colorbar, placed where a colorbar goes. */
export function renderVolumeLegend(options: VolumeLegendOptions): HTMLElement {
  const group = document.createElement('div')
  group.className = 'panel-volume'
  group.appendChild(renderVolumeChip(options))
  if (options.colorbar) group.appendChild(options.colorbar)
  watchVolumeLegendOverflow(group)
  return group
}

/**
 * Whether the stack has more than it shows, which happens at a large
 * text size. Only then does it scroll, and only then is it a stop for
 * Tab, named as a region: its captions hold nothing focusable, so with
 * the chip as the only control a keyboard could not otherwise reach the
 * text below it (a stack that fits is focusable by pointer only). Only
 * then does it take the pointer too (the
 * `panel-volume--scrolls` class), so its scrollbar can be dragged, while
 * a stack that fits leaves the globe beside its narrower cards alone.
 */
export function syncVolumeLegendOverflow(group: HTMLElement): void {
  const scrolls = group.scrollHeight > group.clientHeight || group.scrollWidth > group.clientWidth
  group.classList.toggle('panel-volume--scrolls', scrolls)
  if (scrolls) {
    group.tabIndex = 0
    group.setAttribute('role', 'region')
    group.setAttribute('aria-label', t('volume.legend.region'))
  } else {
    // Focusable by pointer but not by Tab, so a click on a caption keeps
    // focus on the stack, where the open 3D controls stay open
    // (`keepsOpen`), rather than dropping it to the page.
    group.tabIndex = -1
    group.removeAttribute('role')
    group.removeAttribute('aria-label')
  }
}

function watchVolumeLegendOverflow(group: HTMLElement): void {
  if (typeof ResizeObserver === 'undefined') return
  // The stack's own box stops growing once it reaches its cap, while its
  // content goes on, so the cards are watched as well as the stack.
  const observer = new ResizeObserver(() => {
    // Replaced wholesale on every change, so a stack taken off the page
    // stops being watched rather than holding its observer.
    if (!group.isConnected) {
      if (group.dataset.watched) observer.disconnect()
      return
    }
    group.dataset.watched = '1'
    syncVolumeLegendOverflow(group)
  })
  observer.observe(group)
  for (const child of Array.from(group.children)) observer.observe(child)
}

// --- the controls popover --------------------------------------------

export interface VolumeControlsOptions {
  view: VolumeView
  /** The extinction the volume opened with: opacity is a gain on it. */
  baseDensityPerKm: number
  /** What Reset returns to: the view the volume opened at. */
  initialView: VolumeView
  /** Whether the globe is tilted now. */
  tilted: () => boolean
  /** Calls the listener whenever the globe's tilt settles, by gesture,
   *  ease or anything else, and returns an unsubscribe; the toggle keeps
   *  its pressed state current with it while the controls are open. */
  onTiltChange?: (listener: () => void) => () => void
  onChange: (view: VolumeView) => void
  /** Ease the globe flat or tilted. */
  onTilt: (tilted: boolean) => void
  /** Where focus goes when the controls close: the chip, which the page
   *  may have rebuilt while they were open. */
  returnFocus?: () => HTMLElement | null
  /** The 3D terrain under the volume now, read whenever the controls'
   *  terrain note is written: on opening, on each change, and when the
   *  page says terrain changed (`refreshVolumeControls`). */
  terrain?: () => VolumeTerrain | undefined
  /** The volume's heights come from a standard atmosphere
   *  (`VolumeHeights.approximate`): a note says so, as the chip's
   *  description does, since touch and keyboard never see that. */
  approximate?: boolean
}

let openPopover: HTMLElement | null = null
let focusOnClose: (() => HTMLElement | null) | undefined
let stopTiltWatch: (() => void) | undefined
/** Writes the open controls' terrain note again. */
let refreshTerrainNote: (() => void) | undefined

/** Tell the open controls, if any, that the terrain under the volume
 *  changed, so their note says what is drawn now. */
export function refreshVolumeControls(): void {
  refreshTerrainNote?.()
}

export function isVolumeControlsOpen(): boolean {
  return openPopover !== null
}

/** Every chip says whether the controls are open: there is one per
 *  panel showing a volume, and any of them closes them. */
function syncChipsExpanded(): void {
  for (const chip of document.querySelectorAll('button.panel-volume-chip')) {
    chip.setAttribute('aria-expanded', String(openPopover !== null))
  }
}

/** Close the 3D view controls, if open. Safe to call unconditionally.
 *  Focus goes back to the chip only if it was inside the controls, and
 *  not when the controls close because focus moved on. */
export function closeVolumeControls(options: { restoreFocus?: boolean } = {}): void {
  if (!openPopover) return
  const hadFocus = options.restoreFocus !== false && openPopover.contains(document.activeElement)
  openPopover.remove()
  openPopover = null
  document.removeEventListener('keydown', onEscape, true)
  if (onResize) window.removeEventListener('resize', onResize)
  onResize = undefined
  stopTiltWatch?.()
  stopTiltWatch = undefined
  refreshTerrainNote = undefined
  syncChipsExpanded()
  if (hadFocus) focusOnClose?.()?.focus()
  focusOnClose = undefined
}

function onEscape(ev: KeyboardEvent): void {
  if (ev.key !== 'Escape' || !openPopover || !openPopover.contains(ev.target as Node)) return
  ev.stopPropagation()
  closeVolumeControls()
}

let nextId = 0

const ARROW_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'])

/** A log slider: a native range from 0 to 1, so it is keyboard-operable
 *  and announced for free, with the factor as its value text. */
function factorSlider(opts: {
  label: string
  hint: string
  position: number
  value: number
  valueAt: (position: number) => number
  valueText: (value: number) => string
  onInput: (position: number) => number
  disabled?: boolean
}): HTMLElement {
  const id = `volume-control-${nextId++}`
  const group = document.createElement('div')
  group.className = 'colorbar-controls-group'
  const head = document.createElement('div')
  head.className = 'colorbar-controls-head'
  const label = document.createElement('label')
  label.className = 'colorbar-controls-label'
  label.htmlFor = id
  label.textContent = opts.label
  const readout = document.createElement('span')
  readout.className = 'colorbar-controls-readout'
  readout.setAttribute('aria-hidden', 'true')
  head.append(label, readout)

  const input = document.createElement('input')
  input.type = 'range'
  input.id = id
  input.min = '0'
  input.max = '1'
  input.step = String(STEP)
  input.value = String(opts.position)
  input.disabled = !!opts.disabled
  input.className = 'colorbar-controls-slider'
  const hint = document.createElement('p')
  hint.className = 'volume-controls-hint'
  hint.id = `${id}-hint`
  hint.textContent = opts.hint
  input.setAttribute('aria-describedby', hint.id)

  const show = (value: number) => {
    readout.textContent = t('volume.controls.factor', { factor: factor(value) })
    input.setAttribute('aria-valuetext', opts.valueText(value))
  }
  show(opts.value)
  // Where an arrow key started, so the input it causes can carry on to
  // the next distinct value. Cleared after the task, so a key that moved
  // nothing (at an end) cannot leave it set for a later drag.
  let arrowFrom: number | null = null
  input.addEventListener('keydown', (ev) => {
    if (!ARROW_KEYS.has(ev.key)) return
    arrowFrom = Number(input.value)
    setTimeout(() => { arrowFrom = null }, 0)
  })
  input.addEventListener('input', () => {
    let p = Number(input.value)
    if (arrowFrom !== null) {
      p = nextDistinctPosition(opts.valueAt, arrowFrom, p)
      input.value = String(p)
      arrowFrom = null
    }
    show(opts.onInput(p))
  })
  group.append(head, input, hint)
  return group
}

/** The least room worth opening into, above the chip or beside it;
 *  the controls scroll inside it. */
const MIN_ROOM_PX = 160
const PLACE_GAP_PX = 8

/** How far down the page's top controls reach (the Help button sits
 *  over everything else there), so the controls stop short of them. */
function topReserve(): number {
  const help = document.getElementById('help-trigger')
  const bottom = help && help.offsetParent !== null ? help.getBoundingClientRect().bottom : 0
  return Math.max(0, bottom) + PLACE_GAP_PX
}

/**
 * Open the controls next to the chip that opened them rather than in
 * the corner the colour controls use, which covers the chip and the
 * Tools bar: above the chip with their inline end on its inline end,
 * else beside it on its inline-start side with their bottom on its
 * bottom. Only where there is room for neither (a phone held sideways
 * at a large text size) do they take the corner, over the chip. Either
 * way they stop short of the Help button, and they are placed again on
 * every resize, since a zoom or a rotation moves the chip.
 */
function placeNearChip(root: HTMLElement, chip: HTMLElement | null): void {
  root.style.insetBlockEnd = ''
  root.style.insetInlineEnd = ''
  root.style.maxBlockSize = ''
  if (!chip?.isConnected) return
  const r = chip.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const rtl = getComputedStyle(root).direction === 'rtl'
  const gap = PLACE_GAP_PX
  const reserve = topReserve()
  const width = root.getBoundingClientRect().width
  const px = (n: number) => `${Math.round(n)}px`

  const above = r.top - gap - reserve
  if (above >= MIN_ROOM_PX) {
    root.style.insetInlineEnd = px(Math.max(gap, rtl ? r.left : vw - r.right))
    root.style.insetBlockEnd = px(vh - r.top + gap)
    root.style.maxBlockSize = px(above)
    return
  }
  const besideRoom = (rtl ? vw - r.right : r.left) - 2 * gap
  const besideHeight = r.bottom - reserve
  if (besideRoom >= width && besideHeight >= MIN_ROOM_PX) {
    root.style.insetInlineEnd = px(rtl ? r.right + gap : vw - r.left + gap)
    root.style.insetBlockEnd = px(Math.max(gap, vh - r.bottom))
    root.style.maxBlockSize = px(besideHeight)
    return
  }
  root.style.maxBlockSize = px(Math.max(MIN_ROOM_PX, vh - reserve - gap))
}

/** What re-places the open controls on a resize. */
let onResize: (() => void) | undefined

/**
 * Open the 3D view controls: exaggeration, opacity, show grid cells and
 * a tilted-view toggle (MapLibre's tilt gestures are not discoverable),
 * with a reset to the settings the volume opened with. They replace the
 * colour controls, which sit in the same corner.
 */
export function openVolumeControls(options: VolumeControlsOptions): HTMLElement {
  closeVolumeControls()
  closeDisplayControls()
  const { baseDensityPerKm, initialView, onChange } = options
  let view = { ...options.view }

  const root = document.createElement('div')
  root.className = 'colorbar-controls volume-controls'
  root.setAttribute('role', 'dialog')
  root.setAttribute('aria-modal', 'false')
  const headingId = `volume-controls-heading-${nextId++}`
  root.setAttribute('aria-labelledby', headingId)

  const header = document.createElement('div')
  header.className = 'colorbar-controls-header'
  const heading = document.createElement('h2')
  heading.id = headingId
  heading.textContent = t('volume.controls.title')
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'colorbar-controls-close'
  close.setAttribute('aria-label', t('volume.controls.close'))
  close.textContent = '×' // i18n-exempt: a glyph, not a word
  close.addEventListener('click', () => closeVolumeControls())
  header.append(heading, close)
  root.appendChild(header)

  let resetBtn: HTMLButtonElement | null = null
  const sameAsInitial = (v: VolumeView) =>
    v.exaggeration === initialView.exaggeration &&
    v.densityPerKm === initialView.densityPerKm &&
    !!v.voxels === !!initialView.voxels
  // What the two vertical factors do together, shown as text: the chip
  // carries it only in its title, which touch and keyboard never show.
  // The dialog is described by it, so it is read on opening.
  const terrainNote = document.createElement('p')
  terrainNote.className = 'volume-controls-hint volume-controls-terrain'
  terrainNote.id = `volume-control-${nextId++}-terrain`
  // The same for approximate heights, which do not change while open.
  const heightsNote = document.createElement('p')
  heightsNote.className = 'volume-controls-hint volume-controls-heights'
  heightsNote.id = `volume-control-${nextId++}-heights`
  heightsNote.textContent = t('volume.chip.description.approximate')
  heightsNote.hidden = !options.approximate
  const writeTerrainNote = () => {
    const note = volumeTerrainNote(view, options.terrain?.())
    terrainNote.textContent = note ?? ''
    terrainNote.hidden = note === null
    const describedBy = [heightsNote, terrainNote].filter(p => !p.hidden).map(p => p.id).join(' ')
    if (describedBy === '') root.removeAttribute('aria-describedby')
    else root.setAttribute('aria-describedby', describedBy)
  }
  const apply = (next: VolumeView) => {
    view = next
    onChange({ ...view })
    if (resetBtn) resetBtn.disabled = sameAsInitial(view)
    writeTerrainNote()
  }

  let exaggerationGroup = factorSliderFor('exaggeration')
  let opacityGroup = factorSliderFor('opacity')
  function factorSliderFor(which: 'exaggeration' | 'opacity'): HTMLElement {
    if (which === 'exaggeration') {
      return factorSlider({
        label: t('volume.controls.exaggeration.label'),
        hint: t('volume.controls.exaggeration.hint'),
        position: exaggerationPosition(view.exaggeration),
        value: view.exaggeration,
        valueAt: exaggerationAt,
        valueText: (e) => plural(e,
          { one: 'volume.controls.exaggeration.valueText.one', other: 'volume.controls.exaggeration.valueText.other' },
          { factor: factor(e) }),
        onInput: (p) => {
          const e = exaggerationAt(p)
          apply({ ...view, exaggeration: e })
          return e
        },
      })
    }
    const gain = opacityGain(view, baseDensityPerKm)
    return factorSlider({
      label: t('volume.controls.opacity.label'),
      hint: t('volume.controls.opacity.hint'),
      position: opacityPosition(gain),
      value: gain,
      valueAt: opacityAt,
      valueText: (g) => plural(g,
        { one: 'volume.controls.opacity.valueText.one', other: 'volume.controls.opacity.valueText.other' },
        { factor: factor(g) }),
      // A gain on nothing changes nothing, so a volume that opened clear
      // offers no slider that would pretend to.
      disabled: !(baseDensityPerKm > 0),
      onInput: (p) => {
        const g = opacityAt(p)
        apply({ ...view, densityPerKm: Number((baseDensityPerKm * g).toPrecision(12)) })
        return g
      },
    })
  }
  writeTerrainNote()
  refreshTerrainNote = writeTerrainNote
  root.append(exaggerationGroup, heightsNote, terrainNote, opacityGroup)

  // --- show grid cells ---
  const voxelsId = `volume-control-${nextId++}`
  const voxelsGroup = document.createElement('div')
  voxelsGroup.className = 'colorbar-controls-group volume-controls-check'
  const voxels = document.createElement('input')
  voxels.type = 'checkbox'
  voxels.id = voxelsId
  voxels.checked = !!view.voxels
  const voxelsLabel = document.createElement('label')
  voxelsLabel.htmlFor = voxelsId
  voxelsLabel.className = 'colorbar-controls-label'
  voxelsLabel.textContent = t('volume.controls.voxels.label')
  const voxelsHint = document.createElement('p')
  voxelsHint.className = 'volume-controls-hint'
  voxelsHint.id = `${voxelsId}-hint`
  voxelsHint.textContent = t('volume.controls.voxels.hint')
  voxels.setAttribute('aria-describedby', voxelsHint.id)
  voxels.addEventListener('change', () => apply({ ...view, voxels: voxels.checked }))
  const voxelsRow = document.createElement('div')
  voxelsRow.className = 'volume-controls-row'
  voxelsRow.append(voxels, voxelsLabel)
  voxelsGroup.append(voxelsRow, voxelsHint)
  root.appendChild(voxelsGroup)

  // --- tilted view ---
  const tiltGroup = document.createElement('div')
  tiltGroup.className = 'colorbar-controls-group'
  const tilt = document.createElement('button')
  tilt.type = 'button'
  tilt.className = 'volume-controls-toggle'
  tilt.textContent = t('volume.controls.tilt.label')
  const showTilt = () => tilt.setAttribute('aria-pressed', String(options.tilted()))
  showTilt()
  const tiltHint = document.createElement('p')
  tiltHint.className = 'volume-controls-hint'
  tiltHint.id = `volume-control-${nextId++}-hint`
  tiltHint.textContent = t('volume.controls.tilt.hint')
  tilt.setAttribute('aria-describedby', tiltHint.id)
  tilt.addEventListener('click', () => {
    // From the globe, not the button: a gesture or an ease still running
    // may have moved it since the button last said.
    const next = !options.tilted()
    tilt.setAttribute('aria-pressed', String(next))
    options.onTilt(next)
  })
  tiltGroup.append(tilt, tiltHint)
  root.appendChild(tiltGroup)

  // --- reset ---
  resetBtn = document.createElement('button')
  resetBtn.type = 'button'
  resetBtn.className = 'colorbar-controls-reset'
  resetBtn.textContent = t('volume.controls.reset')
  resetBtn.disabled = sameAsInitial(view)
  resetBtn.addEventListener('click', () => {
    apply({ ...initialView })
    voxels.checked = !!initialView.voxels
    // Rebuild the sliders at the reset values rather than nudging each
    // input, so the readouts and value texts cannot disagree with them.
    const e = factorSliderFor('exaggeration')
    const o = factorSliderFor('opacity')
    exaggerationGroup.replaceWith(e)
    opacityGroup.replaceWith(o)
    exaggerationGroup = e
    opacityGroup = o
    // Reset disabled itself, so focus would fall to the page.
    heading.tabIndex = -1
    heading.focus()
    announcePolite(t('volume.controls.resetDone', { factor: factor(initialView.exaggeration) }))
  })
  root.appendChild(resetBtn)

  // Focusable itself, so a click on its text keeps focus inside rather
  // than dropping it to the page, which would read as leaving.
  root.tabIndex = -1
  const keepsOpen = (el: Element) =>
    root.contains(el) ||
    // The globe keeps them open (a drag to tilt focuses its canvas), and
    // a chip toggles them itself.
    // A click on the stack around the chip (its scrollbar, a caption)
    // lands where the globe's would have.
    el.closest('.maplibregl-canvas-container, .panel-volume') !== null
  root.addEventListener('focusout', (ev) => {
    const to = ev.relatedTarget
    if (to instanceof Element) {
      if (!keepsOpen(to)) closeVolumeControls({ restoreFocus: false })
      return
    }
    // Focus went nowhere: a click on something that takes none, or the
    // window losing focus, which should not close them.
    setTimeout(() => {
      if (openPopover !== root || !document.hasFocus()) return
      const now = document.activeElement
      if (now && now !== document.body && keepsOpen(now)) return
      closeVolumeControls({ restoreFocus: false })
    }, 0)
  })
  // They are added at the end of the page, so Tab past either end would
  // leave them open over whatever it reached: it closes them instead and
  // goes back to the chip, from where the page's order carries on.
  root.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Tab' || ev.altKey || ev.ctrlKey || ev.metaKey) return
    const focusable = [...root.querySelectorAll<HTMLElement>('button, input, [tabindex]:not([tabindex="-1"])')]
      .filter(el => !(el as HTMLButtonElement).disabled && el.offsetParent !== null)
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const at = document.activeElement
    if ((ev.shiftKey && (at === first || at === root)) || (!ev.shiftKey && at === last)) {
      ev.preventDefault()
      closeVolumeControls()
    }
  })

  document.body.appendChild(root)
  const place = () => placeNearChip(root, options.returnFocus?.() ?? null)
  place()
  onResize = place
  window.addEventListener('resize', place)
  openPopover = root
  focusOnClose = options.returnFocus
  stopTiltWatch = options.onTiltChange?.(showTilt)
  document.addEventListener('keydown', onEscape, true)
  syncChipsExpanded()
  // Into the dialog, so a keyboard user lands on what they opened.
  exaggerationGroup.querySelector('input')?.focus()
  return root
}

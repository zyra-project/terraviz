// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The dataset form's **3D volume** section: the volume's four fields,
 * the plan its layout packs (frame, slots, frames per timestep, levels,
 * texel size, timing), and the volume's items in the publish-readiness
 * checklist (Phase 4b-3 of `docs/VOLUMETRIC_PHASE4_PLAN.md`).
 *
 * **The checks are the catalog's own.** The layout and both scales go
 * through `parseVolumeLayout` and `parseColorScale`, the scale against
 * the layout through `volumeScaleProblem`, `volumeUnitsMissing` and `volumeUnitsProblem`, the
 * codec through `isVolumeCodecString`, the atlas through `isVolumeRef`,
 * a layout member the parser would drop through `droppedLayoutMembers`,
 * the length caps, and the volume against the rest of the form through
 * `volumeRowProblem`: the functions the serializer and the publish API
 * run. What only the node can check, an `r2:` atlas resolving, arrives
 * as the publisher GET's `volume_errors`, and a node-encoded atlas that
 * no longer matches the layout or the 2D video as its
 * `volume_warnings`, both shown as of the last load. The form sends
 * some of the rest only when it is set (a cleared celestial body or a
 * half-cleared box keeps the row's), so its check of those is of what
 * it shows rather than of what a save would store.
 *
 * **A field goes back only when it changed.** An edit that moves
 * `volume_ref` or changes the stored `volume_layout` text stops every
 * atlas encode still running for the dataset, so a form that re-sent
 * the layout re-serialised would stop one on every save. Each field is
 * compared with what the row held, line endings and, for the two JSON
 * fields, whitespace between tokens aside, and left out of the body
 * when it is the same.
 *
 * The atlas itself is not uploaded here: the producer uploads its PNG
 * frames through the publish API (`kind: 'volume'`), or the atlas is
 * given as a link with its codec.
 */

import { plural, t, type MessageKey } from '../../../i18n'
import { formatList, formatNumber } from '../../../i18n/format'
import type { PublisherValidationError } from '../api'
import type { PublisherDatasetDetail } from '../types'
import { COLOR_SCALE_MAX_CHARS, parseColorScale, RENDER_ENCODING_DATA_LUMA } from '../../../types/color-scale'
import { TRANSCODED_ATLAS_SHAPES } from '../../../types/volume-atlas'
import {
  droppedLayoutMembers,
  isAtlasLinkWithoutUserinfo,
  isVolumeRef,
  VOLUME_REF_MAX_CHARS,
} from '../../../types/volume-fields'
import {
  boxWidthDeg,
  MEASURED_FRAME_SHAPES,
  parseVolumeLayout,
  VOLUME_LAYOUT_MAX_CHARS,
  type VolumeBox,
  type VolumeLayout,
} from '../../../types/volume-layout'
import {
  isVolumeCodecString,
  volumeCodecFamily,
  volumeHeldCopies,
  volumeRowProblem,
  volumeScaleProblem,
  volumeUnitsMissing,
  volumeUnitsProblem,
  DATA_VIDEO_OUTPUT_FPS,
  type VolumeRowProblem,
} from '../../../types/volume-wire'

/** The stepper id of the section's card. */
export const VOLUME_SECTION_ID = 'ds-section-volume'

/** The four columns, by the field the API names them. */
type VolumeField = 'volume_layout' | 'volume_color_scale' | 'volume_ref' | 'volume_codec'

const FIELDS: ReadonlyArray<{ field: VolumeField; key: keyof VolumeTexts; json: boolean }> = [
  { field: 'volume_layout', key: 'layout', json: true },
  { field: 'volume_color_scale', key: 'colorScale', json: true },
  { field: 'volume_ref', key: 'ref', json: false },
  { field: 'volume_codec', key: 'codec', json: false },
]

interface VolumeTexts {
  layout: string
  colorScale: string
  ref: string
  codec: string
}

export interface VolumeFormState extends VolumeTexts {
  /** The four as the row last held them, `''` for none. */
  saved: VolumeTexts
  /** The rest of the form as the node's check last read it
   *  (`companionKey`), `''` until the form records it. */
  savedCompanion: string
  /** Whether this node stores a volume: false on an edit of a row read
   *  from a database without migration 0063, where the section is not
   *  offered. A new dataset assumes it does. */
  supported: boolean
  /** The link the catalog would give the atlas, as of the last load. */
  atlasUrl: string | null
  /** The node's check of the volume as of the last load
   *  (`volume_errors`): null when the row had none, or since a save
   *  the node has not checked. */
  serverErrors: ReadonlyArray<PublisherValidationError> | null
  /** What a publish would let through but the publisher should fix
   *  (`volume_warnings`), null as `serverErrors` is. */
  serverWarnings: ReadonlyArray<PublisherValidationError> | null
}

/** The form's state for the section, from the row (edit) or empty. */
export function volumeStateFromRow(
  row: PublisherDatasetDetail | undefined,
  check: {
    url?: string | null
    errors?: ReadonlyArray<PublisherValidationError> | null
    warnings?: ReadonlyArray<PublisherValidationError> | null
  } = {},
): VolumeFormState {
  const texts: VolumeTexts = {
    layout: row?.volume_layout ?? '',
    colorScale: row?.volume_color_scale ?? '',
    ref: row?.volume_ref ?? '',
    codec: row?.volume_codec ?? '',
  }
  return {
    ...texts,
    saved: { ...texts },
    savedCompanion: '',
    supported: row === undefined || 'volume_layout' in row,
    atlasUrl: check.url ?? null,
    serverErrors: check.errors ?? null,
    serverWarnings: check.errors == null ? null : check.warnings ?? [],
  }
}

/** Whether the form holds any of a volume. */
export function hasVolumeInput(v: VolumeTexts): boolean {
  return FIELDS.some(f => v[f.key].trim() !== '')
}

/** Whether a field on screen is what the row holds. */
function sameText(text: string, saved: string, json: boolean): boolean {
  const a = text.replace(/\r\n?/g, '\n').trim()
  const b = saved.replace(/\r\n?/g, '\n').trim()
  if (a === b) return true
  if (!json || a === '' || b === '') return false
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b))
  } catch {
    return false
  }
}

/** Whether any of the four differs from the row. */
export function volumeUnsaved(v: VolumeFormState): boolean {
  return FIELDS.some(f => !sameText(v[f.key], v.saved[f.key], f.json))
}

/** The rest of the form as one string, to tell whether it changed
 *  since the node's check read it. */
function companionKey(c: VolumeCompanion): string {
  return JSON.stringify(c)
}

/** Record the rest of the form as the node's check read it: the row's
 *  on load. */
export function markVolumeCompanionSaved(v: VolumeFormState, c: VolumeCompanion): void {
  v.savedCompanion = companionKey(c)
}

/** Whether the node's check no longer describes the form: the volume,
 *  or the rest of the form its rules read, changed since. */
export function volumeCheckStale(v: VolumeFormState, c: VolumeCompanion): boolean {
  return volumeUnsaved(v) || (v.savedCompanion !== '' && companionKey(c) !== v.savedCompanion)
}

/**
 * The volume's part of a save's body: each field that changed, trimmed,
 * or `null` to clear one the row held. A field that did not change is
 * left out, so the stored layout and atlas are never re-sent.
 */
export function volumeBodyFields(v: VolumeFormState): Partial<Record<VolumeField, string | null>> {
  const body: Partial<Record<VolumeField, string | null>> = {}
  for (const f of FIELDS) {
    if (sameText(v[f.key], v.saved[f.key], f.json)) continue
    const value = v[f.key].trim()
    body[f.field] = value === '' ? null : value
  }
  return body
}

/**
 * Record a save that sent `body` with the rest of the form as `c`: what
 * it sent is now the row's. The node's check and the atlas link are of
 * the row before it, so they are dropped when the save changed anything
 * they read, until the next load.
 */
export function markVolumeSaved(v: VolumeFormState, body: Readonly<Record<string, unknown>>, c: VolumeCompanion): void {
  let sent = false
  for (const f of FIELDS) {
    if (!(f.field in body)) continue
    sent = true
    const value = body[f.field]
    v.saved[f.key] = typeof value === 'string' ? value : ''
  }
  if ('volume_ref' in body) v.atlasUrl = null
  if (sent || companionKey(c) !== v.savedCompanion) {
    v.serverErrors = null
    v.serverWarnings = null
  }
  v.savedCompanion = companionKey(c)
}

/**
 * Record an upload of the 2D video, which changed the row outside a
 * save: an image wrote `data_ref`, a video started the transcode whose
 * frame count the duration warning reads. The node's check is of the
 * row before it, so it is dropped until the next load.
 */
export function markVolumeCompanionUploaded(v: VolumeFormState): void {
  v.serverErrors = null
  v.serverWarnings = null
}

/** Whether a field the API names belongs to this section. */
export function isVolumeField(field: string): boolean {
  return field === 'volume' || field.startsWith('volume_')
}

/** The rest of the form, as the volume's rules read it. */
export interface VolumeCompanion {
  format: string
  dataEncoded: boolean
  /** The companion's own colour scale text. */
  colorScale: string
  bbox: { n: string; s: string; w: string; e: string }
  playbackFps: string
  celestialBody: string
  /** The 2D video's `data_ref`: the node's duration warning reads its
   *  frame count. */
  dataRef: string
}

function finite(text: string): number | null {
  const s = text.trim()
  if (s === '') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/** The playback rate as a save would send it: unset, or a number
 *  (NaN for text that is not one, which every rule refuses). */
function playbackFpsOf(c: VolumeCompanion): number | undefined {
  const s = c.playbackFps.trim()
  if (s === '') return undefined
  const n = Number(s)
  return Number.isFinite(n) ? n : Number.NaN
}

/** `volumeRowProblem` against the form as it stands. */
function rowProblem(layout: VolumeLayout, c: VolumeCompanion): VolumeRowProblem | null {
  const n = finite(c.bbox.n)
  const s = finite(c.bbox.s)
  const w = finite(c.bbox.w)
  const e = finite(c.bbox.e)
  const boundingBox: VolumeBox | null = n !== null && s !== null && w !== null && e !== null ? { n, s, w, e } : null
  const servedAsData = c.dataEncoded && parseColorScale(c.colorScale.trim()) !== null
  return volumeRowProblem(layout, {
    boundingBox,
    playbackFps: playbackFpsOf(c),
    celestialBody: c.celestialBody.trim() === '' ? null : c.celestialBody,
    format: c.format,
    renderEncoding: servedAsData ? RENDER_ENCODING_DATA_LUMA : undefined,
  })
}

/** A message the form shows, as its key and the values it names. */
interface Problem {
  key: MessageKey
  params?: Record<string, string | number>
}

function say(p: Problem): string {
  return t(p.key, p.params)
}

/** The frame sizes a reader takes, for the messages that name them. */
function shapes(list: ReadonlyArray<Readonly<{ width: number; height: number }>>): string {
  const sizes = [...list].sort((a, b) => a.width - b.width).map(s => `${s.width} × ${s.height}`) // i18n-exempt: frame sizes, not words
  return formatList(sizes, { type: 'disjunction' })
}

/** The checks the form can make, each `null` when it passes. */
interface VolumeChecks {
  layout: VolumeLayout | null
  layoutProblem: Problem | null
  scaleProblem: Problem | null
  refProblem: Problem | null
  codecProblem: Problem | null
  rowProblem: VolumeRowProblem | null
}

function checkLayout(text: string): { layout: VolumeLayout | null; problem: Problem | null } {
  const raw = text.trim()
  if (raw === '') return { layout: null, problem: { key: 'publisher.datasetForm.volume.layoutRequired' } }
  if (raw.length > VOLUME_LAYOUT_MAX_CHARS) {
    return { layout: null, problem: { key: 'publisher.datasetForm.volume.layoutTooLong', params: { max: VOLUME_LAYOUT_MAX_CHARS } } }
  }
  try {
    JSON.parse(raw)
  } catch {
    return { layout: null, problem: { key: 'publisher.datasetForm.volume.layoutNotJson' } }
  }
  const layout = parseVolumeLayout(raw)
  if (!layout) {
    return {
      layout: null,
      problem: { key: 'publisher.datasetForm.volume.layoutInvalid', params: { shapes: shapes(MEASURED_FRAME_SHAPES) } },
    }
  }
  // What is served is the parse, which the node measures again.
  if (JSON.stringify(layout).length > VOLUME_LAYOUT_MAX_CHARS) {
    return { layout, problem: { key: 'publisher.datasetForm.volume.layoutTooLong', params: { max: VOLUME_LAYOUT_MAX_CHARS } } }
  }
  const dropped = droppedLayoutMembers(raw, layout)
  if (dropped.length > 0) {
    return { layout, problem: { key: 'publisher.datasetForm.volume.layoutDropped', params: { member: dropped[0] } } }
  }
  if (!layout.surfaceTile) return { layout, problem: { key: 'publisher.datasetForm.volume.surfaceMissing' } }
  return { layout, problem: null }
}

function check(v: VolumeTexts, c: VolumeCompanion): VolumeChecks {
  const { layout, problem: layoutProblem } = checkLayout(v.layout)

  const scaleText = v.colorScale.trim()
  const scale = scaleText.length > COLOR_SCALE_MAX_CHARS ? null : parseColorScale(scaleText)
  let scaleProblem: Problem | null = null
  if (scaleText === '') scaleProblem = { key: 'publisher.datasetForm.volume.colorScaleRequired' }
  else if (scaleText.length > COLOR_SCALE_MAX_CHARS) {
    scaleProblem = { key: 'publisher.datasetForm.volume.colorScaleTooLong', params: { max: COLOR_SCALE_MAX_CHARS } }
  } else if (!scale) scaleProblem = { key: 'publisher.datasetForm.encoding.colorScaleInvalid' }
  else if (layout && volumeScaleProblem(layout, scale)) {
    scaleProblem = {
      key: 'publisher.datasetForm.volume.scaleFromZero',
      params: { vmin: String(scale.vmin), vmax: String(scale.vmax) },
    }
  } else if (layout && volumeUnitsProblem(layout, scale)) {
    scaleProblem = { key: 'publisher.datasetForm.volume.mixingRatio', params: { units: scale.units ?? '' } }
  } else if (layout && volumeUnitsMissing(layout, scale)) {
    scaleProblem = { key: 'publisher.datasetForm.volume.unitsRequired' }
  }

  const ref = v.ref.trim()
  let refProblem: Problem | null = null
  if (ref === '') refProblem = { key: 'publisher.datasetForm.volume.refRequired' }
  else if (ref.length > VOLUME_REF_MAX_CHARS) {
    refProblem = { key: 'publisher.datasetForm.volume.refTooLong', params: { max: VOLUME_REF_MAX_CHARS } }
  } else if (!isVolumeRef(ref)) refProblem = { key: 'publisher.datasetForm.volume.refInvalid' }

  const codec = v.codec.trim()
  let codecProblem: Problem | null = null
  if (codec === '') codecProblem = { key: 'publisher.datasetForm.volume.codecRequired' }
  else if (!isVolumeCodecString(codec) || volumeCodecFamily(codec) === null) {
    codecProblem = { key: 'publisher.datasetForm.volume.codecInvalid' }
  }

  return { layout, layoutProblem, scaleProblem, refProblem, codecProblem, rowProblem: layout ? rowProblem(layout, c) : null }
}

/**
 * The volume's items in the publish-readiness checklist, none when the
 * form holds no volume: each of the four checks the form makes, and the
 * node's check of the volume as saved, which a change since makes
 * pending until the next save. Warnings do not hold it back: a publish
 * goes ahead with them.
 */
export function volumeReadinessItems(
  v: VolumeFormState,
  c: VolumeCompanion,
): Array<{ labelKey: MessageKey; ready: boolean }> {
  if (!v.supported || !hasVolumeInput(v)) return []
  const checks = check(v, c)
  return [
    { labelKey: 'publisher.datasetForm.readiness.volumeLayout', ready: checks.layoutProblem === null },
    { labelKey: 'publisher.datasetForm.readiness.volumeColorScale', ready: checks.scaleProblem === null },
    {
      labelKey: 'publisher.datasetForm.readiness.volumeAtlas',
      ready: checks.refProblem === null && checks.codecProblem === null,
    },
    {
      labelKey: 'publisher.datasetForm.readiness.volumeDataset',
      ready: checks.layout !== null && checks.rowProblem === null,
    },
    {
      labelKey: 'publisher.datasetForm.readiness.volumeChecked',
      ready: v.serverErrors !== null && v.serverErrors.length === 0 && !volumeCheckStale(v, c),
    },
  ]
}

// --- the node's words -------------------------------------------------------

/**
 * The form's own message for a problem the node reports, where it has
 * one that needs nothing the node's check alone knows; else null, and
 * the node's text is shown as it came (in English). Keyed by
 * `field/code`.
 */
const SERVER_MESSAGES: Readonly<Record<string, MessageKey>> = {
  'volume_layout/required': 'publisher.datasetForm.volume.layoutRequired',
  'volume_color_scale/required': 'publisher.datasetForm.volume.colorScaleRequired',
  'volume_ref/required': 'publisher.datasetForm.volume.refRequired',
  'volume_codec/required': 'publisher.datasetForm.volume.codecRequired',
  'volume_layout.surfaceTile/required': 'publisher.datasetForm.volume.surfaceMissing',
  'volume_color_scale.units/required': 'publisher.datasetForm.volume.unitsRequired',
  'volume_ref/invalid_ref': 'publisher.datasetForm.volume.refInvalid',
  'volume_ref/unresolved': 'publisher.datasetForm.volume.refUnresolved',
  'volume_ref/unconfigured': 'publisher.datasetForm.volume.refUnconfigured',
  'volume_codec/invalid_value': 'publisher.datasetForm.volume.codecInvalid',
  'volume_codec/unsupported': 'publisher.datasetForm.volume.codecInvalid',
  'volume_color_scale/invalid_value': 'publisher.datasetForm.encoding.colorScaleInvalid',
  'format/volume_companion': 'publisher.datasetForm.volume.rowCompanion',
  'render_encoding/volume_companion': 'publisher.datasetForm.volume.rowCompanion',
  'celestial_body/volume_body': 'publisher.datasetForm.volume.rowBody',
}

/** An element holding a problem the node reported, in the form's words
 *  where it has them. */
function serverMessage(tag: string, className: string, error: PublisherValidationError): HTMLElement {
  const key = SERVER_MESSAGES[`${error.field}/${error.code}`]
  if (key) return el(tag, className, t(key))
  if (error.field === 'volume_layout' && error.code === 'invalid_value') {
    return el(tag, className, t('publisher.datasetForm.volume.layoutInvalid', { shapes: shapes(MEASURED_FRAME_SHAPES) }))
  }
  if (error.field.startsWith('volume_layout.') && error.code === 'invalid_value') {
    return el(tag, className, t('publisher.datasetForm.volume.layoutDropped', { member: error.field.slice('volume_layout.'.length) }))
  }
  const node = el(tag, className, error.message)
  node.lang = 'en'
  return node
}

// --- the card ----------------------------------------------------------------

function el(tag: string, className?: string, text?: string): HTMLElement {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** Kilometres in a degree of latitude, on a sphere of the mean radius. */
const KM_PER_DEGREE = (Math.PI * 6371) / 180

function km(value: number): string {
  return formatNumber(value, { maximumFractionDigits: 1 })
}

function metres(value: number): string {
  return formatNumber(value, { maximumFractionDigits: 0 })
}

function latitude(value: number): string {
  return t(value < 0 ? 'publisher.datasetForm.volume.degreesSouth' : 'publisher.datasetForm.volume.degreesNorth', {
    value: formatNumber(Math.abs(value), { maximumFractionDigits: 1 }),
  })
}

/** Rates that hold each atlas frame a whole number of output frames
 *  at `framesPerStep`: whole ones at most 10 a second where there are
 *  any, else the first few with at most two decimals. */
export function suggestedPlaybackRates(framesPerStep: number): number[] {
  const rates: number[] = []
  for (let k = 1; k <= 120; k++) {
    const r = DATA_VIDEO_OUTPUT_FPS / (framesPerStep * k)
    if (Math.abs(r * 100 - Math.round(r * 100)) < 1e-9 && r <= 10) rates.push(r)
  }
  const whole = rates.filter(r => Number.isInteger(r))
  return (whole.length >= 2 ? whole : rates).slice(0, 4)
}

interface PlanRow { label: MessageKey; value: string; problem?: boolean }

/** The plan the layout packs, as label and value rows. A problem the
 *  card names in full elsewhere is named here in a word. */
function planRows(layout: VolumeLayout, c: VolumeCompanion): PlanRow[] {
  const { frame, grid, tile, box, levels, framesPerStep } = layout
  const midLat = (box.n + box.s) / 2
  const ew = (boxWidthDeg(box) / tile.width) * KM_PER_DEGREE * Math.cos((midLat * Math.PI) / 180)
  const ns = ((box.n - box.s) / tile.height) * KM_PER_DEGREE
  const low = levels[0].heightM
  const high = levels[levels.length - 1].heightM
  const fps = playbackFpsOf(c)
  const copies = volumeHeldCopies(fps, framesPerStep)
  const encodable = TRANSCODED_ATLAS_SHAPES.some(s => s.width === frame.width && s.height === frame.height)
  const rate = fps ?? DATA_VIDEO_OUTPUT_FPS
  return [
    {
      label: 'publisher.datasetForm.volume.plan.frame',
      value: t('publisher.datasetForm.volume.plan.frameValue', { width: frame.width, height: frame.height }),
    },
    {
      label: 'publisher.datasetForm.volume.plan.slots',
      value: t('publisher.datasetForm.volume.plan.slotsValue', {
        cols: grid.cols,
        rows: grid.rows,
        width: tile.width,
        height: tile.height,
      }),
    },
    {
      label: 'publisher.datasetForm.volume.plan.framesPerStep',
      value: formatNumber(framesPerStep),
    },
    {
      label: 'publisher.datasetForm.volume.plan.levels',
      value: plural(
        levels.length,
        {
          one: 'publisher.datasetForm.volume.plan.levelsValue.one',
          other: 'publisher.datasetForm.volume.plan.levelsValue.other',
        },
        { low: metres(low), high: metres(high) },
      ),
    },
    {
      label: 'publisher.datasetForm.volume.plan.texel',
      value: t('publisher.datasetForm.volume.plan.texelValue', { ew: km(ew), ns: km(ns), lat: latitude(midLat) }),
    },
    {
      label: 'publisher.datasetForm.volume.plan.ground',
      value: t(layout.surfaceTile
        ? 'publisher.datasetForm.volume.plan.groundIncluded'
        : 'publisher.datasetForm.volume.plan.groundMissing'),
      problem: !layout.surfaceTile,
    },
    {
      label: 'publisher.datasetForm.volume.plan.timing',
      value: copies !== null
        ? plural(
          rate,
          {
            one: 'publisher.datasetForm.volume.plan.timingValue.one',
            other: 'publisher.datasetForm.volume.plan.timingValue.other',
          },
          { fps: formatNumber(rate), copies: formatNumber(copies), output: DATA_VIDEO_OUTPUT_FPS },
        )
        : t('publisher.datasetForm.volume.plan.timingNotWhole', {
          output: DATA_VIDEO_OUTPUT_FPS,
          fps: Number.isNaN(fps) ? c.playbackFps.trim() : formatNumber(rate),
          frames: framesPerStep,
        }),
      problem: copies === null,
    },
    {
      label: 'publisher.datasetForm.volume.plan.encoding',
      value: encodable
        ? t('publisher.datasetForm.volume.plan.encodeHere')
        : t('publisher.datasetForm.volume.plan.encodeElsewhere', { shapes: shapes(TRANSCODED_ATLAS_SHAPES) }),
    },
  ]
}

/** What the dataset must change to carry the volume, in full. */
function rowProblemText(problem: VolumeRowProblem, layout: VolumeLayout, c: VolumeCompanion): string {
  switch (problem) {
    case 'box':
      // As typed into the box fields: signed, and in full, since the
      // rule is exact equality.
      return t('publisher.datasetForm.volume.rowBox', {
        n: String(layout.box.n),
        s: String(layout.box.s),
        w: String(layout.box.w),
        e: String(layout.box.e),
      })
    case 'timing':
      return t('publisher.datasetForm.volume.rowTiming', {
        output: DATA_VIDEO_OUTPUT_FPS,
        fps: c.playbackFps.trim() === '' ? formatNumber(DATA_VIDEO_OUTPUT_FPS) : c.playbackFps.trim(),
        frames: layout.framesPerStep,
        examples: formatList(suggestedPlaybackRates(layout.framesPerStep).map(r => formatNumber(r)), { type: 'disjunction' }),
      })
    case 'companion':
      return t('publisher.datasetForm.volume.rowCompanion')
    case 'celestial-body':
      return t('publisher.datasetForm.volume.rowBody')
  }
}

interface FieldParts {
  wrap: HTMLElement
  control: HTMLTextAreaElement | HTMLInputElement
  status: HTMLElement
  /** The refused save's errors for the field, or null; hidden once the
   *  field no longer holds what that save sent. */
  serverList: HTMLElement | null
  /** The ids that always describe the control (help, status); the
   *  errors' id joins them only while they show. */
  describedBy: string[]
}

function field(opts: {
  id: string
  labelKey: MessageKey
  multiline: boolean
  value: string
  helpKey: MessageKey
  errors: PublisherValidationError[]
  /** Placed after the status line, before the errors. */
  extra?: HTMLElement
}): FieldParts {
  const wrap = el('div', 'publisher-form-field')
  const label = document.createElement('label')
  label.className = 'publisher-form-label'
  label.htmlFor = opts.id
  label.textContent = t(opts.labelKey)
  wrap.appendChild(label)

  let control: HTMLTextAreaElement | HTMLInputElement
  if (opts.multiline) {
    const textarea = document.createElement('textarea')
    textarea.className = 'publisher-form-textarea publisher-volume-json'
    textarea.rows = 8
    control = textarea
  } else {
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'publisher-form-input'
    control = input
  }
  control.id = opts.id
  control.value = opts.value
  control.spellcheck = false
  control.setAttribute('autocomplete', 'off')
  wrap.appendChild(control)

  const help = el('p', 'publisher-form-help', t(opts.helpKey))
  help.id = `${opts.id}-help`
  wrap.appendChild(help)
  const status = el('p', 'publisher-form-help')
  status.id = `${opts.id}-status`
  wrap.appendChild(status)
  if (opts.extra) wrap.appendChild(opts.extra)
  const described = [help.id, status.id]
  let serverList: HTMLElement | null = null
  if (opts.errors.length > 0) {
    // As the form's other fields carry a save's errors.
    serverList = el('div')
    serverList.id = `${opts.id}-err`
    serverList.setAttribute('role', 'alert')
    described.push(serverList.id)
    for (const error of opts.errors) serverList.appendChild(serverMessage('p', 'publisher-form-error', error))
    wrap.appendChild(serverList)
  }
  control.setAttribute('aria-describedby', described.join(' '))
  return { wrap, control, status, serverList, describedBy: [help.id, status.id] }
}

/** The write errors for one field, its dotted members included. */
function fieldErrors(errors: ReadonlyArray<PublisherValidationError>, name: VolumeField): PublisherValidationError[] {
  return errors.filter(e => e.field === name || e.field.startsWith(`${name}.`))
}

/** Paint a status line: a problem (error styling) or a note. */
function paintStatus(status: HTMLElement, problem: string | null, note: string): void {
  status.className = problem ? 'publisher-form-error' : 'publisher-form-help'
  status.textContent = problem ?? note
}

/**
 * The section's card. Typing repaints the card's own status lines and
 * plan in place (a re-render would take focus out of the field);
 * leaving a field also marks it invalid or not and calls `onCommit`,
 * which repaints the readiness checklist. `companion` is read at each
 * paint, so the plan's timing and the dataset checks follow the rest
 * of the form.
 */
export function volumeCard(opts: {
  state: VolumeFormState
  companion: () => VolumeCompanion
  errors: ReadonlyArray<PublisherValidationError>
  onCommit: () => void
  /** Given the card's repaint, for the form to call when a field
   *  outside the card that the volume's rules read changes. */
  bindRepaint?: (repaint: () => void) => void
}): HTMLElement {
  const { state } = opts
  const card = el('section', 'publisher-card publisher-glass publisher-form-card publisher-volume-card')
  card.appendChild(el('h2', 'publisher-card-heading', t('publisher.datasetForm.section.volume')))
  card.appendChild(el('p', 'publisher-form-help', t('publisher.datasetForm.volume.intro')))

  const layoutField = field({
    id: 'dataset-volume-layout',
    labelKey: 'publisher.datasetForm.volume.layoutLabel',
    multiline: true,
    value: state.layout,
    helpKey: 'publisher.datasetForm.volume.layoutHelp',
    errors: fieldErrors(opts.errors, 'volume_layout'),
  })
  card.appendChild(layoutField.wrap)

  const scaleField = field({
    id: 'dataset-volume-color-scale',
    labelKey: 'publisher.datasetForm.volume.colorScaleLabel',
    multiline: true,
    value: state.colorScale,
    helpKey: 'publisher.datasetForm.volume.colorScaleHelp',
    errors: fieldErrors(opts.errors, 'volume_color_scale'),
  })
  card.appendChild(scaleField.wrap)

  // The atlas link is built once and shown or hidden, never rebuilt: a
  // link replaced under a click or a Shift+Tab loses it.
  const atlasLine = el('p', 'publisher-form-help publisher-volume-atlas')
  atlasLine.hidden = true
  atlasLine.appendChild(document.createTextNode(`${t('publisher.datasetForm.volume.atlasLink')} `))
  const atlasLink = document.createElement('a')
  atlasLink.className = 'publisher-volume-atlas-link'
  atlasLink.target = '_blank'
  atlasLink.rel = 'noopener noreferrer'
  atlasLine.appendChild(atlasLink)
  const newTab = el('span', 'sr-only', ` ${t('chat.voiceNotice.newTab')}`)
  atlasLine.appendChild(newTab)

  const refField = field({
    id: 'dataset-volume-ref',
    labelKey: 'publisher.datasetForm.volume.refLabel',
    multiline: false,
    value: state.ref,
    helpKey: 'publisher.datasetForm.volume.refHelp',
    errors: fieldErrors(opts.errors, 'volume_ref'),
    extra: atlasLine,
  })
  card.appendChild(refField.wrap)

  const codecField = field({
    id: 'dataset-volume-codec',
    labelKey: 'publisher.datasetForm.volume.codecLabel',
    multiline: false,
    value: state.codec,
    helpKey: 'publisher.datasetForm.volume.codecHelp',
    errors: fieldErrors(opts.errors, 'volume_codec'),
  })
  card.appendChild(codecField.wrap)

  // After the fields, so the plan's heading does not take them in.
  const plan = el('div', 'publisher-volume-plan')
  card.appendChild(plan)
  const fit = el('div', 'publisher-volume-fit')
  card.appendChild(fit)
  const nodeCheck = el('div', 'publisher-volume-check')
  card.appendChild(nodeCheck)

  const fields: Array<{ parts: FieldParts; key: keyof VolumeTexts; sent: string }> = [
    { parts: layoutField, key: 'layout', sent: state.layout },
    { parts: scaleField, key: 'colorScale', sent: state.colorScale },
    { parts: refField, key: 'ref', sent: state.ref },
    { parts: codecField, key: 'codec', sent: state.codec },
  ]

  /** Each field's own problem, as last painted. */
  const problems: Record<keyof VolumeTexts, boolean> = { layout: false, colorScale: false, ref: false, codec: false }

  const paint = (): void => {
    const c = opts.companion()
    const checks = check(state, c)
    const has = hasVolumeInput(state)

    const layoutProblem = has ? checks.layoutProblem : null
    paintStatus(
      layoutField.status,
      layoutProblem ? say(layoutProblem) : null,
      checks.layout ? t('publisher.datasetForm.volume.layoutValid') : '',
    )

    const scale = parseColorScale(state.colorScale.trim())
    const scaleProblem = has ? checks.scaleProblem : null
    paintStatus(
      scaleField.status,
      scaleProblem ? say(scaleProblem) : null,
      scale
        ? t('publisher.datasetForm.encoding.colorScaleValid', {
          stops: scale.stops.length,
          vmin: String(scale.vmin),
          vmax: String(scale.vmax),
          units: scale.units ?? '—', // i18n-exempt: an em dash placeholder, not a word
        })
        : '',
    )

    const refProblem = has ? checks.refProblem : null
    paintStatus(refField.status, refProblem ? say(refProblem) : null, '')
    const url = state.atlasUrl
    const showLink = checks.refProblem === null
      && isAtlasLinkWithoutUserinfo(url)
      && sameText(state.ref, state.saved.ref, false)
    atlasLine.hidden = !showLink
    if (showLink && atlasLink.getAttribute('href') !== url) {
      atlasLink.href = url
      atlasLink.textContent = url
    }

    const codecProblem = has ? checks.codecProblem : null
    paintStatus(
      codecField.status,
      codecProblem ? say(codecProblem) : null,
      isVolumeCodecString(state.codec.trim()) && volumeCodecFamily(state.codec.trim()) === 'hevc'
        ? t('publisher.datasetForm.volume.codecHevc')
        : '',
    )
    problems.layout = layoutProblem !== null
    problems.colorScale = scaleProblem !== null
    problems.ref = refProblem !== null
    problems.codec = codecProblem !== null

    plan.replaceChildren()
    if (checks.layout) {
      plan.appendChild(el('h3', 'publisher-form-subheading', t('publisher.datasetForm.volume.plan.heading')))
      const dl = document.createElement('dl')
      dl.className = 'publisher-volume-plan-rows'
      for (const row of planRows(checks.layout, c)) {
        dl.appendChild(el('dt', undefined, t(row.label)))
        dl.appendChild(el('dd', row.problem ? 'publisher-form-error' : undefined, row.value))
      }
      plan.appendChild(dl)
    }

    fit.replaceChildren()
    if (has && checks.layout && checks.rowProblem) {
      fit.appendChild(el('h3', 'publisher-form-subheading', t('publisher.datasetForm.volume.fitHeading')))
      fit.appendChild(el('p', 'publisher-form-error', rowProblemText(checks.rowProblem, checks.layout, c)))
    }
    nodeCheck.replaceChildren(...nodeCheckParts(state, c))
  }

  /** Mark each field invalid while it shows a problem, or still holds
   *  what a refused save sent; a save's errors go once it does not,
   *  from the field's description too, since a hidden element that
   *  `aria-describedby` names is still read out. */
  const markInvalid = (): void => {
    for (const f of fields) {
      const list = f.parts.serverList
      const stillSent = list !== null && state[f.key] === f.sent
      if (list) {
        list.hidden = !stillSent
        const ids = stillSent ? [...f.parts.describedBy, list.id] : f.parts.describedBy
        f.parts.control.setAttribute('aria-describedby', ids.join(' '))
      }
      if (problems[f.key] || stillSent) f.parts.control.setAttribute('aria-invalid', 'true')
      else f.parts.control.removeAttribute('aria-invalid')
    }
  }

  for (const f of fields) {
    const control = f.parts.control
    control.addEventListener('input', () => {
      state[f.key] = control.value
      paint()
    })
    control.addEventListener('change', () => {
      state[f.key] = control.value
      paint()
      markInvalid()
      opts.onCommit()
    })
  }

  paint()
  markInvalid()
  opts.bindRepaint?.(paint)
  return card
}

/** The node's check of the volume as last saved, whether the form has
 *  changed what it read since, and what it would let through. */
function nodeCheckParts(state: VolumeFormState, c: VolumeCompanion): HTMLElement[] {
  if (state.serverErrors === null && !hasVolumeInput(state)) return []
  const parts = [el('h3', 'publisher-form-subheading', t('publisher.datasetForm.volume.checkHeading'))]
  if (state.serverErrors === null) {
    parts.push(el('p', 'publisher-form-help', t('publisher.datasetForm.volume.checkPending')))
    return parts
  }
  if (volumeCheckStale(state, c)) {
    parts.push(el('p', 'publisher-form-help', t('publisher.datasetForm.volume.checkUnsaved')))
  }
  if (state.serverErrors.length === 0) {
    parts.push(el('p', 'publisher-form-help', t('publisher.datasetForm.volume.checkPasses')))
  } else {
    parts.push(el('p', 'publisher-form-help', t('publisher.datasetForm.volume.checkRefuses')))
    const list = el('ul', 'publisher-volume-check-list')
    for (const error of state.serverErrors) list.appendChild(serverMessage('li', 'publisher-form-error', error))
    parts.push(list)
  }
  const warnings = state.serverWarnings ?? []
  if (warnings.length > 0) {
    parts.push(el('p', 'publisher-form-help', t('publisher.datasetForm.volume.checkWarns')))
    const list = el('ul', 'publisher-volume-check-list')
    for (const warning of warnings) list.appendChild(serverMessage('li', 'publisher-volume-warning', warning))
    parts.push(list)
  }
  return parts
}

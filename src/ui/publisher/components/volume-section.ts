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
 * the layout through `volumeScaleProblem` and `volumeUnitsProblem`, the
 * codec through `isVolumeCodecString`, a `url:` atlas through
 * `isAtlasLink`, and the volume against the rest of the form through
 * `volumeRowProblem`: the functions the serializer and the publish API
 * run, so the form cannot pass what they refuse. What only the node can
 * check, an `r2:` atlas resolving and a node-encoded atlas still as long
 * as its companion, arrives as the publisher GET's `volume_errors` and
 * is shown as of the last save.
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
import { formatNumber } from '../../../i18n/format'
import type { PublisherValidationError } from '../api'
import type { PublisherDatasetDetail } from '../types'
import { parseColorScale, RENDER_ENCODING_DATA_LUMA } from '../../../types/color-scale'
import { TRANSCODED_ATLAS_SHAPES } from '../../../types/volume-atlas'
import { boxWidthDeg, parseVolumeLayout, type VolumeBox, type VolumeLayout } from '../../../types/volume-layout'
import {
  isAtlasLink,
  isVolumeCodecString,
  volumeCodecFamily,
  volumeHeldCopies,
  volumeRowProblem,
  volumeScaleProblem,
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
  /** Whether this node stores a volume: false on an edit of a row read
   *  from a database without migration 0063, where the section is not
   *  offered. A new dataset assumes it does. */
  supported: boolean
  /** The atlas as the catalog links it, as of the last load. */
  atlasUrl: string | null
  /** The node's check of the volume as of the last load
   *  (`volume_errors`): null when the row had none. */
  serverErrors: ReadonlyArray<PublisherValidationError> | null
}

/** The form's state for the section, from the row (edit) or empty. */
export function volumeStateFromRow(
  row: PublisherDatasetDetail | undefined,
  atlasUrl: string | null | undefined,
  serverErrors: ReadonlyArray<PublisherValidationError> | null | undefined,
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
    supported: row === undefined || 'volume_layout' in row,
    atlasUrl: atlasUrl ?? null,
    serverErrors: serverErrors ?? null,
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

/** Record a save that sent `body`: what it sent is now the row's. */
export function markVolumeSaved(v: VolumeFormState, body: Readonly<Record<string, unknown>>): void {
  for (const f of FIELDS) {
    if (!(f.field in body)) continue
    const sent = body[f.field]
    v.saved[f.key] = typeof sent === 'string' ? sent : ''
  }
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

/** `volumeRowProblem` against the form as a save would send it. */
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

/** The checks the form can make, each `null` when it passes. */
interface VolumeChecks {
  layout: VolumeLayout | null
  layoutProblem: MessageKey | null
  scaleProblem: MessageKey | null
  atlasProblem: MessageKey | null
  rowProblem: VolumeRowProblem | null
}

function check(v: VolumeTexts, c: VolumeCompanion): VolumeChecks {
  const layout = parseVolumeLayout(v.layout.trim())
  let layoutProblem: MessageKey | null = null
  if (v.layout.trim() === '') layoutProblem = 'publisher.datasetForm.volume.layoutRequired'
  else if (!layout) layoutProblem = 'publisher.datasetForm.volume.layoutInvalid'
  else if (!layout.surfaceTile) layoutProblem = 'publisher.datasetForm.volume.surfaceMissing'

  const scale = parseColorScale(v.colorScale.trim())
  let scaleProblem: MessageKey | null = null
  if (v.colorScale.trim() === '') scaleProblem = 'publisher.datasetForm.volume.colorScaleRequired'
  else if (!scale) scaleProblem = 'publisher.datasetForm.encoding.colorScaleInvalid'
  else if (layout && volumeScaleProblem(layout, scale)) scaleProblem = 'publisher.datasetForm.volume.scaleFromZero'
  else if (layout && volumeUnitsProblem(layout, scale)) scaleProblem = 'publisher.datasetForm.volume.mixingRatio'

  let atlasProblem: MessageKey | null = null
  const ref = v.ref.trim()
  const codec = v.codec.trim()
  if (ref === '') atlasProblem = 'publisher.datasetForm.volume.refRequired'
  else if (!refShapeOk(ref)) atlasProblem = 'publisher.datasetForm.volume.refInvalid'
  else if (codec === '') atlasProblem = 'publisher.datasetForm.volume.codecRequired'
  else if (volumeCodecFamily(codec) === null) atlasProblem = 'publisher.datasetForm.volume.codecInvalid'

  return { layout, layoutProblem, scaleProblem, atlasProblem, rowProblem: layout ? rowProblem(layout, c) : null }
}

/** An `r2:` key, or a `url:` atlas link a reader would take. Whether an
 *  `r2:` key resolves is the node's to say. */
function refShapeOk(ref: string): boolean {
  if (ref.startsWith('r2:')) return ref.length > 'r2:'.length && !/\s/.test(ref)
  if (ref.startsWith('url:')) return isAtlasLink(ref.slice('url:'.length))
  return false
}

/**
 * The volume's items in the publish-readiness checklist, none when the
 * form holds no volume: each of the four checks the form makes, and the
 * node's check of the volume as saved, which a change since makes
 * pending until the next save.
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
    { labelKey: 'publisher.datasetForm.readiness.volumeAtlas', ready: checks.atlasProblem === null },
    {
      labelKey: 'publisher.datasetForm.readiness.volumeDataset',
      ready: checks.layout !== null && checks.rowProblem === null,
    },
    {
      labelKey: 'publisher.datasetForm.readiness.volumeChecked',
      ready: v.serverErrors !== null && v.serverErrors.length === 0 && !volumeUnsaved(v),
    },
  ]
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

/** The plan the layout packs, as label and value rows. */
function planRows(layout: VolumeLayout, c: VolumeCompanion): Array<{ label: MessageKey; value: string; problem?: boolean }> {
  const { frame, grid, tile, box, levels, framesPerStep } = layout
  const midLat = (box.n + box.s) / 2
  const ew = (boxWidthDeg(box) / tile.width) * KM_PER_DEGREE * Math.cos((midLat * Math.PI) / 180)
  const ns = ((box.n - box.s) / tile.height) * KM_PER_DEGREE
  const low = levels[0].heightM
  const high = levels[levels.length - 1].heightM
  const fps = playbackFpsOf(c)
  const copies = volumeHeldCopies(fps, framesPerStep)
  const encodable = TRANSCODED_ATLAS_SHAPES.some(s => s.width === frame.width && s.height === frame.height)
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
      value: t('publisher.datasetForm.volume.plan.texelValue', {
        ew: km(ew),
        ns: km(ns),
        lat: formatNumber(midLat, { maximumFractionDigits: 1 }),
      }),
    },
    {
      label: 'publisher.datasetForm.volume.plan.ground',
      value: layout.surfaceTile
        ? t('publisher.datasetForm.volume.plan.groundIncluded')
        : t('publisher.datasetForm.volume.surfaceMissing'),
      problem: !layout.surfaceTile,
    },
    {
      label: 'publisher.datasetForm.volume.plan.timing',
      value: copies !== null
        ? plural(
          fps ?? DATA_VIDEO_OUTPUT_FPS,
          {
            one: 'publisher.datasetForm.volume.plan.timingValue.one',
            other: 'publisher.datasetForm.volume.plan.timingValue.other',
          },
          {
            fps: formatNumber(fps ?? DATA_VIDEO_OUTPUT_FPS),
            copies: formatNumber(copies),
            output: DATA_VIDEO_OUTPUT_FPS,
          },
        )
        : t('publisher.datasetForm.volume.timingProblem', {
          fps: Number.isNaN(fps) ? c.playbackFps.trim() : formatNumber(typeof fps === 'number' ? fps : DATA_VIDEO_OUTPUT_FPS),
          frames: framesPerStep,
          output: DATA_VIDEO_OUTPUT_FPS,
        }),
      problem: copies === null,
    },
    {
      label: 'publisher.datasetForm.volume.plan.encoding',
      value: encodable
        ? t('publisher.datasetForm.volume.plan.encodeHere')
        : t('publisher.datasetForm.volume.plan.encodeElsewhere', {
          shapes: TRANSCODED_ATLAS_SHAPES.map(s => `${s.width} × ${s.height}`).join(', '), // i18n-exempt: frame sizes, not words
        }),
    },
  ]
}

const ROW_PROBLEM_KEYS: Readonly<Record<VolumeRowProblem, MessageKey>> = {
  companion: 'publisher.datasetForm.volume.rowCompanion',
  box: 'publisher.datasetForm.volume.rowBox',
  'celestial-body': 'publisher.datasetForm.volume.rowBody',
  timing: 'publisher.datasetForm.volume.rowTiming',
}

function formatBox(box: VolumeBox): string {
  const lat = (v: number) => t(v < 0 ? 'publisher.datasetForm.volume.degreesSouth' : 'publisher.datasetForm.volume.degreesNorth', {
    value: formatNumber(Math.abs(v), { maximumFractionDigits: 4 }),
  })
  const lon = (v: number) => t(v < 0 ? 'publisher.datasetForm.volume.degreesWest' : 'publisher.datasetForm.volume.degreesEast', {
    value: formatNumber(Math.abs(v), { maximumFractionDigits: 4 }),
  })
  return t('publisher.datasetForm.volume.boxValue', { s: lat(box.s), n: lat(box.n), w: lon(box.w), e: lon(box.e) })
}

/** The write errors for one field, its dotted members included. */
function fieldErrors(errors: ReadonlyArray<PublisherValidationError>, field: VolumeField): PublisherValidationError[] {
  return errors.filter(e => e.field === field || e.field.startsWith(`${field}.`))
}

interface FieldParts {
  wrap: HTMLElement
  control: HTMLTextAreaElement | HTMLInputElement
  status: HTMLElement
}

function field(opts: {
  id: string
  labelKey: MessageKey
  multiline: boolean
  value: string
  placeholderKey: MessageKey
  helpKey?: MessageKey
  errors: PublisherValidationError[]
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
  control.placeholder = t(opts.placeholderKey)
  control.spellcheck = false
  control.setAttribute('autocomplete', 'off')
  wrap.appendChild(control)

  const described: string[] = []
  if (opts.helpKey) {
    const help = el('p', 'publisher-form-help', t(opts.helpKey))
    help.id = `${opts.id}-help`
    described.push(help.id)
    wrap.appendChild(help)
  }
  const status = el('p', 'publisher-form-help')
  status.id = `${opts.id}-status`
  described.push(status.id)
  wrap.appendChild(status)
  if (opts.errors.length > 0) {
    control.setAttribute('aria-invalid', 'true')
    const list = el('div')
    list.id = `${opts.id}-err`
    described.push(list.id)
    for (const error of opts.errors) list.appendChild(el('p', 'publisher-form-error', error.message))
    wrap.appendChild(list)
  }
  control.setAttribute('aria-describedby', described.join(' '))
  return { wrap, control, status }
}

/** Paint a status line: a problem (error styling) or a note. */
function paintStatus(status: HTMLElement, problem: string | null, note: string): void {
  status.className = problem ? 'publisher-form-error' : 'publisher-form-help'
  status.textContent = problem ?? note
}

/**
 * The section's card. Typing repaints the card's own status lines and
 * plan in place (a re-render would take focus out of the field);
 * leaving a field calls `onCommit`, which repaints the readiness
 * checklist. `companion` is read at each paint, so the plan's timing
 * and the dataset checks follow the rest of the form.
 */
export function volumeCard(opts: {
  state: VolumeFormState
  companion: () => VolumeCompanion
  errors: ReadonlyArray<PublisherValidationError>
  onCommit: () => void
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
    placeholderKey: 'publisher.datasetForm.volume.layoutPlaceholder',
    errors: fieldErrors(opts.errors, 'volume_layout'),
  })
  card.appendChild(layoutField.wrap)

  const plan = el('div', 'publisher-volume-plan')
  card.appendChild(plan)

  const scaleField = field({
    id: 'dataset-volume-color-scale',
    labelKey: 'publisher.datasetForm.volume.colorScaleLabel',
    multiline: true,
    value: state.colorScale,
    placeholderKey: 'publisher.datasetForm.volume.colorScalePlaceholder',
    errors: fieldErrors(opts.errors, 'volume_color_scale'),
  })
  card.appendChild(scaleField.wrap)

  const refField = field({
    id: 'dataset-volume-ref',
    labelKey: 'publisher.datasetForm.volume.refLabel',
    multiline: false,
    value: state.ref,
    placeholderKey: 'publisher.datasetForm.volume.refPlaceholder',
    helpKey: 'publisher.datasetForm.volume.refHelp',
    errors: fieldErrors(opts.errors, 'volume_ref'),
  })
  card.appendChild(refField.wrap)

  const codecField = field({
    id: 'dataset-volume-codec',
    labelKey: 'publisher.datasetForm.volume.codecLabel',
    multiline: false,
    value: state.codec,
    placeholderKey: 'publisher.datasetForm.volume.codecPlaceholder',
    helpKey: 'publisher.datasetForm.volume.codecHelp',
    errors: fieldErrors(opts.errors, 'volume_codec'),
  })
  card.appendChild(codecField.wrap)

  const fit = el('div', 'publisher-volume-fit')
  card.appendChild(fit)
  const nodeCheck = el('div', 'publisher-volume-check')
  card.appendChild(nodeCheck)

  const paint = (): void => {
    const c = opts.companion()
    const checks = check(state, c)
    const has = hasVolumeInput(state)
    paintStatus(
      layoutField.status,
      has && checks.layoutProblem ? t(checks.layoutProblem) : null,
      checks.layout ? t('publisher.datasetForm.volume.layoutValid') : '',
    )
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

    const scale = parseColorScale(state.colorScale.trim())
    paintStatus(
      scaleField.status,
      has && checks.scaleProblem ? t(checks.scaleProblem) : null,
      scale
        ? t('publisher.datasetForm.encoding.colorScaleValid', {
          stops: scale.stops.length,
          vmin: String(scale.vmin),
          vmax: String(scale.vmax),
          units: scale.units ?? '—', // i18n-exempt: an em dash placeholder, not a word
        })
        : '',
    )

    const refProblem = checks.atlasProblem === 'publisher.datasetForm.volume.refRequired'
      || checks.atlasProblem === 'publisher.datasetForm.volume.refInvalid'
    paintStatus(refField.status, has && refProblem ? t(checks.atlasProblem!) : null, '')
    if (!refProblem && state.atlasUrl && sameText(state.ref, state.saved.ref, false)) {
      refField.status.replaceChildren(document.createTextNode(`${t('publisher.datasetForm.volume.atlasLink')} `))
      const link = document.createElement('a')
      link.href = state.atlasUrl
      link.textContent = state.atlasUrl
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.className = 'publisher-volume-atlas-link'
      refField.status.appendChild(link)
    }
    const codecProblem = !refProblem && checks.atlasProblem !== null
    paintStatus(
      codecField.status,
      has && codecProblem ? t(checks.atlasProblem!) : null,
      isVolumeCodecString(state.codec.trim()) && volumeCodecFamily(state.codec.trim()) === 'hevc'
        ? t('publisher.datasetForm.volume.codecHevc')
        : '',
    )

    fit.replaceChildren()
    if (has && checks.layout && checks.rowProblem) {
      fit.appendChild(el('h3', 'publisher-form-subheading', t('publisher.datasetForm.volume.fitHeading')))
      const text = checks.rowProblem === 'box'
        ? t(ROW_PROBLEM_KEYS.box, { box: formatBox(checks.layout.box) })
        : checks.rowProblem === 'timing'
          ? t(ROW_PROBLEM_KEYS.timing, {
            fps: c.playbackFps.trim() === '' ? formatNumber(DATA_VIDEO_OUTPUT_FPS) : c.playbackFps.trim(),
            frames: checks.layout.framesPerStep,
            output: DATA_VIDEO_OUTPUT_FPS,
          })
          : t(ROW_PROBLEM_KEYS[checks.rowProblem])
      fit.appendChild(el('p', 'publisher-form-error', text))
    }
    nodeCheck.replaceChildren(...nodeCheckParts(state))
  }

  const wire = (control: HTMLTextAreaElement | HTMLInputElement, key: keyof VolumeTexts): void => {
    control.addEventListener('input', () => {
      state[key] = control.value
      paint()
    })
    control.addEventListener('change', () => {
      state[key] = control.value
      paint()
      opts.onCommit()
    })
  }
  wire(layoutField.control, 'layout')
  wire(scaleField.control, 'colorScale')
  wire(refField.control, 'ref')
  wire(codecField.control, 'codec')

  paint()
  return card
}

/** The node's check of the volume as last saved, and whether the
 *  form has changed it since. */
function nodeCheckParts(state: VolumeFormState): HTMLElement[] {
  if (state.serverErrors === null) return []
  const parts = [el('h3', 'publisher-form-subheading', t('publisher.datasetForm.volume.checkHeading'))]
  if (volumeUnsaved(state)) {
    parts.push(el('p', 'publisher-form-help', t('publisher.datasetForm.volume.checkUnsaved')))
  }
  if (state.serverErrors.length === 0) {
    parts.push(el('p', 'publisher-form-help', t('publisher.datasetForm.volume.checkPasses')))
    return parts
  }
  parts.push(el('p', 'publisher-form-help', t('publisher.datasetForm.volume.checkRefuses')))
  const list = el('ul', 'publisher-volume-check-list')
  for (const error of state.serverErrors) list.appendChild(el('li', 'publisher-form-error', error.message))
  parts.push(list)
  return parts
}

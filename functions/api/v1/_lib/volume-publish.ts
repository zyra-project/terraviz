// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The publish API's check of a dataset's 3D volume, the four columns
 * together and against the row (Phase 4b of
 * `docs/VOLUMETRIC_PHASE4_PLAN.md`; the rules are
 * `docs/protocol/VOLUME.md`).
 *
 * **Nothing a node accepts is withheld on read.** The serializer omits
 * a volume it cannot serve, and the dataset shows its 2D companion: a
 * safe failure, and a silent one. So whenever a volume goes live, at
 * publish and at every edit of a published dataset that touches what
 * the rules read and changes one, the write is refused unless the
 * serializer would serve it. The check runs the serializer's own inspection
 * (`inspectVolume`), with the resolver the catalog uses, rather than a
 * copy of its rules, so the two cannot drift.
 *
 * **And a little more than the serializer asks.** Three rules hold only
 * at publish, since a reader cannot repair what they catch and refusing
 * there would only hide a volume another node chose to serve:
 *
 * - **A surface tile** (`docs/VOLUMETRIC_DATA_PLAN.md` open question
 *   15, decided 12 December 2026). Without the ground's height the
 *   floor cannot follow the terrain, and the volume is drawn from sea
 *   level, too low near mountains. The producer has the model's surface
 *   height, so a volume from this node always carries one.
 * - **Units for a `value` volume** (`volumeUnitsMissing`, decided 20
 *   December 2026), and **not a mixing ratio** (`volumeUnitsProblem`).
 * - **A codec family this node's viewers decode** (the write
 *   validator's `unsupported`).
 *
 * A draft is built a field at a time, so a draft's volume is checked
 * only field by field (`validators.ts`, `validateVolumeFields`) until
 * it is published.
 */

import type { DatasetRow } from './catalog-store'
import { inspectVolume, type AssetRefResolver, type VolumeServeProblem } from './dataset-serializer'
import { validateVolumeFields, type DatasetDraftBody, type ValidationError } from './validators'
import { parseColorScale } from '../../../../src/types/color-scale'
import { parseVolumeLayout } from '../../../../src/types/volume-layout'
import { DATA_VIDEO_OUTPUT_FPS, volumeUnitsMissing, volumeUnitsProblem } from '../../../../src/types/volume-wire'

/** The four columns migration 0063 adds. */
export const VOLUME_COLUMNS = ['volume_ref', 'volume_codec', 'volume_layout', 'volume_color_scale'] as const

/**
 * Every column the volume's rules read: its own four, the box, the
 * rate, the body and the companion's media. A write that guards on
 * these (`IS ?` against the row as checked) cannot land a volume the
 * check never saw.
 */
export const VOLUME_RULE_COLUMNS = [
  ...VOLUME_COLUMNS,
  'bbox_n', 'bbox_s', 'bbox_w', 'bbox_e',
  'playback_fps', 'celestial_body', 'format', 'render_encoding', 'color_scale',
] as const

/** The body fields that write a column in {@link VOLUME_RULE_COLUMNS}. */
const VOLUME_RULE_FIELDS = [
  ...VOLUME_COLUMNS,
  'bounding_box', 'playback_fps', 'celestial_body', 'format', 'render_encoding', 'color_scale',
] as const satisfies readonly (keyof DatasetDraftBody)[]

/** Whether a row carries any of a volume. A database without 0063
 *  reads none of the four, so no row there has one. */
export function hasVolume(row: Partial<Pick<DatasetRow, (typeof VOLUME_COLUMNS)[number]>>): boolean {
  return VOLUME_COLUMNS.some(column => row[column] != null && row[column] !== '')
}

/** Whether a body names a field the volume's rules read. An edit that
 *  names none cannot change whether a volume is served. Naming is not
 *  changing (the portal re-sends `format` and `playback_fps` on every
 *  save), so this decides only whether the write is guarded; whether
 *  it is checked is {@link volumeRuleChanged}'s. */
export function bodyTouchesVolume(body: DatasetDraftBody): boolean {
  return VOLUME_RULE_FIELDS.some(field => body[field] !== undefined)
}

/**
 * Whether a write moves a column the volume's rules read: `written` is
 * what each SET writes, normalised as it will be stored. A save that
 * sends a rule field back unchanged moves nothing, so it is not checked,
 * and a stored volume that no longer passes (an unbound R2 origin, a
 * rule tightened since) cannot block an edit to the title.
 */
export function volumeRuleChanged(current: DatasetRow, written: Record<string, unknown>): boolean {
  return VOLUME_RULE_COLUMNS.some(column =>
    column in written && (written[column] ?? null) !== (current[column] ?? null))
}

/** Whether a row was read from a database with migration 0063:
 *  `SELECT *` names the four columns, null or not. */
export function hasVolumeColumns(row: object): boolean {
  return VOLUME_COLUMNS.every(column => column in row)
}

/** Whether a D1 error says the database has not run migration 0063:
 *  SQLite's words for an UPDATE or SELECT (`no such column`) and for
 *  an INSERT's column list (`has no column named`). */
export function isMissingVolumeSchema(err: unknown): boolean {
  return err instanceof Error && /(?:no such column|has no column named):?[^\n]*volume_/i.test(err.message)
}

/** The answer to a volume write on a database without migration 0063,
 *  as the data notice answers one without 0062. */
export function volumeMigrationMissing(field: string): ValidationError {
  return err(field, 'migration_missing', 'Apply catalog migration 0063 before writing a volume.')
}

/** A guard over `datasets`: SQL and its binds. */
export interface VolumeGuard {
  sql: string
  binds: unknown[]
}

/** That the row still has no volume. Hold it on a write that judged a
 *  row without one, so a volume written in between, which nobody
 *  checked against this write's changes, cannot ride it. No binds. */
export const VOLUME_EMPTY_GUARD: VolumeGuard = {
  sql: VOLUME_COLUMNS.map(column => `COALESCE(${column}, '') = ''`).join(' AND '),
  binds: [],
}

/**
 * That every column the volume check read is as it read it (`IS ?`,
 * null-safe), so a write under it lands only on the row that was
 * judged. `publication` adds `published_at` and `retracted_at`, for an
 * edit, whose check depends on whether the row is live; a publish sets
 * them itself. `skip` leaves out columns another guard on the same
 * write already holds, since D1 takes at most 100 binds a statement.
 */
export function volumeRulesGuard(
  row: DatasetRow,
  opts: { publication: boolean; skip?: ReadonlySet<string> },
): VolumeGuard {
  const columns = [
    ...VOLUME_RULE_COLUMNS,
    ...(opts.publication ? (['published_at', 'retracted_at'] as const) : []),
  ].filter(column => !opts.skip?.has(column))
  return {
    sql: columns.map(column => `${column} IS ?`).join(' AND '),
    binds: columns.map(column => row[column] ?? null),
  }
}

function err(field: string, code: string, message: string): ValidationError {
  return { field, code, message }
}

function formatBox(box: { n: number; s: number; w: number; e: number }): string {
  return `n=${box.n}, s=${box.s}, w=${box.w}, e=${box.e}`
}

/**
 * Why the row's volume cannot go live, as the publish API's errors, or
 * none. Empty for a row with no volume.
 *
 * Reports what it can at once: a half-written volume says which columns
 * it lacks and stops there; a stored column that no longer passes its
 * own rule (written by direct SQL, or before the rule) is refused as
 * the write validator would refuse it; and otherwise the surface tile,
 * the units and the serializer's first reason are reported together.
 */
export function volumePublishErrors(row: DatasetRow, resolver: AssetRefResolver): ValidationError[] {
  if (!hasVolume(row)) return []
  const missing = VOLUME_COLUMNS.filter(column => row[column] == null || row[column] === '')
  if (missing.length > 0) {
    return missing.map(column => err(
      column,
      'required',
      `A volume needs all four of ${VOLUME_COLUMNS.join(', ')}, and this one has no ${column}. ` +
        'Set it, or clear all four to publish the dataset without its volume.',
    ))
  }

  const errors: ValidationError[] = []
  validateVolumeFields(
    {
      volume_ref: row.volume_ref,
      volume_codec: row.volume_codec,
      volume_layout: row.volume_layout,
      volume_color_scale: row.volume_color_scale,
    },
    errors,
  )
  if (errors.length > 0) return errors

  // Both parse: the field rules above just said so.
  const layout = parseVolumeLayout(row.volume_layout)!
  const scale = parseColorScale(row.volume_color_scale)!
  if (!layout.surfaceTile) {
    errors.push(err(
      'volume_layout.surfaceTile',
      'required',
      'A volume needs a surface tile (surfaceTile in volume_layout), the ground height its levels stand on. ' +
        'Without one the floor cannot follow the terrain, and the volume is drawn from sea level, below the ' +
        'ground near mountains.',
    ))
  }
  const noUnits = volumeUnitsMissing(layout, scale)
  if (noUnits) errors.push(err('volume_color_scale.units', 'required', `volume_color_scale: ${noUnits}.`))
  const units = volumeUnitsProblem(layout, scale)
  if (units) errors.push(err('volume_color_scale', 'mixing_ratio', `volume_color_scale: ${units}.`))

  const inspection = inspectVolume(row, resolver)
  if (inspection?.problem) errors.unshift(serveProblemError(inspection.problem, inspection.detail, row, layout, resolver))
  return errors
}

/** The serializer's reason, as the publish API words it. */
function serveProblemError(
  problem: VolumeServeProblem,
  detail: string | undefined,
  row: DatasetRow,
  layout: { box: { n: number; s: number; w: number; e: number }; framesPerStep: number },
  resolver: AssetRefResolver,
): ValidationError {
  switch (problem) {
    case 'layout':
    case 'color-scale':
    case 'codec':
      // Each column passed its own rule above, which is the serializer's
      // rule and more, so these cannot arise; reported in case one does.
      return err(
        problem === 'layout' ? 'volume_layout' : problem === 'codec' ? 'volume_codec' : 'volume_color_scale',
        'invalid_value',
        'This part of the volume does not parse as the catalog reads it.',
      )
    case 'scale':
      return err('volume_color_scale', 'scale_not_from_zero', `volume_color_scale: ${detail ?? 'the scale must rise from 0'}.`)
    case 'atlas-link':
      // An r2: ref the resolver cannot place at all is the node's
      // configuration, not the publisher's input: say so, so a client
      // can tell "fix the ref" from "ask the operator".
      if (row.volume_ref?.startsWith('r2:') && resolver(row.volume_ref) == null) {
        return err(
          'volume_ref',
          'unconfigured',
          "volume_ref's r2: atlas has no public link on this node, so readers could not load it. The node " +
            'needs its public R2 origin (R2_PUBLIC_BASE) bound; or give the atlas as url:.',
        )
      }
      return err(
        'volume_ref',
        'unresolved',
        'volume_ref resolves to a link a reader would not take: an http(s) URL of at most 2,048 characters ' +
          'whose path ends .m3u8.',
      )
    case 'companion': {
      // On the field to fix, so a form can put it beside its input.
      const picture = !row.format?.startsWith('video/')
      return err(
        picture ? 'format' : 'render_encoding',
        'volume_companion',
        'A volume rides on its 2D companion, the dataset\'s own video, which readers without the volume show ' +
          "instead. So the dataset must be a data-encoded video: a video format, render_encoding 'data-luma' " +
          'and a color_scale that parses.',
      )
    }
    case 'box': {
      const box = row.bbox_n != null && row.bbox_s != null && row.bbox_w != null && row.bbox_e != null
        ? `the dataset's is ${formatBox({ n: row.bbox_n, s: row.bbox_s, w: row.bbox_w, e: row.bbox_e })}`
        : 'the dataset has none'
      return err(
        'bounding_box',
        'volume_box',
        `bounding_box must be the box the volume's atlas was packed over, ${formatBox(layout.box)}; ${box}. ` +
          'Any other box, or none, would put every tile in the wrong place.',
      )
    }
    case 'celestial-body':
      return err(
        'celestial_body',
        'volume_body',
        "A volume is drawn over Earth's radius and terrain, so celestial_body must be Earth or left empty.",
      )
    case 'timing': {
      const fps = row.playback_fps ?? DATA_VIDEO_OUTPUT_FPS
      const F = layout.framesPerStep
      return err(
        'playback_fps',
        'volume_timing',
        `playback_fps × framesPerStep must divide ${DATA_VIDEO_OUTPUT_FPS}: each atlas frame is held for ` +
          `${DATA_VIDEO_OUTPUT_FPS} / (playback_fps × framesPerStep) output frames, which must be a whole number of at ` +
          `least 1. Here it is ${DATA_VIDEO_OUTPUT_FPS} / (${fps} × ${F})` +
          (row.playback_fps == null ? ', since an unset playback_fps means 30' : '') +
          '.',
      )
    }
  }
}

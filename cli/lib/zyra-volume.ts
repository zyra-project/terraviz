// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The Zyra runner's side of a 3D volume (`docs/VOLUMETRIC_PHASE4_PLAN.md`
 * §4c): what `zyra-publish-from-dispatch --phase=publish` checks before
 * it uploads anything when the pipeline has a `visualize volume-atlas`
 * stage.
 *
 * That stage writes three things into the workdir: the atlas, a PNG
 * frame per timestep (or `framesPerStep` of them), its layout (the
 * `volume_layout` sidecar) and its colour scale (`volume_color_scale`).
 * The runner PATCHes the two sidecars with the companion's metadata,
 * publishes the companion, then uploads the atlas as an image sequence
 * of kind `volume`, which the node encodes to `volume_ref`.
 *
 * Everything here runs before the first byte moves, and refuses rather
 * than warns. The companion's colour scale falls back to publishing a
 * picture when it is unusable (`readColorScaleFields`), because a
 * picture is still a dataset; a volume has no such fallback, and a run
 * that half-publishes one (a companion uploaded, then an atlas the node
 * refuses) leaves the dataset's 2D and 3D out of step. The rules are
 * the node's own (`planAtlasEncode`, the parsers, the publish check's
 * units and scale rules), imported rather than restated, so the runner
 * refuses exactly what the node would and says so at the source.
 */

import { open, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { COLOR_SCALE_MAX_CHARS, parseColorScale, RENDER_ENCODING_DATA_LUMA, type ColorScale } from '../../src/types/color-scale'
import { MAX_IMAGE_SEQUENCE_BYTES, MAX_IMAGE_SEQUENCE_FRAMES } from '../../src/types/image-sequence-constants'
import { atlasPngProblem, planAtlasEncode } from '../../src/types/volume-atlas'
import {
  parseVolumeLayout,
  VOLUME_LAYOUT_MAX_CHARS,
  type VolumeBox,
  type VolumeLayout,
} from '../../src/types/volume-layout'
import { droppedLayoutMembers } from '../../src/types/volume-fields'
import {
  volumeRowProblem,
  volumeScaleProblem,
  volumeUnitsMissing,
  volumeUnitsProblem,
  type VolumeRowFacts,
} from '../../src/types/volume-wire'
import { listFrameNames } from './frames-publish'

/** Where a pipeline's `volume-atlas` stage leaves its outputs, as host
 *  paths (`deriveVolumeStage` in the dispatch CLI maps them from
 *  `/work`). */
export interface VolumeStage {
  /** Index of the stage in `stages[]`, for messages. */
  stageIndex: number
  outputDir: string
  layoutPath: string
  colorScalePath: string
}

/** The stage's two sidecars, read and checked. */
export interface VolumeSidecars {
  /** The layout as it will be stored: the file's text, trimmed. */
  layoutText: string
  layout: VolumeLayout
  scaleText: string
  scale: ColorScale
}

/** A volume the run can publish: the sidecars, and the frame counts
 *  the node's plan reads. */
export interface PreparedVolume extends VolumeSidecars {
  stage: VolumeStage
  /** The atlas's frames, in encode order. */
  atlasFrames: string[]
  /** The 2D companion's frame count when it is a frame sequence (the
   *  node holds the atlas to `framesPerStep` frames for each), or null
   *  for an MP4 companion, whose count the node does not know. */
  companionFrames: number | null
}

async function readSidecar(path: string, what: string, maxChars: number): Promise<string> {
  let raw: string
  try {
    raw = await readFile(path, 'utf-8')
  } catch {
    throw new Error(`the volume-atlas stage's ${what} ${path} is missing or unreadable — did the stage run?`)
  }
  const text = raw.trim()
  if (text.length > maxChars) {
    throw new Error(`the volume's ${what} is ${text.length} characters, and the node stores at most ${maxChars}`)
  }
  return text
}

/**
 * Read the stage's layout and colour scale, and check them by the rules
 * the node publishes a volume under: each parses, the scale fits the
 * layout's extinction (`volumeScaleProblem`), a `value` volume's scale
 * names its units (`volumeUnitsMissing`, which the node asks at
 * publish) and they are not a mixing ratio (`volumeUnitsProblem`), and
 * the layout
 * carries a surface tile, without which this node publishes no volume
 * (`docs/VOLUMETRIC_DATA_PLAN.md` open question 15). The layout is held
 * to the node's write rules too (`validateVolumeFields`), not only the
 * reader's: no optional member the parser would drop as malformed
 * (`droppedLayoutMembers`), and the parse, as it is served, within the
 * length cap. Throws, naming the file, on the first problem.
 */
export async function readVolumeSidecars(stage: Pick<VolumeStage, 'layoutPath' | 'colorScalePath'>): Promise<VolumeSidecars> {
  const layoutText = await readSidecar(stage.layoutPath, 'layout file', VOLUME_LAYOUT_MAX_CHARS)
  const layout = parseVolumeLayout(layoutText)
  if (!layout) {
    throw new Error(`the layout ${stage.layoutPath} does not parse as a volume layout (docs/protocol/VOLUME.md)`)
  }
  // The parser drops a malformed optional member rather than refusing
  // the layout, and the node refuses a layout that would lose one.
  const dropped = droppedLayoutMembers(layoutText, layout)
  if (dropped.length > 0) {
    throw new Error(
      `the layout ${stage.layoutPath} has a malformed ${dropped.join(', ')}, which the node refuses rather than ` +
        'publish the volume without it (docs/protocol/VOLUME.md)',
    )
  }
  // What is served is the parse, which can be longer than the text (an
  // exponent written out in full); the node measures it again.
  const served = JSON.stringify(layout).length
  if (served > VOLUME_LAYOUT_MAX_CHARS) {
    throw new Error(
      `the volume's layout file is ${served} characters as the node serves it, and the node stores at most ` +
        `${VOLUME_LAYOUT_MAX_CHARS}`,
    )
  }
  if (!layout.surfaceTile) {
    throw new Error(
      `the layout ${stage.layoutPath} has no surfaceTile; this node publishes no volume without the ground height ` +
        'its levels stand on (the stage writes one from --surface-height)',
    )
  }
  const scaleText = await readSidecar(stage.colorScalePath, 'colour scale file', COLOR_SCALE_MAX_CHARS)
  const scale = parseColorScale(scaleText)
  if (!scale) {
    throw new Error(`the colour scale ${stage.colorScalePath} does not parse as a colour scale`)
  }
  const problem = volumeScaleProblem(layout, scale) ?? volumeUnitsMissing(layout, scale) ?? volumeUnitsProblem(layout, scale)
  if (problem) throw new Error(`the volume's colour scale does not fit its layout: ${problem}`)
  return { layoutText, layout, scaleText, scale }
}

async function readHead(path: string): Promise<{ head: Uint8Array; size: number }> {
  const handle = await open(path, 'r')
  try {
    const head = new Uint8Array(26)
    const { bytesRead } = await handle.read(head, 0, 26, 0)
    const { size } = await handle.stat()
    return { head: head.subarray(0, bytesRead), size }
  } finally {
    await handle.close()
  }
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
}

/**
 * The atlas's frames in `dir`, in encode order, checked against its
 * layout and the node's upload rules: PNG only, a whole number of
 * timesteps, at most `MAX_IMAGE_SEQUENCE_FRAMES` frames and
 * `MAX_IMAGE_SEQUENCE_BYTES` in all (the mint's caps), and every frame
 * an 8-bit grayscale PNG of the layout's size (`atlasPngProblem`, the
 * transcode's own check: a frame of another size would put every tile
 * in the wrong place, and a colour frame would have its luma
 * recomputed). Throws on the first problem, before anything is hashed.
 */
export async function listAtlasFrames(dir: string, layout: VolumeLayout): Promise<string[]> {
  let names: string[]
  try {
    names = await listFrameNames(dir)
  } catch {
    throw new Error(`the volume-atlas stage's output directory ${dir} is missing or unreadable — did the stage run?`)
  }
  if (names.length === 0) throw new Error(`the volume-atlas stage left no frames in ${dir}`)
  const notPng = names.find(n => !/\.png$/i.test(n))
  if (notPng) throw new Error(`a volume atlas is a PNG sequence, and ${dir} holds ${notPng}`)
  if (names.length > MAX_IMAGE_SEQUENCE_FRAMES) {
    throw new Error(
      `the atlas has ${names.length} frames, and the node takes at most ${MAX_IMAGE_SEQUENCE_FRAMES} in one upload`,
    )
  }
  const F = layout.framesPerStep
  if (names.length % F !== 0) {
    throw new Error(
      `the atlas has ${F} frames to a timestep, and ${dir} holds ${names.length}, ${names.length % F} over`,
    )
  }
  let total = 0
  for (const name of names) {
    const { head, size } = await readHead(join(dir, name))
    const problem = atlasPngProblem(head, layout.frame)
    if (problem) throw new Error(`atlas frame ${name} ${problem}`)
    total += size
  }
  if (total > MAX_IMAGE_SEQUENCE_BYTES) {
    throw new Error(
      `the atlas's frames are ${formatGiB(total)} in all, and the node takes at most ` +
        `${formatGiB(MAX_IMAGE_SEQUENCE_BYTES)} in one upload`,
    )
  }
  return names
}

/** The row columns {@link checkVolumeAgainstRow} reads. */
export interface VolumeRowState {
  published_at?: string | null
  retracted_at?: string | null
  volume_ref?: string | null
  volume_layout?: string | null
  volume_color_scale?: string | null
  playback_fps?: number | null
  bbox_n?: number | null
  bbox_s?: number | null
  bbox_w?: number | null
  bbox_e?: number | null
  celestial_body?: string | null
  format?: string | null
  render_encoding?: string | null
  color_scale?: string | null
}

/** Whether two layouts read an atlas alike: every member but
 *  `defaultExaggeration`, a display preference that moves no tile. */
function readsAtlasAlike(a: VolumeLayout, b: VolumeLayout): boolean {
  const reading = (l: VolumeLayout) => JSON.stringify({ ...l, defaultExaggeration: undefined })
  return reading(a) === reading(b)
}

function boxesEqual(a: VolumeBox, b: VolumeBox): boolean {
  return a.n === b.n && a.s === b.s && a.w === b.w && a.e === b.e
}

function formatBox(box: VolumeBox): string {
  return `n=${box.n}, s=${box.s}, w=${box.w}, e=${box.e}`
}

function isBox(value: unknown): value is VolumeBox {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return ['n', 's', 'w', 'e'].every(k => typeof v[k] === 'number')
}

/**
 * Check a prepared volume against the dataset as it stands and the
 * fields the run's metadata sidecar is about to PATCH, and give the
 * volume's own fields for that PATCH: the layout, the colour scale and
 * `bounding_box`, which must be the box the atlas was packed over.
 *
 * Refuses:
 *
 * - **A node without the volume columns** (catalog migration 0063),
 *   which would refuse the PATCH with `migration_missing`.
 * - **A first volume on a live dataset.** The PATCH puts the layout on
 *   a row with no `volume_ref` yet, and a live row's volume must be
 *   whole, so the node refuses it (`volume_ref/required`). A dataset's
 *   first volume is added while it is a draft (or retracted); once it
 *   has one, every later run replaces it in place.
 * - **A template box that is not the atlas's.** The metadata template
 *   sets `bounding_box` for the companion; a different box from the
 *   atlas's means the 2D and 3D were made over different extents, and
 *   one of them would be drawn in the wrong place.
 * - **A template `playback_fps` that is neither a number nor null**,
 *   which the node would refuse at the PATCH.
 * - **Anything the node's atlas plan refuses** (`planAtlasEncode`): a
 *   frame the transcode does not encode, a rate that does not divide 30
 *   with the frames per timestep (the sidecar's `playback_fps` if it
 *   sets one, null included, which the node reads as 30; else the
 *   row's), or an atlas that does not last as long as a frame-sequence
 *   companion.
 * - **A row that cannot carry a volume** (`volumeRowProblem`, the
 *   serializer's own rule), read on the row as this run will leave it:
 *   the template's fields over the row's. A body other than Earth, or a
 *   companion that is not a data-encoded video. The publish check
 *   applies it only when a dataset goes live, so a draft would
 *   otherwise take both uploads and then serve no volume.
 * - **A template that sets a `volume_*` column**, which the run writes
 *   itself and these checks read off the row.
 * - **A layout change on a live dataset** that has an atlas, in anything
 *   but `defaultExaggeration`: the PATCH lands before the new atlas, so
 *   viewers would get the current one read with the new layout. On a
 *   draft it is a warning (`replacesLayout`, below), as is a colour
 *   scale change anywhere.
 *
 * `sidecarFields` is everything the PATCH will send besides the
 * volume's own fields: the template's, and the companion's colour
 * scale pair when it has one.
 *
 * `replacesLayout` says the dataset has an atlas and this run changes
 * its layout or colour scale. The PATCH lands before the new atlas can
 * be minted (the node checks an atlas against the stored layout), so
 * until the new atlas lands, and for good if its encode fails, readers
 * get the previous atlas under the new layout. Warned, not refused, on
 * a draft and for a colour scale; a live dataset's layout change is
 * refused above.
 */
export function checkVolumeAgainstRow(input: {
  volume: PreparedVolume
  row: VolumeRowState
  sidecarFields: Record<string, unknown>
}):
  | { ok: true; fields: Record<string, unknown>; warnings: string[]; replacesLayout: boolean }
  | { ok: false; problems: string[] } {
  const { volume, row, sidecarFields } = input
  const box = volume.layout.box
  const problems: string[] = []
  const warnings: string[] = []

  const live = row.published_at != null && row.retracted_at == null
  if (!('volume_ref' in row)) {
    problems.push("the node's catalog has no volume columns yet (apply catalog migration 0063)")
  } else if (live && !row.volume_ref) {
    problems.push(
      'the dataset is live and has no volume yet, and a live dataset takes only a whole volume: add the first ' +
        'one while the dataset is a draft (or retracted), and every later run replaces it in place',
    )
  }

  // The run writes the volume's columns itself, and the checks here
  // read them off the row: a template that set one (volume_ref above
  // all) would ride the PATCH past them.
  const templateVolumeKeys = Object.keys(sidecarFields).filter(k => k.startsWith('volume_'))
  if (templateVolumeKeys.length > 0) {
    problems.push(
      `the metadata template sets ${templateVolumeKeys.join(', ')}, which a volume run writes itself; ` +
        'leave the volume_* fields out of the template',
    )
  }

  if ('bounding_box' in sidecarFields) {
    const templateBox = sidecarFields.bounding_box
    if (!isBox(templateBox) || !boxesEqual(templateBox, box)) {
      problems.push(
        `the metadata template sets bounding_box ${isBox(templateBox) ? formatBox(templateBox) : JSON.stringify(templateBox)}, ` +
          `and the atlas was packed over ${formatBox(box)}; give the volume-atlas stage (--extent) and the ` +
          'template the same box',
      )
    }
  }

  // The template's rate wins when it sets one, null included: the
  // PATCH stores it, and the node reads a null rate as 30.
  let playbackFps = row.playback_fps
  if ('playback_fps' in sidecarFields) {
    const templateFps = sidecarFields.playback_fps
    if (templateFps === null || typeof templateFps === 'number') {
      playbackFps = templateFps
    } else {
      problems.push(`the metadata template sets playback_fps ${JSON.stringify(templateFps)}, which is not a number`)
    }
  }
  const planned = planAtlasEncode({
    volumeLayout: volume.layoutText,
    playbackFps,
    atlasFrames: volume.atlasFrames.length,
    companionFrames: volume.companionFrames,
  })
  if (!planned.ok) for (const p of planned.problems) problems.push(p.message)

  const after = (column: keyof VolumeRowState): unknown => (column in sidecarFields ? sidecarFields[column] : row[column])
  const companionScale = after('color_scale')
  const scaleParses = typeof companionScale === 'string' && parseColorScale(companionScale) !== null
  const facts: VolumeRowFacts = {
    // The PATCH writes the atlas's box, so the box rule holds by
    // construction; a template that set another box is refused above.
    boundingBox: box,
    playbackFps,
    celestialBody: after('celestial_body'),
    format: after('format'),
    // As the serializer serves it: data-encoded only when the
    // companion's own scale parses too.
    renderEncoding: after('render_encoding') === RENDER_ENCODING_DATA_LUMA && scaleParses ? RENDER_ENCODING_DATA_LUMA : null,
  }
  // The rule names only its first problem, and the companion comes
  // before the body: read again as if the companion were right, so a
  // row with both is told both at once.
  let rowProblem = volumeRowProblem(volume.layout, facts)
  if (rowProblem === 'companion') {
    const encoding = after('render_encoding')
    problems.push(
      encoding === RENDER_ENCODING_DATA_LUMA && !scaleParses
        ? `the dataset would have render_encoding "${RENDER_ENCODING_DATA_LUMA}" with no colour scale that parses, ` +
            'so the node serves it as a picture, and a volume rides only on a data-encoded video companion'
        : `the dataset would be ${JSON.stringify(after('format'))} with render_encoding ${JSON.stringify(encoding)}, ` +
            'and a volume rides only on a data-encoded video companion',
    )
    rowProblem = volumeRowProblem(volume.layout, { ...facts, format: 'video/mp4', renderEncoding: RENDER_ENCODING_DATA_LUMA })
  }
  if (rowProblem === 'celestial-body') {
    problems.push(
      `the dataset's celestial_body is ${JSON.stringify(after('celestial_body'))}, and a volume is drawn over ` +
        "Earth's radius and terrain, so the node serves none on another body; leave it empty or set Earth",
    )
  } else if (rowProblem === 'box' || (rowProblem === 'timing' && planned.ok)) {
    // Neither can happen past the checks above; said plainly if one does.
    problems.push(`the node would serve no volume on this dataset (${rowProblem})`)
  }

  // A live dataset's layout does not move (Eric, 2026-12-20): the PATCH
  // lands minutes before the atlas packed by it, so viewers would see
  // the current atlas read with the new layout, levels at the wrong
  // heights, and for good if the encode fails. A recurring run writes
  // the same layout every time, so this is a deliberate change, made on
  // a retracted dataset.
  if (live && row.volume_ref && row.volume_layout !== volume.layoutText) {
    const stored = typeof row.volume_layout === 'string' ? parseVolumeLayout(row.volume_layout) : null
    if (!stored || !readsAtlasAlike(stored, volume.layout)) {
      problems.push(
        "the dataset is live and this run changes how its atlas is read (the volume's layout): until the new " +
          'atlas landed, and for good if its encode failed, viewers would see the current atlas read with the new ' +
          "layout. To change a live dataset's layout, retract it, run, and publish it again",
      )
    }
  }

  if (problems.length > 0) return { ok: false, problems }

  const replacesLayout =
    !!row.volume_ref && (row.volume_layout !== volume.layoutText || row.volume_color_scale !== volume.scaleText)
  if (replacesLayout) {
    const what = [
      row.volume_layout !== volume.layoutText ? 'layout' : null,
      row.volume_color_scale !== volume.scaleText ? 'colour scale' : null,
    ]
      .filter(Boolean)
      .join(' and ')
    warnings.push(
      `this run changes the volume's ${what}; until its atlas lands (and for good if that atlas's encode fails) ` +
        `the dataset's previous atlas is read with the new ${what}`,
    )
  }

  const rowBox =
    row.bbox_n != null && row.bbox_s != null && row.bbox_w != null && row.bbox_e != null
      ? { n: row.bbox_n, s: row.bbox_s, w: row.bbox_w, e: row.bbox_e }
      : null
  if (!rowBox || !boxesEqual(rowBox, box)) {
    warnings.push(
      `bounding_box ${rowBox ? `moves from ${formatBox(rowBox)}` : 'is set'} to ${formatBox(box)}, the box the atlas was packed over`,
    )
  }
  return {
    ok: true,
    fields: {
      volume_layout: volume.layoutText,
      volume_color_scale: volume.scaleText,
      bounding_box: { n: box.n, s: box.s, w: box.w, e: box.e },
    },
    warnings,
    replacesLayout,
  }
}

/** A short name for the stage's outputs in log lines. */
export function describeVolume(volume: PreparedVolume): string {
  const { layout } = volume
  return (
    `${volume.atlasFrames.length} atlas frame(s) in ${basename(volume.stage.outputDir)}/, ` +
    `${layout.levels.length} levels, ${layout.framesPerStep} frame(s) per timestep, ` +
    `${layout.frame.width}×${layout.frame.height}, box ${formatBox(layout.box)}`
  )
}

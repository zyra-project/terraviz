// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The `volume` object on the wire: how a dataset carries a 3D field
 * beside the 2D companion its `dataLink` already is
 * (`docs/VOLUMETRIC_DATA_PLAN.md` §The wire, built in Phase 4a of
 * `docs/VOLUMETRIC_PHASE4_PLAN.md`). The written semantics, which the
 * JSON Schema cannot carry, are in `docs/protocol/VOLUME.md`.
 *
 * Shared by the serializer (`functions/`), which builds the object from
 * a row's columns, and the app's inbound copy (`dataService`), which
 * parses it back. Later, the publish API's checks (Phase 4b) use the
 * same row rules, so nothing a node accepts is withheld when it is read.
 *
 * **Open on the wire, closed in the parser.** `version` crosses as a
 * number and every kind (`projection`, `verticalDatum`, `heightSource`,
 * `nearSurface`, `extinction`, and the codec's family) as a string, so
 * that a version-2 layout or a new kind makes a validating reader show
 * the companion rather than reject the row, or in a catalog the whole
 * response (the maintainer's decision of 3 December 2026). The parsers
 * here are the closed gate: a value they do not know refuses the volume.
 *
 * Pure and dependency-free, like `color-scale.ts` and `volume-layout.ts`.
 */

import { parseColorScale, type ColorScale } from './color-scale'
import {
  layoutMatchesBox,
  parseVolumeLayout,
  type VolumeBox,
  type VolumeCodedTile,
  type VolumeHeader,
  type VolumeLayout,
  type VolumeLevel,
  type VolumePressure,
  type VolumeTile,
} from './volume-layout'

/**
 * A `VolumeLayout` as it crosses the wire. The same fields, with the
 * version a number and the kinds strings, so the published schema
 * closes none of them (see the module docstring). A parsed layout is
 * always assignable to this, which is what lets the serializer emit
 * the parse it checked.
 */
export interface WireVolumeLayout {
  version: number
  box: VolumeBox
  frame: { width: number; height: number }
  framesPerStep: number
  grid: { cols: number; rows: number }
  tile: VolumeTile
  projection: string
  levels: VolumeLevel[]
  verticalDatum: string
  heightSource: string
  nearSurface?: string
  surfaceTile?: VolumeCodedTile
  pressure?: VolumePressure
  header?: VolumeHeader
  defaultExaggeration?: number
  extinction?: string
}

/** The `volume` object of a wire dataset. */
export interface WireVolume {
  /**
   * The atlas: an absolute http(s) URL of an HLS master playlist that
   * offers one rendition at exactly `layout.frame`, or of a single MP4
   * at that size. Never an ABR ladder, since a different rung moves
   * every tile.
   */
  atlasLink: string
  /**
   * The atlas's video codec as an RFC 6381 string, the form an HLS
   * `CODECS` attribute and a MIME type's `codecs` parameter take
   * (`avc1.640033`, `hvc1.1.6.H180.90`), so a reader can decide from
   * the catalog row alone whether it can decode the atlas. An open
   * string: a reader refuses a family it does not know.
   */
  codec: string
  layout: WireVolumeLayout
  /** The volume's own palette and scale, one for every level. Not the
   *  companion's: the companion is the column's total, in other units. */
  colorScale: ColorScale
}

/** A volume a reader can use: the wire object with its layout and scale
 *  parsed, and every row rule met. */
export interface ParsedVolume {
  atlasLink: string
  codec: string
  layout: VolumeLayout
  colorScale: ColorScale
}

// --- timing ----------------------------------------------------------------

/** The rate every data-encoded video is written at, whatever its
 *  `playbackFps`: the transcode holds each source frame for copies. */
export const DATA_VIDEO_OUTPUT_FPS = 30

/**
 * How many output frames each atlas frame is held for: `30 /
 * (playbackFps × framesPerStep)`, which must be a whole number of at
 * least one (`docs/VOLUMETRIC_DATA_PLAN.md` §Transport), or `null`.
 *
 * Above 30 the output drops frames, and for a volume a dropped frame is
 * a dropped set of levels. A fraction would leave the frames of one
 * timestep held for different counts, so the companion and the atlas
 * would drift apart. Absent `playbackFps` means 30, which is why a
 * volume spanning several frames needs it set.
 */
export function volumeHeldCopies(playbackFps: unknown, framesPerStep: number): number | null {
  const fps = playbackFps ?? DATA_VIDEO_OUTPUT_FPS
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0) return null
  if (!Number.isInteger(framesPerStep) || framesPerStep < 1) return null
  const copies = DATA_VIDEO_OUTPUT_FPS / (fps * framesPerStep)
  const whole = Math.round(copies)
  // A relative tolerance, so 0.1 fps over three frames (0.30000000000000004)
  // still holds each frame a hundred times.
  if (whole < 1 || Math.abs(copies - whole) > whole * 1e-9) return null
  return whole
}

// --- the codec ---------------------------------------------------------------

/** Length cap on a codec string. The longest in use, an HEVC string
 *  with its constraint bytes, is under thirty characters. */
export const VOLUME_CODEC_MAX_CHARS = 64

/** One RFC 6381 codec: a four-character code and dot-separated
 *  alphanumeric parameters. A list (`a, b`) is not a codec. */
const CODEC_RE = /^[A-Za-z0-9]{4}(?:\.[A-Za-z0-9]+)*$/

/** Whether a value is one codec in RFC 6381's form. The serializer
 *  serves any such string; a reader also needs to know its family. */
export function isVolumeCodecString(value: unknown): value is string {
  return typeof value === 'string' && value.length <= VOLUME_CODEC_MAX_CHARS && CODEC_RE.test(value)
}

export type VolumeCodecFamily = 'h264' | 'hevc'

const CODEC_FAMILIES: Readonly<Record<string, VolumeCodecFamily>> = {
  avc1: 'h264',
  avc3: 'h264',
  hvc1: 'hevc',
  hev1: 'hevc',
}

/**
 * The family of a codec this build can say anything about, or `null`.
 * The two the atlas is encoded in today: H.264 at 4096×2048 and HEVC at
 * 8192×4096 (`docs/DATA_ENCODED_RESOLUTION_PLAN.md`). Whether this
 * device decodes it is a separate question, answered at load.
 */
export function volumeCodecFamily(codec: unknown): VolumeCodecFamily | null {
  if (!isVolumeCodecString(codec)) return null
  return Object.prototype.hasOwnProperty.call(CODEC_FAMILIES, codec.slice(0, 4))
    ? CODEC_FAMILIES[codec.slice(0, 4)]
    : null
}

// --- the row's rules -------------------------------------------------------

/** What a row says that a volume must agree with, as the wire carries
 *  it: the box is the row's own, before any reader's whole-globe
 *  default, and `playbackFps` is absent when the row never set it. */
export interface VolumeRowFacts {
  boundingBox: VolumeBox | null | undefined
  playbackFps: unknown
  celestialBody: unknown
}

export type VolumeRowProblem = 'box' | 'celestial-body' | 'timing'

/**
 * Earth, by the convention `datasetOverlayOptions.isEarthBody` reads: no
 * body, an empty one, or `Earth` in any case. A copy rather than an
 * import, since this module stays free of the services.
 */
function isEarth(body: unknown): boolean {
  if (body == null) return true
  if (typeof body !== 'string') return false
  const name = body.trim().toLowerCase()
  return name === '' || name === 'earth'
}

/**
 * Why a row cannot carry this volume, or `null` when it can.
 *
 * - `box`: the row has no box, or not the one the atlas was packed over
 *   (`layoutMatchesBox`). An absent box becomes the whole globe in
 *   readers, which would stretch a regional atlas over the planet.
 * - `celestial-body`: the march is Earth's, its radius and its terrain.
 * - `timing`: `playbackFps × framesPerStep` does not divide 30
 *   (`volumeHeldCopies`).
 *
 * The serializer withholds the volume on any of them, the app's inbound
 * copy refuses it, and the publish API (Phase 4b) refuses the write.
 */
export function volumeRowProblem(layout: VolumeLayout, row: VolumeRowFacts): VolumeRowProblem | null {
  if (!layoutMatchesBox(layout, row.boundingBox)) return 'box'
  if (!isEarth(row.celestialBody)) return 'celestial-body'
  if (volumeHeldCopies(row.playbackFps, layout.framesPerStep) === null) return 'timing'
  return null
}

// --- reading it back ---------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Longest atlas link a reader takes, a URL's practical limit. */
const MAX_LINK_CHARS = 2048

function isHttpUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > MAX_LINK_CHARS) return false
  try {
    const { protocol } = new URL(v)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * Parse a record's `volume` into one a reader can draw, or `null`, in
 * which case the reader shows the companion and nothing else.
 *
 * Fail-closed, like `parseVolumeLayout` and `parseColorScale`, which it
 * runs: the volume is refused when its link is not an absolute http(s)
 * URL, its codec is not one string of a family this build knows, its
 * layout or scale does not parse, or the row breaks a rule
 * (`volumeRowProblem`). Never throws.
 *
 * Takes the scale as the wire states it. The app restates it in display
 * units at the same seam as the companion's (`dataService`).
 */
export function parseWireVolume(raw: unknown, row: VolumeRowFacts): ParsedVolume | null {
  try {
    if (!isObject(raw)) return null
    const { atlasLink, codec } = raw
    if (!isHttpUrl(atlasLink)) return null
    if (!isVolumeCodecString(codec) || volumeCodecFamily(codec) === null) return null
    const layout = parseVolumeLayout(raw.layout)
    if (!layout) return null
    const colorScale = parseColorScale(raw.colorScale)
    if (!colorScale) return null
    if (volumeRowProblem(layout, row) !== null) return null
    return { atlasLink, codec, layout, colorScale }
  } catch {
    // Nothing JSON can carry gets here; an object with a throwing getter
    // does, and a catalog that one record can break is worse than a
    // dataset without its volume.
    return null
  }
}

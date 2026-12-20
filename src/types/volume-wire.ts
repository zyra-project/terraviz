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
 * parses it back. The publish API's checks (`volume-publish.ts`, Phase
 * 4b) use the same row rules, so nothing a node accepts is withheld when
 * it is read.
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

import { parseColorScale, RENDER_ENCODING_DATA_LUMA, type ColorScale } from './color-scale'
import {
  layoutMatchesBox,
  parseVolumeLayout,
  type VolumeBox,
  type VolumeLayout,
} from './volume-layout'

/*
 * The wire types below type every member and **require none**, down to
 * the last nested one (decided for 4a; `docs/protocol/VOLUME.md`
 * §Version). The schema generator turns a non-optional member into a
 * `required` entry, and a validating reader enforces it, so a required
 * member would make a malformed volume, or a later layout of another
 * shape, fail the record, and through `catalog.schema.json` the whole
 * catalog, where the parser would only have dropped the volume. So
 * everything is optional here, and `parseWireVolume` is the only gate.
 * A parsed layout is always assignable to these, which is what lets
 * the serializer emit the parse it checked. The one exception is
 * `colorScale`, which is the record's own `ColorScale`, a shape already
 * published with required members.
 */

/** Where a tile lives on the wire (`SlotRef`). */
export interface WireSlotRef {
  frame?: number
  slot?: number
}

/** A coded tile on the wire (`VolumeCodedTile`). */
export interface WireCodedTile {
  at?: WireSlotRef
  vmin?: number
  vmax?: number
}

/**
 * A `VolumeLayout` as it crosses the wire: the same members, with the
 * version a number and the kinds strings, so the published schema
 * closes none of them (see the module docstring), and none required.
 */
export interface WireVolumeLayout {
  version?: number
  box?: { n?: number; s?: number; w?: number; e?: number }
  frame?: { width?: number; height?: number }
  framesPerStep?: number
  grid?: { cols?: number; rows?: number }
  tile?: {
    width?: number
    height?: number
    gutter?: number
    pitch?: { width?: number; height?: number }
    transposed?: boolean
  }
  projection?: string
  levels?: Array<{ heightM?: number; at?: WireSlotRef }>
  verticalDatum?: string
  heightSource?: string
  nearSurface?: string
  surfaceTile?: WireCodedTile
  pressure?: {
    surface?: WireCodedTile
    ratio?: {
      at?: WireSlotRef
      subGrid?: { cols?: number; rows?: number }
      ranges?: number[][]
    }
  }
  header?: { x?: number; y?: number; blocks?: number }
  defaultExaggeration?: number
  extinction?: string
}

/** The `volume` object of a wire dataset. Every member is present on
 *  a volume this node serves; none is required of a peer's. */
export interface WireVolume {
  /**
   * The atlas: an absolute http(s) URL of an HLS master playlist
   * (`.m3u8`) that offers one rendition at exactly `layout.frame`.
   * Never an ABR ladder, since a different rung moves every tile.
   */
  atlasLink?: string
  /**
   * The atlas's video codec as an RFC 6381 string, the form an HLS
   * `CODECS` attribute and a MIME type's `codecs` parameter take
   * (`avc1.640033`, `hvc1.1.6.H180.90`), so a reader can decide from
   * the catalog row alone whether it can decode the atlas. An open
   * string: a reader refuses a family it does not know.
   */
  codec?: string
  layout?: WireVolumeLayout
  /** The volume's own palette and scale, one for every level. Not the
   *  companion's: the companion is the column's total, in other units. */
  colorScale?: ColorScale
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

const HELD_COPIES_TOLERANCE = 1e-6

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
  // An absolute tolerance, far above float error at any sane count (0.1
  // fps over three frames is 0.30000000000000004 and still holds each
  // frame a hundred times) and far below any rate typed to a few
  // decimals (0.333 fps is 90.09 copies, refused). A relative one grew
  // with the count until every absurdly small rate passed.
  //
  // A rate small enough to overflow the division makes `copies`
  // Infinity, and Infinity − Infinity is NaN, which no comparison
  // refuses; a merely tiny rate gives a count past what a double holds
  // exactly. Neither is a number of copies, so the count must be a safe
  // integer before the tolerance is asked about it.
  if (!Number.isSafeInteger(whole) || whole < 1) return null
  if (Math.abs(copies - whole) > HELD_COPIES_TOLERANCE) return null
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
  /** The record's `format` (`video/mp4`), the companion's media. */
  format: unknown
  /** The record's `renderEncoding` as served: `data-luma` only when
   *  the companion's own scale parsed too. */
  renderEncoding: unknown
}

export type VolumeRowProblem = 'companion' | 'box' | 'celestial-body' | 'timing'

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
 * - `companion`: the record is not a data-encoded video. The volume's
 *   timesteps are the companion's frames, and an old reader must be
 *   left showing a correct 2D field: a picture, an image or a tour is
 *   not one.
 * - `box`: the row has no box, or not the one the atlas was packed over
 *   (`layoutMatchesBox`). An absent box becomes the whole globe in
 *   readers, which would stretch a regional atlas over the planet.
 * - `celestial-body`: the march is Earth's, its radius and its terrain.
 * - `timing`: `playbackFps × framesPerStep` does not divide 30
 *   (`volumeHeldCopies`).
 *
 * The serializer withholds the volume on any of them, the app's inbound
 * copy refuses it, and the publish API refuses the write
 * (`volume-publish.ts`).
 */
export function volumeRowProblem(layout: VolumeLayout, row: VolumeRowFacts): VolumeRowProblem | null {
  if (typeof row.format !== 'string' || !row.format.startsWith('video/') || row.renderEncoding !== RENDER_ENCODING_DATA_LUMA) {
    return 'companion'
  }
  if (!layoutMatchesBox(layout, row.boundingBox)) return 'box'
  if (!isEarth(row.celestialBody)) return 'celestial-body'
  if (volumeHeldCopies(row.playbackFps, layout.framesPerStep) === null) return 'timing'
  return null
}

// --- the scale -------------------------------------------------------------

/**
 * Why a layout and its scale cannot be drawn together, or `null`. A
 * `value` volume's opacity follows `value - vmin`, which is the amount
 * only when the scale starts at 0: a temperature that left out
 * `extinction: 'palette'` (`vmin` near 200 K) would draw warm air
 * opaque and cold air clear, and a signed anomaly its most negative
 * values clear, each a plausible picture and a wrong one. So the volume
 * is refused and its owner shows the 2D companion.
 *
 * Here rather than in the march (`volumeRaymarch.ts` re-exports it), so
 * the serializer withholds, and the reader refuses, a volume the pass
 * would refuse to draw: it needs nothing but the record.
 */
export function volumeScaleProblem(layout: Pick<VolumeLayout, 'extinction'>, scale: Pick<ColorScale, 'vmin' | 'vmax'>): string | null {
  if (layout.extinction === 'palette') return null
  if (scale.vmin !== 0) {
    return `a volume whose opacity follows its value needs a scale from 0, not ${scale.vmin}; an intensive field says extinction: 'palette'`
  }
  // An inverted scale would draw its smallest values the most opaque.
  if (!(scale.vmax > 0)) return `a volume whose opacity follows its value needs a scale rising from 0, not to ${scale.vmax}`
  return null
}

// --- the units (publish only) ---------------------------------------------------

/** A mass, as `toDisplayUnits` reads one: the gram under any SI prefix
 *  (`kg` is kilo + gram), `u` for micro included, as ASCII pipelines
 *  write it. */
const MASS_TOKEN_RE = /^(?:da|[QRYZEPTGMkhdcmuµμnpfazyrq])?g$/
/** An amount of substance: the mole under any SI prefix. */
const MOLE_TOKEN_RE = /^(?:da|[QRYZEPTGMkhdcmuµμnpfazyrq])?mol$/
/** One factor: a symbol and an optional integer exponent. */
const FACTOR_RE = /^([A-Za-zµμ]+)(-?\d+)?$/
/** The parts-per notations, by volume (`v`), by mass (`m`) or bare. */
const PARTS_PER_RE = /^pp[mbtq][vm]?$/

/** Longest unit string read; a longer one is no unit a model writes. */
const UNITS_MAX_READ = 128

/**
 * Whether a unit string is a mixing ratio, an amount per mass of air
 * rather than per volume: a mass per mass (`µg kg-1`, `ug/kg`,
 * `kg kg**-1`, `g/kg`), an amount of substance per mass (`mol kg-1`)
 * or per amount (`mol mol-1`), a bare per mass (`kg-1`, a number per
 * kilogram), or a parts-per notation (`ppb`, `ppmv`). Each over-draws
 * aloft as air thins, so none is what a `value` volume's opacity needs
 * (`volumeUnitsProblem`).
 *
 * Reads the spellings model files and sidecars use: factors separated
 * by spaces, `·`, `*` or `.`, an optional `/` before the denominator,
 * exponents as `-1`, `^-1`, `**-1` or `⁻¹`, and a parenthetical such as
 * `(dry air)` ignored. A string it cannot read in full is not one, so
 * an unusual spelling (`# kg-1`, `ppt`'s thousand or trillion aside)
 * passes rather than being refused on a guess.
 */
export function isMixingRatioUnit(units: string): boolean {
  if (units.length > UNITS_MAX_READ) return false
  const text = units
    .replace(/\([^()]*\)/g, ' ')
    .replace(/⁻/g, '-')
    .replace(/[¹²³]/g, d => String('¹²³'.indexOf(d) + 1))
    .replace(/\*\*|\^/g, '')
    .trim()
  if (PARTS_PER_RE.test(text.toLowerCase())) return true
  const slash = text.indexOf('/')
  if (slash !== text.lastIndexOf('/')) return false
  const parts = slash < 0 ? [text] : [text.slice(0, slash), text.slice(slash + 1)]
  let mass = 0
  let mole = 0
  let up = false
  let down = false
  let perMass = false
  for (let p = 0; p < parts.length; p++) {
    const factors = parts[p].split(/[\s·*.]+/).filter(f => f !== '')
    if (factors.length === 0) return false
    for (const factor of factors) {
      const match = FACTOR_RE.exec(factor)
      if (!match) return false
      const exponent = (match[2] === undefined ? 1 : Number(match[2])) * (p === 0 ? 1 : -1)
      if (exponent === 0) continue
      if (MASS_TOKEN_RE.test(match[1])) {
        mass += exponent
        if (exponent < 0) perMass = true
      } else if (MOLE_TOKEN_RE.test(match[1])) mole += exponent
      else return false
      if (exponent > 0) up = true
      else down = true
    }
  }
  // Per mass of air (whatever is over it), or an amount over an amount.
  return perMass || (up && down && mass === 0 && mole === 0)
}

/**
 * Why a volume's units cannot be published, or `null`. A `value`
 * volume's opacity is its amount along the line of sight, so its value
 * must be an amount per volume of air (a concentration in µg m⁻³). A
 * mixing ratio is per mass of air, and air thins with height, so the
 * same ratio aloft is less smoke: drawn as it stands, it over-draws a
 * plume by about 2× at 6 km and 4× at 12 km
 * (`docs/VOLUMETRIC_DATA_PLAN.md` §Integration). A `palette` volume's
 * opacity is the palette's, so its units are free.
 *
 * The publish API's rule, not a reader's: a reader cannot convert the
 * field, and refusing it there would only hide a volume another node
 * chose to serve. Absent units pass this rule; `volumeUnitsMissing` is
 * the one that refuses them.
 */
export function volumeUnitsProblem(layout: Pick<VolumeLayout, 'extinction'>, scale: Pick<ColorScale, 'units'>): string | null {
  if (layout.extinction === 'palette') return null
  if (typeof scale.units !== 'string' || !isMixingRatioUnit(scale.units)) return null
  // Quoted and bounded, so a stored value cannot inject lines or escape
  // sequences into a terminal that prints the message.
  const shown = JSON.stringify(scale.units.slice(0, 64))
  return `a volume whose opacity follows its value needs an amount per volume of air (µg m-3), not a mixing ratio (${shown}); ` +
    "convert it with the air's density, or say extinction: 'palette' if the field is not an amount"
}

/**
 * Why a volume without units cannot be published, or `null`. A `value`
 * volume must say what its value is: the mixing-ratio rule
 * (`volumeUnitsProblem`) can only refuse what a scale states, so a
 * scale that states nothing would let a mixing ratio through, and the
 * readout would show a number with no unit beside it. Units that are
 * absent or only whitespace are missing. A `palette` volume's opacity
 * is the palette's, so its units stay free.
 *
 * The publish API's rule alone, like `volumeUnitsProblem`, decided by
 * the maintainer on 20 December 2026: a draft still saves without
 * units, and a reader still draws a volume another node serves without
 * them.
 */
export function volumeUnitsMissing(layout: Pick<VolumeLayout, 'extinction'>, scale: Pick<ColorScale, 'units'>): string | null {
  if (layout.extinction === 'palette') return null
  if (typeof scale.units === 'string' && scale.units.trim() !== '') return null
  return 'a volume whose opacity follows its value needs units in its scale, an amount per volume of air (µg m-3), ' +
    "so a mixing ratio cannot pass unstated; add them, or say extinction: 'palette' if the field is not an amount"
}

// --- the atlas link ------------------------------------------------------------

/** Longest atlas link either side takes, a URL's practical limit. */
export const VOLUME_ATLAS_LINK_MAX_CHARS = 2048

/** Whitespace, control characters and the characters that end or
 *  escape an attribute or a string: never in a link either side takes
 *  (the serializer's `toServableLink` refuses the same set and
 *  percent-encodes `'`, which this refuses). */
const LINK_UNSAFE_RE = /[\s"'<>`\\\x00-\x1F\x7F]/

/**
 * Whether a value is an atlas link: an absolute `http(s)://` URL with a
 * host, to an HLS playlist (its path ends `.m3u8`), within
 * `VOLUME_ATLAS_LINK_MAX_CHARS`, with nothing a page could not quote.
 * The serializer serves only such links and the reader takes only
 * them, so the two cannot disagree about one.
 */
export function isAtlasLink(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > VOLUME_ATLAS_LINK_MAX_CHARS) return false
  if (!/^https?:\/\//i.test(v) || LINK_UNSAFE_RE.test(v)) return false
  try {
    const url = new URL(v)
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && url.hostname !== ''
      && /\.m3u8$/i.test(url.pathname)
  } catch {
    return false
  }
}

// --- reading it back ---------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Parse a record's `volume` into one a reader can draw, or `null`, in
 * which case the reader shows the companion and nothing else.
 *
 * Fail-closed, like `parseVolumeLayout` and `parseColorScale`, which it
 * runs: the volume is refused when its link is not an atlas link
 * (`isAtlasLink`), its codec is not one string of a family this build
 * knows, its layout or scale is not an object that parses, a `value`
 * volume's scale does not rise from 0 (`volumeScaleProblem`), or the
 * row breaks a rule (`volumeRowProblem`). Never throws.
 *
 * Takes the scale as the wire states it. The app restates it in display
 * units at the same seam as the companion's (`dataService`).
 */
export function parseWireVolume(raw: unknown, row: VolumeRowFacts): ParsedVolume | null {
  try {
    if (!isObject(raw)) return null
    const { atlasLink, codec } = raw
    if (!isAtlasLink(atlasLink)) return null
    if (!isVolumeCodecString(codec) || volumeCodecFamily(codec) === null) return null
    // Objects, as the schema types them; the parsers would also take a
    // JSON string, which is how D1 stores them, not how the wire sends.
    if (!isObject(raw.layout) || !isObject(raw.colorScale)) return null
    const layout = parseVolumeLayout(raw.layout)
    if (!layout) return null
    const colorScale = parseColorScale(raw.colorScale)
    if (!colorScale) return null
    if (volumeScaleProblem(layout, colorScale) !== null) return null
    if (volumeRowProblem(layout, row) !== null) return null
    // The link as the URL parser writes it, so what a reader hands its
    // player is normalised, whatever spelling the record used.
    return { atlasLink: new URL(atlasLink).href, codec, layout, colorScale }
  } catch {
    // Nothing JSON can carry gets here; an object with a throwing getter
    // does, and a catalog that one record can break is worse than a
    // dataset without its volume.
    return null
  }
}

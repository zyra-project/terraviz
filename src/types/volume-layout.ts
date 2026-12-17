// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The volume atlas sidecar: where each height level of a 3D field sits
 * in the data-encoded frames of a timestep, and how to read a level, a
 * frame's header and the optional pressure tiles back out of them.
 * See `docs/VOLUMETRIC_DATA_PLAN.md` §Part 1, whose §The sidecar this
 * implements.
 *
 * A volume is a stack of levels, each one an equirectangular tile over
 * the dataset's bounding box, packed in a grid into one or more frames
 * per timestep. One `ColorScale` (`color-scale.ts`) applies to every
 * level, so a luma code means the same at every height. This module
 * says where the tiles are; it never says what a code is worth.
 *
 * **Everything is in image space**: x right and y down from the frame's
 * first decoded row, the order a producer writes rows and the order an
 * unflipped `texSubImage2D` puts them in a texture, so a frame texel
 * here is a texture texel there. Slots count row-major from the top
 * left. Within a tile the first row is the box's north edge and the
 * first column its west edge, the same image-space V that
 * `datasetProbe.latLonToTexelUv` uses.
 *
 * **The layout carries its own box** and its own orientation, so a
 * volume ignores the row's `lonOrigin` and `isFlippedInY`: tile row 0
 * is always `box.n`, column 0 always `box.w`. A reader refuses the
 * volume when the row's `boundingBox` is absent or differs from
 * `box`, since a publisher can edit the box after the atlas was packed
 * and a defaulted whole-globe box would stretch a regional atlas over
 * the planet. Volumes are Earth's (`EARTH_RADIUS_M` in the march); a
 * reader refuses one on a row with `celestialBody` set.
 *
 * **Versioned, because ignoring unknown keys is not enough.** A later
 * field an older reader can ignore without misreading anything is
 * added at the same `version`. Anything that changes how existing
 * fields are read (slot order, the interleave, the header's bits, a
 * no-data band on coded tiles, a projection's parameters) bumps it,
 * and an older parser then refuses the layout and shows the 2D
 * companion instead of drawing levels in the wrong place. The marker
 * has to exist from the first published layout: a parser that ignores
 * unknown keys would ignore one added later.
 *
 * Pure and dependency-free, like `color-scale.ts`: the publisher API,
 * the renderers, the CPU picker and tests all import it.
 */

/** The layout format this parser reads. See the module docstring for
 *  what bumps it. */
export const VOLUME_LAYOUT_VERSION = 1

/** Length cap on the JSON, `COLOR_SCALE_MAX_CHARS`'s size, applied to a
 *  stored string and to a wire object alike, so a layout cannot parse
 *  from the wire and fail once re-read from storage. A layout of 64
 *  levels with pressure serialises to a few kilobytes. */
export const VOLUME_LAYOUT_MAX_CHARS = 16_384

/** The largest `defaultExaggeration` kept: 12 km at 1000× is a shell
 *  twice Earth's radius. A renderer still clamps to its own range. */
export const MAX_DEFAULT_EXAGGERATION = 1000

/**
 * The frame shapes a layout may use: only those decoded on every
 * browser and device in the matrix (`DATA_ENCODED_RESOLUTION_PLAN.md`
 * Phase 0b). The codec level allows others of the same pixel count,
 * but hardware decoders can cap width and height separately, so this
 * list grows by measurement and never by arithmetic.
 */
export const MEASURED_FRAME_SHAPES: ReadonlyArray<Readonly<{ width: number; height: number }>> = [
  { width: 8192, height: 4096 },
  { width: 4096, height: 2048 },
]

/** HEVC's CTU. A tile pitch that is a multiple of it keeps every
 *  transform block inside one tile, so ringing cannot cross a seam. */
export const TILE_PITCH_ALIGN = 64

/**
 * The narrowest gutter of replicated edge texels a layout may use.
 * Phase 0 measured 8 px as the width at which seam texels are no worse
 * than the rest on both codecs; with none, H.264 carried a 56-code
 * error across a seam (§Seam bleed against gutter width).
 */
export const MIN_TILE_GUTTER = 8

/**
 * The most frames one timestep may span. The header's frame field
 * holds 16, but the plan puts the ceiling at about 4: above it the
 * decoder's reference buffer and the array's memory both bite, and the
 * right carrier is a per-timestep file rather than video.
 */
export const MAX_FRAMES_PER_STEP = 4

/** Side of one header block, in texels: one CTU, so no compression
 *  setting splits a block across two. */
export const VOLUME_HEADER_BLOCK = 64

/** Header width in blocks: 16 bits of timestep, 4 of frame within the
 *  timestep, 4 of check. The spike's format (`scripts/volume-spike/atlas.py`),
 *  and version 1's: a different bit layout bumps `VOLUME_LAYOUT_VERSION`. */
export const VOLUME_HEADER_BITS = 24

/** Texels ignored at each block's edge when reading it, so deblocking
 *  against a neighbour cannot move the block's mean. */
export const VOLUME_HEADER_INSET = 8

/** `p / p_s` above the ground cannot exceed 1; a thousandth of slack
 *  admits a producer's float noise at the surface level. */
export const MAX_PRESSURE_RATIO = 1.001

/** The box the tiles span, degrees, the shape `Dataset.boundingBox`
 *  has: `-90 <= s < n <= 90`, and `e < w` crosses the antimeridian. */
export interface VolumeBox {
  n: number
  s: number
  w: number
  e: number
}

/** A box's width in degrees, east of `w` to `e`, across the
 *  antimeridian when `e < w`. The rule `datasetProbe.lonSpanDegrees`
 *  follows for every box the parse accepts, and the one the march clips
 *  by. Zero or negative means no box (`{ w: 180, e: -180 }`, say). */
export function boxWidthDeg(box: VolumeBox): number {
  const w = box.e - box.w
  return w > 0 ? w : w + 360
}

/** A box at least this wide or tall is a hemisphere's worth, with no one
 *  side of the globe to turn to: the flat globe frames it by tilting
 *  alone (`MapRenderer.frameVolume`), and the VR globe does not fly to
 *  it (`vrGlobeView.regionView`). */
export const VOLUME_WHOLE_GLOBE_DEG = { width: 180, height: 90 } as const

/** Where a tile lives: which frame of the timestep, and which grid
 *  position in that frame, row-major from the top left. */
export interface SlotRef {
  frame: number
  slot: number
}

export interface VolumeTile {
  /** The field's raster, east-west by north-south, without gutters. */
  width: number
  height: number
  /** Replicated edge texels on every side of the raster. */
  gutter: number
  /** Slot spacing, at least the stored raster plus both gutters, a
   *  multiple of `TILE_PITCH_ALIGN` on each axis. The raster sits at
   *  `gutter` from the slot's top-left corner; any spare is to its
   *  right and below. */
  pitch: { width: number; height: number }
  /** The raster is stored transposed: frame x runs down the field
   *  (north to south) and frame y across it (west to east), so a tall
   *  frame can hold a wide box. The pitch is in stored orientation. */
  transposed?: boolean
}

export interface VolumeLevel {
  /** Metres above ground. */
  heightM: number
  at: SlotRef
}

/** How the source's levels became heights (§Part 2); the readout says
 *  heights are approximate for `standard-atmosphere`. */
export type VolumeHeightSource = 'model-geopotential' | 'hypsometric' | 'standard-atmosphere'

/** A full-resolution tile of a quantity other than the field, with the
 *  range its luma codes map to, 0 to `vmin` and 255 to `vmax`. */
export interface VolumeCodedTile {
  at: SlotRef
  vmin: number
  vmax: number
}

export interface VolumePressure {
  /** Surface pressure, hPa, at the field's resolution. */
  surface: VolumeCodedTile
  /** `p / p_s` at each level's height, one sub-tile per level in one
   *  slot, row-major from the slot's top left, each spanning the whole
   *  box at about `1 / subGrid` of the tile's resolution: the sub-pitch
   *  is the pitch split by the grid and rounded down to 64 texels
   *  (`ratioSubTileRect`). */
  ratio: {
    at: SlotRef
    subGrid: { cols: number; rows: number }
    /** `[min, max]` of the ratio per level, in the order of `levels`:
     *  code 0 is `min` and code 255 is `max`. */
    ranges: Array<[number, number]>
  }
}

/** Where each frame's self-identifying header sits (top-left corner of
 *  the strip of blocks), in frame texels. */
export interface VolumeHeader {
  x: number
  y: number
  blocks: number
}

export interface VolumeLayout {
  /** `VOLUME_LAYOUT_VERSION`; any other value is refused. */
  version: 1
  /** The box every tile spans. Must equal the row's `boundingBox`. */
  box: VolumeBox
  /** One of `MEASURED_FRAME_SHAPES`. */
  frame: { width: number; height: number }
  /** Frames per timestep, 1 to `MAX_FRAMES_PER_STEP`. */
  framesPerStep: number
  grid: { cols: number; rows: number }
  tile: VolumeTile
  /** `equirect` over the dataset's bounding box, the only projection in v1. */
  projection: 'equirect'
  /** Ascending by height. Level `i` sits in frame `i % framesPerStep`:
   *  the interleave that makes every frame a complete, coarser volume. */
  levels: VolumeLevel[]
  verticalDatum: 'agl'
  heightSource: VolumeHeightSource
  /** Provenance, for the readout: how the pipeline filled the gap
   *  between the ground and the first real source level before
   *  interpolating onto the target heights (§Part 2), from a
   *  near-surface `field` or by holding the lowest real level down
   *  (`held`). It changes no lookup: the client draws nothing below the
   *  lowest level it is sent. */
  nearSurface?: 'field' | 'held'
  /** Static surface elevation, metres above sea level, at the field's
   *  resolution over the box, in every timestep. A renderer that draws
   *  terrain lifts the volume's floor by it (`floorLift` in
   *  `volumeRaymarch.ts`); the assembly puts it in the array's last
   *  layer (`surfaceLayer`). */
  surfaceTile?: VolumeCodedTile
  /** What the readout needs to report hPa. Absent: heights only. */
  pressure?: VolumePressure
  /** Present exactly when `framesPerStep > 1`. */
  header?: VolumeHeader
  /** Exaggeration a viewer starts at; the viewer can always change it. */
  defaultExaggeration?: number
  /**
   * What makes a sample opaque (`VolumeExtinction`). Absent means
   * `value`, an amount's rule. A field that is not an amount, such as a
   * temperature, must say `palette`.
   */
  extinction?: VolumeExtinction
}

/**
 * What makes a sample opaque. `value`, for an amount per volume of air
 * (a concentration in µg m⁻³, a mass density): extinction in proportion
 * to the value above the bottom of its scale, which is the value itself
 * because the reader refuses such a scale unless it starts at 0
 * (`volumeScaleProblem`), so twice the smoke has twice the optical
 * depth. The palette gives colour only, its alpha only keeping the
 * transparent band clear. A mixing ratio (µg kg⁻¹) is not per volume of
 * air and would over-draw smoke aloft by the fall in air density,
 * about 2× at 6 km and 4× at 12 km, so a producer converts it first.
 * `palette`, for a field that is not an amount (a temperature, a wind
 * speed), where "twice as much" means nothing: the palette's own alpha,
 * a drawing choice the producer made, which should leave a transparent
 * band at the bottom of the scale or the whole box draws as fog.
 */
export type VolumeExtinction = 'value' | 'palette'

// --- parsing ---------------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

function parseSize(raw: unknown, a: string, b: string): Record<string, number> | null {
  if (!isObject(raw) || !isPositiveInt(raw[a]) || !isPositiveInt(raw[b])) return null
  return { [a]: raw[a] as number, [b]: raw[b] as number }
}

function parseSlotRef(raw: unknown, framesPerStep: number, slots: number): SlotRef | null {
  if (!isObject(raw)) return null
  const { frame, slot } = raw
  if (!isNonNegativeInt(frame) || frame >= framesPerStep) return null
  if (!isNonNegativeInt(slot) || slot >= slots) return null
  return { frame, slot }
}

function parseRange(raw: Record<string, unknown>): { vmin: number; vmax: number } | null {
  const { vmin, vmax } = raw
  if (!isFiniteNumber(vmin) || !isFiniteNumber(vmax) || !(vmax > vmin)) return null
  return { vmin, vmax }
}

const HEIGHT_SOURCES: ReadonlySet<string> = new Set(['model-geopotential', 'hypsometric', 'standard-atmosphere'])

/** An optional block's slot, parsed apart from the rest of the block:
 *  a block can be dropped for a bad range and its slot still collide. */
interface Claim {
  at: SlotRef
  what: string
}

/**
 * Parse an untrusted sidecar into a `VolumeLayout`, or `null`.
 *
 * Fail-closed, like `parseColorScale`: a layout that is not fully
 * understood returns `null`, and the caller shows the dataset's 2D
 * companion. It never draws a volume from a half-understood layout. A
 * layout is refused when its frame is not a measured shape, its tiles
 * do not fit the frame, its pitch is not aligned or its gutter is
 * narrower than measured, its levels are not ascending or not
 * interleaved, two tiles claim one slot, it spans several frames
 * with no header (or a header that overlaps a tile or is not on whole
 * blocks), or its `extinction` is one this reader does not know.
 *
 * An optional block that does not parse is dropped and the volume
 * kept: `pressure` costs the readout its hPa, and `surfaceTile` costs
 * heights above sea level and the terrain lift. Neither makes a value
 * wrong, the distinction `parseColorScale` draws between
 * `transparentRange` and `dataMinLuma`; without the lift, though, a
 * renderer drawing displaced terrain puts the volume's floor at sea
 * level, below the mountains it draws (the volume pass does, and, since
 * it draws with no depth test, paints those levels over the mountains;
 * it logs it: `VolumePass.floorUnlifted`). A dropped block's slot still
 * counts for collisions, though: two claims on one slot mean the
 * producer was confused about which tile is which, and that implicates
 * the levels too.
 *
 * Accepts a JSON string (how D1 stores it) or a parsed object (how the
 * wire delivers it). Unknown keys are ignored, so a later additive field
 * does not stop an older reader drawing what it understands.
 */
export function parseVolumeLayout(input: unknown): VolumeLayout | null {
  let raw: unknown = input
  if (typeof raw === 'string') {
    if (raw.length > VOLUME_LAYOUT_MAX_CHARS) return null
    try {
      raw = JSON.parse(raw)
    } catch {
      return null
    }
  } else {
    try {
      const text = JSON.stringify(raw)
      if (text === undefined || text.length > VOLUME_LAYOUT_MAX_CHARS) return null
    } catch {
      return null  // a cycle, or a BigInt: not a layout either way
    }
  }
  if (!isObject(raw)) return null
  if (raw.version !== VOLUME_LAYOUT_VERSION) return null
  const box = parseBox(raw.box)
  if (!box) return null

  // Frame, grid and tile geometry.
  const frame = parseSize(raw.frame, 'width', 'height')
  if (!frame) return null
  if (!MEASURED_FRAME_SHAPES.some(s => s.width === frame.width && s.height === frame.height)) return null
  const F = raw.framesPerStep
  if (!isPositiveInt(F) || F > MAX_FRAMES_PER_STEP) return null
  const grid = parseSize(raw.grid, 'cols', 'rows')
  if (!grid) return null
  const slots = grid.cols * grid.rows
  if (!isObject(raw.tile)) return null
  const { width, height, gutter, pitch: rawPitch, transposed } = raw.tile
  if (!isPositiveInt(width) || !isPositiveInt(height)) return null
  if (!isNonNegativeInt(gutter) || gutter < MIN_TILE_GUTTER) return null
  const pitch = parseSize(rawPitch, 'width', 'height')
  if (!pitch) return null
  if (pitch.width % TILE_PITCH_ALIGN !== 0 || pitch.height % TILE_PITCH_ALIGN !== 0) return null
  if (transposed !== undefined && typeof transposed !== 'boolean') return null
  const storedW = transposed ? height : width
  const storedH = transposed ? width : height
  if (storedW + 2 * gutter > pitch.width || storedH + 2 * gutter > pitch.height) return null
  if (grid.cols * pitch.width > frame.width || grid.rows * pitch.height > frame.height) return null
  const tile: VolumeTile = { width, height, gutter, pitch: { width: pitch.width, height: pitch.height } }
  if (transposed) tile.transposed = true

  if (raw.projection !== 'equirect' || raw.verticalDatum !== 'agl') return null
  if (typeof raw.heightSource !== 'string' || !HEIGHT_SOURCES.has(raw.heightSource)) return null

  // Levels: ascending, interleaved, at least two, and every frame holds one.
  if (!Array.isArray(raw.levels) || raw.levels.length < Math.max(2, F)) return null
  const levels: VolumeLevel[] = []
  for (const [i, lv] of raw.levels.entries()) {
    if (!isObject(lv)) return null
    const { heightM } = lv
    if (!isFiniteNumber(heightM) || heightM < 0) return null
    if (i > 0 && !(heightM > levels[i - 1].heightM)) return null
    const at = parseSlotRef(lv.at, F, slots)
    if (!at || at.frame !== i % F) return null
    levels.push({ heightM, at })
  }
  const claims: Claim[] = levels.map((lv, i) => ({ at: lv.at, what: `level ${i}` }))

  const layout: VolumeLayout = {
    version: VOLUME_LAYOUT_VERSION,
    box,
    frame: { width: frame.width, height: frame.height },
    framesPerStep: F,
    grid: { cols: grid.cols, rows: grid.rows },
    tile,
    projection: 'equirect',
    levels,
    verticalDatum: 'agl',
    heightSource: raw.heightSource as VolumeHeightSource,
  }
  if (raw.nearSurface === 'field' || raw.nearSurface === 'held') layout.nearSurface = raw.nearSurface
  // How opacity is drawn is not a detail to guess at: a rule this build
  // does not know is refused, and the dataset shows its 2D companion.
  if (raw.extinction !== undefined) {
    if (raw.extinction !== 'value' && raw.extinction !== 'palette') return null
    layout.extinction = raw.extinction
  }

  // Optional tiles: a bad block is dropped, its slot still claimed.
  if (isObject(raw.surfaceTile)) {
    const at = parseSlotRef(raw.surfaceTile.at, F, slots)
    if (at) {
      claims.push({ at, what: 'surfaceTile' })
      const range = parseRange(raw.surfaceTile)
      if (range) layout.surfaceTile = { at, ...range }
    }
  }
  if (isObject(raw.pressure)) {
    const pressure = parsePressure(raw.pressure, layout, slots, claims)
    if (pressure) layout.pressure = pressure
  }

  // No two tiles in one slot of one frame.
  const seen = new Set<string>()
  for (const c of claims) {
    const key = `${c.at.frame}:${c.at.slot}`
    if (seen.has(key)) return null
    seen.add(key)
  }

  // The header: required across frames, on whole blocks, clear of tiles.
  if (F > 1) {
    const header = parseHeader(raw.header, layout, claims)
    if (!header) return null
    layout.header = header
  }

  const ex = raw.defaultExaggeration
  if (isFiniteNumber(ex) && ex > 0 && ex <= MAX_DEFAULT_EXAGGERATION) layout.defaultExaggeration = ex
  return layout
}

function parseBox(raw: unknown): VolumeBox | null {
  if (!isObject(raw)) return null
  const { n, s, w, e } = raw
  if (!isFiniteNumber(n) || !isFiniteNumber(s) || !isFiniteNumber(w) || !isFiniteNumber(e)) return null
  if (!(s >= -90 && n <= 90 && n > s)) return null
  if (Math.abs(w) > 360 || Math.abs(e) > 360) return null
  // A box is at most one turn wide, and never none. w == e is refused
  // outright: it could mean either, and readers disagree about which.
  const width = boxWidthDeg({ n, s, w, e })
  if (w === e || !(width > 0) || width > 360) return null
  return { n, s, w, e }
}

/**
 * Whether a row's `boundingBox` is the one the atlas was packed over.
 * A reader shows the volume only when it is: an absent box (which
 * readers default to the whole globe) or an edited one would put every
 * tile in the wrong place.
 */
export function layoutMatchesBox(layout: VolumeLayout, box: VolumeBox | null | undefined): boolean {
  return !!box && box.n === layout.box.n && box.s === layout.box.s && box.w === layout.box.w && box.e === layout.box.e
}

function parsePressure(
  raw: Record<string, unknown>,
  layout: VolumeLayout,
  slots: number,
  claims: Claim[],
): VolumePressure | null {
  const F = layout.framesPerStep
  const surfaceRaw = isObject(raw.surface) ? raw.surface : null
  const ratioRaw = isObject(raw.ratio) ? raw.ratio : null
  const surfaceAt = surfaceRaw ? parseSlotRef(surfaceRaw.at, F, slots) : null
  const ratioAt = ratioRaw ? parseSlotRef(ratioRaw.at, F, slots) : null
  if (surfaceAt) claims.push({ at: surfaceAt, what: 'pressure.surface' })
  if (ratioAt) claims.push({ at: ratioAt, what: 'pressure.ratio' })
  if (!surfaceRaw || !ratioRaw || !surfaceAt || !ratioAt) return null

  const range = parseRange(surfaceRaw)
  if (!range || !(range.vmin > 0)) return null

  const size = parseSize(ratioRaw.subGrid, 'cols', 'rows')
  if (!size) return null
  const subGrid = { cols: size.cols, rows: size.rows }
  if (subGrid.cols * subGrid.rows < layout.levels.length) return null
  // Sub-tiles are tiles: 64-aligned pitches with the same gutter.
  const sub = ratioSubPitch(layout, subGrid)
  const { gutter } = layout.tile
  if (sub.width - 2 * gutter <= 0 || sub.height - 2 * gutter <= 0) return null

  const rawRanges = ratioRaw.ranges
  if (!Array.isArray(rawRanges) || rawRanges.length !== layout.levels.length) return null
  const ranges: Array<[number, number]> = []
  for (const r of rawRanges) {
    if (!Array.isArray(r) || r.length !== 2) return null
    const [lo, hi] = r
    if (!isFiniteNumber(lo) || !isFiniteNumber(hi)) return null
    if (!(lo > 0) || hi < lo || hi > MAX_PRESSURE_RATIO) return null
    ranges.push([lo, hi])
  }
  return {
    surface: { at: surfaceAt, ...range },
    ratio: { at: ratioAt, subGrid, ranges },
  }
}

function parseHeader(raw: unknown, layout: VolumeLayout, claims: Claim[]): VolumeHeader | null {
  if (!isObject(raw)) return null
  const { x, y, blocks } = raw
  if (!isNonNegativeInt(x) || !isNonNegativeInt(y) || blocks !== VOLUME_HEADER_BITS) return null
  if (x % VOLUME_HEADER_BLOCK !== 0 || y % VOLUME_HEADER_BLOCK !== 0) return null
  const w = blocks * VOLUME_HEADER_BLOCK
  const h = VOLUME_HEADER_BLOCK
  if (x + w > layout.frame.width || y + h > layout.frame.height) return null
  // Every frame carries the header in the same place, so it must miss
  // every claimed slot in every frame.
  const { pitch } = layout.tile
  for (const c of claims) {
    const o = slotOrigin(layout, c.at.slot)
    const apart = x >= o.x + pitch.width || o.x >= x + w || y >= o.y + pitch.height || o.y >= y + h
    if (!apart) return null
  }
  return { x, y, blocks }
}

// --- addressing ------------------------------------------------------------

/** A rectangle of frame texels, in stored orientation. */
export interface FrameRect {
  frame: number
  x: number
  y: number
  width: number
  height: number
}

/** Top-left corner of a slot's pitch rectangle, in frame texels. */
export function slotOrigin(layout: VolumeLayout, slot: number): { x: number; y: number } {
  const { cols } = layout.grid
  return { x: (slot % cols) * layout.tile.pitch.width, y: Math.floor(slot / cols) * layout.tile.pitch.height }
}

/** The raster of the tile at `at`, gutters excluded, as stored. */
export function rasterRect(layout: VolumeLayout, at: SlotRef): FrameRect {
  const o = slotOrigin(layout, at.slot)
  const { width, height, gutter, transposed } = layout.tile
  return {
    frame: at.frame,
    x: o.x + gutter,
    y: o.y + gutter,
    width: transposed ? height : width,
    height: transposed ? width : height,
  }
}

/**
 * The layer of the assembled array that holds the surface tile, or
 * `null` without one. The array holds one layer per level, in the
 * layout's order, and then the surface tile when the layout carries one,
 * so a level's layer is its index and the surface's is the level count.
 */
export function surfaceLayer(layout: Pick<VolumeLayout, 'levels' | 'surfaceTile'>): number | null {
  return layout.surfaceTile ? layout.levels.length : null
}

/** How many layers the assembled array holds (`surfaceLayer`). */
export function volumeLayerCount(layout: Pick<VolumeLayout, 'levels' | 'surfaceTile'>): number {
  return layout.levels.length + (layout.surfaceTile ? 1 : 0)
}

/** Indices of the levels frame `frame` of a timestep holds: `frame`,
 *  `frame + F`, `frame + 2F`, … */
export function levelsInFrame(layout: VolumeLayout, frame: number): number[] {
  const out: number[] = []
  for (let i = frame; i < layout.levels.length; i += layout.framesPerStep) out.push(i)
  return out
}

/**
 * The frame texel holding a tile's field texel (`col` west to east,
 * `row` north to south), whatever the storage orientation.
 */
export function fieldTexelInFrame(
  layout: VolumeLayout,
  rect: Pick<FrameRect, 'x' | 'y'>,
  col: number,
  row: number,
): { x: number; y: number } {
  return layout.tile.transposed ? { x: rect.x + row, y: rect.y + col } : { x: rect.x + col, y: rect.y + row }
}

/**
 * A pressure-ratio sub-tile's pitch: the slot's pitch split by the
 * sub-grid and rounded down to the 64-texel grid, so every sub-tile
 * starts on a CTU as a tile does. Sub-tiles pack from the slot's top
 * left and whatever the rounding leaves at its right and bottom is
 * unused. Rounding rather than requiring an exact split is what lets
 * a native pitch carry pressure: 2624×1216 is 41×19 CTUs, both prime,
 * so no grid of more than one sub-tile divides it, while 4×4 rounded
 * is 640×256. Where the split is exact (near-native's 2048×1024 by
 * 4×4) the two agree, and so does the spike's `pitch // 4`.
 */
function ratioSubPitch(layout: VolumeLayout, subGrid: { cols: number; rows: number }): { width: number; height: number } {
  const { pitch } = layout.tile
  const A = TILE_PITCH_ALIGN
  return {
    width: Math.floor(pitch.width / subGrid.cols / A) * A,
    height: Math.floor(pitch.height / subGrid.rows / A) * A,
  }
}

/** Field size of a pressure-ratio sub-tile, east-west by north-south. */
export function ratioSubTileSize(layout: VolumeLayout, pressure: VolumePressure): { width: number; height: number } {
  const { gutter, transposed } = layout.tile
  const sub = ratioSubPitch(layout, pressure.ratio.subGrid)
  const w = sub.width - 2 * gutter
  const h = sub.height - 2 * gutter
  return transposed ? { width: h, height: w } : { width: w, height: h }
}

/** The raster of level `level`'s pressure-ratio sub-tile, as stored. */
export function ratioSubTileRect(layout: VolumeLayout, pressure: VolumePressure, level: number): FrameRect {
  const { at, subGrid } = pressure.ratio
  const o = slotOrigin(layout, at.slot)
  const { gutter } = layout.tile
  const sub = ratioSubPitch(layout, subGrid)
  return {
    frame: at.frame,
    x: o.x + (level % subGrid.cols) * sub.width + gutter,
    y: o.y + Math.floor(level / subGrid.cols) * sub.height + gutter,
    width: sub.width - 2 * gutter,
    height: sub.height - 2 * gutter,
  }
}

// --- heights ---------------------------------------------------------------

/** Height of the volume's top, metres above ground. */
export function volumeTopM(layout: VolumeLayout): number {
  return layout.levels[layout.levels.length - 1].heightM
}

/**
 * Fractional level index at a height above ground: `i + f` between
 * levels `i` and `i + 1`, linear in height, since levels may be
 * unevenly spaced. `null` where the volume says nothing: below its
 * lowest level (the pipeline fills to the ground when it can, so a
 * lowest level above 0 m is the producer's statement that nothing
 * below it is known) and above its top.
 */
export function fractionalLevel(layout: VolumeLayout, heightM: number): number | null {
  const lv = layout.levels
  if (!Number.isFinite(heightM) || heightM < lv[0].heightM || heightM > lv[lv.length - 1].heightM) return null
  let lo = 0
  let hi = lv.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (lv[mid].heightM <= heightM) lo = mid
    else hi = mid
  }
  const span = lv[hi].heightM - lv[lo].heightM
  return Math.min(lo + (heightM - lv[lo].heightM) / span, lv.length - 1)
}

/** The level whose height is closest, for a readout that reports a
 *  measured code and never an interpolated one. `null` where
 *  `fractionalLevel` is. Ties go to the lower level. */
export function nearestLevel(layout: VolumeLayout, heightM: number): number | null {
  const f = fractionalLevel(layout, heightM)
  if (f === null) return null
  const i = Math.floor(f)
  if (i >= layout.levels.length - 1) return layout.levels.length - 1
  const lv = layout.levels
  return heightM - lv[i].heightM <= lv[i + 1].heightM - heightM ? i : i + 1
}

/**
 * The height-to-level table the shader reads: `size` entries spanning
 * the lowest level to the top, entry `k` the fractional level at
 * `bottom + k / (size - 1) · (top - bottom)`. Uploaded as R32F.
 *
 * The march reads it through `levelFromLut`, never `fractionalLevel`,
 * so the CPU's march (the picker's) and the GPU's agree sample for
 * sample. The table has no entries outside the volume: below the
 * lowest level and above the top are decided by comparing the height
 * itself, a sentinel interpolated across would move that edge by up to
 * an entry.
 */
export function buildLevelLut(layout: VolumeLayout, size = 1024): Float32Array {
  const lut = new Float32Array(size)
  const bottom = layout.levels[0].heightM
  const top = volumeTopM(layout)
  for (let k = 0; k < size; k++) {
    lut[k] = fractionalLevel(layout, k === size - 1 ? top : bottom + (k / (size - 1)) * (top - bottom)) ?? 0
  }
  return lut
}

/**
 * The fractional level at a height, read from `buildLevelLut`'s table
 * as the shader reads it: `null` outside `[bottom, top]`, otherwise the
 * two entries either side fetched with `texelFetch` and mixed. Not the
 * sampler's LINEAR filter, which on R32F needs `OES_texture_float_linear`,
 * an extension many mobile GPUs lack, and which interpolates at 8 bits
 * of weight on some of those that have it.
 *
 * Exact between level heights, since the lookup is linear there; within
 * an entry of a level height it is off by at most the change in slope
 * times a quarter of an entry, about 0.01 of a level at the spike's
 * 100 m lowest spacing with 1024 entries over 12 km.
 */
export function levelFromLut(layout: VolumeLayout, lut: Float32Array, heightM: number): number | null {
  const bottom = layout.levels[0].heightM
  const top = volumeTopM(layout)
  if (!(heightM >= bottom && heightM <= top)) return null
  const x = ((heightM - bottom) / (top - bottom)) * (lut.length - 1)
  const i = Math.min(Math.floor(x), lut.length - 2)
  const f = x - i
  return lut[i] * (1 - f) + lut[i + 1] * f
}

// --- headers ---------------------------------------------------------------

function headerCheck(step: number, frame: number): number {
  const s = step & 0xffff
  return ~((s & 0xf) + ((s >> 4) & 0xf) + ((s >> 8) & 0xf) + ((s >> 12) & 0xf) + (frame & 0xf)) & 0xf
}

/**
 * The header bits a producer writes, least significant first: one per
 * block, 1 white and 0 black. The timestep wraps at 2^16, which a
 * comparison between neighbouring frames never notices.
 */
export function encodeVolumeHeader(step: number, frame: number): number[] {
  const word = (step & 0xffff) | ((frame & 0xf) << 16) | (headerCheck(step, frame) << 20)
  const bits: number[] = []
  for (let b = 0; b < VOLUME_HEADER_BITS; b++) bits.push((word >>> b) & 1)
  return bits
}

/** A header's bits back to `(step, frame)`, or `null` when the check
 *  disagrees: a frame whose header cannot be read is not assembled. */
export function decodeVolumeHeader(bits: ArrayLike<number>): { step: number; frame: number } | null {
  if (bits.length !== VOLUME_HEADER_BITS) return null
  let word = 0
  for (let b = 0; b < VOLUME_HEADER_BITS; b++) {
    if (bits[b] !== 0 && bits[b] !== 1) return null
    word |= bits[b] << b
  }
  const step = word & 0xffff
  const frame = (word >>> 16) & 0xf
  if (((word >>> 20) & 0xf) !== headerCheck(step, frame)) return null
  return { step, frame }
}

/**
 * Read a header's bits from a decoded luma plane (one byte a texel,
 * `stride` bytes a row, image space): each block's interior mean
 * against mid-grey. Blocks are whole CTUs of black or white, so the
 * mean of the interior is far from the threshold at any setting.
 *
 * The plane is **full-range** luma, as a browser hands it over after
 * drawing the frame (the `glLumaSampler` path), with mid-grey at 127.5.
 * Raw limited-range Y (a WebCodecs `VideoFrame.copyTo`, or the spike's
 * `atlas.py`, which reads ffmpeg's output and thresholds at 125.5) puts
 * black at 16 and white at 235; whole-block means still land far from
 * either threshold, but a reader of raw Y should expand it first rather
 * than rely on that.
 */
export function readVolumeHeaderBits(plane: ArrayLike<number>, stride: number, header: VolumeHeader): number[] {
  const bits: number[] = []
  const B = VOLUME_HEADER_BLOCK
  const I = VOLUME_HEADER_INSET
  for (let b = 0; b < header.blocks; b++) {
    let sum = 0
    let n = 0
    for (let y = header.y + I; y < header.y + B - I; y++) {
      const row = y * stride
      for (let x = header.x + b * B + I; x < header.x + (b + 1) * B - I; x++) {
        sum += plane[row + x]
        n++
      }
    }
    bits.push(sum / n > 127.5 ? 1 : 0)
  }
  return bits
}

/**
 * Whether the frames caught for one timestep make a whole one: one per
 * frame index, in order, all naming the same timestep. Anything else,
 * a dropped callback shifting the frames by one above all, is refused,
 * since assembling it would tear one timestep's levels into the next's.
 */
export function isCompleteTimestep(
  layout: VolumeLayout,
  headers: ReadonlyArray<{ step: number; frame: number } | null>,
): boolean {
  if (headers.length !== layout.framesPerStep) return false
  const first = headers[0]
  if (!first) return false
  return headers.every((h, j) => h !== null && h.frame === j && h.step === first.step)
}

// --- values ----------------------------------------------------------------

/** A full-range code (0-255) of a coded tile back to its quantity. */
export function codedTileValue(code: number, tile: Pick<VolumeCodedTile, 'vmin' | 'vmax'>): number {
  return tile.vmin + (code / 255) * (tile.vmax - tile.vmin)
}

/** A ratio sub-tile's code (0-255) back to `p / p_s` for level `level`.
 *  A level whose range has no width (the ratio at the ground, 1
 *  everywhere) decodes to that one value whatever the code. */
export function ratioValue(code: number, pressure: VolumePressure, level: number): number {
  const [lo, hi] = pressure.ratio.ranges[level]
  return lo + (code / 255) * (hi - lo)
}

/**
 * Pressure (hPa) at a height above ground in one column, from that
 * column's surface pressure and each level's `p / p_s`, the plan's
 * `p = p_s · r`. Between levels `ln p` is interpolated linearly in
 * height, since pressure is close to exponential in height and `ln p`
 * close to linear. Below the lowest level the ground itself is the
 * lower point, where the ratio is 1 by definition. `null` below ground
 * or above the top, or for a ratio that is not positive.
 */
export function pressureAtHeight(
  layout: VolumeLayout,
  heightM: number,
  surfaceHpa: number,
  ratios: ArrayLike<number>,
): number | null {
  const lv = layout.levels
  if (!Number.isFinite(heightM) || heightM < 0 || heightM > lv[lv.length - 1].heightM) return null
  if (!(surfaceHpa > 0) || ratios.length !== lv.length) return null
  const lnP = (i: number): number | null => (ratios[i] > 0 ? Math.log(surfaceHpa * ratios[i]) : null)
  let h0 = 0
  let ln0: number | null = Math.log(surfaceHpa)
  let h1 = lv[0].heightM
  let ln1 = lnP(0)
  for (let i = 0; i < lv.length && heightM > lv[i].heightM; i++) {
    h0 = lv[i].heightM
    ln0 = lnP(i)
    h1 = lv[i + 1].heightM
    ln1 = lnP(i + 1)
  }
  if (ln0 === null || ln1 === null) return null
  if (h1 === h0) return Math.exp(ln1)
  return Math.exp(ln0 + ((heightM - h0) / (h1 - h0)) * (ln1 - ln0))
}

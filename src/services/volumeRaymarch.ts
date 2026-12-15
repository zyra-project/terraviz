// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The volume raymarch, as pure TypeScript (`docs/VOLUMETRIC_DATA_PLAN.md`
 * §Part 3). This is the mirror the plan asks for beside the GLSL: the
 * geometry, sampling and integration the shader will run, written so
 * they test without a GL context, and so the CPU picker (§Part 6) runs
 * the identical march for the ray under the pointer and cannot disagree
 * with what is drawn. The GLSL lands with its first renderer (Phase 2);
 * it transcribes this module, the split `equirectRtt.ts` and
 * `datasetProbe.ts` already have. The march's integration follows
 * Phase 0's spike shader (`scripts/volume-spike/march.html`); its
 * frame does not.
 *
 * Units: positions are in Earth radii in `equirectRtt`'s frame (y up
 * through the North Pole, longitude 0 on +x, 90°E on +z), so the volume
 * and the multi-monitor output share one convention. The spike's
 * `latLon` is `atan(n.x, n.z)`, longitude 0 on +z: transcribing it in
 * place of `directionToLatLon` would put the box a quarter turn away and
 * mirrored, and the meridian planes in `longitudeBound` hold only in
 * this frame. Heights are metres above ground; the displayed height is
 * the true one times the exaggeration `e`, so the shell's top sits at
 * `1 + e · top / R`.
 *
 * The GLSL is at the end (`VOLUME_MARCH_GLSL`), a transcription of the
 * functions above, held to them on real WebGL by
 * `scripts/volume-parity`. Where float32 forces a choice the mirror
 * makes the same one (`GROUND_TOLERANCE`).
 *
 * **The floor follows the terrain when the globe draws terrain** (Phase
 * 2e): heights are above ground, so on a globe whose terrain is
 * displaced the floor is lifted by the surface tile's elevation times
 * the terrain's own exaggeration (`floorLift`), and a sample below it
 * ends the ray, so a ridge in front of a plume hides it by the march's
 * own arithmetic, with no depth buffer read. The volume's height above
 * that floor is still stretched by the volume's exaggeration: two
 * exaggerations in one picture, the price the plan names for keeping
 * smoke on the ground under any terrain setting.
 *
 * What this does not do yet, by the plan's phasing: skip empty columns
 * (Phase 6), or light anything (the "natural" look, later). It draws the
 * "data" look: colour from the palette, and opacity from the value
 * (`sampleOpacity`).
 */

import { isTransparentLuma, lumaToValue, type ColorScale } from '../types/color-scale'
import {
  boxWidthDeg,
  fieldTexelInFrame,
  levelFromLut,
  nearestLevel,
  rasterRect,
  surfaceLayer,
  volumeLayerCount,
  volumeTopM,
  type VolumeBox,
  type VolumeLayout,
} from '../types/volume-layout'
import { directionToLatLon, type Vec3 } from '../output/equirectRtt'
import { VOLUME_MAX_STEPS } from './volumeView'

/** The radius the shell is built on, in metres. */
export const EARTH_RADIUS_M = 6_371_000

/** Transmittance below which the march stops: nothing behind shows. */
export const MARCH_MIN_TRANSMITTANCE = 0.01

/** How far inside the ground sphere, in Earth radii (about 6 m), a
 *  camera still counts as standing on it. A point placed on the surface
 *  lands a rounding error either side of radius 1, and which side must
 *  not decide whether a ray looking down sees the ground or the far
 *  side of the planet. Sized for the shader's float32, whose rounding
 *  near 1 is about 6e-8: a tolerance under that (it was 1e-9) squares
 *  to exactly 1 on the GPU, which then disagrees with this mirror for
 *  the very camera the tolerance is for. */
export const GROUND_TOLERANCE = 1e-6

/** How far outside its own set the shader's hull admits an endpoint, as
 *  a share of `t` (at least 1): a few float32 ulps, for an endpoint a
 *  compiler recomputed where it is tested (`VOLUME_MARCH_GLSL`). */
export const VOLUME_HULL_TOLERANCE = 1e-6

/**
 * One timestep's levels, texel by texel in field orientation: `col`
 * west to east, `row` north to south, both in range. On the GPU this is
 * the assembled array texture; on the CPU it is a snapshot of it, or the
 * decoded frames read through the layout (`frameTexels`). `levels` is
 * the field's level count; `fetch` reads a layer, so where the layout
 * carries a surface tile, layer `levels` is that tile (`surfaceLayer`).
 */
export interface VolumeTexels {
  width: number
  height: number
  levels: number
  fetch(layer: number, col: number, row: number): number
}

/** Everything the march reads, fixed for a timestep. The box is the
 *  layout's own, which a reader has checked against the row's. */
export interface MarchVolume {
  layout: VolumeLayout
  texels: VolumeTexels
  /** The dataset's scale: only its no-data band is read here. */
  scale: ColorScale
  /** 256 RGBA entries, `buildColorScaleLut` or a display transform of it. */
  lut: Uint8Array
  /** `buildLevelLut(layout)`: the height-to-level table the shader
   *  reads, read here the same way (`levelFromLut`). */
  levelLut: Float32Array
}

export interface MarchOptions {
  exaggeration: number
  /** Extinction per kilometre of path at full opacity (the top of the
   *  scale for a `value` volume, palette alpha 1 for a `palette` one),
   *  a displayed kilometre counting as `1 / exaggeration` of one in
   *  every direction. A drawing choice, set per scale top
   *  (`DEFAULT_VOLUME_VIEW`). */
  densityPerKm: number
  /** Samples across the clipped span. */
  steps: number
  /** Offset of the samples within their steps, in [0, 1). The shader
   *  hashes the pixel (`pixelJitter`) to hide banding; the picker uses
   *  the middle. */
  jitter?: number
  /** Nearest sampling in both directions ("show voxels"). */
  voxels?: boolean
  /** The terrain's exaggeration on the globe the volume is drawn over:
   *  0 (the default) where no terrain is drawn. The floor is lifted by
   *  the surface tile's elevation times this (`floorLift`). */
  terrainExaggeration?: number
}

/** Where a sample was taken. */
export interface VolumeSample {
  t: number
  lat: number
  lon: number
  /** True height, metres above ground. */
  heightM: number
  /** Fractional level at that height. */
  level: number
  /** Box UV, image space: u west to east, v north to south. */
  u: number
  v: number
}

export interface MarchResult {
  /** Accumulated colour, already weighted by its alpha, each 0-1. */
  rgb: [number, number, number]
  alpha: number
  stepsTaken: number
  /** The sample that contributed most (alpha times what was still
   *  visible), which is what a pointer over it means. `null` when
   *  nothing along the ray had any opacity. */
  pick: (VolumeSample & { weight: number }) | null
}

// --- geometry ----------------------------------------------------------------

const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z
const along = (o: Vec3, d: Vec3, t: number): Vec3 => ({ x: o.x + d.x * t, y: o.y + d.y * t, z: o.z + d.z * t })

/** A unit ray against a sphere at the origin: the entry and exit
 *  distances, or `null` for a miss. */
export function raySphere(o: Vec3, d: Vec3, r: number): [number, number] | null {
  const b = dot(o, d)
  // From the foot of the perpendicular, not `b² - (|o|² - r²)`: for a
  // camera D radii out that form cancels two numbers near D² and, in the
  // shader's float32, put the ground tens of metres off at D = 8.
  const f = along(o, d, -b)
  const h = r * r - dot(f, f)
  if (h < 0) return null
  const s = Math.sqrt(h)
  return [-b - s, -b + s]
}

/** Radius of the shell's top at an exaggeration, in Earth radii, over
 *  an unlifted floor; `marchSpan` adds the most the floor is lifted. */
export function shellTopRadius(layout: VolumeLayout, exaggeration: number): number {
  return 1 + (exaggeration * volumeTopM(layout)) / EARTH_RADIUS_M
}

/**
 * How the floor is lifted, in Earth radii: at a sample whose surface
 * tile code is `c` (bilinear, as the march reads it), by
 * `max(0, a + b · c)`, which is the elevation `vmin + c / 255 · (vmax -
 * vmin)` in metres times `terrainExaggeration / EARTH_RADIUS_M`. `max`
 * is the most it is lifted anywhere, which the shell's outer sphere
 * takes in. `null` when the floor stays the sphere: no terrain drawn, or
 * no surface tile to lift it by. Worked out here in double precision so
 * the shader starts from the mirror's numbers rounded (`volumeUniforms`).
 *
 * MapLibre's globe displaces its terrain by `exaggeration · elevation /
 * 6,371,008.8 m`; dividing by `EARTH_RADIUS_M`, 9 m less, puts a 5×
 * Everest 6 cm higher. **The floor never goes below sea level**: an
 * elevation under 0 (Death Valley, a coded sea level a step low) lifts
 * by nothing, so the sphere the march already hides behind stays under
 * the floor everywhere, at the cost of a floor a few hundred displayed
 * metres above a 5× Death Valley.
 */
export function floorLift(
  layout: Pick<VolumeLayout, 'surfaceTile'>,
  terrainExaggeration: number | undefined,
): { a: number; b: number; max: number } | null {
  const tile = layout.surfaceTile
  const k = (terrainExaggeration ?? 0) / EARTH_RADIUS_M
  if (!tile || !(k > 0)) return null
  const a = k * tile.vmin
  const b = (k * (tile.vmax - tile.vmin)) / 255
  return { a, b, max: Math.max(0, a + b * 255) }
}

/** The floor's lift at box UV `(u, v)`, in Earth radii: the surface
 *  layer sampled as the array samples it, through `floorLift`. */
function floorAt(lift: { a: number; b: number }, tx: VolumeTexels, layer: number, u: number, v: number): number {
  return Math.max(0, lift.a + lift.b * bilinear(tx, layer, u, v))
}

/** Box UV for a point, image space, or `null` outside the box. */
export function boxUv(box: VolumeBox, lat: number, lon: number): { u: number; v: number } | null {
  if (!(box.n > box.s) || !(lat >= box.s && lat <= box.n)) return null
  const width = boxWidthDeg(box)
  const du = (((lon - box.w) % 360) + 360) % 360
  if (du > width) return null
  return { u: du / width, v: (box.n - lat) / (box.n - box.s) }
}

// Sets of t as sorted, disjoint closed intervals, for the box clip.
type Intervals = Array<[number, number]>
const ALL: Intervals = [[-Infinity, Infinity]]

function intersect(a: Intervals, b: Intervals): Intervals {
  const out: Intervals = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i][0], b[j][0])
    const hi = Math.min(a[i][1], b[j][1])
    if (lo <= hi) out.push([lo, hi])
    if (a[i][1] < b[j][1]) i++
    else j++
  }
  return out
}

function union(a: Intervals, b: Intervals): Intervals {
  const all = [...a, ...b].sort((p, q) => p[0] - q[0])
  const out: Intervals = []
  for (const iv of all) {
    const last = out[out.length - 1]
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1])
    else out.push([iv[0], iv[1]])
  }
  return out
}

/** Where `a + b t >= 0`. */
function linearGE(a: number, b: number): Intervals {
  if (b > 0) return [[-a / b, Infinity]]
  if (b < 0) return [[-Infinity, -a / b]]
  return a >= 0 ? ALL : []
}

/** Where `A t² + B t + C >= 0`. */
function quadGE(A: number, B: number, C: number): Intervals {
  if (A === 0) return linearGE(C, B)
  const disc = B * B - 4 * A * C
  if (disc < 0) return A > 0 ? ALL : []
  // The stable pair of roots: no cancellation when B dominates.
  const q = -0.5 * (B + (B >= 0 ? 1 : -1) * Math.sqrt(disc))
  let r1 = q / A
  let r2 = q !== 0 ? C / q : r1
  if (r1 > r2) [r1, r2] = [r2, r1]
  return A > 0 ? [[-Infinity, r1], [r2, Infinity]] : [[r1, r2]]
}

/** Where the ray's latitude is at least `latDeg` (`sign` 1), or at most
 *  it (`sign` -1): `sign · y >= sign · sin(lat) · |p|`. */
function latitudeBound(o: Vec3, d: Vec3, latDeg: number, sign: 1 | -1): Intervals {
  const k = sign * Math.sin((latDeg * Math.PI) / 180)
  const oy = sign * o.y
  const dy = sign * d.y
  const k2 = k * k
  // Y = oy + dy t carries the sign; Q = Y² - k²|p|² compares magnitudes.
  const A = dy * dy - k2 * dot(d, d)
  const B = 2 * (oy * dy - k2 * dot(o, d))
  const C = oy * oy - k2 * dot(o, o)
  const above = linearGE(oy, dy)
  // k >= 0: Y >= 0 and Y >= k|p|, so both; k < 0: Y >= 0 or |Y| <= |k||p|.
  return k >= 0 ? intersect(above, quadGE(A, B, C)) : union(above, quadGE(-A, -B, -C))
}

/** Where the ray's longitude falls between the box's west and east
 *  meridians, each a plane through the axis. */
function longitudeBound(o: Vec3, d: Vec3, box: VolumeBox): Intervals {
  const width = boxWidthDeg(box)
  if (width >= 360) return ALL
  const rad = Math.PI / 180
  // n_λ = (-sin λ, 0, cos λ): dot(p, n_λ) = cos(lat) · sin(lon - λ).
  const nw = { x: -Math.sin(box.w * rad), y: 0, z: Math.cos(box.w * rad) }
  const ne = { x: -Math.sin(box.e * rad), y: 0, z: Math.cos(box.e * rad) }
  const eastOfW = linearGE(dot(o, nw), dot(d, nw))
  const westOfE = linearGE(-dot(o, ne), -dot(d, ne))
  // A wedge up to a half turn is convex; a wider one is the union.
  return width <= 180 ? intersect(eastOfW, westOfE) : union(eastOfW, westOfE)
}

/**
 * The part of a unit ray the march walks: inside the shell (its top
 * `lift` higher, the most `floorLift` raises the floor), in front of
 * the camera and the ground, and within the box's wedge. The camera can
 * be inside the shell (a low view at a high exaggeration, a head in the
 * smoke in VR), so the march starts at `max(0, entry)`. A camera on the
 * ground, to within `GROUND_TOLERANCE`, sees nothing below its horizon
 * and the volume at or above it; one inside the Earth sees out through
 * it, from where the ray leaves the ground. The box clip
 * returns the hull of the ray's in-box part, which can be two pieces
 * where a ray leaves a latitude band and re-enters it; the per-sample
 * test still drops what lies between. `null` when nothing is left.
 */
export function marchSpan(
  o: Vec3,
  d: Vec3,
  layout: VolumeLayout,
  exaggeration: number,
  lift = 0,
): { t0: number; t1: number } | null {
  const { box } = layout
  const outer = raySphere(o, d, shellTopRadius(layout, exaggeration) + lift)
  if (!outer) return null
  let t0 = Math.max(0, outer[0])
  let t1 = outer[1]
  const ground = raySphere(o, d, 1)
  if (ground && ground[1] > 0) {
    if (dot(o, o) >= (1 - GROUND_TOLERANCE) ** 2) {
      // On or above the ground, which hides everything past it.
      if (dot(o, d) < 0) t1 = Math.min(t1, Math.max(0, ground[0]))
    } else {
      // Inside the Earth: the globe is drawn from outside only, so a
      // camera there (a head inside a VR globe) sees out through it.
      t0 = Math.max(t0, ground[1])
    }
  }
  if (!(t1 > t0)) return null
  let set: Intervals = [[t0, t1]]
  if (box.s > -90) set = intersect(set, latitudeBound(o, d, box.s, 1))
  if (box.n < 90) set = intersect(set, latitudeBound(o, d, box.n, -1))
  set = intersect(set, longitudeBound(o, d, box))
  if (set.length === 0 || !(set[set.length - 1][1] > set[0][0])) return null
  return { t0: set[0][0], t1: set[set.length - 1][1] }
}

// --- sampling ----------------------------------------------------------------

/**
 * A timestep's texels read straight from its decoded frames (one luma
 * byte a texel, `stride` bytes a row) through the layout, transposed
 * tiles included, the surface tile as its own layer: the CPU's view of
 * what the GPU assembles.
 */
export function frameTexels(
  layout: VolumeLayout,
  frames: ReadonlyArray<{ data: ArrayLike<number>; stride: number }>,
): VolumeTexels {
  const rects = layout.levels.map(lv => rasterRect(layout, lv.at))
  if (layout.surfaceTile) rects.push(rasterRect(layout, layout.surfaceTile.at))
  return {
    width: layout.tile.width,
    height: layout.tile.height,
    levels: layout.levels.length,
    fetch(level, col, row) {
      const rect = rects[level]
      const { x, y } = fieldTexelInFrame(layout, rect, col, row)
      const f = frames[rect.frame]
      return f.data[y * f.stride + x]
    },
  }
}

/** LINEAR with CLAMP_TO_EDGE, as the array texture samples a level. */
function bilinear(tx: VolumeTexels, level: number, u: number, v: number): number {
  const x = Math.min(Math.max(u * tx.width - 0.5, 0), tx.width - 1)
  const y = Math.min(Math.max(v * tx.height - 0.5, 0), tx.height - 1)
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(x0 + 1, tx.width - 1)
  const y1 = Math.min(y0 + 1, tx.height - 1)
  const fx = x - x0
  const fy = y - y0
  const top = tx.fetch(level, x0, y0) * (1 - fx) + tx.fetch(level, x1, y0) * fx
  const bottom = tx.fetch(level, x0, y1) * (1 - fx) + tx.fetch(level, x1, y1) * fx
  return top * (1 - fy) + bottom * fy
}

/** The texel a point falls in, for nearest sampling and the readout. */
function nearestTexel(tx: VolumeTexels, u: number, v: number): { col: number; row: number } {
  return {
    col: Math.min(Math.max(Math.floor(u * tx.width), 0), tx.width - 1),
    row: Math.min(Math.max(Math.floor(v * tx.height), 0), tx.height - 1),
  }
}

/** The level a grid cell is drawn from with "show voxels" on: the
 *  nearest by the height table, ties going down as the readout's do.
 *  Shared by `displayCode` and `readVoxel`, so the readout names the
 *  level drawn. */
export function drawnLevel(level: number, levels: number): number {
  return Math.min(Math.max(Math.ceil(level - 0.5), 0), levels - 1)
}

/**
 * The code the display draws at a point, and the fraction of it that is
 * data, from the fractional level the table gives (`levelFromLut`).
 * Three paths, as §Interpolation sets them out:
 * - **voxels**: the nearest level's nearest texel, unblended, the level
 *   `ceil(level - 0.5)` so a tie goes down as `nearestLevel`'s does;
 * - **no no-data band** (`dataMinLuma` 0, smoke's case, where absence
 *   is zero): bilinear within each level, linear between the two levels
 *   either side;
 * - **a no-data band**: the same eight taps, those below the band
 *   dropped and the weights renormalised over the rest, with the
 *   present fraction scaling the opacity, so absence is never blended
 *   into a value nobody measured.
 */
export function displayCode(
  volume: MarchVolume,
  level: number,
  u: number,
  v: number,
  voxels = false,
): { code: number; present: number } {
  const tx = volume.texels
  const lo = volume.scale.dataMinLuma ?? 0
  if (voxels) {
    const k = drawnLevel(level, tx.levels)
    const { col, row } = nearestTexel(tx, u, v)
    const code = tx.fetch(k, col, row)
    return { code, present: code >= lo ? 1 : 0 }
  }
  const l0 = Math.floor(level)
  const l1 = Math.min(l0 + 1, tx.levels - 1)
  const wl = level - l0
  if (lo === 0) {
    return { code: bilinear(tx, l0, u, v) * (1 - wl) + bilinear(tx, l1, u, v) * wl, present: 1 }
  }
  const x = Math.min(Math.max(u * tx.width - 0.5, 0), tx.width - 1)
  const y = Math.min(Math.max(v * tx.height - 0.5, 0), tx.height - 1)
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(x0 + 1, tx.width - 1)
  const y1 = Math.min(y0 + 1, tx.height - 1)
  const fx = x - x0
  const fy = y - y0
  let sum = 0
  let weight = 0
  for (const [k, wk] of [[l0, 1 - wl], [l1, wl]] as const) {
    for (const [cx, cy, w] of [[x0, y0, (1 - fx) * (1 - fy)], [x1, y0, fx * (1 - fy)],
                               [x0, y1, (1 - fx) * fy], [x1, y1, fx * fy]] as const) {
      const c = tx.fetch(k, cx, cy)
      if (c >= lo) {
        sum += c * w * wk
        weight += w * wk
      }
    }
  }
  return weight > 0 ? { code: sum / weight, present: weight } : { code: 0, present: 0 }
}

// --- the march ---------------------------------------------------------------

/**
 * How opaque a sample is, before the step length: its share of full
 * extinction. A `value` volume (an amount, the default) takes the
 * value above the bottom of its scale, `(code - lo) / (255 - lo)`, which
 * is `(value - vmin) / (vmax - vmin)` and so in proportion to the amount
 * only because `volumeScaleProblem` holds `vmin` to 0; the palette's
 * alpha is only a gate, so its transparent band stays clear. A
 * `palette` volume takes the palette's alpha. Either way the present
 * fraction scales it, so absence adds nothing. A value above `vmax` is
 * coded 255, so extinction stops growing at the top of the scale.
 */
/**
 * Why a layout and its scale cannot be drawn together, or `null`. A
 * `value` volume's opacity follows `value - vmin`, which is the amount
 * only when the scale starts at 0: a temperature that left out
 * `extinction: 'palette'` (`vmin` near 200 K) would draw warm air
 * opaque and cold air clear, and a signed anomaly its most negative
 * values clear, each a plausible picture and a wrong one. So the volume
 * is refused and its owner shows the 2D companion.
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

export function sampleOpacity(
  volume: Pick<MarchVolume, 'layout' | 'scale'>,
  code: number,
  present: number,
  /** The palette's alpha at the sample's nearest code, 0 to 1, read once
   *  by the caller as the shader reads it once. */
  alpha: number,
): number {
  if (volume.layout.extinction === 'palette') return alpha * present
  const lo = volume.scale.dataMinLuma ?? 0
  const amount = alpha > 0 ? Math.min(1, Math.max(0, (code - lo) / (255 - lo))) : 0
  return amount * present
}

/**
 * One ray through the volume: front-to-back emission and absorption,
 * stopping once less than `MARCH_MIN_TRANSMITTANCE` shows through.
 *
 * **Exaggeration thins as it stretches.** A volume drawn `e` times
 * taller is drawn `e` times thinner: extinction is per kilometre of
 * true height, and a displayed step of length `ds` counts as
 * `ds / e`, whatever its direction. So a line of sight is never more opaque
 * than the true field seen at the same angle: a layer wide enough
 * that a ray leaves through its top or bottom looks the same at any
 * exaggeration, and straight down a column is as opaque at 1× as at
 * 100×, while a feature narrower than `e · h · tan θ` seen at a slant
 * is left through its side and draws fainter (the plan's Part 3,
 * Integration). Counting only the step's radial part as stretched
 * (the first build) kept the straight-down column true and nothing
 * else: at the 50° a volume opens at, a stretched layer was crossed
 * about 38 times as far as at 1× and read as a wall, more smoke than
 * there is. The shells' sideways spread, `(1 + e·h/R) / (1 + h/R)`,
 * is not thinned (9% at 12 km and 50×), so a layer high in a strongly
 * stretched volume is drawn over a little more ground than it covers.
 *
 * **Raised ground ends the ray.** A sample's height is measured from
 * the floor under it (`floorLift`, the sphere when no terrain is drawn),
 * and the first sample inside the box that falls below a floor lifted
 * above the sphere stops the march: the terrain stands between the
 * camera and everything further along, so a ridge in front of a plume
 * hides it. A sample below an unlifted floor (sea, or no terrain) is
 * passed over, as before terrain: `marchSpan` already ends a ray at the
 * sphere, and only a camera within `GROUND_TOLERANCE` of it or inside
 * the Earth starts one under it, which must see out. Outside the box
 * there is no floor to fall below, so a mountain outside it hides
 * nothing.
 */
export function marchRay(origin: Vec3, direction: Vec3, volume: MarchVolume, opts: MarchOptions): MarchResult {
  const len = Math.hypot(direction.x, direction.y, direction.z)
  const d = { x: direction.x / len, y: direction.y / len, z: direction.z / len }
  const result: MarchResult = { rgb: [0, 0, 0], alpha: 0, stepsTaken: 0, pick: null }
  const e = opts.exaggeration
  const lift = floorLift(volume.layout, opts.terrainExaggeration)
  const surface = surfaceLayer(volume.layout) ?? 0
  const span = marchSpan(origin, d, volume.layout, e, lift?.max ?? 0)
  if (!span || !(e > 0) || opts.steps < 1) return result
  const top = volumeTopM(volume.layout)
  const dt = (span.t1 - span.t0) / opts.steps
  const jitter = opts.jitter ?? 0.5
  let best = 0
  for (let i = 0; i < opts.steps; i++) {
    if (1 - result.alpha < MARCH_MIN_TRANSMITTANCE) break
    result.stepsTaken++
    const t = span.t0 + (i + jitter) * dt
    const x = along(origin, d, t)
    const r = Math.hypot(x.x, x.y, x.z)
    const { lat, lon } = directionToLatLon({ x: x.x / r, y: x.y / r, z: x.z / r })
    const uv = boxUv(volume.layout.box, lat, lon)
    if (!uv) continue
    const floor = lift ? floorAt(lift, volume.texels, surface, uv.u, uv.v) : 0
    const heightM = ((r - 1 - floor) * EARTH_RADIUS_M) / e
    if (heightM < 0) {
      // Under raised ground the ray has met the terrain. On the sphere
      // (no lift there) a sample can only be under it within the ground
      // tolerance or for a camera inside the Earth, both of which
      // `marchSpan` sends on, so it is passed over as before.
      if (floor > 0) break
      continue
    }
    if (heightM > top) continue
    const level = levelFromLut(volume.layout, volume.levelLut, heightM)
    if (level === null) continue
    const s = displayCode(volume, level, uv.u, uv.v, opts.voxels)
    if (s.present === 0) continue
    const k = Math.min(255, Math.max(0, Math.round(s.code))) * 4
    const opacity = sampleOpacity(volume, s.code, s.present, volume.lut[k + 3] / 255)
    if (opacity === 0) continue
    const dsKm = (dt * EARTH_RADIUS_M) / (1000 * e)
    const a = 1 - Math.exp(-opts.densityPerKm * opacity * dsKm)
    const w = (1 - result.alpha) * a
    result.rgb[0] += (w * volume.lut[k]) / 255
    result.rgb[1] += (w * volume.lut[k + 1]) / 255
    result.rgb[2] += (w * volume.lut[k + 2]) / 255
    result.alpha += w
    if (w > best) {
      best = w
      result.pick = { t, lat, lon, heightM, level, u: uv.u, v: uv.v, weight: w }
    }
  }
  return result
}

/**
 * What the readout reports for a sample: a voxel's exact code and its
 * value, never an interpolation, so what the globe *says* is a measured
 * number even where what it *draws* is smoothed. `value` is `null` in
 * the transparent or no-data band.
 *
 * The voxel is the nearest level's nearest texel, unless that one's
 * code adds no opacity by the march's own rule (`sampleOpacity`: hidden
 * by the palette, or at the bottom of a value volume's scale) and the
 * sample was drawn smoothed (`voxels` off). Then it is the voxel, among
 * the eight the sample blended (`displayCode`'s taps), that contributes
 * most: its weight in the blend times its own opacity, so a dense
 * neighbour outranks a barely drawn one. At a plume's edge the blend
 * draws a sample from its neighbours while the nearest voxel holds
 * clear air, and reporting that voxel put "No data" over smoke on
 * screen (about one reading in a hundred on the fixture), or "0" where
 * the scale has no transparent band. Where no tap adds opacity (a
 * palette that hides codes above others it shows), the nearest is
 * reported. With `voxels` on it is the grid cell drawn: the nearest
 * texel of the level `displayCode` draws, read from the height table,
 * which can differ from the level nearest the height where levels sit
 * closer than one of its entries.
 */
export function readVoxel(
  volume: MarchVolume,
  sample: Pick<VolumeSample, 'heightM' | 'level' | 'u' | 'v'>,
  voxels = false,
): { level: number; col: number; row: number; code: number; value: number | null } | null {
  const tx = volume.texels
  const lo = volume.scale.dataMinLuma ?? 0
  const opacity = (code: number) => (code < lo ? 0 : sampleOpacity(volume, code, 1, volume.lut[code * 4 + 3] / 255))
  const voxel = (k: number, col: number, row: number) => {
    const code = tx.fetch(k, col, row)
    const value = isTransparentLuma(code, volume.scale) ? null : lumaToValue(code, volume.scale)
    return { level: k, col, row, code, value }
  }
  const { col, row } = nearestTexel(tx, sample.u, sample.v)
  // Grid cells are drawn from the table's level (`displayCode`), which
  // is not always the level nearest the height where levels sit closer
  // than an entry of it.
  if (voxels) return voxel(drawnLevel(sample.level, tx.levels), col, row)
  const level = nearestLevel(volume.layout, sample.heightM)
  if (level === null) return null
  const nearest = voxel(level, col, row)
  if (opacity(nearest.code) > 0) return nearest
  const l0 = Math.min(Math.max(Math.floor(sample.level), 0), tx.levels - 1)
  const l1 = Math.min(l0 + 1, tx.levels - 1)
  const wl = sample.level - l0
  const x = Math.min(Math.max(sample.u * tx.width - 0.5, 0), tx.width - 1)
  const y = Math.min(Math.max(sample.v * tx.height - 0.5, 0), tx.height - 1)
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(x0 + 1, tx.width - 1)
  const y1 = Math.min(y0 + 1, tx.height - 1)
  const fx = x - x0
  const fy = y - y0
  let best: { k: number; cx: number; cy: number } | null = null
  let most = 0
  for (const [k, wk] of [[l0, 1 - wl], [l1, wl]] as const) {
    for (const [cx, cy, w] of [[x0, y0, (1 - fx) * (1 - fy)], [x1, y0, fx * (1 - fy)],
                               [x0, y1, (1 - fx) * fy], [x1, y1, fx * fy]] as const) {
      const shows = w * wk * opacity(tx.fetch(k, cx, cy))
      if (shows > most) {
        most = shows
        best = { k, cx, cy }
      }
    }
  }
  return best ? voxel(best.k, best.cx, best.cy) : nearest
}

/** Where a texel's centre is, `lon` in [-180, 180): the place the
 *  readout names for the voxel whose value it reports. */
export function texelCentreLatLon(
  box: VolumeBox,
  width: number,
  height: number,
  col: number,
  row: number,
): { lat: number; lon: number } {
  const lat = box.n - ((row + 0.5) / height) * (box.n - box.s)
  const lon = box.w + ((col + 0.5) / width) * boxWidthDeg(box)
  return { lat, lon: ((((lon + 180) % 360) + 360) % 360) - 180 }
}

/** A rectangle of one level's texels, bounds included. */
export interface TexelRect {
  col0: number
  row0: number
  col1: number
  row1: number
}

/**
 * Every texel `marchRay` and then `readVoxel` can read for one ray, as
 * rectangles per layer of the array (`volumeLayerCount`), none for a
 * layer the ray never reaches: the readout reads these back from the GPU
 * (Part 6), never whole layers. It walks every one of the march's sample
 * positions, which need no texels, and skips the early stop on opacity,
 * which needs the field's: so it holds whatever the field's values turn
 * out to be. Each sample adds the levels either side of its fractional
 * level and the level nearest its height (they can differ by the
 * table's rounding), and the 2 × 2 texels bilinear filtering reads,
 * among which the nearest texel always lies, and among which `readVoxel`
 * looks for a drawn voxel.
 *
 * **One rectangle per stretch of the ray that meets a level.** A slanted
 * ray meets each level along a short part of itself, so its rectangles
 * stay small where one over the whole ray would span all of its run.
 * And a ray past the limb meets each level above its lowest point
 * twice, going down and coming up, about 2·√(2R·e·Δh) apart (1,600 km
 * at 50× for a level 1 km above it): one rectangle over both crossings
 * of a diagonal ray read millions of texels and passed the readout's
 * cap, where one per crossing reads a few hundred thousand. A stretch
 * ends at a sample that does not meet the level; one that starts
 * against the last rectangle extends it rather than starting another.
 *
 * **A lifted floor needs its own texels first.** Where the floor follows
 * the terrain (`floorLift`), a sample's height, and so its level, depends
 * on the surface tile under it, and the march stops at the first sample
 * below the floor: `volume.texels` must then hold the surface tile along
 * the ray, which `floorFootprint` says where to read. The footprint then
 * stops where the march would, and adds the surface tile's taps for
 * every sample up to there, in rectangles of at most
 * `FLOOR_RECT_SPAN` texels a side, since every sample in the box reads
 * the surface and one rectangle over a long ray would span its run.
 */
export function marchFootprint(
  origin: Vec3,
  direction: Vec3,
  volume: Pick<MarchVolume, 'layout' | 'levelLut'> & { texels?: VolumeTexels },
  opts: Pick<MarchOptions, 'exaggeration' | 'steps' | 'jitter' | 'terrainExaggeration'>,
): TexelRect[][] {
  if (floorLift(volume.layout, opts.terrainExaggeration) && !volume.texels) {
    throw new Error('volume: a lifted floor needs the surface tile read first (floorFootprint)')
  }
  return footprint(origin, direction, volume, opts, false)
}

/**
 * The surface tile's texels a ray reads before its levels can be known
 * (`marchFootprint`): the 2 × 2 taps at every sample in the box, in
 * rectangles of at most `FLOOR_RECT_SPAN` texels a side, with no stop,
 * since where the ray meets the ground is what they say. Per layer as
 * `marchFootprint`'s, only the surface layer's filled, and every layer
 * empty where the floor is not lifted.
 */
export function floorFootprint(
  origin: Vec3,
  direction: Vec3,
  volume: Pick<MarchVolume, 'layout' | 'levelLut'>,
  opts: Pick<MarchOptions, 'exaggeration' | 'steps' | 'jitter' | 'terrainExaggeration'>,
): TexelRect[][] {
  return footprint(origin, direction, volume, opts, true)
}

/** The longest side, in texels, a footprint's rectangle of the surface
 *  tile grows to before another starts: a ray grazing a box reads the
 *  surface along all of its run, a diagonal one a box's worth of it. */
export const FLOOR_RECT_SPAN = 64

function footprint(
  origin: Vec3,
  direction: Vec3,
  volume: Pick<MarchVolume, 'layout' | 'levelLut'> & { texels?: VolumeTexels },
  opts: Pick<MarchOptions, 'exaggeration' | 'steps' | 'jitter' | 'terrainExaggeration'>,
  floorOnly: boolean,
): TexelRect[][] {
  const { layout } = volume
  const rects: TexelRect[][] = Array.from({ length: volumeLayerCount(layout) }, () => [])
  /** The last sample to meet each layer. */
  const met: number[] = rects.map(() => -2)
  const lift = floorLift(layout, opts.terrainExaggeration)
  if (floorOnly && !lift) return rects
  const surface = surfaceLayer(layout) ?? 0
  const len = Math.hypot(direction.x, direction.y, direction.z)
  const d = { x: direction.x / len, y: direction.y / len, z: direction.z / len }
  const e = opts.exaggeration
  const span = marchSpan(origin, d, layout, e, lift?.max ?? 0)
  if (!span || !(e > 0) || opts.steps < 1) return rects
  const top = volumeTopM(layout)
  const dt = (span.t1 - span.t0) / opts.steps
  const jitter = opts.jitter ?? 0.5
  const w = layout.tile.width
  const h = layout.tile.height
  const add = (i: number, k: number, c0: number, r0: number, c1: number, r1: number, most = Infinity) => {
    const runs = rects[k]
    const r = runs[runs.length - 1]
    // The same stretch, or a new one that starts against the last
    // rectangle (within a texel), extends it, if it stays within `most`.
    const against = r && c0 <= r.col1 + 1 && c1 >= r.col0 - 1 && r0 <= r.row1 + 1 && r1 >= r.row0 - 1
    const fits = r && Math.max(r.col1, c1) - Math.min(r.col0, c0) < most && Math.max(r.row1, r1) - Math.min(r.row0, r0) < most
    if (r && (met[k] >= i - 1 || against) && fits) {
      r.col0 = Math.min(r.col0, c0)
      r.row0 = Math.min(r.row0, r0)
      r.col1 = Math.max(r.col1, c1)
      r.row1 = Math.max(r.row1, r1)
    } else {
      runs.push({ col0: c0, row0: r0, col1: c1, row1: r1 })
    }
    met[k] = i
  }
  for (let i = 0; i < opts.steps; i++) {
    const t = span.t0 + (i + jitter) * dt
    const x = along(origin, d, t)
    const r = Math.hypot(x.x, x.y, x.z)
    const { lat, lon } = directionToLatLon({ x: x.x / r, y: x.y / r, z: x.z / r })
    const uv = boxUv(layout.box, lat, lon)
    if (!uv) continue
    // `displayCode`'s taps, and the floor's: x0 = floor(clamp(u · w − ½))
    // and the one east of it; the nearest texel, floor(u · w), is one of
    // the two.
    const c0 = Math.floor(Math.min(Math.max(uv.u * w - 0.5, 0), w - 1))
    const r0 = Math.floor(Math.min(Math.max(uv.v * h - 0.5, 0), h - 1))
    const c1 = Math.min(c0 + 1, w - 1)
    const r1 = Math.min(r0 + 1, h - 1)
    if (lift) {
      add(i, surface, c0, r0, c1, r1, FLOOR_RECT_SPAN)
      if (floorOnly) continue
    }
    const floor = lift ? floorAt(lift, volume.texels as VolumeTexels, surface, uv.u, uv.v) : 0
    const heightM = ((r - 1 - floor) * EARTH_RADIUS_M) / e
    if (heightM < 0) {
      if (floor > 0) break
      continue
    }
    if (heightM > top) continue
    const level = levelFromLut(layout, volume.levelLut, heightM)
    if (level === null) continue
    const l0 = Math.floor(level)
    const l1 = Math.min(l0 + 1, layout.levels.length - 1)
    add(i, l0, c0, r0, c1, r1)
    add(i, l1, c0, r0, c1, r1)
    const nearest = nearestLevel(layout, heightM)
    if (nearest !== null) add(i, nearest, c0, r0, c1, r1)
  }
  return rects
}

/**
 * How many texels a footprint covers, over every layer: as given, or,
 * with `widen`, as a read `margin` texels wider each side would cover
 * on a level `width` × `height` (`VolumeAtlas.readShown`'s margin), the
 * figure the readout's cap is held to.
 */
export function footprintTexelCount(
  rects: ReadonlyArray<ReadonlyArray<TexelRect>>,
  widen?: { margin: number; width: number; height: number },
): number {
  const m = widen?.margin ?? 0
  let n = 0
  for (const runs of rects) {
    for (const r of runs) {
      const c0 = Math.max(0, r.col0 - m)
      const r0 = Math.max(0, r.row0 - m)
      const c1 = widen ? Math.min(widen.width - 1, r.col1 + m) : r.col1
      const r1 = widen ? Math.min(widen.height - 1, r.row1 + m) : r.row1
      n += (c1 - c0 + 1) * (r1 - r0 + 1)
    }
  }
  return n
}

// --- the GLSL ------------------------------------------------------------------

// The shader's loop bound lives with the view's rule (`volumeView`), which
// the layer and the controls load without the march.
export { VOLUME_MAX_STEPS }

/** A number as a GLSL float literal, which needs its decimal point. */
const glslFloat = (x: number): string => {
  if (!Number.isFinite(x)) throw new RangeError(`volume: ${x} is not a GLSL float`)
  const s = String(x)
  // `1e+21` is already a float literal; `1e+21.0` is not one at all.
  return Number.isInteger(x) && !/e/i.test(s) ? `${s}.0` : s
}

/**
 * The march's jitter for a pixel: interleaved gradient noise over
 * `gl_FragCoord` (the pixel's centre, `x + 0.5`, counted from the
 * bottom), so neighbouring pixels sample at offsets that cancel to the
 * eye instead of banding. The shader's `volumeJitter` is this line.
 */
export function pixelJitter(fragX: number, fragY: number): number {
  const fract = (x: number) => x - Math.floor(x)
  return fract(52.9829189 * fract(0.06711056 * fragX + 0.00583715 * fragY))
}

/**
 * The uniforms `VOLUME_MARCH_GLSL` declares, by name, with their GLSL
 * types; `volumeUniforms` fills them. Everything that can be worked out
 * once per volume in double precision is, so the GPU's float32 starts
 * from the mirror's numbers rounded, not recomputed.
 */
export const VOLUME_UNIFORM_TYPES = {
  /** south, north, west, width, in degrees. */
  uVolumeBox: 'vec4',
  /** sin(south), sin(north): the latitude cones. */
  uVolumeLatSin: 'vec2',
  /** The west and east meridian planes' normals, (x, z) each. */
  uVolumeMeridians: 'vec4',
  /** Clip to the south bound, the north bound, the meridians; the
   *  wedge is wider than a half turn (a union, not an intersection). */
  uVolumeClip: 'ivec4',
  /** The lowest and the top level's heights, metres above ground. */
  uVolumeHeights: 'vec2',
  /** The field's level count: the array's layers before the surface
   *  tile's (`surfaceLayer`), which the level lookups must not reach. */
  uVolumeLevels: 'int',
  /** `floorLift`'s `a`, `b` and `max`, in Earth radii: zeros when the
   *  floor is not lifted. */
  uVolumeFloor: 'vec3',
  /** The floor is lifted, so the surface tile's layer is sampled. */
  uVolumeLifted: 'bool',
  /** `dataMinLuma`, 0 where absence is zero. */
  uVolumeNoData: 'float',
  /** A `value` volume (`sampleOpacity`): false for `palette`. */
  uVolumeOpacityFromValue: 'bool',
  uVolumeExaggeration: 'float',
  /** `MarchOptions.densityPerKm`. */
  uVolumeDensity: 'float',
  uVolumeSteps: 'int',
  uVolumeVoxels: 'bool',
} as const

export type VolumeUniformName = keyof typeof VOLUME_UNIFORM_TYPES
export type VolumeUniforms = {
  [K in VolumeUniformName]: (typeof VOLUME_UNIFORM_TYPES)[K] extends 'vec4' | 'ivec4'
    ? [number, number, number, number]
    : (typeof VOLUME_UNIFORM_TYPES)[K] extends 'vec3'
      ? [number, number, number]
      : (typeof VOLUME_UNIFORM_TYPES)[K] extends 'vec2'
        ? [number, number]
        : (typeof VOLUME_UNIFORM_TYPES)[K] extends 'bool'
          ? boolean
          : number
}

/**
 * The textures the GLSL samples, and how each must be set up. The
 * shader reads their sizes with `textureSize`, so there is no uniform
 * for a size to disagree with.
 * - `uVolume`: one layer per level in the layout's order, then the
 *   surface tile when the layout carries one (`surfaceLayer`), `R8`,
 *   `LINEAR` min and mag, `CLAMP_TO_EDGE`; a layer is the field
 *   (`VolumeTexels`), its row 0 the box's north edge at t = 0, uploaded
 *   without `UNPACK_FLIP_Y` (`volumeAtlas.ts` builds it). Sampled at LOD
 *   0, so mipmaps are ignored, but its min filter must not ask for them.
 * - `uVolumeLut`: the palette, 256 × 1 `RGBA8` holding the values as
 *   they are, never `SRGB8_ALPHA8` or a three.js texture tagged
 *   `SRGBColorSpace` (whose decode would darken every colour), read with
 *   `texelFetch`.
 * - `uVolumeLevelLut`: `buildLevelLut`'s table, N × 1 `R32F`, read with
 *   `texelFetch` (`levelFromLut`).
 *
 * `uVolumeLut` and `uVolumeLevelLut` take `NEAREST` min and mag (or a
 * max level of 0). Raw WebGL's default min filter wants mipmaps, and
 * `LINEAR` on `R32F` without `OES_texture_float_linear` is not
 * filterable: either leaves the texture incomplete, and `texelFetch` on
 * an incomplete texture reads (0, 0, 0, 1), a black opaque palette or
 * every sample at the lowest level, with nothing reporting it.
 */
export const VOLUME_SAMPLER_TYPES = {
  uVolume: 'sampler2DArray',
  uVolumeLut: 'sampler2D',
  uVolumeLevelLut: 'sampler2D',
} as const

/** The uniform values for a volume and a set of march options. */
export function volumeUniforms(
  volume: Pick<MarchVolume, 'layout' | 'scale'>,
  opts: Omit<MarchOptions, 'jitter'>,
): VolumeUniforms {
  if (!Number.isInteger(opts.steps) || opts.steps < 1 || opts.steps > VOLUME_MAX_STEPS) {
    throw new RangeError(`steps must be a whole number from 1 to ${VOLUME_MAX_STEPS}`)
  }
  const terrain = opts.terrainExaggeration ?? 0
  if (!(Number.isFinite(terrain) && terrain >= 0)) {
    throw new RangeError(`terrainExaggeration must be a finite number of at least 0, not ${terrain}`)
  }
  const lift = floorLift(volume.layout, terrain)
  const { box } = volume.layout
  const width = boxWidthDeg(box)
  const rad = Math.PI / 180
  return {
    uVolumeBox: [box.s, box.n, box.w, width],
    uVolumeLatSin: [Math.sin(box.s * rad), Math.sin(box.n * rad)],
    uVolumeMeridians: [-Math.sin(box.w * rad), Math.cos(box.w * rad), -Math.sin(box.e * rad), Math.cos(box.e * rad)],
    uVolumeClip: [box.s > -90 ? 1 : 0, box.n < 90 ? 1 : 0, width < 360 ? 1 : 0, width > 180 ? 1 : 0],
    uVolumeHeights: [volume.layout.levels[0].heightM, volumeTopM(volume.layout)],
    uVolumeLevels: volume.layout.levels.length,
    uVolumeFloor: lift ? [lift.a, lift.b, lift.max] : [0, 0, 0],
    uVolumeLifted: lift !== null,
    uVolumeNoData: volume.scale.dataMinLuma ?? 0,
    uVolumeOpacityFromValue: volume.layout.extinction !== 'palette',
    uVolumeExaggeration: opts.exaggeration,
    uVolumeDensity: opts.densityPerKm,
    uVolumeSteps: opts.steps,
    uVolumeVoxels: opts.voxels === true,
  }
}

/**
 * The march as GLSL 3.00: uniforms and functions, no `main`, for a pass
 * to include after its `precision highp float; precision highp int;`.
 * `volumeMarch(origin, direction, jitter)` returns colour already
 * weighted by its alpha, and alpha, in the mirror's frame; a pass on
 * MapLibre's globe converts its positions first.
 *
 * A transcription of the functions above, kept in their order and
 * under their names, with one change of method. `marchSpan`'s box clip
 * is interval algebra over lists, which GLSL has no use for: here each
 * bound is held as two sets of at most two intervals and a rule for
 * combining them (both, or either), and the hull is the least and the
 * greatest endpoint that every bound contains. The result is the same
 * set's hull, since its ends are always some bound's endpoints, and
 * each endpoint is tested against the very number it was computed as.
 *
 * Within a level the smooth path samples with the sampler's `LINEAR`,
 * as the spike did, where the mirror computes the same bilinear weights
 * exactly. Many GPUs hold those weights to 8 bits or so; the parity
 * harness runs on SwiftShader, which does not, so a real GPU's bar is
 * still to be measured on one. The voxel and no-data paths read
 * texels and are exact, and so is the floor over terrain, whose bilinear
 * is done by hand from four fetches because it ends a ray rather than
 * tinting it. Sampling is `textureLod` at 0, so a host that
 * gives the array mipmaps changes nothing: inside a loop whose exits
 * depend on the pixel, implicit derivatives are undefined.
 *
 * Three transcriptions differ in form, not value, where float32 needs
 * it: latitude is `atan(y, |xz|)` rather than `asin(y)`, which cannot
 * tell the last 0.02° from the pole; the longitude of a point on the
 * polar axis is 0, as `atan2(0, 0)` is in TypeScript and GLSL leaves
 * undefined; and the hull's membership test admits an endpoint
 * `VOLUME_HULL_TOLERANCE` of `t` (at least 1) outside the set it was
 * computed from and outside the span, because GLSL has no `precise` and
 * a compiler may recompute an endpoint differently where it is tested.
 * Losing the only left end would empty the hull. Against every other
 * bound the test is exact, as the mirror's is: given to them all, the
 * slack let a grazing ray keep a candidate the mirror drops, which
 * moved the march's end by up to 3.5 of 32 steps in review. The span's
 * slack costs nothing, since the hull is clamped to the span after.
 */
export const VOLUME_MARCH_GLSL = /* glsl */ `
uniform highp sampler2DArray uVolume;
uniform highp sampler2D uVolumeLut;
uniform highp sampler2D uVolumeLevelLut;
uniform vec4 uVolumeBox;
uniform vec2 uVolumeLatSin;
uniform vec4 uVolumeMeridians;
uniform ivec4 uVolumeClip;
uniform vec2 uVolumeHeights;
uniform int uVolumeLevels;
uniform vec3 uVolumeFloor;
uniform bool uVolumeLifted;
uniform float uVolumeNoData;
uniform bool uVolumeOpacityFromValue;
uniform float uVolumeExaggeration;
uniform float uVolumeDensity;
uniform int uVolumeSteps;
uniform bool uVolumeVoxels;

const float VOLUME_EARTH_RADIUS_M = ${glslFloat(EARTH_RADIUS_M)};
const float VOLUME_MIN_TRANSMITTANCE = ${glslFloat(MARCH_MIN_TRANSMITTANCE)};
const float VOLUME_GROUND_R2 = ${glslFloat((1 - GROUND_TOLERANCE) ** 2)};
const int VOLUME_MAX_STEPS = ${VOLUME_MAX_STEPS};
const float VOLUME_INF = 1.0e30;
const float VOLUME_HULL_TOLERANCE = ${glslFloat(VOLUME_HULL_TOLERANCE)};

float volumeJitter(vec2 fragCoord) {
  return fract(52.9829189 * fract(dot(fragCoord, vec2(0.06711056, 0.00583715))));
}

bool volumeRaySphere(vec3 o, vec3 d, float r, out vec2 t) {
  float b = dot(o, d);
  vec3 f = o - b * d;
  float h = r * r - dot(f, f);
  if (h < 0.0) return false;
  float s = sqrt(h);
  t = vec2(-b - s, -b + s);
  return true;
}

float volumeShellTop() {
  return 1.0 + uVolumeExaggeration * uVolumeHeights.y / VOLUME_EARTH_RADIUS_M + uVolumeFloor.z;
}

bool volumeBoxUv(float lat, float lon, out vec2 uv) {
  float s = uVolumeBox.x;
  float n = uVolumeBox.y;
  float width = uVolumeBox.w;
  if (!(lat >= s && lat <= n)) return false;
  float du = mod(lon - uVolumeBox.z, 360.0);
  if (du > width) return false;
  uv = vec2(du / width, (n - lat) / (n - s));
  return true;
}

// A set of t: the closed intervals (x, y) and (z, w), the first n used.
struct VolumeSet { vec4 iv; int n; };
// A bound: two sets, kept where both (or either) contain t; off is everywhere.
struct VolumeBound { VolumeSet a; VolumeSet b; bool either; bool on; };

VolumeSet volumeAll() { return VolumeSet(vec4(-VOLUME_INF, VOLUME_INF, 0.0, 0.0), 1); }
VolumeSet volumeNone() { return VolumeSet(vec4(0.0), 0); }
VolumeBound volumeOff() { return VolumeBound(volumeNone(), volumeNone(), false, false); }

// Where a + b t >= 0.
VolumeSet volumeLinearGE(float a, float b) {
  if (b > 0.0) return VolumeSet(vec4(-a / b, VOLUME_INF, 0.0, 0.0), 1);
  if (b < 0.0) return VolumeSet(vec4(-VOLUME_INF, -a / b, 0.0, 0.0), 1);
  if (a >= 0.0) return volumeAll();
  return volumeNone();
}

// Where A t^2 + B t + C >= 0.
VolumeSet volumeQuadGE(float A, float B, float C) {
  if (A == 0.0) return volumeLinearGE(C, B);
  float disc = B * B - 4.0 * A * C;
  if (disc < 0.0) {
    if (A > 0.0) return volumeAll();
    return volumeNone();
  }
  float q = -0.5 * (B + (B >= 0.0 ? 1.0 : -1.0) * sqrt(disc));
  float r1 = q / A;
  float r2 = q != 0.0 ? C / q : r1;
  if (r1 > r2) { float s = r1; r1 = r2; r2 = s; }
  if (A > 0.0) return VolumeSet(vec4(-VOLUME_INF, r1, r2, VOLUME_INF), 2);
  return VolumeSet(vec4(r1, r2, 0.0, 0.0), 1);
}

bool volumeIn(VolumeSet s, float t, float tol) {
  return (s.n > 0 && t >= s.iv.x - tol && t <= s.iv.y + tol) || (s.n > 1 && t >= s.iv.z - tol && t <= s.iv.w + tol);
}

// tolA and tolB are the slack t gets from each of the bound's sets:
// nonzero only for the set t was computed from.
bool volumeInBound(VolumeBound k, float t, float tolA, float tolB) {
  if (!k.on) return true;
  bool a = volumeIn(k.a, t, tolA);
  bool b = volumeIn(k.b, t, tolB);
  return k.either ? (a || b) : (a && b);
}

VolumeBound volumeLatitudeBound(vec3 o, vec3 d, float sinLat, float sgn) {
  float k = sgn * sinLat;
  float oy = sgn * o.y;
  float dy = sgn * d.y;
  float k2 = k * k;
  float A = dy * dy - k2 * dot(d, d);
  float B = 2.0 * (oy * dy - k2 * dot(o, d));
  float C = oy * oy - k2 * dot(o, o);
  VolumeSet above = volumeLinearGE(oy, dy);
  if (k >= 0.0) return VolumeBound(above, volumeQuadGE(A, B, C), false, true);
  return VolumeBound(above, volumeQuadGE(-A, -B, -C), true, true);
}

VolumeBound volumeLongitudeBound(vec3 o, vec3 d) {
  vec3 nw = vec3(uVolumeMeridians.x, 0.0, uVolumeMeridians.y);
  vec3 ne = vec3(uVolumeMeridians.z, 0.0, uVolumeMeridians.w);
  VolumeSet eastOfW = volumeLinearGE(dot(o, nw), dot(d, nw));
  VolumeSet westOfE = volumeLinearGE(-dot(o, ne), -dot(d, ne));
  return VolumeBound(eastOfW, westOfE, uVolumeClip.w != 0, true);
}

// Widen the hull to c when every bound and the span contain it. c was
// computed from one of them, own: 0 the span, 1 to 6 s.a, s.b, n.a,
// n.b, l.a and l.b; only that set and the span give it slack.
void volumeConsider(float c, int own, vec2 span, VolumeBound s, VolumeBound n, VolumeBound l, inout vec2 hull) {
  float tol = VOLUME_HULL_TOLERANCE * max(1.0, abs(c));
  if (c >= span.x - tol && c <= span.y + tol
      && volumeInBound(s, c, own == 1 ? tol : 0.0, own == 2 ? tol : 0.0)
      && volumeInBound(n, c, own == 3 ? tol : 0.0, own == 4 ? tol : 0.0)
      && volumeInBound(l, c, own == 5 ? tol : 0.0, own == 6 ? tol : 0.0)) {
    hull = vec2(min(hull.x, c), max(hull.y, c));
  }
}

void volumeConsiderSet(VolumeSet k, int own, vec2 span, VolumeBound s, VolumeBound n, VolumeBound l, inout vec2 hull) {
  if (k.n > 0) {
    volumeConsider(k.iv.x, own, span, s, n, l, hull);
    volumeConsider(k.iv.y, own, span, s, n, l, hull);
  }
  if (k.n > 1) {
    volumeConsider(k.iv.z, own, span, s, n, l, hull);
    volumeConsider(k.iv.w, own, span, s, n, l, hull);
  }
}

bool volumeMarchSpan(vec3 o, vec3 d, out vec2 result) {
  vec2 outer;
  if (!volumeRaySphere(o, d, volumeShellTop(), outer)) return false;
  float t0 = max(0.0, outer.x);
  float t1 = outer.y;
  vec2 ground;
  if (volumeRaySphere(o, d, 1.0, ground) && ground.y > 0.0) {
    if (dot(o, o) >= VOLUME_GROUND_R2) {
      if (dot(o, d) < 0.0) t1 = min(t1, max(0.0, ground.x));
    } else {
      t0 = max(t0, ground.y);
    }
  }
  if (!(t1 > t0)) return false;
  vec2 span = vec2(t0, t1);
  // WebGL refuses ?: on structures, so each bound is chosen with an if.
  VolumeBound s = volumeOff();
  VolumeBound n = volumeOff();
  VolumeBound l = volumeOff();
  if (uVolumeClip.x != 0) s = volumeLatitudeBound(o, d, uVolumeLatSin.x, 1.0);
  if (uVolumeClip.y != 0) n = volumeLatitudeBound(o, d, uVolumeLatSin.y, -1.0);
  if (uVolumeClip.z != 0) l = volumeLongitudeBound(o, d);
  vec2 hull = vec2(VOLUME_INF, -VOLUME_INF);
  volumeConsider(t0, 0, span, s, n, l, hull);
  volumeConsider(t1, 0, span, s, n, l, hull);
  volumeConsiderSet(s.a, 1, span, s, n, l, hull);
  volumeConsiderSet(s.b, 2, span, s, n, l, hull);
  volumeConsiderSet(n.a, 3, span, s, n, l, hull);
  volumeConsiderSet(n.b, 4, span, s, n, l, hull);
  volumeConsiderSet(l.a, 5, span, s, n, l, hull);
  volumeConsiderSet(l.b, 6, span, s, n, l, hull);
  hull = vec2(max(hull.x, span.x), min(hull.y, span.y));
  if (!(hull.y > hull.x)) return false;
  result = hull;
  return true;
}

// levelFromLut: two texelFetches and a mix.
bool volumeLevel(float heightM, out float level) {
  float bottom = uVolumeHeights.x;
  float top = uVolumeHeights.y;
  if (!(heightM >= bottom && heightM <= top)) return false;
  int size = textureSize(uVolumeLevelLut, 0).x;
  float x = (heightM - bottom) / (top - bottom) * float(size - 1);
  int i = min(int(floor(x)), size - 2);
  float f = x - float(i);
  float a = texelFetch(uVolumeLevelLut, ivec2(i, 0), 0).r;
  float b = texelFetch(uVolumeLevelLut, ivec2(i + 1, 0), 0).r;
  level = a * (1.0 - f) + b * f;
  return true;
}

float volumeTexel(int level, int col, int row) {
  return floor(texelFetch(uVolume, ivec3(col, row, level), 0).r * 255.0 + 0.5);
}

void volumeTap(int level, int col, int row, float w, float lo, inout float sum, inout float weight) {
  float c = volumeTexel(level, col, row);
  if (c >= lo) {
    sum += c * w;
    weight += w;
  }
}

// displayCode: (code, present).
vec2 volumeDisplayCode(float level, vec2 uv) {
  ivec3 size = textureSize(uVolume, 0);
  float lo = uVolumeNoData;
  if (uVolumeVoxels) {
    int k = clamp(int(ceil(level - 0.5)), 0, uVolumeLevels - 1);
    int col = clamp(int(floor(uv.x * float(size.x))), 0, size.x - 1);
    int row = clamp(int(floor(uv.y * float(size.y))), 0, size.y - 1);
    float code = volumeTexel(k, col, row);
    return vec2(code, code >= lo ? 1.0 : 0.0);
  }
  int l0 = int(floor(level));
  int l1 = min(l0 + 1, uVolumeLevels - 1);
  float wl = level - float(l0);
  if (lo == 0.0) {
    // The layer coordinate is not filtered, so the two levels are mixed here.
    float c0 = textureLod(uVolume, vec3(uv, float(l0)), 0.0).r * 255.0;
    float c1 = textureLod(uVolume, vec3(uv, float(l1)), 0.0).r * 255.0;
    return vec2(c0 * (1.0 - wl) + c1 * wl, 1.0);
  }
  float x = clamp(uv.x * float(size.x) - 0.5, 0.0, float(size.x - 1));
  float y = clamp(uv.y * float(size.y) - 0.5, 0.0, float(size.y - 1));
  int x0 = int(floor(x));
  int y0 = int(floor(y));
  int x1 = min(x0 + 1, size.x - 1);
  int y1 = min(y0 + 1, size.y - 1);
  float fx = x - float(x0);
  float fy = y - float(y0);
  float sum = 0.0;
  float weight = 0.0;
  for (int j = 0; j < 2; j++) {
    int k = j == 0 ? l0 : l1;
    float wk = j == 0 ? 1.0 - wl : wl;
    volumeTap(k, x0, y0, (1.0 - fx) * (1.0 - fy) * wk, lo, sum, weight);
    volumeTap(k, x1, y0, fx * (1.0 - fy) * wk, lo, sum, weight);
    volumeTap(k, x0, y1, (1.0 - fx) * fy * wk, lo, sum, weight);
    volumeTap(k, x1, y1, fx * fy * wk, lo, sum, weight);
  }
  return weight > 0.0 ? vec2(sum / weight, weight) : vec2(0.0);
}

// floorAt's bilinear over the surface tile, fetched texel by texel in
// the mirror's order rather than left to the sampler's LINEAR: the floor
// ends a ray, so a weight held to 8 bits would move where.
float volumeGroundTap(int col, int row) {
  return texelFetch(uVolume, ivec3(col, row, uVolumeLevels), 0).r * 255.0;
}

float volumeGround(vec2 uv) {
  ivec3 size = textureSize(uVolume, 0);
  float gx = clamp(uv.x * float(size.x) - 0.5, 0.0, float(size.x - 1));
  float gy = clamp(uv.y * float(size.y) - 0.5, 0.0, float(size.y - 1));
  int x0 = int(floor(gx));
  int y0 = int(floor(gy));
  int x1 = min(x0 + 1, size.x - 1);
  int y1 = min(y0 + 1, size.y - 1);
  float fx = gx - float(x0);
  float fy = gy - float(y0);
  float north = volumeGroundTap(x0, y0) * (1.0 - fx) + volumeGroundTap(x1, y0) * fx;
  float south = volumeGroundTap(x0, y1) * (1.0 - fx) + volumeGroundTap(x1, y1) * fx;
  return north * (1.0 - fy) + south * fy;
}

// sampleOpacity: s is (code, present).
float volumeSampleOpacity(vec2 s, float alpha) {
  if (!uVolumeOpacityFromValue) return alpha * s.y;
  float lo = uVolumeNoData;
  float amount = alpha > 0.0 ? clamp((s.x - lo) / (255.0 - lo), 0.0, 1.0) : 0.0;
  return amount * s.y;
}

// marchRay: premultiplied colour and alpha.
vec4 volumeMarch(vec3 origin, vec3 direction, float jitter) {
  vec3 d = normalize(direction);
  vec4 acc = vec4(0.0);
  float e = uVolumeExaggeration;
  vec2 span;
  if (!(e > 0.0) || uVolumeSteps < 1 || !volumeMarchSpan(origin, d, span)) return acc;
  float top = uVolumeHeights.y;
  float dt = (span.y - span.x) / float(uVolumeSteps);
  for (int i = 0; i < VOLUME_MAX_STEPS; i++) {
    if (i >= uVolumeSteps || 1.0 - acc.a < VOLUME_MIN_TRANSMITTANCE) break;
    float t = span.x + (float(i) + jitter) * dt;
    vec3 x = origin + d * t;
    float r = length(x);
    vec3 n = x / r;
    float lat = degrees(atan(n.y, length(n.xz)));
    float lon = n.x == 0.0 && n.z == 0.0 ? 0.0 : degrees(atan(n.z, n.x));
    vec2 uv;
    if (!volumeBoxUv(lat, lon, uv)) continue;
    float lift = 0.0;
    if (uVolumeLifted) lift = max(0.0, uVolumeFloor.x + uVolumeFloor.y * volumeGround(uv));
    float heightM = (r - 1.0 - lift) * VOLUME_EARTH_RADIUS_M / e;
    // Under raised ground: the terrain hides the rest of the ray. Under
    // the sphere: within the ground tolerance, passed over.
    if (heightM < 0.0) {
      if (lift > 0.0) break;
      continue;
    }
    if (heightM > top) continue;
    float level;
    if (!volumeLevel(heightM, level)) continue;
    vec2 s = volumeDisplayCode(level, uv);
    if (s.y == 0.0) continue;
    vec4 col = texelFetch(uVolumeLut, ivec2(clamp(int(floor(s.x + 0.5)), 0, 255), 0), 0);
    float opacity = volumeSampleOpacity(s, col.a);
    if (opacity == 0.0) continue;
    float dsKm = dt * VOLUME_EARTH_RADIUS_M / (1000.0 * e);
    float a = 1.0 - exp(-uVolumeDensity * opacity * dsKm);
    float w = (1.0 - acc.a) * a;
    acc += vec4(w * col.rgb, w);
  }
  return acc;
}
`

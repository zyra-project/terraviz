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
 * What this does not do yet, by the plan's phasing: lift the floor by
 * terrain (Phase 2), skip empty columns (Phase 6), or light anything
 * (the "natural" look, later). It draws the "data" look: palette
 * colour and alpha straight from the LUT.
 */

import { isTransparentLuma, lumaToValue, type ColorScale } from '../types/color-scale'
import {
  boxWidthDeg,
  fieldTexelInFrame,
  levelFromLut,
  nearestLevel,
  rasterRect,
  volumeTopM,
  type VolumeBox,
  type VolumeLayout,
} from '../types/volume-layout'
import { directionToLatLon, type Vec3 } from '../output/equirectRtt'

/** The radius the shell is built on, in metres. */
export const EARTH_RADIUS_M = 6_371_000

/** Transmittance below which the march stops: nothing behind shows. */
export const MARCH_MIN_TRANSMITTANCE = 0.01

/** How far inside the ground sphere, in Earth radii (about 6 mm), a
 *  camera still counts as standing on it. A point placed on the surface
 *  lands a rounding error either side of radius 1, and which side must
 *  not decide whether a ray looking down sees the ground or the far
 *  side of the planet. */
export const GROUND_TOLERANCE = 1e-9

/**
 * One timestep's levels, texel by texel in field orientation: `col`
 * west to east, `row` north to south, both in range. On the GPU this is
 * the assembled array texture; on the CPU it is a snapshot of it, or the
 * decoded frames read through the layout (`frameTexels`).
 */
export interface VolumeTexels {
  width: number
  height: number
  levels: number
  fetch(level: number, col: number, row: number): number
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
  /** Extinction per kilometre of true path at palette alpha 1. */
  densityPerKm: number
  /** Samples across the clipped span. */
  steps: number
  /** Offset of the samples within their steps, in [0, 1). The shader
   *  hashes the pixel to hide banding; the picker uses the middle. */
  jitter?: number
  /** Nearest sampling in both directions ("show voxels"). */
  voxels?: boolean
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
  const c = dot(o, o) - r * r
  const h = b * b - c
  if (h < 0) return null
  const s = Math.sqrt(h)
  return [-b - s, -b + s]
}

/** Radius of the shell's top at an exaggeration, in Earth radii. */
export function shellTopRadius(layout: VolumeLayout, exaggeration: number): number {
  return 1 + (exaggeration * volumeTopM(layout)) / EARTH_RADIUS_M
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
 * The part of a unit ray the march walks: inside the shell, in front of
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
): { t0: number; t1: number } | null {
  const { box } = layout
  const outer = raySphere(o, d, shellTopRadius(layout, exaggeration))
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
 * tiles included: the CPU's view of what the GPU assembles.
 */
export function frameTexels(
  layout: VolumeLayout,
  frames: ReadonlyArray<{ data: ArrayLike<number>; stride: number }>,
): VolumeTexels {
  const rects = layout.levels.map(lv => rasterRect(layout, lv.at))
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
 *   present fraction scaling the alpha, so absence is never blended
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
    const k = Math.min(Math.max(Math.ceil(level - 0.5), 0), tx.levels - 1)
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
 * One ray through the volume: front-to-back emission and absorption,
 * stopping once less than `MARCH_MIN_TRANSMITTANCE` shows through.
 *
 * **Exaggeration is geometry only.** Each step's palette alpha is
 * opacity per unit of *true* length: the radial part of the step is
 * divided back by `e`, and the tangential part scaled from the
 * displayed radius to the true one (the same angle, a shorter arc). A
 * column seen straight down is as opaque at 1× as at 100×; a slider
 * that made smoke denser as it made it taller would claim more smoke
 * than there is.
 */
export function marchRay(origin: Vec3, direction: Vec3, volume: MarchVolume, opts: MarchOptions): MarchResult {
  const len = Math.hypot(direction.x, direction.y, direction.z)
  const d = { x: direction.x / len, y: direction.y / len, z: direction.z / len }
  const result: MarchResult = { rgb: [0, 0, 0], alpha: 0, stepsTaken: 0, pick: null }
  const e = opts.exaggeration
  const span = marchSpan(origin, d, volume.layout, e)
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
    const heightM = ((r - 1) * EARTH_RADIUS_M) / e
    if (heightM < 0 || heightM > top) continue
    const n = { x: x.x / r, y: x.y / r, z: x.z / r }
    const { lat, lon } = directionToLatLon(n)
    const uv = boxUv(volume.layout.box, lat, lon)
    if (!uv) continue
    const level = levelFromLut(volume.layout, volume.levelLut, heightM)
    if (level === null) continue
    const s = displayCode(volume, level, uv.u, uv.v, opts.voxels)
    if (s.present === 0) continue
    const k = Math.min(255, Math.max(0, Math.round(s.code))) * 4
    const opacity = (volume.lut[k + 3] / 255) * s.present
    if (opacity === 0) continue
    const cosA = dot(d, n)
    const radial = dt * cosA
    const tangential = (dt * Math.sqrt(Math.max(0, 1 - cosA * cosA)) * (1 + heightM / EARTH_RADIUS_M)) / r
    const dsKm = (Math.hypot(tangential, radial / e) * EARTH_RADIUS_M) / 1000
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
 * What the readout reports for a sample: the nearest level's nearest
 * texel, its exact code, and its value, never an interpolation, so what
 * the globe *says* is a measured number even where what it *draws* is
 * smoothed. `value` is `null` in the transparent or no-data band.
 */
export function readVoxel(
  volume: MarchVolume,
  sample: Pick<VolumeSample, 'heightM' | 'u' | 'v'>,
): { level: number; col: number; row: number; code: number; value: number | null } | null {
  const level = nearestLevel(volume.layout, sample.heightM)
  if (level === null) return null
  const { col, row } = nearestTexel(volume.texels, sample.u, sample.v)
  const code = volume.texels.fetch(level, col, row)
  const value = isTransparentLuma(code, volume.scale) ? null : lumaToValue(code, volume.scale)
  return { level, col, row, code, value }
}

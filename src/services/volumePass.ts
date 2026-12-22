// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The volume drawn on MapLibre's globe (`docs/VOLUMETRIC_DATA_PLAN.md`
 * Part 4, Phase 2c): `VOLUME_MARCH_GLSL` run once per pixel and blended
 * premultiplied (`ONE, ONE_MINUS_SRC_ALPHA`) over what the globe already
 * drew. `earthTileLayer` draws it in a layer of its own, the last of its
 * layers, after the stars and the sun: the stars are opaque and drawn
 * wherever the globe left the depth buffer empty, and a volume writes no
 * depth, so drawn before them every part of a column rising past the limb
 * was painted over. It is therefore also over the atmosphere's tint and
 * the map's labels, which is where it belongs: an exaggerated column
 * stands far above the 100 km shell the tint integrates, and anything on
 * the ground that a column covers on screen lies behind it. The Earth
 * stays underneath; a volume is not a surface dataset.
 *
 * **One triangle over the screen, not the shell mesh** the plan sketches.
 * The march intersects the shell analytically anyway, so the mesh would
 * only put fragments on the screen, and two things go wrong when it does:
 * the back faces of a shell around the planet lie beyond the globe, where
 * MapLibre's far plane may clip them (the atmosphere draws front faces
 * because it is thin), and a tessellated sphere's chords cut inside the
 * true one at the limb, so the volume's silhouette would follow the mesh.
 * A pixel the shell does not cover costs one ray–sphere test.
 *
 * **Every pixel's ray comes from MapLibre's matrix in double precision**
 * (`pixelRays`), the double copy MapLibre keeps of its globe's matrix
 * (`modelViewProjectionMatrix`, rather than the float32 `mainMatrix` the
 * tiles draw with): the camera is the point the matrix sends to
 * infinity, and the direction through a pixel is linear in its
 * normalised device coordinates, so three vectors describe them all. That is the parity
 * page's camera (`scripts/volume-parity`), with its basis read off the
 * matrix rather than built, so the shader runs exactly the arithmetic
 * the parity harness checked. Positions cross into the march's frame
 * (`equirectRtt`'s: longitude 0 on +x, 90°E on +z) by swapping x and z,
 * since MapLibre's globe puts longitude 0 on +z and 90°E on +x; both
 * frames are in Earth radii.
 *
 * **The floor follows the globe's terrain** (Phase 2e): the layer hands
 * the terrain's exaggeration over (`setTerrainExaggeration`, 0 with no
 * terrain), and the march lifts its floor by the surface tile times it
 * and stops at the ground, so a ridge in front of the volume hides it
 * with no read of MapLibre's depth buffer (`floorLift`). A volume with no
 * surface tile cannot be lifted: its floor stays on the sphere, below
 * the mountains MapLibre draws, and since this pass draws last with no
 * depth test, its low levels are painted over those mountains rather
 * than hidden in them, and a ridge in front of it hides nothing.
 * `floorUnlifted` reports it and the layer logs it. The model's terrain
 * and MapLibre's DEM are different grids, at globe zooms MapLibre's is far
 * the coarser, so a column can clip a ridge or stand off it; accepted,
 * with the other limits Part 4 lists.
 *
 * Not yet: the 2D companion when the atlas cannot be built. The layer draws
 * nothing once MapLibre starts its globe-to-Mercator transition, which
 * this app's zoom limit never reaches: past it the matrix is Mercator's,
 * whose "camera" would put rays through a sphere that is not there.
 */

import { buildColorScaleLut, COLOR_SCALE_LUT_SIZE, readCode, type ColorScale } from '../types/color-scale'
import { buildLevelLut, surfaceLayer, volumeTopM, type VolumeLayout } from '../types/volume-layout'
import type { ProbeReading } from './datasetProbe'
import { saveVolumeGlState, VOLUME_READ_MARGIN, VolumeAtlas, type AssemblyDecision, type VolumeFrameSource } from './volumeAtlas'
import {
  EARTH_RADIUS_M,
  floorFootprint,
  floorLift,
  footprintTexelCount,
  marchFootprint,
  marchRay,
  readVoxel,
  texelCentreLatLon,
  VOLUME_MARCH_GLSL,
  VOLUME_SAMPLER_TYPES,
  VOLUME_UNIFORM_TYPES,
  volumeScaleProblem,
  volumeUniforms,
  type MarchOptions,
  type MarchVolume,
  type TexelRect,
  type VolumeTexels,
} from './volumeRaymarch'
import { DEFAULT_VOLUME_VIEW, volumeViewProblem, type VolumeView } from './volumeView'

export type Vec3 = [number, number, number]

/**
 * The camera and the ray through every pixel, in MapLibre's globe frame
 * (unit sphere, longitude 0 on +z, 90°E on +x, north on +y): the ray
 * through normalised device coordinates `(x, y)` runs from `eye` along
 * `d0 + x · dx + y · dy`.
 */
export interface PixelRays {
  eye: Vec3
  d0: Vec3
  dx: Vec3
  dy: Vec3
}

/** `m` (column-major) inverted in double precision, or `null` when singular. */
export function invert4(m: ArrayLike<number>): Float64Array | null {
  const a = Array.from({ length: 16 }, (_, i) => m[i])
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = a
  const b00 = a00 * a11 - a01 * a10
  const b01 = a00 * a12 - a02 * a10
  const b02 = a00 * a13 - a03 * a10
  const b03 = a01 * a12 - a02 * a11
  const b04 = a01 * a13 - a03 * a11
  const b05 = a02 * a13 - a03 * a12
  const b06 = a20 * a31 - a21 * a30
  const b07 = a20 * a32 - a22 * a30
  const b08 = a20 * a33 - a23 * a30
  const b09 = a21 * a32 - a22 * a31
  const b10 = a21 * a33 - a23 * a31
  const b11 = a22 * a33 - a23 * a32
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06
  if (!Number.isFinite(det) || det === 0) return null
  const k = 1 / det
  return Float64Array.from([
    (a11 * b11 - a12 * b10 + a13 * b09) * k,
    (a02 * b10 - a01 * b11 - a03 * b09) * k,
    (a31 * b05 - a32 * b04 + a33 * b03) * k,
    (a22 * b04 - a21 * b05 - a23 * b03) * k,
    (a12 * b08 - a10 * b11 - a13 * b07) * k,
    (a00 * b11 - a02 * b08 + a03 * b07) * k,
    (a32 * b02 - a30 * b05 - a33 * b01) * k,
    (a20 * b05 - a22 * b02 + a23 * b01) * k,
    (a10 * b10 - a11 * b08 + a13 * b06) * k,
    (a01 * b08 - a00 * b10 - a03 * b06) * k,
    (a30 * b04 - a31 * b02 + a33 * b00) * k,
    (a21 * b02 - a20 * b04 - a23 * b00) * k,
    (a11 * b07 - a10 * b09 - a12 * b06) * k,
    (a00 * b09 - a01 * b07 + a02 * b06) * k,
    (a31 * b01 - a30 * b03 - a32 * b00) * k,
    (a20 * b03 - a21 * b01 + a22 * b00) * k,
  ])
}

/** `inv · (x, y, z, w)`, not divided through. */
function homogeneous(inv: Float64Array, x: number, y: number, z: number, w: number): number[] {
  return [0, 1, 2, 3].map(r => inv[r] * x + inv[4 + r] * y + inv[8 + r] * z + inv[12 + r] * w)
}

/** `(h.xyz − eye · h.w) / w0`: the direction from `eye` to the point `h`
 *  stands for, kept in homogeneous form so it stays linear in `h`. */
const toward = (h: number[], eye: Vec3, w0: number): Vec3 => [
  (h[0] - eye[0] * h[3]) / w0,
  (h[1] - eye[1] * h[3]) / w0,
  (h[2] - eye[2] * h[3]) / w0,
]

/**
 * The rays of a perspective `matrix` (world to clip, column-major), or
 * `null` for one that has no camera point (an orthographic matrix sends
 * nothing to infinity) or does not invert.
 *
 * The camera is the world point the matrix sends to `(0, 0, z, 0)`, so
 * it is `inv · (0, 0, 1, 0)`, whatever the projection's off-centre shift.
 * A pixel's ray passes through its point on the near plane, `inv · (x, y,
 * −1, 1)` divided through. Taken before the division, the direction from
 * the camera, `h.xyz − eye · h.w`, is linear in `(x, y)` for any
 * projective matrix, so the three vectors are exact, not only for a
 * perspective one (whose near plane divides by a constant). They are
 * scaled by the centre's `w`, so for a perspective matrix `d0` is the
 * vector to the near plane's centre and `dx`, `dy` the steps across it;
 * the march normalises, so only the sign of that scale matters, and it
 * holds wherever the near plane is in front of the camera.
 */
export function pixelRays(matrix: ArrayLike<number>): PixelRays | null {
  const inv = invert4(matrix)
  if (!inv) return null
  const e = homogeneous(inv, 0, 0, 1, 0)
  if (!Number.isFinite(e[3]) || Math.abs(e[3]) < 1e-300) return null
  const eye: Vec3 = [e[0] / e[3], e[1] / e[3], e[2] / e[3]]
  const h0 = homogeneous(inv, 0, 0, -1, 1)
  const w0 = h0[3]
  if (!Number.isFinite(w0) || Math.abs(w0) < 1e-300) return null
  const d0 = toward(h0, eye, w0)
  if (!d0.every(Number.isFinite) || Math.hypot(...d0) === 0) return null
  // Columns 0 and 1 of the inverse: what one unit of x or y adds to `h`.
  const dx = toward([inv[0], inv[1], inv[2], inv[3]], eye, w0)
  const dy = toward([inv[4], inv[5], inv[6], inv[7]], eye, w0)
  return { eye, d0, dx, dy }
}

/** A position or direction on MapLibre's globe in the march's frame. */
export function toMarchFrame(v: Vec3): Vec3 {
  return [v[2], v[1], v[0]]
}

/** The most texels one of the readout's reads takes back for a ray,
 *  over every level and with the readback's margin (`VOLUME_READ_MARGIN`)
 *  counted: 4 MB in one read as RGBA, kept as a quarter of that. Over a
 *  lifted floor a ray has two reads, the ground's and then the levels',
 *  each held to this; the second does not count the ground it re-asks
 *  for, which the first has read. The atlas keeps up to
 *  eight reads a level until another timestep is shown, so what it holds
 *  can be several times one read. Past this the readout says it cannot
 *  read there rather than stall. */
export const VOLUME_PICK_MAX_TEXELS = 1 << 20

/** How opaque the readout's own march must find a pixel to report it:
 *  four 8-bit steps. A pixel the volume changes by less looks like what
 *  is behind it, and the readout leaves it to the surface's. The drawn
 *  pixel's alpha can differ a little, its samples being jittered. */
export const VOLUME_PICK_MIN_ALPHA = 4 / 255

/** The most samples the readout's march takes (`volumePickSteps`). */
const VOLUME_PICK_MAX_STEPS = 4096

/**
 * What the readout found at a pixel: a voxel; `null`, where the volume
 * draws nothing worth reading and the surface's readout stands; or
 * `'unread'`, where the volume may well show but the readout cannot say
 * what (the readback would be too large, or reading failed). The strip
 * says so for `'unread'` rather than falling back to the surface, whose
 * point under the pointer lies behind the smoke, hundreds of kilometres
 * from it in a tilted, stretched view.
 */
export type VolumeReadout = VolumePick | 'unread' | null

/**
 * A readout, or `'pending'` while the texels it needs are still on
 * their way from the GPU (`VolumeAtlas.requestShown`, Phase 4e-3): ask
 * again once they land (`VolumePass.collectReads`). The owner keeps what
 * it showed until then, a frame or two.
 */
export type VolumeReadoutResult = VolumeReadout | 'pending'

/** What the readout's march reads texels through: `VolumeAtlas.readShown`
 *  or `requestShown`, by the footprint's rectangles a layer. */
export type VolumeTexelRead = (rects: TexelRect[][]) => VolumeTexels | 'pending' | null

/**
 * How many samples the readout's march takes: never fewer than the
 * picture's, and enough that, on a ray from the top of the column to the
 * ground, a step is at most half the closest two levels' spacing in
 * height (a ray that turns past the limb travels the height twice, so a
 * full spacing at most). At the picture's 64 steps over 12 km a step is
 * 187.5 m, so the middle of the lowest one sits about 94 m up and nearer
 * the 100 m level than the ground's: no reading could name the ground
 * level, the densest layer of a smoke plume, while the picture's
 * jittered samples drew it at a quarter of pixels. More samples cost
 * microseconds and read the same footprint.
 *
 * `liftM` is how far a lifted floor raises the shell's top
 * (`floorLift`'s most, in metres of the column: times the Earth's radius
 * over the volume's exaggeration). The ray then spans that much more, so
 * it is counted in: at 1× over 5× terrain, 22 km of lift over a 12 km
 * column tripled the step and named the 100 m level over most ground.
 */
export function volumePickSteps(layout: VolumeLayout, viewSteps: number, liftM = 0): number {
  let gap = Infinity
  for (let i = 1; i < layout.levels.length; i++) {
    gap = Math.min(gap, layout.levels[i].heightM - layout.levels[i - 1].heightM)
  }
  const wanted = gap > 0 && Number.isFinite(gap) ? Math.ceil((2 * (volumeTopM(layout) + liftM)) / gap) : viewSteps
  return Math.min(VOLUME_PICK_MAX_STEPS, Math.max(viewSteps, wanted))
}

/**
 * The readout for one pixel of a frame drawn with `rays` and `view`
 * (`docs/VOLUMETRIC_DATA_PLAN.md` Part 6): the march's TypeScript mirror
 * run for that pixel's ray, at the middle of each of `volumePickSteps`
 * steps, over what `marchFootprint` says it reads, fetched by `read`
 * (`VolumeAtlas.requestShown`). The sample that contributed most names
 * the voxel, and the voxel's exact code is the reading (`readVoxel`). A
 * read that returns nothing is `'unread'`: the caller asks only while a
 * volume is drawn. A read still on its way is `'pending'`. `maxTexels`
 * is the cap, `VOLUME_PICK_MAX_TEXELS` but in tests, held to each read.
 * Pure, but for `read`.
 *
 * Over a lifted floor it reads twice: first the surface tile along the
 * ray (`floorFootprint`), since which levels a sample reads, and where
 * the ray meets the ground, depend on it; then the levels up to there
 * (`marchFootprint`), whose rectangles of the surface the first read
 * already holds.
 */
export function pickVolumeRay(
  rays: PixelRays,
  ndcX: number,
  ndcY: number,
  volume: Omit<MarchVolume, 'texels'>,
  view: VolumeView & Pick<MarchOptions, 'terrainExaggeration'>,
  read: (rects: TexelRect[][]) => VolumeTexels | null,
  maxTexels?: number,
): VolumeReadout
export function pickVolumeRay(
  rays: PixelRays,
  ndcX: number,
  ndcY: number,
  volume: Omit<MarchVolume, 'texels'>,
  view: VolumeView & Pick<MarchOptions, 'terrainExaggeration'>,
  read: VolumeTexelRead,
  maxTexels?: number,
): VolumeReadoutResult
export function pickVolumeRay(
  rays: PixelRays,
  ndcX: number,
  ndcY: number,
  volume: Omit<MarchVolume, 'texels'>,
  view: VolumeView & Pick<MarchOptions, 'terrainExaggeration'>,
  read: VolumeTexelRead,
  maxTexels = VOLUME_PICK_MAX_TEXELS,
): VolumeReadoutResult {
  // Outside the frame was never drawn: a touch that left the canvas
  // still reports a point.
  if (!(Math.abs(ndcX) <= 1) || !(Math.abs(ndcY) <= 1)) return null
  const direction = [0, 1, 2].map(i => rays.d0[i] + ndcX * rays.dx[i] + ndcY * rays.dy[i]) as Vec3
  return pickVolumeAlong(rays.eye, direction, volume, view, read, maxTexels)
}

/**
 * The readout along one ray, from `origin` toward `direction` (of any
 * length) in MapLibre's globe frame: what `pickVolumeRay` reads for a
 * pixel's ray, and what the VR controller's ray reads directly
 * (`vrVolume.ts`, Phase 3d), with the same rules. The ray starts at
 * `origin`, so smoke behind it is not read. A direction of no length, or
 * a point or direction that is not finite, reads nothing.
 */
export function pickVolumeAlong(
  originMl: Vec3,
  directionMl: Vec3,
  volume: Omit<MarchVolume, 'texels'>,
  view: VolumeView & Pick<MarchOptions, 'terrainExaggeration'>,
  read: (rects: TexelRect[][]) => VolumeTexels | null,
  maxTexels?: number,
): VolumeReadout
export function pickVolumeAlong(
  originMl: Vec3,
  directionMl: Vec3,
  volume: Omit<MarchVolume, 'texels'>,
  view: VolumeView & Pick<MarchOptions, 'terrainExaggeration'>,
  read: VolumeTexelRead,
  maxTexels?: number,
): VolumeReadoutResult
export function pickVolumeAlong(
  originMl: Vec3,
  directionMl: Vec3,
  volume: Omit<MarchVolume, 'texels'>,
  view: VolumeView & Pick<MarchOptions, 'terrainExaggeration'>,
  read: VolumeTexelRead,
  maxTexels = VOLUME_PICK_MAX_TEXELS,
): VolumeReadoutResult {
  if (!originMl.every(Number.isFinite) || !directionMl.every(Number.isFinite)) return null
  if (Math.hypot(...directionMl) === 0) return null
  const at = (v: Vec3) => ({ x: v[0], y: v[1], z: v[2] })
  const origin = at(toMarchFrame(originMl))
  const direction = at(toMarchFrame(directionMl))
  const { layout, scale } = volume
  const lift = floorLift(layout, view.terrainExaggeration)
  const liftM = lift ? (lift.max * EARTH_RADIUS_M) / view.exaggeration : 0
  const opts = { ...view, steps: volumePickSteps(layout, view.steps, liftM), jitter: 0.5 }
  const widen = { margin: VOLUME_READ_MARGIN, width: layout.tile.width, height: layout.tile.height }
  /** Read `rects`: `null` for nothing to read, `'unread'` past the cap
   *  (counted over `counted`) or for a read that failed, `'pending'`
   *  while it is on its way. */
  const readAll = (rects: TexelRect[][], counted = rects): VolumeTexels | 'unread' | 'pending' | null => {
    if (footprintTexelCount(rects) === 0) return null
    if (footprintTexelCount(counted, widen) > maxTexels) return 'unread'
    return read(rects) ?? 'unread'
  }
  let floor: VolumeTexels | undefined
  let floorRects: TexelRect[][] | undefined
  if (lift) {
    floorRects = floorFootprint(origin, direction, volume, opts)
    const got = readAll(floorRects)
    if (got === null || got === 'unread' || got === 'pending') return got
    floor = got
  }
  const rects = marchFootprint(origin, direction, { ...volume, texels: floor }, opts)
  // The ground it asks for again lies inside what the first read took,
  // so it is not counted against the cap. All of that ground is asked
  // for again, already read and so at no cost, so the atlas keeps it for
  // the next pick rather than trimming what this read does not name.
  const surface = surfaceLayer(layout)
  const levels = floor && surface !== null ? rects.map((runs, k) => (k === surface ? [] : runs)) : rects
  const asked = floorRects ? rects.map((runs, k) => [...floorRects[k], ...runs]) : rects
  const texels = readAll(asked, levels)
  if (texels === null || texels === 'unread' || texels === 'pending') return texels
  const full = { ...volume, texels }
  const r = marchRay(origin, direction, full, opts)
  if (!r.pick || r.alpha < VOLUME_PICK_MIN_ALPHA) return null
  const voxel = readVoxel(full, r.pick, opts.voxels)
  if (!voxel) return null
  return {
    ...texelCentreLatLon(layout.box, texels.width, texels.height, voxel.col, voxel.row),
    heightM: layout.levels[voxel.level].heightM,
    approximate: layout.heightSource === 'standard-atmosphere',
    ...(layout.nearSurface ? { nearSurface: layout.nearSurface } : {}),
    // The 2D probe's rules (`readCode`), so the strip words a voxel as it
    // words a pixel.
    reading: { ...readCode(voxel.code, scale), units: scale.units },
  }
}

/**
 * What the readout reports at a pixel (`VolumePass.pick`): the voxel
 * whose sample contributed most to it, by its centre, its level's height
 * and its exact code, never an interpolation.
 */
export interface VolumePick {
  lat: number
  lon: number
  /** The level's height, metres above ground. */
  heightM: number
  /** The heights came from a standard atmosphere, so are approximate. */
  approximate: boolean
  /** How the pipeline filled the gap between the ground and the source's
   *  lowest real level (`VolumeLayout.nearSurface`): `'held'` means the
   *  level at the ground repeats that lowest level's value. */
  nearSurface?: 'field' | 'held'
  /** The code as the 2D probe reads one: value, units, and whether it is
   *  in the no-data band. */
  reading: ProbeReading
}


const VERTEX = `#version 300 es
out vec2 vNdc;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  vNdc = p;
  gl_Position = vec4(p, 0.0, 1.0);
}`

const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
${VOLUME_MARCH_GLSL}
uniform vec3 uVolumeEye;
uniform vec3 uVolumeRay0;
uniform vec3 uVolumeRayX;
uniform vec3 uVolumeRayY;
in vec2 vNdc;
out vec4 fragColor;
void main() {
  vec3 d = uVolumeRay0 + vNdc.x * uVolumeRayX + vNdc.y * uVolumeRayY;
  fragColor = volumeMarch(uVolumeEye, d, volumeJitter(gl_FragCoord.xy));
}`

/** What the pass last drew with, which its readout reads by. */
interface DrawnFrame {
  rays: PixelRays
  view: VolumeView & { terrainExaggeration: number }
}

/** The texture units the pass samples on; the layer's later passes bind their own. */
const UNITS = { uVolume: 0, uVolumeLut: 1, uVolumeLevelLut: 2 } as const satisfies Record<keyof typeof VOLUME_SAMPLER_TYPES, number>

/** The pass's program, compiling: what `beginVolumeProgram` started. */
export interface VolumeProgramCompile {
  readonly program: WebGLProgram
  readonly shaders: readonly WebGLShader[]
}

/** `KHR_parallel_shader_compile`'s `COMPLETION_STATUS_KHR`. */
const COMPLETION_STATUS_KHR = 0x91b1

/**
 * Start compiling and linking the pass's program without asking how it
 * went, which is what blocks: with `KHR_parallel_shader_compile` the
 * driver then works on it off the calling thread, and
 * `volumeProgramReady` says when it is done. Hand the result to
 * `VolumePass`'s constructor, which checks it. A headset cannot wait
 * on a shader this long inside a frame (`vrVolume.ts`); the flat globe
 * compiles at once.
 */
export function beginVolumeProgram(gl: WebGL2RenderingContext): VolumeProgramCompile {
  gl.getExtension('KHR_parallel_shader_compile')
  const shaders: WebGLShader[] = []
  const p = gl.createProgram()
  if (!p) throw new Error('volume pass: could not create a program')
  try {
    for (const [type, src] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const s = gl.createShader(type)
      if (!s) throw new Error('volume pass: could not create a shader')
      shaders.push(s)
      gl.shaderSource(s, src)
      gl.compileShader(s)
      gl.attachShader(p, s)
    }
    gl.linkProgram(p)
  } catch (e) {
    gl.deleteProgram(p)
    for (const s of shaders) gl.deleteShader(s)
    throw e
  }
  return { program: p, shaders }
}

/** Whether a program `beginVolumeProgram` started can be checked without
 *  blocking: always, where the browser lacks `KHR_parallel_shader_compile`. */
export function volumeProgramReady(gl: WebGL2RenderingContext, compile: VolumeProgramCompile): boolean {
  if (!gl.getExtension('KHR_parallel_shader_compile')) return true
  return gl.getProgramParameter(compile.program, COMPLETION_STATUS_KHR) !== false
}

/** Check a program `beginVolumeProgram` started, blocking until it is
 *  done; the program, or a throw with the driver's log. */
function finishVolumeProgram(gl: WebGL2RenderingContext, compile: VolumeProgramCompile): WebGLProgram {
  const { program, shaders } = compile
  try {
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      // A shader that did not compile says why better than the link does.
      for (const s of shaders) {
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`volume pass: ${gl.getShaderInfoLog(s) ?? 'compile failed'}`)
      }
      throw new Error(`volume pass: ${gl.getProgramInfoLog(program) ?? 'link failed'}`)
    }
    return program
  } catch (e) {
    gl.deleteProgram(program)
    throw e
  } finally {
    for (const s of shaders) gl.deleteShader(s)
  }
}

/** What the pass is asked to draw. */
export interface VolumeSpec {
  layout: VolumeLayout
  scale: ColorScale
}

/**
 * The pass on one WebGL2 context: its program, the volume's atlas and
 * palette, and the view. Build it once the layer has its context and
 * call `draw` from a layer's `render`. `setVolume` and `addFrame` may run
 * outside a render (a frame callback, say), so every piece of GL state
 * they touch is put back. `draw` runs inside one, where MapLibre marks
 * its cached state dirty after a custom layer: it sets every piece of
 * state it depends on (blend and its equation, no depth or stencil test,
 * no scissor, no culling, no rasterizer discard) and leaves them, with
 * its program, vertex array and texture units 0 to 2, as it set them. It
 * draws into whatever framebuffer and viewport are bound, which in a
 * MapLibre render are the canvas's.
 */
export class VolumePass {
  private readonly program: WebGLProgram
  private readonly vao: WebGLVertexArrayObject
  private readonly locations = new Map<string, WebGLUniformLocation | null>()
  private atlas: VolumeAtlas | null = null
  private lut: WebGLTexture | null = null
  private spec: VolumeSpec | null = null
  /** The palette and level table as the readout's march reads them. */
  private lutBytes: Uint8Array | null = null
  private levelLutValues: Float32Array | null = null
  private view: VolumeView = { ...DEFAULT_VOLUME_VIEW }
  private terrain = 0
  private failed: string | null = null
  /** The rays and view of the frame last drawn, which the readout reads
   *  by: `null` once a frame draws no volume. The view is the one drawn,
   *  terrain included, not one set since and not yet drawn. */
  private drawn: DrawnFrame | null = null

  /** Build the pass on `gl`, compiling its program now, or finishing
   *  one `beginVolumeProgram` started (`compile`). */
  constructor(private readonly gl: WebGL2RenderingContext, compile?: VolumeProgramCompile) {
    // Reading state back from a lost context returns null for every
    // parameter, which the restore would trip over with a misleading error.
    if (gl.isContextLost()) throw new Error('volume pass: the WebGL context is lost')
    const restore = saveVolumeGlState(gl, true)
    try {
      this.program = finishVolumeProgram(gl, compile ?? beginVolumeProgram(gl))
      const vao = gl.createVertexArray()
      if (!vao) {
        gl.deleteProgram(this.program)
        throw new Error('volume pass: could not create a vertex array')
      }
      this.vao = vao
      const names = [...Object.keys(VOLUME_UNIFORM_TYPES), ...Object.keys(UNITS), 'uVolumeEye', 'uVolumeRay0', 'uVolumeRayX', 'uVolumeRayY']
      for (const n of names) this.locations.set(n, gl.getUniformLocation(this.program, n))
    } finally {
      restore()
    }
  }

  /** Why the volume is not drawn, when it cannot be: its scale does not
   *  fit its opacity rule (`volumeScaleProblem`), or the atlas or the
   *  palette could not be built (a lost context, the GPU out of memory). */
  get failure(): string | null {
    return this.failed
  }

  /** Show a volume, or none. Builds its atlas and palette at once. */
  setVolume(spec: VolumeSpec | null): void {
    this.release()
    this.spec = spec
    this.failed = null
    if (!spec) return
    const refused = volumeScaleProblem(spec.layout, spec.scale)
    if (refused) {
      this.failed = refused
      return
    }
    const { gl } = this
    try {
      this.atlas = new VolumeAtlas(gl, spec.layout)
      this.lutBytes = buildColorScaleLut(spec.scale)
      this.levelLutValues = buildLevelLut(spec.layout)
      this.lut = this.paletteTexture(this.lutBytes)
    } catch (e) {
      this.release()
      this.failed = e instanceof Error ? e.message : String(e)
    }
  }

  /** Offer one decoded frame to the atlas; `null` with no volume set. */
  addFrame(source: VolumeFrameSource): AssemblyDecision | null {
    return this.atlas ? this.atlas.addFrame(source) : null
  }

  /** Forget the timestep the atlas is assembling (`VolumeAtlas.reset`),
   *  as after its frames' source seeks; what is shown stays. */
  resetAtlas(): void {
    this.atlas?.reset()
  }

  /** How the volume is drawn; throws on a view `volumeViewProblem` refuses. */
  setView(view: VolumeView): void {
    const problem = volumeViewProblem(view)
    if (problem) throw new RangeError(`volume pass: ${problem}`)
    this.view = { ...view }
  }

  /** The exaggeration of the terrain the globe draws under the volume,
   *  0 for none: the floor is lifted by the surface tile times it
   *  (`floorLift`). Throws on a negative or non-finite one. */
  setTerrainExaggeration(exaggeration: number): void {
    if (!(Number.isFinite(exaggeration) && exaggeration >= 0)) {
      throw new RangeError(`volume pass: a terrain exaggeration of ${exaggeration}`)
    }
    this.terrain = exaggeration
  }

  /** Terrain is drawn but the volume has no surface tile to lift its
   *  floor by: its floor stays on the sphere, below the mountains, so
   *  its low levels are painted over them and seen through ridges. */
  get floorUnlifted(): boolean {
    return this.terrain > 0 && this.spec !== null && !this.spec.layout.surfaceTile
  }

  /** A palette as the march samples it: `COLOR_SCALE_LUT_SIZE` × 1, `NEAREST`, never decoded as sRGB. */
  private paletteTexture(bytes: Uint8Array): WebGLTexture {
    const { gl } = this
    const restore = saveVolumeGlState(gl, false)
    const t = gl.createTexture()
    try {
      if (!t) throw new Error('volume pass: could not create the palette')
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, t)
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0)
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, COLOR_SCALE_LUT_SIZE, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      return t
    } catch (e) {
      if (t) gl.deleteTexture(t)
      throw e
    } finally {
      restore()
    }
  }

  /**
   * Draw over the current framebuffer with MapLibre's world-to-clip
   * `matrix` for its globe (the unit sphere, longitude 0 on +z). Returns
   * whether anything was drawn: nothing is before the first timestep is
   * assembled, or for a matrix with no camera.
   */
  draw(matrix: ArrayLike<number>): boolean {
    const { gl, atlas, lut, spec } = this
    const volume = atlas?.texture
    this.drawn = null
    if (!atlas || !volume || !lut || !spec || gl.isContextLost()) return false
    const rays = pixelRays(matrix)
    if (!rays) return false
    const view = { ...this.view, terrainExaggeration: this.terrain }
    this.drawn = { rays, view }
    gl.useProgram(this.program)
    const loc = (n: string) => this.locations.get(n) ?? null
    const values = volumeUniforms(spec, view)
    for (const name of Object.keys(VOLUME_UNIFORM_TYPES) as Array<keyof typeof VOLUME_UNIFORM_TYPES>) {
      const type = VOLUME_UNIFORM_TYPES[name]
      const v = values[name]
      const l = loc(name)
      switch (type) {
        case 'vec4': gl.uniform4fv(l, v as number[]); break
        case 'vec3': gl.uniform3fv(l, v as number[]); break
        case 'ivec4': gl.uniform4iv(l, v as number[]); break
        case 'vec2': gl.uniform2fv(l, v as number[]); break
        case 'float': gl.uniform1f(l, v as number); break
        case 'int': gl.uniform1i(l, v as number); break
        case 'bool': gl.uniform1i(l, v ? 1 : 0); break
        default: {
          const unhandled: never = type
          throw new Error(`volume pass: no setter for a ${String(unhandled)} uniform`)
        }
      }
    }
    gl.uniform3fv(loc('uVolumeEye'), toMarchFrame(rays.eye))
    gl.uniform3fv(loc('uVolumeRay0'), toMarchFrame(rays.d0))
    gl.uniform3fv(loc('uVolumeRayX'), toMarchFrame(rays.dx))
    gl.uniform3fv(loc('uVolumeRayY'), toMarchFrame(rays.dy))
    const bind = (unit: number, target: number, t: WebGLTexture) => {
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(target, t)
    }
    bind(UNITS.uVolume, gl.TEXTURE_2D_ARRAY, volume)
    bind(UNITS.uVolumeLut, gl.TEXTURE_2D, lut)
    bind(UNITS.uVolumeLevelLut, gl.TEXTURE_2D, atlas.levelLut)
    for (const [name, unit] of Object.entries(UNITS)) gl.uniform1i(loc(name), unit)
    gl.activeTexture(gl.TEXTURE0)
    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    for (const cap of [gl.DEPTH_TEST, gl.STENCIL_TEST, gl.SCISSOR_TEST, gl.CULL_FACE, gl.RASTERIZER_DISCARD]) gl.disable(cap)
    gl.colorMask(true, true, true, true)
    gl.bindVertexArray(this.vao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    return true
  }

  /** A frame that draws no volume, so the readout reads none. */
  skipFrame(): void {
    this.drawn = null
  }

  /**
   * The readout at normalised device coordinates `(ndcX, ndcY)` of the
   * frame last drawn (`pickVolumeRay`), read back from the timestep shown
   * (`VolumeAtlas.requestShown`), which is at most a frame newer than the
   * picture. `null` where nothing is drawn. Texels the ray needs anew
   * are read without waiting for the GPU: `'pending'` until they land
   * (`collectReads`), a frame or two later, and then asked for again.
   */
  pick(ndcX: number, ndcY: number): VolumeReadoutResult {
    return this.pickWith((volume, rays, view, read) => pickVolumeRay(rays, ndcX, ndcY, volume, view, read))
  }

  /**
   * The readout along a ray from `origin` toward `direction` in
   * MapLibre's globe frame (`pickVolumeAlong`), by the view the last
   * frame was drawn with: the VR controller's ray (Phase 3d), which is
   * no eye's pixel. `null` where nothing is drawn, and `'pending'`, as
   * `pick`.
   */
  pickAlong(origin: Vec3, direction: Vec3): VolumeReadoutResult {
    return this.pickWith((volume, _rays, view, read) => pickVolumeAlong(origin, direction, volume, view, read))
  }

  /** The readout's common half: what the frame last drawn hands either
   *  kind of ray, its rays and the view it was drawn with, read from
   *  the timestep shown. */
  private pickWith(
    readout: (
      volume: Omit<MarchVolume, 'texels'>,
      rays: PixelRays,
      view: DrawnFrame['view'],
      read: VolumeTexelRead,
    ) => VolumeReadoutResult,
  ): VolumeReadoutResult {
    const { atlas, spec, drawn, lutBytes, levelLutValues: levelLut } = this
    if (!atlas || !spec || !drawn || !lutBytes || !levelLut || this.failed) return null
    // A lost context shows nothing; on a live one a read that fails is a
    // volume on screen the readout could not read.
    if (this.gl.isContextLost()) return null
    const volume = { layout: spec.layout, scale: spec.scale, lut: lutBytes, levelLut }
    const result = readout(volume, drawn.rays, drawn.view, (rects) => atlas.requestShown(rects))
    // A pick answered ends the atlas's run of reads that landed on a
    // timestep gone, and any read now it started for this pick.
    if (result !== 'pending') atlas.readoutAnswered()
    return result
  }

  /**
   * Land the texels `pick` and `pickAlong` asked for whose reads are done
   * (`VolumeAtlas.collectReads`); `true` when any batch is done with,
   * landed or dropped, so the owner asks again for what came back
   * `'pending'`. Call once a frame while `readsPending`, from an
   * animation frame. On a lost context the atlas lets go of its reads,
   * which the context took with it, so they stop being pending.
   */
  collectReads(): boolean {
    return this.atlas?.collectReads() ?? false
  }

  /** Reads on their way: the owner polls `collectReads` until they land. */
  get readsPending(): boolean {
    return this.atlas?.readsPending ?? false
  }

  private release(): void {
    this.atlas?.dispose()
    this.atlas = null
    if (this.lut) this.gl.deleteTexture(this.lut)
    this.lut = null
    this.lutBytes = null
    this.levelLutValues = null
    this.drawn = null
  }

  dispose(): void {
    this.release()
    this.spec = null
    this.gl.deleteProgram(this.program)
    this.gl.deleteVertexArray(this.vao)
  }
}

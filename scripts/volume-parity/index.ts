// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Holds the volume march's GLSL (`VOLUME_MARCH_GLSL`) to its TypeScript
 * mirror (`marchRay`) on real WebGL (`docs/VOLUMETRIC_DATA_PLAN.md`
 * §Testing): the differential method `projectorWarp.ts` used, since a
 * unit test cannot run GLSL.
 *
 * Each case renders a synthetic volume through the GLSL in headless
 * Chromium (SwiftShader) into a float framebuffer, runs the mirror for
 * every pixel's ray in Node, and compares the two. A pixel's error is
 * the largest of its four channels' differences, premultiplied colour
 * and alpha, in 8-bit steps.
 *
 * Then the faults: each is a substitution in the GLSL (or the texture
 * set-up) that a plausible mistake would make, from the plan's list and
 * this repo's history: a swapped level order, an unclamped tile UV, a
 * missing `/ e`, a flipped V, the spike's longitude frame. Every
 * substitution must find its text exactly once, so a fault whose target
 * moved fails loudly instead of testing nothing, and every fault must
 * fail at least one case.
 *
 * Usage (`npm run check:volume-parity`):
 *   npx tsx scripts/volume-parity            # cases, then faults
 *   npx tsx scripts/volume-parity --out DIR  # also write each case's
 *                                            # GPU, mirror and error PNGs
 *   npx tsx scripts/volume-parity --mirror-only
 *                                            # each case's opacity from the
 *                                            # mirror alone, no browser: for
 *                                            # tuning a case's density so it
 *                                            # neither saturates nor vanishes
 *   npx tsx scripts/volume-parity --only TEXT
 *                                            # only the cases whose name
 *                                            # holds TEXT (with any of the
 *                                            # above), for iterating on one
 *
 * Exit code 1 when a case fails or a fault passes.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { chromium, type Page } from 'playwright'
import { buildColorScaleLut, type ColorScale } from '../../src/types/color-scale'
import { buildLevelLut, parseVolumeLayout, volumeLayerCount, type VolumeBox, type VolumeLayout } from '../../src/types/volume-layout'
import { latLonToDirection, type Vec3 } from '../../src/output/equirectRtt'
import {
  marchRay,
  pixelJitter,
  VOLUME_MARCH_GLSL,
  VOLUME_UNIFORM_TYPES,
  volumeUniforms,
  type MarchOptions,
  type MarchVolume,
  type VolumeTexels,
} from '../../src/services/volumeRaymarch'
import { applyFault as substitute, GLSL_FAULTS, type GlslFault } from './faults'

const applyFault = (glsl: string, fault: Fault | null): string => substitute(glsl, fault, 'VOLUME_MARCH_GLSL')

// --- the fixture ---------------------------------------------------------------

const HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]
const CONUS: VolumeBox = { n: 53, s: 21, w: -134, e: -60 }
const PACIFIC: VolumeBox = { n: 10, s: -10, w: 170, e: -170 }
const WIDE: VolumeBox = { n: 80, s: -80, w: -170, e: 100 }

/** Coarse on purpose: a texel spans several pixels, so bilinear
 *  weights, edge clamping and level blending all show. */
const TEX_W = 48
const TEX_H = 24

function layoutFor(box: VolumeBox): VolumeLayout {
  const l = parseVolumeLayout({
    version: 1,
    box,
    frame: { width: 8192, height: 4096 },
    framesPerStep: 1,
    grid: { cols: 4, rows: 4 },
    tile: { width: 2032, height: 1008, gutter: 8, pitch: { width: 2048, height: 1024 } },
    projection: 'equirect',
    levels: HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
    verticalDatum: 'agl',
    heightSource: 'model-geopotential',
  })
  if (!l) throw new Error('fixture layout did not parse')
  return l
}

const SMOKE: ColorScale = {
  stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 0.5, rgba: [40, 120, 255, 140] }, { t: 1, rgba: [255, 200, 40, 255] }],
  vmin: 0,
  vmax: 100,
  units: 'ug m-3',
  transparentRange: 12 / 256,
}
/** The same ramp with a no-data band below code 16, so the eight-tap
 *  absence-aware path runs on a palette volume. */
const BANDED: ColorScale = { ...SMOKE, transparentRange: 0, dataMinLuma: 16 }
/** The same ramp hiding everything below code 96, as a threshold would:
 *  values there are data but drawn clear, so they must stop no light. */
const CUT: ColorScale = { ...SMOKE, transparentRange: 96 / 256 }

/**
 * A plume that leans east with height and thins upward, over a floor of
 * faint smoke that reaches every edge (so edge handling shows), with a
 * ripple that varies along all three axes. Densities are per case,
 * set with `--mirror-only` so each case's median drawn pixel sits near
 * 0.2 to 0.5 of opacity: a case that saturates leaves one flat colour to
 * compare, and one that vanishes compares nothing. `hole` cuts a block
 * of code 0, no data under `BANDED`.
 */
function field(hole: boolean): Uint8Array {
  const L = HEIGHTS.length
  const out = new Uint8Array(TEX_W * TEX_H * L)
  for (let k = 0; k < L; k++) {
    const h = k / (L - 1)
    for (let row = 0; row < TEX_H; row++) {
      for (let col = 0; col < TEX_W; col++) {
        const u = (col + 0.5) / TEX_W
        const v = (row + 0.5) / TEX_H
        const cx = 0.25 + 0.35 * h
        const r = 0.3 * (1 - 0.5 * h)
        const g = Math.exp(-((u - cx) ** 2 + (v - 0.5) ** 2) / (r * r))
        const ripple = 0.5 + 0.5 * Math.sin(17 * u + 9 * v + 1.3 * k)
        let code = Math.round(24 + 200 * g * (1 - 0.4 * h) + 25 * ripple)
        if (hole && col >= 20 && col < 28 && row >= 6 && row < 14) code = 0
        out[(k * TEX_H + row) * TEX_W + col] = Math.min(255, Math.max(0, code))
      }
    }
  }
  return out
}

/** The surface tile's elevation code range: code 0 is 500 m below the
 *  sea, so the floor's clamp at sea level shows. */
const SURFACE = { vmin: -500, vmax: 4500 }

/**
 * The surface tile: a ridge running roughly north to south across the
 * plume, about 4 km at its crest, over plains near 500 m, with sea (code
 * 0, below sea level) along the west and south edges, and a ripple so
 * bilinear filtering shows. The layer after the levels, as the atlas
 * puts it.
 */
function ground(): Uint8Array {
  const out = new Uint8Array(TEX_W * TEX_H)
  for (let row = 0; row < TEX_H; row++) {
    for (let col = 0; col < TEX_W; col++) {
      const u = (col + 0.5) / TEX_W
      const v = (row + 0.5) / TEX_H
      const sea = u < 0.12 || v > 0.85
      const ridge = Math.exp(-((u - 0.45 - 0.08 * (v - 0.5)) ** 2) / 0.06 ** 2)
      const code = sea ? 0 : Math.round(55 + 170 * ridge + 12 * Math.sin(11 * u + 7 * v))
      out[row * TEX_W + col] = Math.min(255, Math.max(0, code))
    }
  }
  return out
}

function texelsOf(data: Uint8Array): VolumeTexels {
  return {
    width: TEX_W,
    height: TEX_H,
    levels: HEIGHTS.length,
    fetch: (level, col, row) => data[(level * TEX_H + row) * TEX_W + col],
  }
}

// --- cameras -----------------------------------------------------------------

const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z })
const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z })
const mul = (a: Vec3, k: number): Vec3 => ({ x: a.x * k, y: a.y * k, z: a.z * k })
const cross = (a: Vec3, b: Vec3): Vec3 => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x })
const unit = (a: Vec3): Vec3 => mul(a, 1 / Math.hypot(a.x, a.y, a.z))
const f32 = (a: Vec3): Vec3 => ({ x: Math.fround(a.x), y: Math.fround(a.y), z: Math.fround(a.z) })
const at = (lat: number, lon: number, radius: number): Vec3 => mul(latLonToDirection(lat, lon), radius)

interface Camera {
  eye: Vec3
  forward: Vec3
  right: Vec3
  up: Vec3
  tan: [number, number]
}

/** A pinhole camera with north up, every number rounded to float32
 *  first so the GPU and the mirror start from the same values. */
function lookAt(eye: Vec3, target: Vec3, fovDeg: number, aspect: number): Camera {
  const forward = unit(sub(target, eye))
  const right = unit(cross(forward, { x: 0, y: 1, z: 0 }))
  const up = cross(right, forward)
  const t = Math.tan((fovDeg * Math.PI) / 360)
  return {
    eye: f32(eye),
    forward: f32(forward),
    right: f32(right),
    up: f32(up),
    tan: [Math.fround(t * aspect), Math.fround(t)],
  }
}

// --- cases ---------------------------------------------------------------------

const W = 192
const H = 128
const ASPECT = W / H

interface Case {
  name: string
  box: VolumeBox
  banded?: boolean
  /** Draw with `CUT`'s wide transparent band. */
  cut?: boolean
  /** The layout's opacity rule, when not the default `value`. */
  extinction?: 'palette'
  /** Carry `ground()` as the surface tile; lifted when `opts` sets a
   *  terrain exaggeration. */
  surface?: boolean
  opts: Omit<MarchOptions, 'jitter'>
  camera: Camera
  /** A fixed jitter, or the pixel hash the shader uses by default. */
  jitter: number | 'hash'
}

const ALL_CASES: Case[] = [
  {
    name: 'oblique',
    box: CONUS,
    opts: { exaggeration: 40, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(24, -116, 1.3), at(37, -97, 1), 48, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'opacity from the palette',
    box: CONUS,
    extinction: 'palette',
    opts: { exaggeration: 40, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(24, -116, 1.3), at(37, -97, 1), 48, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'a wide transparent band',
    box: CONUS,
    cut: true,
    opts: { exaggeration: 40, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(24, -116, 1.3), at(37, -97, 1), 48, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'a wide transparent band, as voxels',
    box: CONUS,
    cut: true,
    opts: { exaggeration: 60, densityPerKm: 0.1, steps: 128, voxels: true },
    camera: lookAt(at(22, -90, 1.25), at(36, -100, 1), 52, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'oblique, fixed jitter',
    box: CONUS,
    opts: { exaggeration: 40, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(24, -116, 1.3), at(37, -97, 1), 48, ASPECT),
    jitter: 0.5,
  },
  {
    name: 'overhead at 1x',
    box: CONUS,
    opts: { exaggeration: 1, densityPerKm: 0.1, steps: 64 },
    camera: lookAt(at(37, -97, 1.12), at(37, -97, 1), 60, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'grazing the limb',
    box: CONUS,
    opts: { exaggeration: 20, densityPerKm: 0.04, steps: 192 },
    camera: lookAt(at(22, -150, 1.08), at(40, -95, 1.02), 40, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'camera inside the shell',
    box: CONUS,
    opts: { exaggeration: 200, densityPerKm: 0.06, steps: 192 },
    camera: lookAt(at(30, -110, 1.08), at(45, -80, 1.15), 70, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'camera on the ground',
    box: CONUS,
    opts: { exaggeration: 60, densityPerKm: 0.05, steps: 128 },
    camera: lookAt(at(37, -100, 1), at(41, -92, 1.01), 80, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'across the antimeridian',
    box: PACIFIC,
    opts: { exaggeration: 60, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(-25, 165, 1.35), at(0, 180, 1), 50, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'a wedge wider than a half turn',
    box: WIDE,
    opts: { exaggeration: 120, densityPerKm: 0.08, steps: 128 },
    camera: lookAt(at(15, 140, 2.6), at(0, 120, 0), 46, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'few steps, looking out of the box',
    box: CONUS,
    opts: { exaggeration: 100, densityPerKm: 0.04, steps: 24 },
    camera: lookAt(at(30, -97, 1.03), at(62, -97, 1.06), 60, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'show voxels',
    box: CONUS,
    opts: { exaggeration: 40, densityPerKm: 0.1, steps: 128, voxels: true },
    camera: lookAt(at(24, -116, 1.3), at(37, -97, 1), 48, ASPECT),
    jitter: 'hash',
  },
  {
    // A palette volume takes the eight-tap absence-aware path.
    name: 'no-data band, its west edge',
    box: CONUS,
    banded: true,
    extinction: 'palette',
    opts: { exaggeration: 40, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(30, -150, 1.12), at(36, -130, 1), 40, ASPECT),
    jitter: 'hash',
  },
  {
    // A value volume keeps the two-read path, its no-data code drawing
    // as nothing (displayCode). Aimed at the hole, where the two paths
    // part, so taking it off that path fails here.
    name: 'no-data band on a value volume, around its hole',
    box: CONUS,
    banded: true,
    opts: { exaggeration: 40, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(28, -104, 1.15), at(40, -97, 1), 44, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'no-data band, around its hole',
    box: CONUS,
    banded: true,
    extinction: 'palette',
    opts: { exaggeration: 40, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(28, -104, 1.15), at(40, -97, 1), 44, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'a cap to the pole',
    box: { n: 90, s: 55, w: -180, e: 180 },
    opts: { exaggeration: 60, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(50, 10, 1.7), at(80, 20, 1), 50, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'the whole globe',
    box: { n: 90, s: -90, w: -180, e: 180 },
    opts: { exaggeration: 120, densityPerKm: 0.05, steps: 128 },
    camera: lookAt(at(20, 30, 3), { x: 0, y: 0, z: 0 }, 50, ASPECT),
    jitter: 'hash',
  },
  {
    // Inside the ground tolerance, under the sphere: a ray's first
    // samples near the horizon lie below it, and over no terrain they
    // are passed over, not taken for ground that ends the ray.
    name: 'camera a hair under the ground',
    box: CONUS,
    opts: { exaggeration: 60, densityPerKm: 0.05, steps: 512 },
    camera: lookAt(at(37, -100, 1 - 5e-7), at(41, -92, 1.0005), 20, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'camera inside the Earth',
    box: CONUS,
    opts: { exaggeration: 60, densityPerKm: 0.1, steps: 128 },
    camera: lookAt(at(37, -97, 0.6), at(40, -95, 1.1), 70, ASPECT),
    jitter: 'hash',
  },
  {
    name: 'far camera at 1x',
    box: CONUS,
    opts: { exaggeration: 1, densityPerKm: 0.3, steps: 64 },
    camera: lookAt(at(30, -97, 4), at(37, -97, 1), 14, ASPECT),
    jitter: 'hash',
  },
  {
    // Low from the east, so the ridge hides the plume's core behind it
    // and the tallest columns stand over the ridge, above the unlifted
    // shell. Terrain at 40x against the volume's 20x puts the crest at
    // two thirds of the column, so a floor mistake is not a sliver.
    name: 'terrain, a ridge in front',
    box: CONUS,
    surface: true,
    opts: { exaggeration: 20, densityPerKm: 0.04, steps: 160, terrainExaggeration: 40 },
    camera: lookAt(at(37, -80, 1.035), at(38, -110, 1.01), 50, ASPECT),
    jitter: 'hash',
  },
  {
    // Over the west coast: the sea is below sea level in the tile, and
    // the floor holds at sea level there.
    name: 'terrain, the coast from above',
    box: CONUS,
    surface: true,
    opts: { exaggeration: 20, densityPerKm: 0.1, steps: 160, terrainExaggeration: 40 },
    camera: lookAt(at(28, -138, 1.2), at(36, -122, 1), 50, ASPECT),
    jitter: 'hash',
  },
]

const onlyIndex = process.argv.indexOf('--only')
const CASES = onlyIndex > 0 ? ALL_CASES.filter(c => c.name.includes(process.argv[onlyIndex + 1] ?? '')) : ALL_CASES

/**
 * How much disagreement a case may show and still pass, set from what
 * SwiftShader gives: float32 against float64 and its bilinear weights
 * left the worst pixel of every case under 2 steps, so 4 has room and
 * a fault still shows. A GPU that holds bilinear weights to 8 bits
 * would need more; this harness runs SwiftShader for that reason.
 * A fault is caught when some case fails this same test.
 */
const PASS = { p99: 1, outlierSteps: 4, outlierShare: 0.001 }

// --- faults --------------------------------------------------------------------

type Fault = GlslFault
const FAULTS = GLSL_FAULTS

// --- the page ------------------------------------------------------------------

function fragmentSource(march: string): string {
  return `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
${march}
uniform vec3 uEye;
uniform vec3 uForward;
uniform vec3 uRight;
uniform vec3 uUp;
uniform vec2 uTan;
uniform vec2 uViewport;
uniform float uJitter;
out vec4 fragColor;
void main() {
  vec2 ndc = gl_FragCoord.xy / uViewport * 2.0 - 1.0;
  vec3 d = uForward + ndc.x * uTan.x * uRight + ndc.y * uTan.y * uUp;
  float jitter = uJitter >= 0.0 ? uJitter : volumeJitter(gl_FragCoord.xy);
  fragColor = volumeMarch(uEye, d, jitter);
}
`
}

interface Job {
  fragment: string
  volume: string
  lut: string
  levelLut: string
  levelSize: number
  layers: number
  texW: number
  texH: number
  wrapRepeat: boolean
  uniforms: Array<[string, string, number | boolean | number[]]>
  width: number
  height: number
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

/** Runs in the page: draws one job and returns its pixels, bottom row
 *  first, as base64 float32 RGBA. */
function drawInPage(job: Job): string {
  const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))
  const w = window as unknown as { __gl?: WebGL2RenderingContext }
  if (!w.__gl) {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('webgl2')
    if (!ctx) throw new Error('no WebGL2')
    if (!ctx.getExtension('EXT_color_buffer_float')) throw new Error('no EXT_color_buffer_float')
    w.__gl = ctx
  }
  const gl = w.__gl
  const shader = (type: number, src: string) => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'compile failed')
    return s
  }
  const program = gl.createProgram()!
  gl.attachShader(program, shader(gl.VERTEX_SHADER, '#version 300 es\nin vec2 p;\nvoid main() { gl_Position = vec4(p, 0.0, 1.0); }'))
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, job.fragment))
  gl.bindAttribLocation(program, 0, 'p')
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'link failed')
  gl.useProgram(program)

  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  const volume = gl.createTexture()
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, volume)
  gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.R8, job.texW, job.texH, job.layers, 0, gl.RED, gl.UNSIGNED_BYTE, unb64(job.volume))
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  const wrap = job.wrapRepeat ? gl.REPEAT : gl.CLAMP_TO_EDGE
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, wrap)
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, wrap)

  const flat = (unit: number, internal: number, width: number, format: number, type: number, data: ArrayBufferView) => {
    const t = gl.createTexture()
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, 1, 0, format, type, data)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    return t
  }
  const lut = flat(1, gl.RGBA8, 256, gl.RGBA, gl.UNSIGNED_BYTE, unb64(job.lut))
  const levelBytes = unb64(job.levelLut)
  const levelLut = flat(2, gl.R32F, job.levelSize, gl.RED, gl.FLOAT, new Float32Array(levelBytes.buffer))
  gl.uniform1i(gl.getUniformLocation(program, 'uVolume'), 0)
  gl.uniform1i(gl.getUniformLocation(program, 'uVolumeLut'), 1)
  gl.uniform1i(gl.getUniformLocation(program, 'uVolumeLevelLut'), 2)
  for (const [name, type, value] of job.uniforms) {
    const loc = gl.getUniformLocation(program, name)
    if (loc === null) throw new Error(`uniform ${name} is not active`)
    const v = value as number[]
    if (type === 'vec4') gl.uniform4fv(loc, v)
    else if (type === 'vec3') gl.uniform3fv(loc, v)
    else if (type === 'vec2') gl.uniform2fv(loc, v)
    else if (type === 'ivec4') gl.uniform4iv(loc, v)
    else if (type === 'float') gl.uniform1f(loc, value as number)
    else if (type === 'int') gl.uniform1i(loc, value as number)
    else if (type === 'bool') gl.uniform1i(loc, value ? 1 : 0)
    else throw new Error(`no setter for ${type}`)
  }

  const target = gl.createTexture()
  gl.activeTexture(gl.TEXTURE3)
  gl.bindTexture(gl.TEXTURE_2D, target)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, job.width, job.height, 0, gl.RGBA, gl.FLOAT, null)
  const fbo = gl.createFramebuffer()
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0)
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('float framebuffer incomplete')
  gl.viewport(0, 0, job.width, job.height)
  gl.disable(gl.BLEND)
  const quad = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, quad)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
  gl.drawArrays(gl.TRIANGLES, 0, 3)
  const out = new Float32Array(job.width * job.height * 4)
  gl.readPixels(0, 0, job.width, job.height, gl.RGBA, gl.FLOAT, out)

  for (const t of [volume, lut, levelLut, target]) gl.deleteTexture(t)
  gl.deleteFramebuffer(fbo)
  gl.deleteBuffer(quad)
  gl.deleteProgram(program)
  const bytes = new Uint8Array(out.buffer)
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

// --- running a case ------------------------------------------------------------

interface Prepared {
  volume: MarchVolume
  data: Uint8Array
}

function prepare(c: Case): Prepared {
  let layout = layoutFor(c.box)
  if (c.extinction) layout = { ...layout, extinction: c.extinction }
  // Slot 15 is the one the levels leave free.
  if (c.surface) layout = { ...layout, surfaceTile: { at: { frame: 0, slot: HEIGHTS.length }, ...SURFACE } }
  const scale = c.banded ? BANDED : c.cut ? CUT : SMOKE
  const levels = field(c.banded === true)
  let data = levels
  if (c.surface) {
    data = new Uint8Array(levels.length + TEX_W * TEX_H)
    data.set(levels)
    data.set(ground(), levels.length)
  }
  return {
    data,
    volume: { layout, scale, texels: texelsOf(data), lut: buildColorScaleLut(scale), levelLut: buildLevelLut(layout) },
  }
}

async function renderGpu(page: Page, c: Case, p: Prepared, fault: Fault | null): Promise<Float32Array> {
  const values = volumeUniforms(p.volume, c.opts)
  const uniforms: Job['uniforms'] = Object.entries(VOLUME_UNIFORM_TYPES).map(([name, type]) => [
    name,
    type as string,
    values[name as keyof typeof values] as number | boolean | number[],
  ])
  const v3 = (a: Vec3) => [a.x, a.y, a.z]
  uniforms.push(
    ['uEye', 'vec3', v3(c.camera.eye)],
    ['uForward', 'vec3', v3(c.camera.forward)],
    ['uRight', 'vec3', v3(c.camera.right)],
    ['uUp', 'vec3', v3(c.camera.up)],
    ['uTan', 'vec2', c.camera.tan],
    ['uViewport', 'vec2', [W, H]],
    ['uJitter', 'float', c.jitter === 'hash' ? -1 : c.jitter],
  )
  const job: Job = {
    fragment: fragmentSource(applyFault(VOLUME_MARCH_GLSL, fault)),
    volume: b64(p.data),
    lut: b64(p.volume.lut),
    levelLut: b64(new Uint8Array(p.volume.levelLut.buffer)),
    levelSize: p.volume.levelLut.length,
    layers: volumeLayerCount(p.volume.layout),
    texW: TEX_W,
    texH: TEX_H,
    wrapRepeat: fault?.wrapRepeat === true,
    uniforms,
    width: W,
    height: H,
  }
  const buf = Buffer.from(await page.evaluate(drawInPage, job), 'base64')
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
}

/** The mirror's picture of the same case, bottom row first. */
function renderMirror(c: Case, p: Prepared): Float32Array {
  const out = new Float32Array(W * H * 4)
  const { eye, forward, right, up, tan } = c.camera
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const fx = i + 0.5
      const fy = j + 0.5
      const nx = (fx / W) * 2 - 1
      const ny = (fy / H) * 2 - 1
      const d = add(add(forward, mul(right, nx * tan[0])), mul(up, ny * tan[1]))
      const jitter = c.jitter === 'hash' ? pixelJitter(fx, fy) : c.jitter
      const r = marchRay(eye, d, p.volume, { ...c.opts, jitter })
      const k = (j * W + i) * 4
      out[k] = r.rgb[0]
      out[k + 1] = r.rgb[1]
      out[k + 2] = r.rgb[2]
      out[k + 3] = r.alpha
    }
  }
  return out
}

interface Comparison {
  covered: number
  median: number
  p99: number
  max: number
  outliers: number
  error: Float32Array
}

/** Per pixel, the worst channel's difference in 8-bit steps, over the
 *  pixels either picture draws anything in. */
function compare(gpu: Float32Array, mirror: Float32Array): Comparison {
  const error = new Float32Array(W * H)
  const seen: number[] = []
  for (let p = 0; p < W * H; p++) {
    let e = 0
    for (let ch = 0; ch < 4; ch++) e = Math.max(e, Math.abs(gpu[p * 4 + ch] - mirror[p * 4 + ch]) * 255)
    error[p] = e
    if (gpu[p * 4 + 3] > 1e-4 || mirror[p * 4 + 3] > 1e-4) seen.push(e)
  }
  seen.sort((a, b) => a - b)
  const q = (f: number) => (seen.length ? seen[Math.min(seen.length - 1, Math.floor(f * seen.length))] : 0)
  return {
    covered: seen.length,
    median: q(0.5),
    p99: q(0.99),
    max: seen.length ? seen[seen.length - 1] : 0,
    outliers: seen.filter(e => e > PASS.outlierSteps).length,
    error,
  }
}

const passes = (r: Comparison) =>
  r.covered > 0 && r.p99 <= PASS.p99 && r.outliers <= Math.max(2, PASS.outlierShare * r.covered)

// --- PNGs ----------------------------------------------------------------------

function png(width: number, height: number, rgba: Uint8Array): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const rows = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    rows[y * (width * 4 + 1)] = 0
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(rows, y * (width * 4 + 1) + 1)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** A premultiplied picture over dark blue, top row first. */
function picture(rgba: Float32Array): Uint8Array {
  const out = new Uint8Array(W * H * 4)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const s = ((H - 1 - y) * W + x) * 4
      const d = (y * W + x) * 4
      const a = rgba[s + 3]
      const bg = [10, 14, 30]
      for (let ch = 0; ch < 3; ch++) out[d + ch] = Math.round(Math.min(1, rgba[s + ch]) * 255 + bg[ch] * (1 - a))
      out[d + 3] = 255
    }
  }
  return out
}

/** Error as a heat map: black is none, white is 8 steps or more. */
function heat(error: Float32Array): Uint8Array {
  const out = new Uint8Array(W * H * 4)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const e = Math.min(1, error[(H - 1 - y) * W + x] / PASS.outlierSteps)
      const d = (y * W + x) * 4
      out[d] = Math.round(255 * Math.min(1, e * 2))
      out[d + 1] = Math.round(255 * Math.max(0, e * 2 - 1))
      out[d + 2] = Math.round(255 * Math.max(0, e * 2 - 1))
      out[d + 3] = 255
    }
  }
  return out
}

// --- main ------------------------------------------------------------------------

/** Each case's opacity over the pixels it draws, from the mirror. */
function mirrorReport(): void {
  console.log('  case                                drawn    p50    p90   max  saturated')
  for (const c of CASES) {
    const m = renderMirror(c, prepare(c))
    const alphas: number[] = []
    for (let i = 3; i < m.length; i += 4) if (m[i] > 1 / 255) alphas.push(m[i])
    alphas.sort((a, b) => a - b)
    const q = (x: number) => (alphas.length ? alphas[Math.floor(x * (alphas.length - 1))] : 0).toFixed(2)
    const sat = alphas.filter(a => a > 0.95).length / Math.max(1, alphas.length)
    console.log(`  ${c.name.padEnd(34)} ${String(alphas.length).padStart(6)} ${q(0.5).padStart(6)} ${q(0.9).padStart(6)} ${q(1).padStart(5)} ${(100 * sat).toFixed(0).padStart(9)}%`)
  }
}

async function main(): Promise<number> {
  if (process.argv.includes('--mirror-only')) {
    mirrorReport()
    return 0
  }
  const outIndex = process.argv.indexOf('--out')
  const outDir = outIndex > 0 ? process.argv[outIndex + 1] : null
  if (outDir) mkdirSync(outDir, { recursive: true })

  // The screenshot tooling's convention: a browser other than the one the
  // pinned Playwright expects comes from PLAYWRIGHT_CHROMIUM_PATH.
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH?.trim() || undefined
  const browser = await chromium.launch({
    executablePath,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  })
  let failures = 0
  try {
    const page = await browser.newPage()
    await page.setContent('<!doctype html><title>volume parity</title>')
    // tsx names the arrow functions inside drawInPage with an __name
    // helper that exists in Node and not in the page.
    await page.evaluate('globalThis.__name = (f) => f')
    const prepared = CASES.map(prepare)
    const mirrors = CASES.map((c, i) => renderMirror(c, prepared[i]))

    console.log(`Cases (${W}x${H}; error in 8-bit steps over drawn pixels)`)
    console.log('  case                                drawn  median    p99    max  over 4  result')
    for (let i = 0; i < CASES.length; i++) {
      const c = CASES[i]
      const gpu = await renderGpu(page, c, prepared[i], null)
      const r = compare(gpu, mirrors[i])
      const ok = passes(r)
      if (!ok) failures++
      console.log(
        `  ${c.name.padEnd(34)} ${String(r.covered).padStart(6)} ${r.median.toFixed(2).padStart(7)} ` +
          `${r.p99.toFixed(2).padStart(6)} ${r.max.toFixed(1).padStart(6)} ${String(r.outliers).padStart(7)}  ${ok ? 'pass' : 'FAIL'}`,
      )
      if (outDir) {
        const slug = c.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()
        writeFileSync(join(outDir, `${slug}.gpu.png`), png(W, H, picture(gpu)))
        writeFileSync(join(outDir, `${slug}.mirror.png`), png(W, H, picture(mirrors[i])))
        writeFileSync(join(outDir, `${slug}.error.png`), png(W, H, heat(r.error)))
      }
    }

    console.log('\nFaults (each must make some case fail; the worst case is shown)')
    for (const fault of FAULTS) {
      let best: { name: string; r: Comparison } | null = null
      let failing = 0
      for (let i = 0; i < CASES.length; i++) {
        const r = compare(await renderGpu(page, CASES[i], prepared[i], fault), mirrors[i])
        if (!passes(r)) failing++
        if (!best || r.outliers / Math.max(1, r.covered) > best.r.outliers / Math.max(1, best.r.covered)) {
          best = { name: CASES[i].name, r }
        }
      }
      if (failing === 0) failures++
      const share = best ? ((100 * best.r.outliers) / Math.max(1, best.r.covered)).toFixed(1) : '0'
      console.log(
        `  ${fault.name.padEnd(36)} ${failing ? `caught by ${failing} case(s)` : 'MISSED'}; worst: ` +
          `${best?.r.outliers ?? 0} pixels over ${PASS.outlierSteps} steps (${share}%) in "${best?.name}"`,
      )
    }
  } finally {
    await browser.close()
  }
  console.log(failures ? `\n${failures} failure(s)` : '\nAll cases agree and every fault is caught.')
  return failures ? 1 : 0
}

main().then(
  code => process.exit(code),
  err => {
    console.error(err)
    process.exit(1)
  },
)

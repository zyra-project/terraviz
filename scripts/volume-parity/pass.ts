// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Holds the volume pass (`VolumePass`, Phase 2c) to the march's mirror
 * on real WebGL. The march's own check (`index.ts`) runs
 * `VOLUME_MARCH_GLSL` inside a fragment shader of its own; this one runs
 * the pass the globe runs: its program, the rays it reads off a matrix
 * and turns into the march's frame, its uniforms and texture units, the
 * atlas it assembles from a frame, and its blend.
 *
 * Each case packs a field into one frame, builds the matrix a MapLibre
 * globe would hand the layer (a perspective camera in MapLibre's frame:
 * longitude 0 on +z, 90°E on +x), and has the real module draw it over
 * a canvas cleared to a known colour. The mirror marches every pixel's
 * ray from the same matrix (`pixelRays`, then `toMarchFrame`, rounded to
 * the float32 the uniforms carry) through `frameTexels` of the same
 * frame, and composites it over the same colour premultiplied, as
 * `ONE, ONE_MINUS_SRC_ALPHA` does. The bar is the march's check's, in
 * 8-bit steps of the canvas.
 *
 * After the draw, the readout (`VolumePass.pick`) is asked at a grid of
 * points, and must name the same voxel, height and value as the march
 * through the same point over `frameTexels` of the frame: exactly, since
 * both run the same TypeScript and only the texels' route differs (read
 * back from the GPU there, straight from the frame here).
 *
 * Then the faults: substitutions in `volumePass.ts`, each found exactly
 * once (`faults.test.ts` holds that), each needing to fail some case.
 *
 * Usage: `npx tsx scripts/volume-parity/pass.ts` (part of
 * `npm run check:volume-parity`). Exit code 1 when a case fails or a
 * fault passes.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type Plugin } from 'esbuild'
import { chromium, type Page } from 'playwright'
import { latLonToDirection } from '../../src/output/equirectRtt'
import { pickVolumeRay, pixelRays, toMarchFrame, type Vec3 as Tuple } from '../../src/services/volumePass'
import type { VolumeView } from '../../src/services/volumeView'
import { frameTexels, marchRay, pixelJitter, type MarchOptions, type MarchVolume } from '../../src/services/volumeRaymarch'
import { buildColorScaleLut, type ColorScale } from '../../src/types/color-scale'
import { buildLevelLut, parseVolumeLayout, type VolumeLayout } from '../../src/types/volume-layout'
import { passFrame, type PassJob, type PassResult, type PickAnswer } from './pass-page'
import { applyFault, PASS_FAULTS, type PassFault } from './faults'

const HERE = dirname(fileURLToPath(import.meta.url))

// --- the fixture -----------------------------------------------------------------

const HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]
const LAYOUT = {
  version: 1,
  box: { n: 53, s: 21, w: -134, e: -60 },
  frame: { width: 4096, height: 2048 },
  projection: 'equirect',
  verticalDatum: 'agl',
  heightSource: 'model-geopotential',
  nearSurface: 'field',
  framesPerStep: 1,
  grid: { cols: 4, rows: 4 },
  tile: { width: 112, height: 48, gutter: 8, pitch: { width: 128, height: 64 } },
  levels: HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
}

/** `LAYOUT` with a surface tile in the slot the levels leave free,
 *  carrying `passGroundCode`; code 0 is 500 m below the sea. */
const WITH_SURFACE = { ...LAYOUT, surfaceTile: { at: { frame: 0, slot: HEIGHTS.length }, vmin: -500, vmax: 4500 } }

const SMOKE: ColorScale = {
  stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 0.5, rgba: [40, 120, 255, 140] }, { t: 1, rgba: [255, 200, 40, 255] }],
  vmin: 0,
  vmax: 100,
  units: 'ug m-3',
  transparentRange: 12 / 256,
}

const BACKGROUND: [number, number, number] = [64 / 255, 128 / 255, 192 / 255]
const W = 192
const H = 128

// --- cameras ---------------------------------------------------------------------

type Mat4 = number[]
const sub = (a: Tuple, b: Tuple): Tuple => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Tuple, b: Tuple) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Tuple, b: Tuple): Tuple => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const unit = (a: Tuple): Tuple => {
  const l = Math.hypot(...a)
  return [a[0] / l, a[1] / l, a[2] / l]
}

/** A point at a latitude, longitude and radius, in MapLibre's frame. */
const at = (lat: number, lon: number, radius: number): Tuple => {
  const d = latLonToDirection(lat, lon)
  return toMarchFrame([d.x * radius, d.y * radius, d.z * radius])
}

/** Column-major product a · b. */
function mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Array(16).fill(0)
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]
  return out
}

/** World to clip for a camera at `eye` looking at `target`, north up. */
function camera(eye: Tuple, target: Tuple, fovDeg: number): Mat4 {
  const f = unit(sub(target, eye))
  const s = unit(cross(f, [0, 1, 0]))
  const u = cross(s, f)
  const view = [s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -dot(s, eye), -dot(u, eye), dot(f, eye), 1]
  const t = 1 / Math.tan((fovDeg * Math.PI) / 360)
  const near = 1e-3
  const far = 20
  const proj = [t / (W / H), 0, 0, 0, 0, t, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]
  return mul(proj, view)
}

interface Case {
  name: string
  matrix: Mat4
  view: VolumeView
  /** The terrain's exaggeration for the draw, over `WITH_SURFACE`. */
  terrain?: number
}

const layoutOf = (c: Case) => (c.terrain === undefined ? LAYOUT : WITH_SURFACE)
/** The view and terrain the frame is drawn with, as the march takes them. */
const drawnView = (c: Case): VolumeView & Pick<MarchOptions, 'terrainExaggeration'> => ({ ...c.view, terrainExaggeration: c.terrain ?? 0 })

const CASES: Case[] = [
  {
    name: 'oblique',
    matrix: camera(at(24, -116, 1.3), at(37, -97, 1), 48),
    view: { exaggeration: 30, densityPerKm: 0.05, steps: 48, voxels: false },
  },
  {
    name: 'overhead',
    matrix: camera(at(37, -97, 1.12), at(37, -97, 1), 60),
    view: { exaggeration: 50, densityPerKm: 0.2, steps: 48, voxels: false },
  },
  {
    name: 'camera inside the shell',
    matrix: camera(at(30, -97, 1.03), at(62, -97, 1.06), 60),
    view: { exaggeration: 50, densityPerKm: 0.03, steps: 64, voxels: false },
  },
  {
    name: 'the whole globe',
    matrix: camera(at(30, -100, 3), [0, 0, 0], 50),
    view: { exaggeration: 200, densityPerKm: 0.05, steps: 64, voxels: false },
  },
  {
    name: 'show voxels',
    matrix: camera(at(24, -116, 1.3), at(37, -97, 1), 48),
    view: { exaggeration: 30, densityPerKm: 0.05, steps: 48, voxels: true },
  },
  {
    // Low from the east, the ridge in front of the plume's core. Terrain
    // at 40x against the volume's 20x, so a floor mistake is not a sliver.
    name: 'terrain, a ridge in front',
    matrix: camera(at(37, -80, 1.035), at(38, -110, 1.01), 50),
    view: { exaggeration: 20, densityPerKm: 0.04, steps: 64, voxels: false },
    terrain: 40,
  },
]

// --- the mirror --------------------------------------------------------------------

const PASS = { p99: 1.5, outlierSteps: 4, outlierShare: 0.001 }

/** The canvas the pass should leave: every pixel's march from the same
 *  matrix over the background, in 8-bit steps, bottom row first. */
function expectedCanvas(c: Case, volume: MarchVolume): { rgb: Float32Array; alpha: Float32Array } {
  const rays = pixelRays(c.matrix)
  if (!rays) throw new Error(`${c.name}: the matrix has no camera`)
  const f = (v: Tuple) => {
    const m = toMarchFrame(v)
    return { x: Math.fround(m[0]), y: Math.fround(m[1]), z: Math.fround(m[2]) }
  }
  const eye = f(rays.eye)
  const d0 = f(rays.d0)
  const dx = f(rays.dx)
  const dy = f(rays.dy)
  const rgb = new Float32Array(W * H * 3)
  const alpha = new Float32Array(W * H)
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const fx = i + 0.5
      const fy = j + 0.5
      const nx = (fx / W) * 2 - 1
      const ny = (fy / H) * 2 - 1
      const d = { x: d0.x + nx * dx.x + ny * dy.x, y: d0.y + nx * dx.y + ny * dy.y, z: d0.z + nx * dx.z + ny * dy.z }
      const r = marchRay(eye, d, volume, { ...drawnView(c), jitter: pixelJitter(fx, fy) })
      const p = j * W + i
      alpha[p] = r.alpha
      for (let ch = 0; ch < 3; ch++) rgb[p * 3 + ch] = (r.rgb[ch] + BACKGROUND[ch] * (1 - r.alpha)) * 255
    }
  }
  return { rgb, alpha }
}

interface Comparison {
  covered: number
  p99: number
  max: number
  outliers: number
}

/** Per pixel the worst channel's difference, over the pixels the volume
 *  covers in either picture (the background alone always agrees). */
function compare(got: Uint8Array, want: { rgb: Float32Array; alpha: Float32Array }): Comparison {
  const seen: number[] = []
  for (let p = 0; p < W * H; p++) {
    let e = 0
    let covered = want.alpha[p] > 1e-3
    for (let ch = 0; ch < 3; ch++) {
      const diff = Math.abs(got[p * 4 + ch] - want.rgb[p * 3 + ch])
      e = Math.max(e, diff)
      if (Math.abs(got[p * 4 + ch] - BACKGROUND[ch] * 255) > 1) covered = true
    }
    if (covered) seen.push(e)
  }
  seen.sort((a, b) => a - b)
  const q = (x: number) => (seen.length ? seen[Math.min(seen.length - 1, Math.floor(x * seen.length))] : 0)
  return { covered: seen.length, p99: q(0.99), max: seen.length ? seen[seen.length - 1] : 0, outliers: seen.filter(e => e > PASS.outlierSteps).length }
}

const passes = (r: Comparison) =>
  r.covered > 0 && r.p99 <= PASS.p99 && r.outliers <= Math.max(2, PASS.outlierShare * r.covered)

/** Where the readout is asked, a grid over most of the canvas. */
const PICKS: Array<[number, number]> = []
for (let j = 0; j < 7; j++) for (let i = 0; i < 9; i++) PICKS.push([-0.9 + (1.8 * i) / 8, -0.9 + (1.8 * j) / 6])

/**
 * What the readout should answer at each point: `pickVolumeRay`, the
 * pure half of the pass's `pick`, run here from the case's matrix and
 * view, over texels read from the frame itself rather than back from
 * the GPU. So the page's answer is held to one that shares neither the
 * readback nor the rays the pass kept from its draw, nor (under a fault)
 * the page's copy of the pick. What the pick decides (which sample,
 * which voxel, the threshold, the cap) is `volumePass.test.ts`'s.
 */
function expectedPicks(c: Case, volume: MarchVolume): PickAnswer[] {
  const rays = pixelRays(c.matrix)!
  return PICKS.map(([x, y]) => {
    const p = pickVolumeRay(rays, x, y, volume, drawnView(c), () => volume.texels)
    if (p === 'unread' || p === null) return p
    return { lat: p.lat, lon: p.lon, heightM: p.heightM, value: p.reading.value, noData: p.reading.noData }
  })
}

function pickProblems(got: PickAnswer[], want: PickAnswer[]): string[] {
  const out: string[] = []
  const say = (a: PickAnswer) => (a === 'unread' ? 'unread' : a ? 'a voxel' : 'nothing')
  want.forEach((w, k) => {
    const g = got[k] ?? null
    const [x, y] = PICKS[k]
    const where = `readout at (${x.toFixed(2)}, ${y.toFixed(2)})`
    if (typeof w !== 'object' || typeof g !== 'object' || !w || !g) {
      if (say(w) !== say(g)) out.push(`${where}: read ${say(g)}, expected ${say(w)}`)
      return
    }
    const off = Math.max(Math.abs(g.lat - w.lat), Math.abs(g.lon - w.lon))
    if (off > 1e-9 || g.heightM !== w.heightM || g.value !== w.value || g.noData !== w.noData) {
      out.push(`${where}: ${JSON.stringify(g)}, expected ${JSON.stringify(w)}`)
    }
  })
  return out
}

// --- the page ----------------------------------------------------------------------

function faultPlugin(fault: PassFault | null): Plugin {
  return {
    name: 'volume-pass-fault',
    setup(b) {
      b.onLoad({ filter: /volumePass\.ts$/ }, args => ({
        contents: applyFault(readFileSync(args.path, 'utf8'), fault, 'volumePass.ts'),
        loader: 'ts',
      }))
    },
  }
}

async function bundle(fault: PassFault | null): Promise<string> {
  const out = await build({
    entryPoints: [join(HERE, 'pass-page.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'VolumePassCheck',
    target: 'es2022',
    plugins: [faultPlugin(fault)],
    logLevel: 'silent',
  })
  return out.outputFiles[0].text
}

async function runAll(page: Page, code: string): Promise<PassResult[]> {
  await page.setContent('<!doctype html><title>volume pass</title>')
  await page.addScriptTag({ content: code })
  const results: PassResult[] = []
  for (const c of CASES) {
    const job: PassJob = {
      layout: layoutOf(c),
      scale: SMOKE,
      view: c.view,
      matrix: c.matrix,
      width: W,
      height: H,
      background: BACKGROUND,
      picks: PICKS,
      terrain: c.terrain,
    }
    results.push(
      await page.evaluate(
        j => (globalThis as unknown as { VolumePassCheck: { runPassCase(x: unknown): Promise<PassResult> } }).VolumePassCheck.runPassCase(j),
        job,
      ),
    )
  }
  return results
}

interface Expected {
  canvas: ReturnType<typeof expectedCanvas>
  picks: PickAnswer[]
}

function problemsOf(c: Case, r: PassResult, want: Expected): { problems: string[]; cmp: Comparison | null } {
  if (r.error) return { problems: [`error: ${r.error}`], cmp: null }
  if (!r.drawn || !r.pixels) return { problems: ['nothing drawn'], cmp: null }
  const got = new Uint8Array(Buffer.from(r.pixels, 'base64'))
  const cmp = compare(got, want.canvas)
  const problems = pickProblems(r.picks, want.picks)
  if (!passes(cmp)) {
    problems.unshift(`p99 ${cmp.p99.toFixed(2)}, max ${cmp.max.toFixed(1)}, ${cmp.outliers} of ${cmp.covered} pixels over ${PASS.outlierSteps} steps`)
  }
  return { problems, cmp }
}

// --- main --------------------------------------------------------------------------

async function main(): Promise<number> {
  const volumeOf = (c: Case): MarchVolume => {
    const layout = parseVolumeLayout(layoutOf(c)) as VolumeLayout
    const plane = passFrame(layout)
    return {
      layout,
      scale: SMOKE,
      texels: frameTexels(layout, [{ data: plane, stride: layout.frame.width }]),
      lut: buildColorScaleLut(SMOKE),
      levelLut: buildLevelLut(layout),
    }
  }
  const expected: Expected[] = CASES.map(c => {
    const volume = volumeOf(c)
    return { canvas: expectedCanvas(c, volume), picks: expectedPicks(c, volume) }
  })
  const voxels = expected.reduce((n, e) => n + e.picks.filter(Boolean).length, 0)
  // A grid that read nothing anywhere would check nothing.
  if (voxels < 20) throw new Error(`only ${voxels} readout points meet the volume`)
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH?.trim() || undefined
  const browser = await chromium.launch({ executablePath, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
  let failures = 0
  try {
    const page = await browser.newPage()
    await page.addInitScript('globalThis.__name = (f) => f')

    console.log(`Pass cases (${W}x${H}; canvas error in 8-bit steps over the pixels the volume covers;`)
    console.log(`the readout at ${PICKS.length} points a case, ${voxels} of them on the volume, against the frame's own texels)`)
    console.log('  case                        covered    p99    max  over 4  result')
    const results = await runAll(page, await bundle(null))
    CASES.forEach((c, i) => {
      const { problems, cmp } = problemsOf(c, results[i], expected[i])
      if (problems.length) failures++
      const row = cmp
        ? `${String(cmp.covered).padStart(7)} ${cmp.p99.toFixed(2).padStart(6)} ${cmp.max.toFixed(1).padStart(6)} ${String(cmp.outliers).padStart(7)}`
        : ''.padStart(28)
      console.log(`  ${c.name.padEnd(26)} ${row}  ${problems.length ? 'FAIL' : 'pass'}`)
      for (const p of problems) console.log(`      ${p}`)
    })

    console.log('\nFaults (each must make some case fail)')
    for (const fault of PASS_FAULTS) {
      const r = await runAll(page, await bundle(fault))
      const caught = CASES.map((c, i) => ({ c, ...problemsOf(c, r[i], expected[i]) })).filter(x => x.problems.length)
      if (!caught.length) failures++
      console.log(
        `  ${fault.name.padEnd(50)} ${caught.length ? `caught by ${caught.length} case(s); e.g. "${caught[0].c.name}": ${caught[0].problems[0]}` : 'MISSED'}`,
      )
    }
  } finally {
    await browser.close()
  }
  console.log(failures ? `\n${failures} failure(s)` : '\nThe pass draws what the mirror marches, and every fault is caught.')
  return failures ? 1 : 0
}

main().then(
  code => process.exit(code),
  err => {
    console.error(err)
    process.exit(1)
  },
)

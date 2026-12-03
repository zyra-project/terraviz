// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Holds the volume atlas's GL half (`VolumeAtlas`) to what the march
 * reads (`frameTexels`) on real WebGL (`docs/VOLUMETRIC_DATA_PLAN.md`
 * §Testing, Phase 2b). The march's own check (`index.ts`) builds its
 * array texture straight from texels; this one shows that frames
 * assembled by the atlas produce the same array, so the two compose.
 *
 * The real module is bundled with esbuild and run in headless Chromium
 * (SwiftShader). Each scenario feeds it frames of noise, gutters and
 * margins included, with self-identifying headers where the layout has
 * them, and after every frame checks:
 * - the decision against `createVolumeAssembly` fed the true headers,
 *   which is how a header misread on the GPU shows;
 * - every layer of the array shown, byte for byte, against
 *   `frameTexels` over the frames of the timestep that should be shown;
 * - no GL error, and every piece of GL state put back as it was.
 * And once per scenario, the array's filtering and wrapping and the
 * level table as uploaded.
 *
 * Then the faults, as `index.ts` does them: substitutions in the
 * module's source, each found exactly once, each needing to fail some
 * scenario.
 *
 * Usage: `npx tsx scripts/volume-parity/assembly.ts` (part of
 * `npm run check:volume-parity`). Exit code 1 when a scenario fails or
 * a fault passes.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type Plugin } from 'esbuild'
import { chromium, type Page } from 'playwright'
import { createVolumeAssembly } from '../../src/services/volumeAtlas'
import { frameTexels } from '../../src/services/volumeRaymarch'
import { buildLevelLut, parseVolumeLayout, type VolumeLayout } from '../../src/types/volume-layout'
import { framePlane, type FrameHeader, type Scenario, type ScenarioResult } from './assembly-page'

const HERE = dirname(fileURLToPath(import.meta.url))
const ATLAS_PATH = join(HERE, '..', '..', 'src', 'services', 'volumeAtlas.ts')

// --- the fixtures ----------------------------------------------------------------

const HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]
const BASE = {
  version: 1,
  box: { n: 53, s: 21, w: -134, e: -60 },
  frame: { width: 4096, height: 2048 },
  projection: 'equirect',
  verticalDatum: 'agl',
  heightSource: 'model-geopotential',
  nearSurface: 'field',
}

/** One frame a timestep: 15 levels in 4×4 slots of 128×64. */
const ONE_FRAME = {
  ...BASE,
  framesPerStep: 1,
  grid: { cols: 4, rows: 4 },
  tile: { width: 112, height: 48, gutter: 8, pitch: { width: 128, height: 64 } },
  levels: HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
}

/** Two frames a timestep, levels interleaved, a header strip below. */
const TWO_FRAMES = {
  ...BASE,
  framesPerStep: 2,
  grid: { cols: 4, rows: 2 },
  tile: { width: 112, height: 48, gutter: 8, pitch: { width: 128, height: 64 } },
  levels: HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: i % 2, slot: Math.floor(i / 2) } })),
  header: { x: 0, y: 1920, blocks: 24 },
}

/** A tall field stored on its side: 112×48, stored 48×112. */
const TRANSPOSED = {
  ...ONE_FRAME,
  tile: { width: 112, height: 48, gutter: 8, pitch: { width: 64, height: 128 }, transposed: true },
}

const h = (step: number, frame: number, corrupt = false): FrameHeader => ({ step, frame, corrupt })

const SCENARIOS: Scenario[] = [
  { name: 'one frame, luma plane', layout: ONE_FRAME, source: 'plane', offers: [{ seed: 1, header: null }, { seed: 2, header: null }] },
  { name: 'one frame, canvas', layout: ONE_FRAME, source: 'canvas', offers: [{ seed: 3, header: null }] },
  { name: 'one frame, ImageData', layout: ONE_FRAME, source: 'imagedata', offers: [{ seed: 4, header: null }] },
  { name: 'transposed tiles', layout: TRANSPOSED, source: 'plane', offers: [{ seed: 5, header: null }, { seed: 6, header: null }] },
  {
    name: 'two frames, headers',
    layout: TWO_FRAMES,
    source: 'plane',
    offers: [
      { seed: 10, header: h(5, 1) }, // frame 1 first: out of order
      { seed: 11, header: h(5, 0) },
      { seed: 12, header: h(5, 0) }, // a held copy, a different picture so a copy would show
      { seed: 13, header: h(5, 1) }, // step 5 shown
      { seed: 14, header: h(6, 0) }, // half of step 6: step 5 must still be shown whole
      { seed: 15, header: h(7, 1) }, // step 7's frame 0 dropped
      { seed: 16, header: h(8, 0) },
      { seed: 17, header: h(8, 1, true) }, // unreadable: step 8 waits
      { seed: 18, header: h(8, 1) }, // step 8 shown
    ],
  },
  {
    name: 'two frames, canvas',
    layout: TWO_FRAMES,
    source: 'canvas',
    offers: [
      { seed: 20, header: h(1, 0) },
      { seed: 21, header: h(1, 1) },
    ],
  },
]

// --- what should happen ----------------------------------------------------------

interface Expected {
  decision: unknown
  step: number | null
  layers: Uint8Array | null
}

function expectedFor(s: Scenario): Expected[] {
  const layout = parseVolumeLayout(s.layout) as VolumeLayout
  const assembly = createVolumeAssembly(layout)
  const filling: Array<{ seed: number; header: FrameHeader | null } | null> = Array(layout.framesPerStep).fill(null)
  let shown: typeof filling | null = null
  let step: number | null = null
  return s.offers.map(offer => {
    const readable = offer.header && !offer.header.corrupt ? { step: offer.header.step, frame: offer.header.frame } : null
    const decision = assembly.offer(layout.header ? readable : null)
    if (decision.kind === 'copy') {
      filling[decision.frame] = offer
      if (decision.completes) {
        shown = filling.slice()
        step = decision.step
      }
    }
    let layers: Uint8Array | null = null
    if (shown) {
      const frames = shown.map(f => ({ data: framePlane(layout, f!.seed, f!.header), stride: layout.frame.width }))
      const tx = frameTexels(layout, frames)
      layers = new Uint8Array(tx.levels * tx.width * tx.height)
      for (let level = 0; level < tx.levels; level++) {
        for (let row = 0; row < tx.height; row++) {
          for (let col = 0; col < tx.width; col++) {
            layers[(level * tx.height + row) * tx.width + col] = tx.fetch(level, col, row)
          }
        }
      }
    }
    return { decision, step, layers }
  })
}

const GL_LINEAR = 0x2601
const GL_CLAMP_TO_EDGE = 0x812f

/** Every way the scenario's result departs from what should happen. */
function check(s: Scenario, r: ScenarioResult, expected: Expected[]): string[] {
  if (r.constructError) return [`construct: ${r.constructError}`]
  const problems: string[] = []
  const layout = parseVolumeLayout(s.layout) as VolumeLayout
  r.offers.forEach((o, i) => {
    const e = expected[i]
    const at = `offer ${i + 1}`
    if (o.error) problems.push(`${at}: threw ${o.error}`)
    if (o.glError) problems.push(`${at}: GL error 0x${o.glError.toString(16)}`)
    if (o.stateDiffs.length) problems.push(`${at}: GL state not restored (${o.stateDiffs.join(', ')})`)
    if (JSON.stringify(o.decision) !== JSON.stringify(e.decision)) {
      problems.push(`${at}: decided ${JSON.stringify(o.decision)}, expected ${JSON.stringify(e.decision)}`)
    }
    if (o.step !== e.step) problems.push(`${at}: shows step ${o.step}, expected ${e.step}`)
    if (!e.layers || !o.layers) {
      if (e.layers !== null || o.layers !== null) problems.push(`${at}: shows ${o.layers ? 'a timestep' : 'nothing'}`)
      return
    }
    const got = Buffer.from(o.layers, 'base64')
    let wrong = 0
    let firstLevel = -1
    for (let k = 0; k < e.layers.length; k++) {
      if (got[k] !== e.layers[k]) {
        if (wrong++ === 0) firstLevel = Math.floor(k / (layout.tile.width * layout.tile.height))
      }
    }
    if (got.length !== e.layers.length || wrong) {
      problems.push(`${at}: ${wrong} of ${e.layers.length} texels differ, first in level ${firstLevel}`)
    }
  })
  for (const p of ['TEXTURE_MIN_FILTER', 'TEXTURE_MAG_FILTER'] as const) {
    if (r.params[p] !== GL_LINEAR) problems.push(`${p} is 0x${r.params[p]?.toString(16)}, not LINEAR`)
  }
  for (const p of ['TEXTURE_WRAP_S', 'TEXTURE_WRAP_T'] as const) {
    if (r.params[p] !== GL_CLAMP_TO_EDGE) problems.push(`${p} is 0x${r.params[p]?.toString(16)}, not CLAMP_TO_EDGE`)
  }
  const lut = new Float32Array(Buffer.from(r.lut ?? '', 'base64').buffer.slice(0))
  const want = buildLevelLut(layout)
  if (lut.length !== want.length || want.some((v, i) => v !== lut[i])) problems.push('the level table differs')
  return problems
}

// --- the faults ------------------------------------------------------------------

interface Fault {
  name: string
  find: string
  replace: string
}

const FAULTS: Fault[] = [
  {
    name: 'gutter not skipped',
    find: 'return { level, x: r.x, y: r.y,',
    replace: 'return { level, x: r.x - layout.tile.gutter, y: r.y - layout.tile.gutter,',
  },
  {
    name: 'slot used as the layer',
    find: 'return { level, x: r.x, y: r.y,',
    replace: 'return { level: layout.levels[level].at.slot, x: r.x, y: r.y,',
  },
  { name: 'transposed tile copied as stored', find: 'if (!c.transposed) {', replace: 'if (true) {' },
  { name: 'transposed axes not swapped', find: 'uOrigin + p.yx', replace: 'uOrigin + p.xy' },
  {
    name: 'frame flipped on upload',
    find: 'luma code.\n    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)',
    replace: 'luma code.\n    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)',
  },
  {
    name: 'header read bottom-up',
    find: 'gl.readPixels(header.x, header.y, w, h,',
    replace: 'gl.readPixels(header.x, this.layout.frame.height - header.y - h, w, h,',
  },
  {
    name: 'state left as the atlas set it',
    find: '      return decision\n    } finally {\n      restore()\n    }',
    replace: '      return decision\n    } finally {\n    }',
  },
  {
    name: 'the filling array shown',
    find: 'this.hasShown ? this.arrays[1 - this.filling] : null',
    replace: 'this.hasShown ? this.arrays[this.filling] : null',
  },
  {
    name: 'ImageData taken for a plane',
    find: "return 'data' in source && (source as { data: unknown }).data instanceof Uint8Array",
    replace: "return 'data' in source",
  },
]

function faultPlugin(fault: Fault | null): Plugin {
  return {
    name: 'volume-atlas-fault',
    setup(b) {
      b.onLoad({ filter: /volumeAtlas\.ts$/ }, args => {
        let contents = readFileSync(args.path, 'utf8')
        if (fault) {
          const n = contents.split(fault.find).length - 1
          if (n !== 1) throw new Error(`fault "${fault.name}": its text appears ${n} times`)
          contents = contents.replace(fault.find, fault.replace)
        }
        return { contents, loader: 'ts' }
      })
    },
  }
}

async function bundle(fault: Fault | null): Promise<string> {
  const out = await build({
    entryPoints: [join(HERE, 'assembly-page.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'VolumeAssembly',
    target: 'es2022',
    plugins: [faultPlugin(fault)],
    logLevel: 'silent',
  })
  return out.outputFiles[0].text
}

async function runAll(page: Page, code: string): Promise<ScenarioResult[]> {
  await page.setContent('<!doctype html><title>volume assembly</title>')
  await page.addScriptTag({ content: code })
  const results: ScenarioResult[] = []
  for (const s of SCENARIOS) {
    results.push(
      await page.evaluate(
        sc => (globalThis as unknown as { VolumeAssembly: { runScenario(x: unknown): ScenarioResult } }).VolumeAssembly.runScenario(sc),
        s,
      ),
    )
  }
  return results
}

// --- main ------------------------------------------------------------------------

async function main(): Promise<number> {
  if (!readFileSync(ATLAS_PATH, 'utf8')) throw new Error('volumeAtlas.ts is missing')
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH?.trim() || undefined
  const browser = await chromium.launch({
    executablePath,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  })
  const expected = SCENARIOS.map(expectedFor)
  let failures = 0
  try {
    const page = await browser.newPage()
    await page.addInitScript('globalThis.__name = (f) => f')

    console.log('Assembly scenarios (every layer byte for byte against frameTexels)')
    const results = await runAll(page, await bundle(null))
    SCENARIOS.forEach((s, i) => {
      const problems = check(s, results[i], expected[i])
      if (problems.length) failures++
      console.log(`  ${s.name.padEnd(28)} ${problems.length ? 'FAIL' : 'pass'}`)
      for (const p of problems.slice(0, 6)) console.log(`      ${p}`)
    })

    console.log('\nFaults (each must make some scenario fail)')
    for (const fault of FAULTS) {
      const r = await runAll(page, await bundle(fault))
      const caught = SCENARIOS.map((s, i) => ({ s, problems: check(s, r[i], expected[i]) })).filter(x => x.problems.length)
      if (!caught.length) failures++
      console.log(
        `  ${fault.name.padEnd(34)} ${caught.length ? `caught by ${caught.length} scenario(s); e.g. "${caught[0].s.name}": ${caught[0].problems[0]}` : 'MISSED'}`,
      )
    }
  } finally {
    await browser.close()
  }
  console.log(failures ? `\n${failures} failure(s)` : '\nThe atlas assembles what the march reads, and every fault is caught.')
  return failures ? 1 : 0
}

main().then(
  code => process.exit(code),
  err => {
    console.error(err)
    process.exit(1)
  },
)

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
 *   `frameTexels` over the frames of the timestep that should be shown,
 *   the surface tile's layer included where the layout has one;
 * - no GL error, and every piece of GL state put back as it was, by the
 *   constructor as well as by each offer;
 * - the readout's readback (`readShown`) of the timestep shown against
 *   the page's own read of every layer, twice an offer (the same
 *   rectangles every time, so one kept across timesteps reads stale,
 *   then ones served from what was read, the far corner and a whole
 *   layer), with the state put back and an unread texel throwing; and
 *   eleven texels on one level, more than a level keeps, asked for
 *   twice, the second time reading nothing;
 * - the same without the wait (`requestShown`, Phase 4e-3): texels
 *   nobody has read pend on a new timestep, land within frames as
 *   `collectReads` is called, and then read right with no `readPixels`;
 *   a probe left on its way across the next offer reads that offer's
 *   timestep, never the one it was asked on; and the state is put back,
 *   the copy-read buffer included.
 * Frames come as luma planes (one strided), canvases, `ImageData` and
 * `VideoFrame`s. A frame of the wrong size or a short plane must throw
 * with nothing assembled and the state put back, and an offer on a lost
 * context must be skipped without throwing. And once per scenario, the
 * array's filtering and wrapping and the level table as uploaded.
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
import { buildLevelLut, parseVolumeLayout, volumeLayerCount, type VolumeLayout } from '../../src/types/volume-layout'
import { framePlane, type FrameHeader, type Scenario, type ScenarioResult } from './assembly-page'
import { applyFault, ATLAS_FAULTS, type AtlasFault } from './faults'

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

/**
 * Two frames a timestep, levels interleaved, a header strip below, and
 * the surface tile in frame 1's last slot, so the layer after the levels
 * is filled by the second frame alone.
 */
const TWO_FRAMES = {
  ...BASE,
  framesPerStep: 2,
  grid: { cols: 4, rows: 2 },
  tile: { width: 112, height: 48, gutter: 8, pitch: { width: 128, height: 64 } },
  levels: HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: i % 2, slot: Math.floor(i / 2) } })),
  header: { x: 0, y: 1920, blocks: 24 },
  surfaceTile: { at: { frame: 1, slot: 7 }, vmin: -100, vmax: 4400 },
}

/** A tall field stored on its side: 112×48, stored 48×112, with a surface tile. */
const TRANSPOSED = {
  ...ONE_FRAME,
  tile: { width: 112, height: 48, gutter: 8, pitch: { width: 64, height: 128 }, transposed: true },
  surfaceTile: { at: { frame: 0, slot: 15 }, vmin: -100, vmax: 4400 },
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
  {
    // The header is read on the CPU for a plane, so this is the one that
    // holds the stride to both the upload and the header read.
    name: 'two frames, strided plane',
    layout: TWO_FRAMES,
    source: 'plane',
    stride: 4096 + 72,
    offers: [
      { seed: 30, header: h(2, 0) },
      { seed: 31, header: h(2, 1) },
      { seed: 32, header: h(3, 0) },
    ],
  },
  {
    name: 'two frames, VideoFrame',
    layout: TWO_FRAMES,
    source: 'videoframe',
    offers: [
      { seed: 40, header: h(4, 0) },
      { seed: 41, header: h(4, 1) },
    ],
  },
  {
    // Refused frames in the middle of a timestep: the one around them
    // must complete as though they were never offered.
    name: 'refused frames, plane',
    layout: TWO_FRAMES,
    source: 'plane',
    offers: [
      { seed: 50, header: h(9, 0) },
      { seed: 51, header: h(9, 1), broken: 'narrow' },
      { seed: 52, header: h(9, 1), broken: 'short' },
      { seed: 53, header: h(9, 1) },
    ],
  },
  {
    name: 'refused frames, transposed canvas',
    layout: TRANSPOSED,
    source: 'canvas',
    offers: [
      { seed: 60, header: null },
      { seed: 61, header: null, broken: 'narrow' },
    ],
  },
  {
    name: 'a lost context',
    layout: ONE_FRAME,
    source: 'plane',
    offers: [
      { seed: 70, header: null },
      { seed: 71, header: null, loseContext: true },
    ],
  },
]

// --- what should happen ----------------------------------------------------------

interface Expected {
  decision: unknown
  throws: boolean
  step: number | null
  sinceShown: number
  layers: Uint8Array | null
}

function expectedFor(s: Scenario): Expected[] {
  const layout = parseVolumeLayout(s.layout) as VolumeLayout
  const assembly = createVolumeAssembly(layout)
  const filling: Array<{ seed: number; header: FrameHeader | null } | null> = Array(layout.framesPerStep).fill(null)
  let shown: typeof filling | null = null
  let step: number | null = null
  let sinceShown = 0
  return s.offers.map(offer => {
    const readable = offer.header && !offer.header.corrupt ? { step: offer.header.step, frame: offer.header.frame } : null
    let decision: unknown = null
    if (offer.loseContext) {
      decision = { kind: 'skip', reason: 'context-lost' }
    } else {
      sinceShown++
      if (!offer.broken) {
        const d = assembly.offer(layout.header ? readable : null)
        decision = d
        if (d.kind === 'copy') {
          filling[d.frame] = offer
          if (d.completes) {
            shown = filling.slice()
            step = d.step
            sinceShown = 0
          }
        }
      }
    }
    let layers: Uint8Array | null = null
    if (shown) {
      const frames = shown.map(f => ({ data: framePlane(layout, f!.seed, f!.header), stride: layout.frame.width }))
      const tx = frameTexels(layout, frames)
      const count = volumeLayerCount(layout)
      layers = new Uint8Array(count * tx.width * tx.height)
      for (let level = 0; level < count; level++) {
        for (let row = 0; row < tx.height; row++) {
          for (let col = 0; col < tx.width; col++) {
            layers[(level * tx.height + row) * tx.width + col] = tx.fetch(level, col, row)
          }
        }
      }
    }
    return { decision, throws: Boolean(offer.broken), step, sinceShown, layers }
  })
}

const GL_LINEAR = 0x2601
const GL_CLAMP_TO_EDGE = 0x812f

/** Every way the scenario's result departs from what should happen. */
function check(s: Scenario, r: ScenarioResult, expected: Expected[]): string[] {
  if (r.constructError) return [`construct: ${r.constructError}`]
  const problems: string[] = []
  if (r.constructDiffs.length) problems.push(`construct: GL state not restored (${r.constructDiffs.join(', ')})`)
  const layout = parseVolumeLayout(s.layout) as VolumeLayout
  r.offers.forEach((o, i) => {
    const e = expected[i]
    const offer = s.offers[i]
    const at = `offer ${i + 1}`
    if (e.throws && !o.error) problems.push(`${at}: accepted a ${offer.broken} frame`)
    if (!e.throws && o.error) problems.push(`${at}: threw ${o.error}`)
    if (JSON.stringify(o.decision) !== JSON.stringify(e.decision)) {
      problems.push(`${at}: decided ${JSON.stringify(o.decision)}, expected ${JSON.stringify(e.decision)}`)
    }
    if (o.step !== e.step) problems.push(`${at}: shows step ${o.step}, expected ${e.step}`)
    if (o.sinceShown !== e.sinceShown) problems.push(`${at}: ${o.sinceShown} frames since one was shown, expected ${e.sinceShown}`)
    // A lost context answers no query, so there is nothing more to read.
    if (offer.loseContext) return
    if (o.glError) problems.push(`${at}: GL error 0x${o.glError.toString(16)}`)
    if (o.stateDiffs.length) problems.push(`${at}: GL state not restored (${o.stateDiffs.join(', ')})`)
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
    const rs = o.readShown
    if (!rs) {
      problems.push(`${at}: the readout read nothing back`)
      return
    }
    if (rs.wrong) problems.push(`${at}: the readout read ${rs.wrong} texels wrong${rs.error ? ` (${rs.error})` : ''}`)
    else if (rs.error) problems.push(`${at}: the readout ${rs.error}`)
    if (rs.glError) problems.push(`${at}: the readout left GL error 0x${rs.glError.toString(16)}`)
    if (rs.stateDiffs.length) problems.push(`${at}: the readout did not restore GL state (${rs.stateDiffs.join(', ')})`)
    if (!rs.outsideThrew) problems.push(`${at}: the readout read a texel it never read back`)
    if (rs.rereads) problems.push(`${at}: the readout read ${rs.rereads} rectangles again that it had just read`)
    const rq = o.requestShown
    if (!rq) {
      problems.push(`${at}: the readout without the wait read nothing back`)
      return
    }
    const completes = (o.decision as { completes?: boolean } | null)?.completes === true
    if (completes && !rq.pended) problems.push(`${at}: the readout without the wait served texels nobody had read`)
    if (rq.pended && rq.landedIn < 0) problems.push(`${at}: the readout's reads never landed`)
    if (rq.wrong) problems.push(`${at}: the readout without the wait read ${rq.wrong} texels wrong${rq.error ? ` (${rq.error})` : ''}`)
    else if (rq.error) problems.push(`${at}: the readout without the wait ${rq.error}`)
    if (rq.glError) problems.push(`${at}: the readout without the wait left GL error 0x${rq.glError.toString(16)}`)
    if (rq.stateDiffs.length) problems.push(`${at}: the readout without the wait did not restore GL state (${rq.stateDiffs.join(', ')})`)
    if (rq.rereads) problems.push(`${at}: the readout without the wait read ${rq.rereads} rectangles again once they had landed`)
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

function faultPlugin(fault: AtlasFault | null): Plugin {
  return {
    name: 'volume-atlas-fault',
    setup(b) {
      b.onLoad({ filter: /volumeAtlas\.ts$/ }, args => {
        const contents = applyFault(readFileSync(args.path, 'utf8'), fault, 'volumeAtlas.ts')
        return { contents, loader: 'ts' }
      })
    },
  }
}

async function bundle(fault: AtlasFault | null): Promise<string> {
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
        sc => (globalThis as unknown as { VolumeAssembly: { runScenario(x: unknown): Promise<ScenarioResult> } }).VolumeAssembly.runScenario(sc),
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
      console.log(`  ${s.name.padEnd(34)} ${problems.length ? 'FAIL' : 'pass'}`)
      for (const p of problems.slice(0, 6)) console.log(`      ${p}`)
    })

    console.log('\nFaults (each must make some scenario fail)')
    for (const fault of ATLAS_FAULTS) {
      const r = await runAll(page, await bundle(fault))
      const caught = SCENARIOS.map((s, i) => ({ s, problems: check(s, r[i], expected[i]) })).filter(x => x.problems.length)
      if (!caught.length) failures++
      console.log(
        `  ${fault.name.padEnd(46)} ${caught.length ? `caught by ${caught.length} scenario(s); e.g. "${caught[0].s.name}": ${caught[0].problems[0]}` : 'MISSED'}`,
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

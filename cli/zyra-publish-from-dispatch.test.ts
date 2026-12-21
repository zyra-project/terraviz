// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  atlasUploadState,
  deriveColorScalePath,
  deriveFrameParams,
  deriveVolumeStage,
  expectedOutputKind,
  findFramesMeta,
  materializeInlinePalettes,
  parseArgs,
  phasePublish,
  prepareVolume,
  readColorScaleFields,
  readPaddedFrameNames,
} from './zyra-publish-from-dispatch'
import type { Result, TerravizClient } from './lib/client'

// The R2 calls the publish phase makes when the runner has R2
// credentials: the HEAD gate, the prior-manifest read and the frame
// GC. Stubbed so a test can give the phase credentials and see which
// store it sweeps without a bucket; every other test runs with the
// credentials stubbed empty, so the phase never reaches them.
const r2 = vi.hoisted(() => ({
  listR2KeysPaginated: vi.fn<(cfg: unknown, prefix: string) => Promise<string[]>>(async () => []),
  getR2ObjectText: vi.fn<(cfg: unknown, key: string) => Promise<string | null>>(async () => null),
  deleteR2Object: vi.fn<(cfg: unknown, key: string) => Promise<void>>(async () => {}),
  r2ObjectExists: vi.fn<(cfg: unknown, key: string) => Promise<boolean>>(async () => false),
}))
vi.mock('./lib/r2-upload', async importOriginal => ({ ...(await importOriginal<object>()), ...r2 }))

const ULID = '01HX0000000000000000000000'

describe('parseArgs', () => {

  it('defaults report-failure to failed and honors --status=canceled', () => {
    // A cancelled or timed-out GHA job must post `canceled`, not
    // `failed`, so the run row still reaches a terminal state and the
    // workflow is not wedged by the active-run guard.
    const base = [`--phase=report-failure`, `--workflow-id=${ULID}`, `--run-id=${ULID}`]
    expect(parseArgs(base)).toMatchObject({ terminalStatus: 'failed' })
    expect(parseArgs([...base, '--status=canceled'])).toMatchObject({ terminalStatus: 'canceled' })
    expect(parseArgs([...base, '--status=nonsense'])).toMatchObject({ terminalStatus: 'failed' })
  })

  it('defaults the summary to match the status it is stored against', () => {
    // The workflow always passes --error-summary, so this is the
    // hand-run path — but a row reading `canceled` with "Workflow run
    // failed" contradicts itself wherever it surfaces.
    const base = [`--phase=report-failure`, `--workflow-id=${ULID}`, `--run-id=${ULID}`]
    expect(parseArgs(base)).toMatchObject({
      errorSummary: expect.stringContaining('failed'),
    })
    expect(parseArgs([...base, '--status=canceled'])).toMatchObject({
      errorSummary: expect.stringContaining('cancelled'),
    })
    expect(parseArgs([...base, '--status=canceled'])).toMatchObject({
      errorSummary: expect.not.stringContaining('failed'),
    })
    // An explicit summary still wins over both defaults.
    expect(
      parseArgs([...base, '--status=canceled', '--error-summary=out of disk']),
    ).toMatchObject({ errorSummary: 'out of disk' })
  })
  it('requires a valid phase and ULID ids', () => {
    expect(parseArgs([])).toHaveProperty('error')
    expect(parseArgs([`--phase=deploy`, `--workflow-id=${ULID}`, `--run-id=${ULID}`])).toHaveProperty('error')
    expect(parseArgs([`--phase=fetch`, `--workflow-id=nope`, `--run-id=${ULID}`])).toHaveProperty('error')
    expect(parseArgs([`--phase=fetch`, `--workflow-id=${ULID}`, `--run-id=${ULID}`])).toMatchObject({
      phase: 'fetch',
      workdir: '_work',
      waitSeconds: 1800,
    })
  })

  it('derives the default video path from the workdir', () => {
    const args = parseArgs([
      `--phase=publish`,
      `--workflow-id=${ULID}`,
      `--run-id=${ULID}`,
      `--workdir=/tmp/zw`,
    ])
    expect(args).toMatchObject({ video: '/tmp/zw/output/dataset.mp4' })
  })

  it('bounds the wait window', () => {
    expect(
      parseArgs([`--phase=publish`, `--workflow-id=${ULID}`, `--run-id=${ULID}`, `--wait-seconds=999999`]),
    ).toHaveProperty('error')
  })

  it('accepts the frame-cache phases', () => {
    for (const phase of ['restore-frames', 'save-frames']) {
      expect(
        parseArgs([`--phase=${phase}`, `--workflow-id=${ULID}`, `--run-id=${ULID}`]),
      ).toMatchObject({ phase, workdir: '_work' })
    }
  })

  it('accepts the acquire-softpass phase with a default staleness threshold', () => {
    expect(
      parseArgs([
        `--phase=acquire-softpass`,
        `--workflow-id=${ULID}`,
        `--run-id=${ULID}`,
        `--zyra-log=_work/zyra-run.log`,
      ]),
    ).toMatchObject({ phase: 'acquire-softpass', zyraLog: '_work/zyra-run.log', staleAfterSeconds: 172_800 })
  })

  it('bounds --stale-after-seconds', () => {
    expect(
      parseArgs([`--phase=acquire-softpass`, `--workflow-id=${ULID}`, `--run-id=${ULID}`, `--stale-after-seconds=99999999`]),
    ).toHaveProperty('error')
    expect(
      parseArgs([`--phase=acquire-softpass`, `--workflow-id=${ULID}`, `--run-id=${ULID}`, `--stale-after-seconds=3600`]),
    ).toMatchObject({ staleAfterSeconds: 3600 })
  })
})

describe('expectedOutputKind', () => {
  it('detects a video pipeline by its WORKFLOW_OUTPUT_PATH arg', () => {
    const video = JSON.stringify({
      stages: [
        {
          stage: 'visualize',
          command: 'compose-video',
          args: { frames: '/work/images/frames', output: '/work/output/dataset.mp4' },
        },
      ],
    })
    expect(expectedOutputKind(video)).toBe('video')
  })

  it('treats a frames-output pipeline (no MP4 path) as frames', () => {
    const frames = JSON.stringify({
      stages: [
        {
          stage: 'process',
          command: 'scan-frames',
          args: { 'frames-dir': '/work/images/frames', output: '/work/frames-meta.json' },
        },
      ],
    })
    expect(expectedOutputKind(frames)).toBe('frames')
  })

  it('falls back to frames on unparseable pipeline JSON', () => {
    expect(expectedOutputKind('not json')).toBe('frames')
  })
})

describe('readPaddedFrameNames', () => {
  it('extracts the basenames of pad-missing created_files', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-pad-'))
    const reportPath = join(workdir, 'pad-missing-report.json')
    // Shape mirrors a real pad-missing report (absolute paths).
    await writeFile(
      reportPath,
      JSON.stringify({
        status: 'completed',
        fill_mode: 'nearest',
        created_count: 2,
        created_files: [
          '/builds/x/_work/images/clouds/linear_rgb_cyl_20260611_1910.jpg',
          '/builds/x/_work/images/clouds/linear_rgb_cyl_20260611_1920.jpg',
        ],
        dry_run: false,
      }),
    )
    expect(await readPaddedFrameNames(reportPath)).toEqual([
      'linear_rgb_cyl_20260611_1910.jpg',
      'linear_rgb_cyl_20260611_1920.jpg',
    ])
  })

  it('returns [] for a dry run, a missing file, or no created_files', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-pad-'))
    expect(await readPaddedFrameNames(join(workdir, 'absent.json'))).toEqual([])

    const dryPath = join(workdir, 'dry.json')
    await writeFile(dryPath, JSON.stringify({ dry_run: true, created_files: ['/x/a.png'] }))
    expect(await readPaddedFrameNames(dryPath)).toEqual([])

    const emptyPath = join(workdir, 'empty.json')
    await writeFile(emptyPath, JSON.stringify({ status: 'completed', missing_count: 0 }))
    expect(await readPaddedFrameNames(emptyPath)).toEqual([])
  })
})

describe('findFramesMeta', () => {
  it('prefers the workdir-root convention, falls back to the zyra-scheduler layout', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-test-'))
    expect(await findFramesMeta(workdir)).toBeNull()

    const nested = join(workdir, 'images', 'drought', 'metadata')
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'frames-meta.json'), '{}')
    expect(await findFramesMeta(workdir)).toBe(join(nested, 'frames-meta.json'))

    await writeFile(join(workdir, 'frames-meta.json'), '{}')
    expect(await findFramesMeta(workdir)).toBe(join(workdir, 'frames-meta.json'))
  })
})

describe('deriveFrameParams', () => {
  /** A pipeline that regenerates every frame from source URLs — no
   *  acquire stage, so nothing incremental to cache. */
  const fromScratch = JSON.stringify({
    stages: [
      {
        stage: 'visualize',
        command: 'heatmap',
        args: { 'output-dir': '/work/images/frames', basemap: 'fv3-chem-basemap.jpg' },
      },
      {
        stage: 'process',
        command: 'scan-frames',
        args: { 'frames-dir': '/work/images/frames', 'period-seconds': 10800 },
      },
      {
        stage: 'visualize',
        command: 'compose-video',
        args: { frames: '/work/images/frames', glob: '*.png' },
      },
    ],
  })

  it('opts a pipeline into the cache only via `acquire --sync-dir`', () => {
    // Regression: cacheDir used to default to <workdir>/images/frames,
    // which restored another era's frames into a from-scratch
    // pipeline's output dir. compose-video globs *.png, so those
    // leftovers ended up in the published video.
    expect(deriveFrameParams(fromScratch, '/tmp/zw').cacheDir).toBeNull()
  })

  it('still resolves a frames dir to publish from without a sync-dir', () => {
    // framesDir is a different question from cacheDir: the
    // image-sequence publish path reads the frames the run produced,
    // and the runner's convention is where they land. Gating the
    // cache must not take that path's directory away.
    expect(deriveFrameParams(fromScratch, '/tmp/zw').framesDir).toBe(
      join('/tmp/zw', 'images', 'frames'),
    )
  })

  it('maps the sync-dir to its host path when the pipeline has one', () => {
    const cached = JSON.stringify({
      stages: [
        {
          stage: 'acquire',
          args: { 'sync-dir': '/work/images/frames', 'since-period': 'PT6H' },
        },
        {
          stage: 'process',
          command: 'scan-frames',
          args: { 'frames-dir': '/work/images/frames', 'period-seconds': 3600 },
        },
      ],
    })
    expect(deriveFrameParams(cached, '/tmp/zw')).toMatchObject({
      framesDir: join('/tmp/zw', 'images', 'frames'),
      cacheDir: join('/tmp/zw', 'images', 'frames'),
      // 6 h at an hourly cadence, inclusive of both endpoints.
      keepFrames: 7,
    })
  })

  it('does not opt in on a sync-dir outside the mounted workdir', () => {
    // The runner can only see paths under /work; a sync-dir elsewhere
    // is not a directory we could restore into.
    const elsewhere = JSON.stringify({
      stages: [{ stage: 'acquire', args: { 'sync-dir': '/scratch/frames' } }],
    })
    expect(deriveFrameParams(elsewhere, '/tmp/zw').cacheDir).toBeNull()
  })

  it('does not opt in on an unparseable pipeline', () => {
    expect(deriveFrameParams('not json', '/tmp/zw').cacheDir).toBeNull()
  })
})

describe('deriveColorScalePath', () => {
  const pipeline = (heatmapArgs: Record<string, unknown>): string =>
    JSON.stringify({
      stages: [
        { stage: 'acquire', command: 'http', args: { url: 'https://example.org/x.grib2' } },
        { stage: 'visualize', command: 'heatmap', args: heatmapArgs },
      ],
    })

  it('returns the sidecar path when the pipeline opts in', () => {
    const json = pipeline({
      'data-encoded': true,
      'color-scale-file': '/work/scale.json',
      vmin: 0,
      vmax: 50,
    })
    expect(deriveColorScalePath(json, '/tmp/zw')).toBe('/tmp/zw/scale.json')
  })

  it.each([[true], ['true'], ['']])('treats %j as the flag being present', flag => {
    // Flag-style args survive round-trips as a boolean or as an empty
    // string depending on how the pipeline was authored.
    const json = pipeline({ 'data-encoded': flag, 'color-scale-file': '/work/s.json' })
    expect(deriveColorScalePath(json, '/tmp/zw')).not.toBeNull()
  })

  // The backwards-compatibility guarantee at the publish boundary:
  // every pipeline published so far omits both args and must stay a
  // picture.
  it('returns null for an ordinary colourised pipeline', () => {
    expect(deriveColorScalePath(pipeline({ basemap: 'fv3-chem-basemap.jpg' }), '/tmp/zw')).toBeNull()
  })

  it('returns null when the flag is set without a sidecar', () => {
    // Half-configured would publish frames whose luma is a measurement
    // with nothing saying what it measures — raw grayscale on the
    // globe. Better to publish it as the picture it will look like.
    expect(deriveColorScalePath(pipeline({ 'data-encoded': true }), '/tmp/zw')).toBeNull()
  })

  // zyra's pipeline_runner builds the flag with
  // `"--" + k.replace("_", "-")`, so both spellings are legitimate in a
  // stored pipeline and nothing normalises the JSON on the way in. The
  // published RRFS workflow is snake_case throughout — cmap_file,
  // period_seconds, output_names — so a kebab-only scraper misses a
  // real, in-production pipeline and publishes a picture with no
  // warning, because the warning only fires once the flag is seen.
  it('reads the snake_case spelling the real workflows are written in', () => {
    const json = JSON.stringify({
      stages: [
        {
          stage: 'visualize',
          command: 'heatmap',
          args: {
            data_encoded: true,
            color_scale_file: '/work/color-scale.json',
            cmap_file: 'https://example.test/smoke.json',
            vmin: 0,
            vmax: 0.0005,
          },
        },
      ],
    })
    expect(deriveColorScalePath(json, '/tmp/zw')).toBe('/tmp/zw/color-scale.json')
  })

  it('still warns on snake_case data_encoded with no sidecar', () => {
    const json = JSON.stringify({
      stages: [{ stage: 'visualize', command: 'heatmap', args: { data_encoded: true } }],
    })
    // Recognised, so it can warn — the kebab-only version returned null
    // silently, which reads identically to "not a data-encoded pipeline".
    expect(deriveColorScalePath(json, '/tmp/zw')).toBeNull()
  })

  it('prefers the kebab spelling when a pipeline somehow carries both', () => {
    const json = JSON.stringify({
      stages: [
        {
          stage: 'visualize',
          command: 'heatmap',
          args: {
            'data-encoded': true,
            'color-scale-file': '/work/kebab.json',
            color_scale_file: '/work/snake.json',
          },
        },
      ],
    })
    expect(deriveColorScalePath(json, '/tmp/zw')).toBe('/tmp/zw/kebab.json')
  })

  it('ignores the args on a non-heatmap stage', () => {
    const json = JSON.stringify({
      stages: [
        { stage: 'visualize', command: 'contour', args: { 'data-encoded': true, 'color-scale-file': '/work/s.json' } },
      ],
    })
    expect(deriveColorScalePath(json, '/tmp/zw')).toBeNull()
  })

  it('survives an unparseable pipeline', () => {
    expect(deriveColorScalePath('not json', '/tmp/zw')).toBeNull()
  })
})

describe('readColorScaleFields', () => {
  const VALID = JSON.stringify({
    stops: [
      { t: 0, rgba: [0, 0, 0, 0] },
      { t: 1, rgba: [255, 0, 0, 255] },
    ],
    vmin: 0,
    vmax: 50,
    units: 'mg m-2',
  })

  async function withSidecar(body: string): Promise<Record<string, string>> {
    const dir = await mkdtemp(join(tmpdir(), 'tv-scale-'))
    const path = join(dir, 'scale.json')
    await writeFile(path, body, 'utf-8')
    return readColorScaleFields(path)
  }

  it('returns the row fields for a valid sidecar', async () => {
    const fields = await withSidecar(VALID)
    expect(fields.render_encoding).toBe('data-luma')
    expect(JSON.parse(fields.color_scale)).toMatchObject({ vmin: 0, vmax: 50, units: 'mg m-2' })
  })

  it('returns nothing when there is no sidecar to read', async () => {
    expect(await readColorScaleFields(null)).toEqual({})
    expect(await readColorScaleFields('/nonexistent/scale.json')).toEqual({})
  })

  it.each([
    ['unparseable JSON', '{nope'],
    ['a single stop', JSON.stringify({ stops: [{ t: 0, rgba: [0, 0, 0, 0] }], vmin: 0, vmax: 1 })],
    ['a zero-width range', JSON.stringify({ stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 1, rgba: [1, 1, 1, 1] }], vmin: 7, vmax: 7 })],
  ])('publishes as a picture rather than failing the run on %s', async (_label, body) => {
    // A bad palette must not sink a run that produced good frames.
    expect(await withSidecar(body)).toEqual({})
  })

  it('rejects a sidecar past the column cap', async () => {
    const huge = JSON.stringify({
      stops: [
        { t: 0, rgba: [0, 0, 0, 0] },
        { t: 1, rgba: [255, 255, 255, 255] },
      ],
      vmin: 0,
      vmax: 1,
      units: 'x'.repeat(20_000),
    })
    expect(await withSidecar(huge)).toEqual({})
  })
})

describe('materializeInlinePalettes', () => {
  const heatmap = (args: Record<string, unknown>) =>
    JSON.stringify({
      stages: [
        { stage: 'process', command: 'convert-format', args: { format: 'geotiff' } },
        { stage: 'visualize', command: 'heatmap', args },
        { stage: 'visualize', command: 'compose-video', args: { output: '/work/output/dataset.mp4' } },
      ],
    })

  it('writes cmap_inline to /work/cmap-<i>.json and repoints cmap_file', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-pal-'))
    const palette = '{"type":"continuous","base":"Oranges","transparent_range":12}'
    const out = await materializeInlinePalettes(
      heatmap({ data_encoded: true, cmap_inline: palette, vmax: 0.0003 }),
      workdir,
    )
    const stage = JSON.parse(out).stages[1].args
    // cmap_file now points at the container path; cmap_inline is gone.
    expect(stage.cmap_file).toBe('/work/cmap-1.json')
    expect(stage.cmap_inline).toBeUndefined()
    // the bytes on disk are the palette verbatim.
    expect(await readFile(join(workdir, 'cmap-1.json'), 'utf8')).toBe(palette)
  })

  it('accepts the kebab spelling (cmap-inline)', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-pal-'))
    const out = await materializeInlinePalettes(
      heatmap({ 'cmap-inline': '{"type":"continuous","base":"YlOrBr"}' }),
      workdir,
    )
    const stage = JSON.parse(out).stages[1].args
    expect(stage.cmap_file).toBe('/work/cmap-1.json')
    expect(stage['cmap-inline']).toBeUndefined()
  })

  it('throws on a cmap_inline that is not valid JSON — before any container run', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-pal-'))
    await expect(
      materializeInlinePalettes(heatmap({ cmap_inline: '{not json' }), workdir),
    ).rejects.toThrow(/cmap_inline is not valid JSON/)
  })

  it('writes it for a volume-atlas stage too, which reads a palette into its colour scale', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-pal-'))
    const pipeline = JSON.stringify({
      stages: [
        { stage: 'visualize', command: 'heatmap', args: { data_encoded: true } },
        { stage: 'visualize', command: 'volume-atlas', args: { var: 'MASSDEN', cmap_inline: '{"type":"continuous","base":"Greys"}' } },
      ],
    })
    const stage = JSON.parse(await materializeInlinePalettes(pipeline, workdir)).stages[1].args
    expect(stage.cmap_file).toBe('/work/cmap-1.json')
    expect(stage.cmap_inline).toBeUndefined()
  })

  it('refuses cmap_inline on a non-heatmap stage', async () => {
    // Rewriting it into cmap_file on, say, compose-video would hand zyra an
    // arg that command does not accept ("unrecognized arguments"), pointing
    // the author at the wrong stage. Silently skipping is worse: the heatmap
    // would render grayscale with no hint why.
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-pal-'))
    const pipeline = JSON.stringify({
      stages: [
        {
          stage: 'visualize',
          command: 'compose-video',
          args: { output: '/work/output/dataset.mp4', cmap_inline: '{"type":"continuous"}' },
        },
      ],
    })
    await expect(materializeInlinePalettes(pipeline, workdir)).rejects.toThrow(
      /only supported on a "heatmap" or "volume-atlas" stage.*compose-video/s,
    )
  })

  it('leaves a pipeline without cmap_inline untouched', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-pal-'))
    const input = heatmap({ data_encoded: true, cmap_file: 'https://host/p.json' })
    const out = await materializeInlinePalettes(input, workdir)
    expect(JSON.parse(out)).toEqual(JSON.parse(input))
  })
})

describe('deriveVolumeStage', () => {
  const pipeline = (...extra: Array<Record<string, unknown>>): string =>
    JSON.stringify({
      stages: [
        { stage: 'visualize', command: 'heatmap', args: { data_encoded: true, color_scale_file: '/work/scale.json' } },
        ...extra,
      ],
    })
  const atlas = (args: Record<string, unknown>) => ({ stage: 'visualize', command: 'volume-atlas', args })
  const outputs = {
    output_dir: '/work/volume/frames',
    layout_file: '/work/volume/layout.json',
    color_scale_file: '/work/volume/scale.json',
  }

  it('returns null for a pipeline with no volume, or one that does not parse', () => {
    expect(deriveVolumeStage(pipeline(), '/tmp/zw')).toBeNull()
    expect(deriveVolumeStage('{not json', '/tmp/zw')).toBeNull()
  })

  it("maps the stage's three outputs to host paths, in either spelling", () => {
    expect(deriveVolumeStage(pipeline(atlas(outputs)), '/tmp/zw')).toEqual({
      stageIndex: 1,
      outputDir: '/tmp/zw/volume/frames',
      layoutPath: '/tmp/zw/volume/layout.json',
      colorScalePath: '/tmp/zw/volume/scale.json',
    })
    const kebab = atlas({
      'output-dir': '/work/v',
      'layout-file': '/work/v.json',
      'color-scale-file': '/work/s.json',
    })
    expect(deriveVolumeStage(pipeline(kebab), '/tmp/zw')?.outputDir).toBe('/tmp/zw/v')
  })

  it('refuses two volumes, a missing output, and one outside /work', () => {
    expect(() => deriveVolumeStage(pipeline(atlas(outputs), atlas(outputs)), '/tmp/zw')).toThrow(
      /2 volume-atlas stages \(stages 1, 2\)/,
    )
    // zyra makes the colour scale optional; a volume the node publishes
    // does not.
    const { color_scale_file: _omit, ...noScale } = outputs
    expect(() => deriveVolumeStage(pipeline(atlas(noScale)), '/tmp/zw')).toThrow(/has no --color-scale-file/)
    expect(() => deriveVolumeStage(pipeline(atlas({ ...outputs, output_dir: '/tmp/elsewhere' })), '/tmp/zw')).toThrow(
      /--output-dir must be a path inside \/work/,
    )
    expect(() => deriveVolumeStage(pipeline(atlas({ ...outputs, output_dir: '/work' })), '/tmp/zw')).toThrow(
      /inside \/work/,
    )
    expect(() => deriveVolumeStage(pipeline(atlas({ ...outputs, output_dir: '/work/' })), '/tmp/zw')).toThrow(
      /inside \/work/,
    )
    expect(() =>
      deriveVolumeStage(pipeline(atlas({ ...outputs, layout_file: '/work/../etc/layout.json' })), '/tmp/zw'),
    ).toThrow(/--layout-file must be a path inside \/work/)
    expect(() => deriveVolumeStage(pipeline(atlas({ ...outputs, output_dir: '/work/.' })), '/tmp/zw')).toThrow(
      /--output-dir must be a path inside \/work/,
    )
  })
})

/** The first 33 bytes of an 8-bit grayscale 4096×2048 PNG: what the
 *  frame check reads. */
function atlasPngHead(): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(4096, 16)
  b.writeUInt32BE(2048, 20)
  b[24] = 8
  return b
}

describe('prepareVolume', () => {
  const LAYOUT = JSON.stringify({
    version: 1,
    box: { n: 53, s: 21, w: -134, e: -60 },
    frame: { width: 4096, height: 2048 },
    framesPerStep: 1,
    grid: { cols: 4, rows: 4 },
    tile: { width: 1008, height: 496, gutter: 8, pitch: { width: 1024, height: 512 } },
    projection: 'equirect',
    levels: [0, 500, 1000].map((heightM, slot) => ({ heightM, at: { frame: 0, slot } })),
    verticalDatum: 'agl',
    heightSource: 'model-geopotential',
    surfaceTile: { at: { frame: 0, slot: 3 }, vmin: -100, vmax: 4000 },
  })
  const SCALE = JSON.stringify({
    stops: [
      { t: 0, rgba: [0, 0, 0, 255] },
      { t: 1, rgba: [255, 255, 255, 255] },
    ],
    vmin: 0,
    vmax: 335,
    units: 'ug m-3',
  })
  const pipeline = (heatmap: Record<string, unknown>, atlasArgs: Record<string, unknown> = {}) =>
    JSON.stringify({
      stages: [
        { stage: 'visualize', command: 'heatmap', args: heatmap },
        {
          stage: 'visualize',
          command: 'volume-atlas',
          args: {
            output_dir: '/work/volume/frames',
            layout_file: '/work/volume/layout.json',
            color_scale_file: '/work/volume/scale.json',
            ...atlasArgs,
          },
        },
      ],
    })
  const dataEncoded = { data_encoded: true, color_scale_file: '/work/scale.json' }

  async function workdirWith(atlasFrames: number, companionFrames: number): Promise<string> {
    const workdir = await mkdtemp(join(tmpdir(), 'zyra-vol-'))
    await mkdir(join(workdir, 'volume', 'frames'), { recursive: true })
    await writeFile(join(workdir, 'volume', 'layout.json'), LAYOUT)
    await writeFile(join(workdir, 'volume', 'scale.json'), SCALE)
    for (let i = 1; i <= atlasFrames; i++) {
      await writeFile(join(workdir, 'volume', 'frames', `hrrr_f${String(i).padStart(2, '0')}.png`), atlasPngHead())
    }
    await mkdir(join(workdir, 'images', 'frames'), { recursive: true })
    for (let i = 1; i <= companionFrames; i++) {
      await writeFile(join(workdir, 'images', 'frames', `colmd_${i}.png`), 'x')
    }
    return workdir
  }

  it('is null for a pipeline with no volume', async () => {
    expect(await prepareVolume(JSON.stringify({ stages: [] }), '/tmp/zw', 'video')).toBeNull()
  })

  it("reads the volume and counts a frame companion's frames", async () => {
    const workdir = await workdirWith(2, 2)
    const volume = await prepareVolume(pipeline(dataEncoded), workdir, 'frames')
    expect(volume?.atlasFrames).toEqual(['hrrr_f01.png', 'hrrr_f02.png'])
    expect(volume?.companionFrames).toBe(2)
    expect(volume?.layoutText).toBe(LAYOUT)
    // An MP4 companion has no count the node knows.
    expect((await prepareVolume(pipeline(dataEncoded), workdir, 'video'))?.companionFrames).toBeNull()
  })

  it('refuses a volume beside a companion that is not data-encoded', async () => {
    const workdir = await workdirWith(2, 2)
    await expect(prepareVolume(pipeline({ basemap: 'earth.jpg' }), workdir, 'video')).rejects.toThrow(
      /heatmap stage is not data-encoded/,
    )
  })

  it("refuses an atlas written into the companion's frames directory", async () => {
    const workdir = await workdirWith(2, 2)
    await expect(
      prepareVolume(pipeline(dataEncoded, { output_dir: '/work/images/frames' }), workdir, 'frames'),
    ).rejects.toThrow(/directory the companion's frames are published from/)
  })

  it('carries the sidecar and frame checks', async () => {
    const workdir = await workdirWith(0, 2)
    await expect(prepareVolume(pipeline(dataEncoded), workdir, 'frames')).rejects.toThrow(/left no frames/)
  })

  it('refuses a frame companion with no frames, before the PATCH could land the layout', async () => {
    const empty = await workdirWith(2, 0)
    await expect(prepareVolume(pipeline(dataEncoded), empty, 'frames')).rejects.toThrow(/no companion frames/)
    const missing = await workdirWith(2, 0)
    await rm(join(missing, 'images', 'frames'), { recursive: true })
    await expect(prepareVolume(pipeline(dataEncoded), missing, 'frames')).rejects.toThrow(
      /companion's frame directory .* is missing/,
    )
  })
})

describe('atlasUploadState', () => {
  const answering = (result: Result<unknown>) => {
    const calls: Array<[string, string]> = []
    const client = {
      completeAssetUpload: (datasetId: string, uploadId: string) => {
        calls.push([datasetId, uploadId])
        return Promise.resolve(result)
      },
    } as unknown as TerravizClient
    return { client, calls }
  }

  it("reads a settled upload's state from the idempotent /complete answer", async () => {
    const { client, calls } = answering({ ok: true, status: 200, body: { idempotent: true, volume_atlas_state: 'applied' } })
    expect(await atlasUploadState(client, 'DS', 'UP')).toBe('applied')
    expect(calls).toEqual([['DS', 'UP']])
  })

  it('reads it from beside a 409 for a failed or superseded upload', async () => {
    const failed = answering({
      ok: false,
      status: 409,
      error: 'upload_failed',
      envelope: { error: 'upload_failed', volume_atlas_state: 'failed' },
    })
    expect(await atlasUploadState(failed.client, 'DS', 'UP')).toBe('failed')
    const superseded = answering({ ok: false, status: 409, error: 'volume_upload_superseded' })
    expect(await atlasUploadState(superseded.client, 'DS', 'UP')).toBe('superseded')
    // A superseded upload the node has since marked failed answers
    // upload_failed, with the state that says why beside it.
    const marked = answering({
      ok: false,
      status: 409,
      error: 'upload_failed',
      envelope: { error: 'upload_failed', volume_atlas_state: 'superseded' },
    })
    expect(await atlasUploadState(marked.client, 'DS', 'UP')).toBe('superseded')
  })

  it('is null when the answer names no state', async () => {
    expect(await atlasUploadState(answering({ ok: false, status: 0, error: 'network_error' }).client, 'DS', 'UP')).toBeNull()
    expect(await atlasUploadState(answering({ ok: true, status: 200, body: { transcoding: false } }).client, 'DS', 'UP')).toBeNull()
    expect(
      await atlasUploadState(answering({ ok: true, status: 200, body: { volume_atlas_state: 'bogus' } }).client, 'DS', 'UP'),
    ).toBeNull()
  })
})

describe('phasePublish with a volume', () => {
  const DS = '01HXDDDDDDDDDDDDDDDDDDDDDD'
  const UP_DATA = '01HXEEEEEEEEEEEEEEEEEEEEEE'
  const UP_ATLAS = '01HXFFFFFFFFFFFFFFFFFFFFFF'
  const LAYOUT = JSON.stringify({
    version: 1,
    box: { n: 53, s: 21, w: -134, e: -60 },
    frame: { width: 4096, height: 2048 },
    framesPerStep: 1,
    grid: { cols: 4, rows: 4 },
    tile: { width: 1008, height: 496, gutter: 8, pitch: { width: 1024, height: 512 } },
    projection: 'equirect',
    levels: [0, 500, 1000].map((heightM, slot) => ({ heightM, at: { frame: 0, slot } })),
    verticalDatum: 'agl',
    heightSource: 'model-geopotential',
    surfaceTile: { at: { frame: 0, slot: 3 }, vmin: -100, vmax: 4000 },
  })
  const scale = (vmax: number, units: string) =>
    JSON.stringify({ stops: [{ t: 0, rgba: [0, 0, 0, 255] }, { t: 1, rgba: [255, 255, 255, 255] }], vmin: 0, vmax, units })
  const PIPELINE = JSON.stringify({
    stages: [
      { stage: 'visualize', command: 'heatmap', args: { data_encoded: true, color_scale_file: '/work/scale.json', var: 'COLMD' } },
      {
        stage: 'visualize',
        command: 'volume-atlas',
        args: {
          var: 'MASSDEN',
          output_dir: '/work/volume/frames',
          layout_file: '/work/volume/layout.json',
          color_scale_file: '/work/volume/scale.json',
        },
      },
    ],
  })

  beforeEach(() => {
    // No R2 unless a test gives it: the runner's own environment must
    // not decide whether the phase HEADs, reads manifests or sweeps.
    vi.stubEnv('R2_S3_ENDPOINT', '')
    vi.stubEnv('R2_ACCESS_KEY_ID', '')
    vi.stubEnv('R2_SECRET_ACCESS_KEY', '')
    for (const fn of Object.values(r2)) fn.mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  /** What ffprobe says of a 4096×2048, 30 fps H.264 MP4. */
  const SOS_PROBE = {
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 4096, height: 2048, r_frame_rate: '30/1' }],
    format: { duration: '2.0' },
  }

  function withR2(): void {
    vi.stubEnv('R2_S3_ENDPOINT', 'https://r2.example')
    vi.stubEnv('R2_ACCESS_KEY_ID', 'id')
    vi.stubEnv('R2_SECRET_ACCESS_KEY', 'secret')
  }

  /** The prefixes the frame GC listed, one per store it swept. */
  function sweptPrefixes(): string[] {
    return r2.listR2KeysPaginated.mock.calls.map(([, prefix]) => prefix)
  }

  /**
   * Run the wait's 15 s polls at once, on a clock that moves 15 s per
   * poll, so the once-a-minute atlas check and the deadline behave as
   * they would. Fake timers cannot drive it: the phase reads files
   * between polls, which only real event-loop turns complete.
   */
  function fastPolls(): void {
    let now = Date.parse('2026-12-19T00:00:00Z')
    const realSetTimeout = globalThis.setTimeout
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== 15_000) return realSetTimeout(fn, ms)
      now += 15_000
      return realSetTimeout(fn, 0)
    }) as typeof setTimeout)
  }

  async function workdir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'zyra-pub-'))
    await mkdir(join(dir, 'volume', 'frames'), { recursive: true })
    await mkdir(join(dir, 'images', 'frames'), { recursive: true })
    await writeFile(join(dir, 'volume', 'layout.json'), LAYOUT)
    await writeFile(join(dir, 'volume', 'scale.json'), scale(335, 'ug m-3'))
    await writeFile(join(dir, 'scale.json'), scale(2, 'mg m-2'))
    for (const hour of ['01', '02']) {
      await writeFile(join(dir, 'volume', 'frames', `hrrr_f${hour}.png`), atlasPngHead())
      await writeFile(join(dir, 'images', 'frames', `colmd_f${hour}.png`), `companion ${hour}`)
    }
    await writeFile(
      join(dir, 'workflow.json'),
      JSON.stringify({
        id: ULID,
        pipeline_json: PIPELINE,
        metadata_template: JSON.stringify({ title: 'HRRR smoke' }),
        schedule: '0 */6 * * *',
        target_dataset_id: DS,
      }),
    )
    return dir
  }

  /** A node, as far as the publish phase sees one. `row` is what GET
   *  answers; `land` says, per poll, which transcodes have landed. */
  function fakeNode(opts: {
    row?: Record<string, unknown>
    /** The atlas's first /complete, when not the usual 202. */
    atlasFirstComplete?: Result<unknown>
    atlasAfterComplete?: Result<unknown>
    land?: (poll: number) => { data?: boolean; atlas?: boolean; newerAtlas?: boolean }
    /** Polls whose GET fails, counted as `land` counts them. */
    getFails?: (poll: number) => boolean
  }) {
    const calls: string[] = []
    const patches: Array<Record<string, unknown>> = []
    const statuses: Array<Record<string, unknown>> = []
    const inits: Array<Record<string, unknown>> = []
    let polls = 0
    let completedData = false
    const row = () => {
      const landed = completedData ? opts.land?.(polls) ?? {} : {}
      return {
        id: DS,
        published_at: null,
        retracted_at: null,
        playback_fps: null,
        format: 'video/mp4',
        bbox_n: null,
        bbox_s: null,
        bbox_w: null,
        bbox_e: null,
        volume_ref: null,
        ...opts.row,
        data_ref: landed.data ? `r2:videos/${DS}/${UP_DATA}/master.m3u8` : null,
        transcoding: landed.data ? 0 : 1,
        ...(landed.atlas ? { volume_ref: `r2:videos/${DS}/${UP_ATLAS}/master.m3u8` } : {}),
        ...(landed.newerAtlas ? { volume_ref: `r2:videos/${DS}/01HXHHHHHHHHHHHHHHHHHHHHHH/master.m3u8` } : {}),
      }
    }
    const client = {
      get: (id: string) => {
        calls.push(`get ${id}`)
        if (completedData) polls++
        if (completedData && opts.getFails?.(polls)) {
          return Promise.resolve({ ok: false, status: 503, error: 'unavailable' })
        }
        return Promise.resolve({ ok: true, status: 200, body: { dataset: row() } })
      },
      updateDataset: (id: string, body: Record<string, unknown>) => {
        calls.push(`patch ${id}`)
        patches.push(body)
        return Promise.resolve({ ok: true, status: 200, body: {} })
      },
      initImageSequenceUpload: (_id: string, body: Record<string, unknown>) => {
        calls.push(`init ${String(body.kind)}`)
        inits.push(body)
        const uploadId = body.kind === 'volume' ? UP_ATLAS : UP_DATA
        return Promise.resolve({
          ok: true,
          status: 201,
          body: { upload_id: uploadId, kind: body.kind, target: 'r2', frames: [], source_filenames: {}, mock: true },
        })
      },
      completeAssetUpload: (_id: string, uploadId: string) => {
        calls.push(`complete ${uploadId === UP_ATLAS ? 'atlas' : 'data'}`)
        if (uploadId === UP_DATA) {
          completedData = true
          return Promise.resolve({ ok: true, status: 202, body: { transcoding: true } })
        }
        const first = !calls.slice(0, -1).includes('complete atlas')
        if (first && opts.atlasFirstComplete) return Promise.resolve(opts.atlasFirstComplete)
        if (first || !opts.atlasAfterComplete) {
          return Promise.resolve({ ok: true, status: 202, body: { volume_atlas_state: 'encoding' } })
        }
        return Promise.resolve(opts.atlasAfterComplete)
      },
      initAssetUpload: (_id: string, body: Record<string, unknown>) => {
        calls.push(`init ${String(body.kind)} mp4`)
        inits.push(body)
        return Promise.resolve({ ok: true, status: 201, body: { upload_id: UP_DATA, mock: true } })
      },
      postWorkflowRunStatus: (_w: string, _r: string, body: Record<string, unknown>) => {
        calls.push(`status ${String(body.status)}`)
        statuses.push(body)
        return Promise.resolve({ ok: true, status: 200, body: {} })
      },
    } as unknown as TerravizClient
    return { client, calls, patches, statuses, inits }
  }

  function argsFor(dir: string, waitSeconds: number) {
    const parsed = parseArgs([
      '--phase=publish',
      `--workflow-id=${ULID}`,
      `--run-id=${ULID}`,
      `--workdir=${dir}`,
      `--wait-seconds=${waitSeconds}`,
    ])
    if ('error' in parsed) throw new Error(parsed.error)
    return parsed
  }

  it('PATCHes the volume with the metadata, then uploads the companion, then the atlas', async () => {
    const dir = await workdir()
    const node = fakeNode({})
    expect(await phasePublish(node.client, argsFor(dir, 0))).toBe(0)
    expect(node.calls).toEqual([
      `get ${DS}`,
      `patch ${DS}`,
      'init data',
      'complete data',
      'init volume',
      'complete atlas',
      'status succeeded',
    ])
    expect(node.patches[0]).toMatchObject({
      title: 'HRRR smoke',
      render_encoding: 'data-luma',
      color_scale: scale(2, 'mg m-2'),
      volume_layout: LAYOUT,
      volume_color_scale: scale(335, 'ug m-3'),
      bounding_box: { n: 53, s: 21, w: -134, e: -60 },
    })
    expect(node.inits[1]).toMatchObject({ kind: 'volume', mime: 'image/png' })
    expect((node.inits[1].frames as Array<{ filename: string }>).map(f => f.filename)).toEqual([
      'hrrr_f01.png',
      'hrrr_f02.png',
    ])
    expect(node.statuses[0]).toMatchObject({ status: 'succeeded', upload_id: UP_DATA })
  })

  it('refuses before anything moves when the node would refuse the volume', async () => {
    const dir = await workdir()
    const node = fakeNode({ row: { published_at: '2026-12-01T00:00:00Z' } })
    expect(await phasePublish(node.client, argsFor(dir, 0))).toBe(6)
    expect(node.calls).toEqual([`get ${DS}`, 'status failed'])
    expect(String(node.statuses[0].error_summary)).toMatch(/live and has no volume yet/)
  })

  it('refuses a broken volume stage before reading the row', async () => {
    const dir = await workdir()
    await writeFile(join(dir, 'volume', 'layout.json'), '{"version":2}')
    const node = fakeNode({})
    expect(await phasePublish(node.client, argsFor(dir, 0))).toBe(6)
    expect(node.calls).toEqual(['status failed'])
    expect(String(node.statuses[0].error_summary)).toMatch(/does not parse as a volume layout/)
  })

  it('waits for both transcodes to land', async () => {
    fastPolls()
    const dir = await workdir()
    // The companion lands on the second poll, the atlas on the fourth.
    const node = fakeNode({ land: poll => ({ data: poll >= 2, atlas: poll >= 4 }) })
    expect(await phasePublish(node.client, argsFor(dir, 600))).toBe(0)
    expect(node.calls.filter(c => c === `get ${DS}`)).toHaveLength(5) // the volume check + 4 polls
    expect(node.calls.at(-1)).toBe('status succeeded')
  })

  it('fails the run when the atlas transcode fails, saying the companion published', async () => {
    fastPolls()
    const dir = await workdir()
    const node = fakeNode({
      land: () => ({ data: true }),
      atlasAfterComplete: {
        ok: false,
        status: 409,
        error: 'upload_failed',
        envelope: { error: 'upload_failed', volume_atlas_state: 'failed' },
      },
    })
    expect(await phasePublish(node.client, argsFor(dir, 600))).toBe(4)
    expect(node.calls.at(-1)).toBe('status failed')
    expect(node.statuses.at(-1)).toMatchObject({ status: 'failed', upload_id: UP_DATA })
    const summary = String(node.statuses.at(-1)?.error_summary)
    expect(summary).toMatch(/^volume atlas transcode failed \(atlas upload 01HXF+\)\. The 2D companion was uploaded/)
    expect(summary).toMatch(/keeps its previous atlas, if it had one/)
  })

  it('says the previous atlas is read with the new layout when the failed run changed it', async () => {
    fastPolls()
    const dir = await workdir()
    const node = fakeNode({
      row: {
        volume_ref: `r2:videos/${DS}/01HXGGGGGGGGGGGGGGGGGGGGGG/master.m3u8`,
        volume_layout: LAYOUT.replace('"vmax":4000', '"vmax":3900'),
        volume_color_scale: scale(335, 'ug m-3'),
      },
      land: () => ({ data: true }),
      atlasAfterComplete: {
        ok: false,
        status: 409,
        error: 'upload_failed',
        envelope: { error: 'upload_failed', volume_atlas_state: 'failed' },
      },
    })
    expect(await phasePublish(node.client, argsFor(dir, 600))).toBe(4)
    expect(String(node.statuses.at(-1)?.error_summary)).toMatch(/now read with the layout or colour scale this run wrote/)
  })

  it('says what the dataset is left with when the atlas upload itself is refused', async () => {
    const dir = await workdir()
    const node = fakeNode({
      atlasFirstComplete: {
        ok: false,
        status: 409,
        error: 'http_error',
        errors: [{ field: 'frames', code: 'volume_duration', message: 'too short' }],
      },
    })
    expect(await phasePublish(node.client, argsFor(dir, 0))).toBe(4)
    expect(node.statuses.at(-1)).toMatchObject({ status: 'failed', upload_id: UP_DATA })
    expect(String(node.statuses.at(-1)?.error_summary)).toMatch(
      /^volume atlas upload failed: .*\[frames:volume_duration\]\. The 2D companion was uploaded .*keeps its previous atlas/,
    )
  })

  it('fails a companion upload after the PATCH with a summary for a volume run', async () => {
    const dir = await workdir()
    const node = fakeNode({})
    const client = Object.assign(Object.create(null) as object, node.client, {
      completeAssetUpload: () => Promise.resolve({ ok: false, status: 409, error: 'transcoding_in_progress' }),
    }) as TerravizClient
    expect(await phasePublish(client, argsFor(dir, 0))).toBe(4)
    expect(String(node.statuses.at(-1)?.error_summary)).toMatch(
      /^frame-sequence publish → .*complete failed \(409\).*keeps its previous atlas, if it had one\.$/,
    )
  })

  it('sweeps the companion store but not the atlas store when it does not wait', async () => {
    withR2()
    const dir = await workdir()
    const node = fakeNode({})
    expect(await phasePublish(node.client, argsFor(dir, 0))).toBe(0)
    expect(sweptPrefixes()).toEqual([`videos/${DS}/frames/sha256/`])
  })

  it('reports success, and sweeps no atlas frames, when a newer upload superseded this one', async () => {
    fastPolls()
    withR2()
    const dir = await workdir()
    // The node's own answer to a settled, superseded atlas: a 200.
    const node = fakeNode({
      land: () => ({ data: true }),
      atlasAfterComplete: {
        ok: true,
        status: 200,
        body: { idempotent: true, transcoding: false, volume_transcoding: false, volume_atlas_state: 'superseded' },
      },
    })
    expect(await phasePublish(node.client, argsFor(dir, 600))).toBe(0)
    expect(node.calls.at(-1)).toBe('status succeeded')
    expect(sweptPrefixes()).toEqual([`videos/${DS}/frames/sha256/`])
  })

  it('takes a superseded refusal at the first complete as superseded, not as a failure', async () => {
    fastPolls()
    const dir = await workdir()
    const node = fakeNode({
      land: () => ({ data: true }),
      atlasFirstComplete: {
        ok: false,
        status: 409,
        error: 'volume_upload_superseded',
        envelope: { error: 'volume_upload_superseded', volume_atlas_state: 'superseded' },
      },
    })
    expect(await phasePublish(node.client, argsFor(dir, 600))).toBe(0)
    // Nothing to wait for: the companion's landing ends the wait.
    expect(node.calls.filter(c => c === 'complete atlas')).toHaveLength(1)
    expect(node.calls.at(-1)).toBe('status succeeded')
  })

  it('sweeps the atlas store once the atlas is reported applied', async () => {
    fastPolls()
    withR2()
    const dir = await workdir()
    // The node answers 'applied' at the once-a-minute check (poll 4)
    // before this fake's row shows it; the sweep's own read (poll 5)
    // finds the row naming this run's atlas.
    const node = fakeNode({
      land: poll => ({ data: true, atlas: poll >= 5 }),
      atlasAfterComplete: { ok: true, status: 200, body: { idempotent: true, volume_atlas_state: 'applied' } },
    })
    expect(await phasePublish(node.client, argsFor(dir, 600))).toBe(0)
    expect(sweptPrefixes()).toEqual([`videos/${DS}/frames/sha256/`, `videos/${DS}/volume-frames/sha256/`])
  })

  it('sweeps no atlas frames when a newer atlas replaced this one while the companion encoded', async () => {
    fastPolls()
    withR2()
    const dir = await workdir()
    // This run's atlas lands on poll 1, a newer run's replaces it on
    // poll 2, and the companion lands on poll 3. The newer atlas's
    // frames are in neither half of this run's keep set.
    const node = fakeNode({
      land: poll => ({ data: poll >= 3, atlas: poll === 1, newerAtlas: poll >= 2 }),
    })
    expect(await phasePublish(node.client, argsFor(dir, 600))).toBe(0)
    expect(node.calls.at(-2)).toBe('status succeeded')
    expect(node.calls.at(-1)).toBe(`get ${DS}`) // the sweep's own read
    expect(sweptPrefixes()).toEqual([`videos/${DS}/frames/sha256/`])
  })

  it('sweeps no atlas frames when it cannot read the dataset again', async () => {
    fastPolls()
    withR2()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const dir = await workdir()
    // As the 'applied' case, but the sweep's own read (poll 5) fails.
    const node = fakeNode({
      land: () => ({ data: true }),
      atlasAfterComplete: { ok: true, status: 200, body: { idempotent: true, volume_atlas_state: 'applied' } },
      getFails: poll => poll >= 5,
    })
    expect(await phasePublish(node.client, argsFor(dir, 600))).toBe(0)
    expect(node.calls.at(-1)).toBe(`get ${DS}`)
    expect(sweptPrefixes()).toEqual([`videos/${DS}/frames/sha256/`])
    expect(errors.mock.calls.map(c => String(c[0])).join('\n')).toMatch(/atlas frame GC skipped — could not read/)
  })

  it('reports success at the deadline without sweeping an atlas still encoding', async () => {
    fastPolls()
    withR2()
    const dir = await workdir()
    const node = fakeNode({ land: () => ({ data: true }) })
    expect(await phasePublish(node.client, argsFor(dir, 120))).toBe(0)
    expect(node.calls.at(-1)).toBe('status succeeded')
    expect(sweptPrefixes()).toEqual([`videos/${DS}/frames/sha256/`])
  })

  /** A volume workdir whose companion is an MP4, with the args to
   *  publish it. */
  async function mp4Run(waitSeconds: number) {
    const dir = await workdir()
    const video = join(dir, 'out.mp4')
    await writeFile(video, 'not really an mp4')
    const mp4Pipeline = JSON.parse(PIPELINE) as { stages: Array<Record<string, unknown>> }
    mp4Pipeline.stages.push({ stage: 'visualize', command: 'compose-video', args: { output: '/work/output/dataset.mp4' } })
    const workflow = JSON.parse(await readFile(join(dir, 'workflow.json'), 'utf-8')) as Record<string, unknown>
    await writeFile(join(dir, 'workflow.json'), JSON.stringify({ ...workflow, pipeline_json: JSON.stringify(mp4Pipeline) }))
    const probe = join(dir, 'ffprobe.sh')
    await writeFile(probe, `#!/bin/sh\necho '${JSON.stringify(SOS_PROBE)}'\n`, { mode: 0o755 })
    return { ...argsFor(dir, waitSeconds), video, ffprobeBin: probe }
  }

  it('publishes a volume beside an MP4 companion, whose frame count the node does not know', async () => {
    const node = fakeNode({})
    const args = await mp4Run(0)
    expect(await phasePublish(node.client, args)).toBe(0)
    expect(node.calls).toEqual([
      `get ${DS}`,
      `patch ${DS}`,
      'init data mp4',
      'complete data',
      'init volume',
      'complete atlas',
      'status succeeded',
    ])
  })

  it('sweeps the atlas store beside an MP4 companion only while the atlas is still the dataset\'s', async () => {
    fastPolls()
    withR2()
    // Landed and kept: swept.
    const kept = fakeNode({ land: poll => ({ data: poll >= 3, atlas: poll >= 1 }) })
    expect(await phasePublish(kept.client, await mp4Run(600))).toBe(0)
    expect(sweptPrefixes()).toEqual([`videos/${DS}/volume-frames/sha256/`])
    r2.listR2KeysPaginated.mockClear()
    // Landed, then replaced by a newer run's while the companion encoded.
    const replaced = fakeNode({ land: poll => ({ data: poll >= 3, atlas: poll === 1, newerAtlas: poll >= 2 }) })
    expect(await phasePublish(replaced.client, await mp4Run(600))).toBe(0)
    expect(replaced.calls.at(-1)).toBe(`get ${DS}`) // the sweep's own read
    expect(sweptPrefixes()).toEqual([])
  })
})

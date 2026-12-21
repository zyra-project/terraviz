// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { beforeAll, describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { WORKFLOW_TEMPLATES } from '../../src/ui/publisher/workflow-templates'
import {
  validateMetadataTemplate,
  validatePipeline,
  type WorkflowValidationError,
} from '../../functions/api/v1/_lib/workflow-validators'
import { buildRunVars, renderSidecar } from './workflow-sidecar'
import { renderPipelineJson } from '../../src/types/zyra-pipeline-args'
import { toDisplayUnits } from '../../src/types/unit-scale'
import { buildColorScaleLut, lumaToValue, parseColorScale } from '../../src/types/color-scale'
import { volumeUnitsMissing, volumeUnitsProblem } from '../../src/types/volume-wire'
import {
  deriveColorScalePath,
  deriveFrameParams,
  deriveVolumeStage,
  expectedOutputKind,
  materializeInlinePalettes,
} from '../zyra-publish-from-dispatch'

/**
 * The templates are what the picker hands a user as a starting
 * point, so a typo in one is a broken save with no obvious cause.
 * Run each through the same validators `/validate` uses, then
 * through the runner's interpolation, so both halves are exercised
 * on the shipped text rather than on a paraphrase of it.
 *
 * Lives under `cli/` rather than beside the templates because the
 * dependency direction here is one-way — `functions/` and `cli/`
 * import from `src/`, never the reverse — and this test needs the
 * validator and the runner as well as the templates themselves.
 */

const CTX = { now: new Date('2026-07-24T13:07:00Z'), runId: '01HX0000000000000000000000' }

describe.each(WORKFLOW_TEMPLATES.map(t => [t.id, t] as const))('template %s', (_id, template) => {
  const pipelineJson = JSON.stringify(parseYaml(template.pipelineYaml))

  it('saves clean through /validate', () => {
    const errors: WorkflowValidationError[] = []
    validatePipeline(pipelineJson, errors)
    validateMetadataTemplate(template.metadataTemplate, errors)
    expect(errors).toEqual([])
  })

  it('interpolates without leaving braces behind', () => {
    const rendered = renderPipelineJson(pipelineJson, CTX)
    expect(rendered).not.toContain('{{')

    // No frames-meta: the state a run is in before its pipeline has
    // produced one, and permanently for templates with no
    // scan-frames stage.
    const vars = buildRunVars({ runId: CTX.runId, now: CTX.now })
    const { fields } = renderSidecar(JSON.parse(template.metadataTemplate), vars)
    for (const value of Object.values(fields)) {
      expect(JSON.stringify(value)).not.toContain('{{')
    }
  })
})

describe('the model-cycle template', () => {
  const template = WORKFLOW_TEMPLATES.find(t => t.id === 'gefs-cycle-sos')!

  it('names frames by valid time so the dates survive the chain', () => {
    // GEFS filenames are cycle-relative (f000/f006, no date), so the
    // whole point is that --output-names replaces them downstream.
    const rendered = renderPipelineJson(
      JSON.stringify(parseYaml(template.pipelineYaml)),
      CTX,
    )
    const stages = JSON.parse(rendered).stages
    expect(stages[0].args['output-names']).toEqual([
      '20260724T060000.tif',
      '20260724T120000.tif',
    ])
    // The next stage has to read the renamed files, not the sources.
    expect(stages[1].args.inputs).toEqual([
      '/work/tif/20260724T060000.tif',
      '/work/tif/20260724T120000.tif',
    ])
  })

  it('publishes real dates with no frames-meta at all', () => {
    // The reason valid_iso exists: this template has no scan-frames
    // stage, so data_start/data_end would be null and every dated
    // field would drop.
    const vars = buildRunVars({ runId: CTX.runId, now: CTX.now })
    const { fields, warnings } = renderSidecar(JSON.parse(template.metadataTemplate), vars)
    expect(warnings).toEqual([])
    expect(fields.start_time).toBe('2026-07-24T06:00:00Z')
    expect(fields.end_time).toBe('2026-07-24T12:00:00Z')
  })
})

describe('the HRRR smoke volume template', () => {
  // The runner reads a volume run's layout off the stored pipeline with
  // its own scrapers, so the template is proven against those rather
  // than against a description of them.
  type Stage = { stage: string; command: string; args: Record<string, unknown> }
  const template = WORKFLOW_TEMPLATES.find(t => t.id === 'hrrr-smoke-volume')!
  let rendered: { stages: Stage[] }
  let convert: Stage, reproject: Stage, heatmap: Stage, atlas: Stage, scan: Stage
  // In a hook, not the describe body: a throw there (a bad placeholder)
  // would fail the whole file with no tests, hiding the generic
  // "saves clean through /validate" result that names the problem.
  beforeAll(() => {
    rendered = JSON.parse(renderPipelineJson(JSON.stringify(parseYaml(template.pipelineYaml)), CTX))
    ;[convert, reproject, heatmap, atlas, scan] = rendered.stages
  })

  it('runs its stages in the order these tests read them', () => {
    expect(rendered.stages.map(s => `${s.stage} ${s.command}`)).toEqual([
      'process convert-format',
      'process reproject',
      'visualize heatmap',
      'visualize volume-atlas',
      'process scan-frames',
    ])
  })

  it('fetches f01-f18 of one cycle for both halves', () => {
    // 13:07Z less the three-hour lag is 10:07Z, so the 06Z cycle.
    const fh = (product: string) =>
      Array.from({ length: 18 }, (_, i) =>
        `https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.20260724/conus/hrrr.t06z.${product}${String(i + 1).padStart(2, '0')}.grib2`,
      )
    expect(convert.args.inputs).toEqual(fh('wrfsfcf'))
    expect(atlas.args.inputs).toEqual(fh('wrfnatf'))
  })

  it('carries each frame name through the 2D chain and names the atlas alike', () => {
    // f18 of the 06Z cycle is valid at midnight the next day.
    const names = Array.from({ length: 18 }, (_, i) => {
      const t = new Date(Date.UTC(2026, 6, 24, 7 + i))
      return t.toISOString().replace(/[-:]/g, '').slice(0, 15)
    })
    expect(names[17]).toBe('20260725T000000')
    expect(convert.args['output-names']).toEqual(names.map(n => `${n}.tif`))
    expect(reproject.args.inputs).toEqual(names.map(n => `/work/tif/${n}.tif`))
    expect(heatmap.args.inputs).toEqual(names.map(n => `/work/wrapped/${n}.tif`))
    expect(atlas.args['output-names']).toEqual(names.map(n => `${n}.png`))
  })

  it('packs the volume over the box the companion is regridded to', () => {
    // `--extent` is west east south north; `dst-bounds` is west south
    // east north. The runner sets the dataset's box from the layout, so
    // a mismatch would draw one half in the wrong place.
    const [w, e, s, n] = atlas.args.extent as number[]
    expect(reproject.args['dst-bounds']).toEqual([w, s, e, n])
    expect(reproject.args.width).toBe(4096)
    expect(reproject.args.height).toBe(2048)
  })

  it('uses the scales the maintainer chose', () => {
    expect(atlas.args).toMatchObject({ vmin: 0, vmax: 100, units: 'µg m-3', 'scale-factor': 1e9 })
    // 350 mg m-2, written in HRRR's kg m-2.
    expect(heatmap.args).toMatchObject({ vmin: 0, vmax: 0.00035, units: 'kg m-2', 'data-encoded': true })
  })

  it('keeps codes for no data on the 2D map, as on the volume', () => {
    // Cells outside HRRR's grid must reach the heatmap as missing, not as
    // a 0: reproject fills them with NaN, given as the string 'nan' for
    // Zyra's float parser. A bare YAML .nan is a number that JSON writes
    // as null, and Zyra's runner drops a null argument, so the fill would
    // go back to 0 with no error. `rendered` has been through that JSON
    // round trip. The heatmap then writes NaN as code 0 and the data from
    // its band's end.
    expect(reproject.args['dst-nodata']).toBe('nan')
    const band = heatmap.args['data-min-luma'] as number
    expect(band).toBe(8)
    // The band's end must survive the video's full-to-limited range
    // squeeze (256 codes through 219 levels, then back), or every cell
    // at vmin reads "No data": 4, 11, 18, ... do not.
    expect(Math.round((Math.round(16 + (band * 219) / 255) - 16) * 255 / 219)).toBe(band)
  })

  it('reads in units a viewer would say, and units a volume may carry', () => {
    // The client restates the companion's range, so viewers read mg m-2.
    expect(
      toDisplayUnits({ stops: [], vmin: 0, vmax: heatmap.args.vmax as number, units: heatmap.args.units as string }),
    ).toMatchObject({ vmin: 0, vmax: 350, units: 'mg m-2' })
    // A value volume's units must be an amount per volume of air.
    const scale = { units: atlas.args.units as string }
    expect(volumeUnitsMissing({ extinction: 'value' }, scale)).toBeNull()
    expect(volumeUnitsProblem({ extinction: 'value' }, scale)).toBeNull()
  })

  it("draws both halves in the node's smoke palette", () => {
    const palette = JSON.parse(readFileSync('public/assets/palettes/smoke-organic-matter.json', 'utf-8'))
    expect(JSON.parse(heatmap.args['cmap-inline'] as string)).toEqual(palette)
    expect(JSON.parse(atlas.args['cmap-inline'] as string)).toEqual(palette)
  })

  it('draws the 2D map from the same amount of smoke whatever its no-data band', () => {
    // Zyra writes a data-encoded sidecar's stops over vmin..vmax (256 at
    // t = i/255, alpha from its custom colormap) whatever the band, and the
    // client stretches them over the data codes. So the palette needs no
    // change for the band: the first column drawn stays within a code of
    // where it was with no band at all.
    const palette = JSON.parse(heatmap.args['cmap-inline'] as string)
    const alpha = (i: number) =>
      i < palette.transparent_range ? 0 : Math.min(1, (i - palette.transparent_range) / (palette.blend_range - 1))
    const stops = Array.from({ length: 256 }, (_, i) => ({
      t: i / 255,
      rgba: [255, 200, 100, Math.round(alpha(i) * palette.overall_alpha * 255)],
    }))
    const firstDrawn = (dataMinLuma?: number) => {
      const scale = parseColorScale({
        stops, vmin: heatmap.args.vmin, vmax: heatmap.args.vmax, units: heatmap.args.units,
        ...(dataMinLuma === undefined ? {} : { dataMinLuma }),
      })!
      const lut = buildColorScaleLut(scale)
      const code = Array.from({ length: 256 }, (_, c) => c).find(c => lut[c * 4 + 3] > 0)!
      return { value: lumaToValue(code, scale), step: lumaToValue(code + 1, scale) - lumaToValue(code, scale) }
    }
    const banded = firstDrawn(heatmap.args['data-min-luma'] as number)
    const unbanded = firstDrawn()
    // Both arms read the same palette, so this guards the client's stretch;
    // the range below (and the equality test above) is what pins the palette.
    expect(Math.abs(banded.value - unbanded.value)).toBeLessThanOrEqual(banded.step)
    // About 17 mg m-2, as the template's comment says.
    expect(banded.value * 1e6).toBeGreaterThan(15)
    expect(banded.value * 1e6).toBeLessThan(19)
  })

  it('dates the dataset from the frames the run made', () => {
    // valid_iso would be worked out again at publish and can name the
    // next cycle; scan-frames reads the companion's own frame names.
    expect(scan).toMatchObject({
      command: 'scan-frames',
      args: { 'frames-dir': '/work/images/frames', 'datetime-format': '%Y%m%dT%H%M%S', output: '/work/frames-meta.json' },
    })
    // The shape zyra 0.1.57's scan-frames wrote for a two-hour run.
    const framesMeta = { start_datetime: '2026-12-20T19:00:00', end_datetime: '2026-12-20T20:00:00', period_seconds: 3600 }
    // Published after the next cycle boundary: the dates still follow the frames.
    const vars = buildRunVars({ runId: CTX.runId, now: new Date('2026-12-21T03:05:00Z'), framesMeta })
    const { fields, warnings } = renderSidecar(JSON.parse(template.metadataTemplate), vars)
    expect(warnings).toEqual([])
    expect(fields.start_time).toBe('2026-12-20T19:00:00Z')
    expect(fields.end_time).toBe('2026-12-20T20:00:00Z')
    expect(fields.period).toBe('PT1H')
    expect(fields.abstract).toContain('(UTC): 2026-12-20T19:00:00Z to 2026-12-20T20:00:00Z.')
  })

  it("is a volume run the runner's scrapers accept", async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'hrrr-volume-'))
    try {
      const json = JSON.stringify(rendered)
      expect(expectedOutputKind(json)).toBe('frames')
      expect(deriveColorScalePath(json, workdir)).toBe(join(workdir, 'color-scale.json'))
      const stage = deriveVolumeStage(json, workdir)
      expect(stage).toEqual({
        stageIndex: 3,
        outputDir: join(workdir, 'atlas'),
        layoutPath: join(workdir, 'volume-layout.json'),
        colorScalePath: join(workdir, 'volume-color-scale.json'),
      })
      // The runner publishes the companion from one directory: the
      // heatmap must write there, and scan-frames date what it wrote.
      // The atlas must have a directory of its own.
      const framesDir = deriveFrameParams(json, workdir).framesDir
      expect(join(workdir, (heatmap.args['output-dir'] as string).replace(/^\/work\//, ''))).toBe(framesDir)
      expect(scan.args['frames-dir']).toBe(heatmap.args['output-dir'])
      expect(stage!.outputDir).not.toBe(framesDir)
      // Both palettes become /work files zyra reads with --cmap-file.
      const materialized = JSON.parse(await materializeInlinePalettes(json, workdir)) as typeof rendered
      expect(materialized.stages[2].args).toMatchObject({ cmap_file: '/work/cmap-2.json' })
      expect(materialized.stages[3].args).toMatchObject({ cmap_file: '/work/cmap-3.json' })
      expect(materialized.stages[3].args).not.toHaveProperty('cmap-inline')
    } finally {
      await rm(workdir, { recursive: true, force: true })
    }
  })
})

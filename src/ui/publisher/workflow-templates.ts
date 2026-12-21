// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Curated workflow templates + stage snippets for the guided
 * authoring form (Phase Z3 of `docs/ZYRA_INTEGRATION_PLAN.md`).
 *
 * Templates are hard-coded in the portal chunk (the plan doc's
 * §Open questions lean: versioned with the app, revisit when a
 * second node wants different ones). Every template satisfies the
 * server-side allowlist and declares an output the publish leg can
 * find — either an MP4 at `WORKFLOW_OUTPUT_PATH` (video templates,
 * e.g. `http-frames-sos`) or a frame set at `WORKFLOW_FRAMES_OUTPUT_DIR`
 * (the recall-enabled drought template, which publishes frames via
 * the image-sequence path instead of composing a video).
 *
 * Frame-gap handling follows the zyra-scheduler pipeline's command
 * shape: `zyra process scan-frames … --output /work/frames-meta.json`
 * builds the cadence metadata, then `zyra process pad-missing
 * --frames-meta … --output-dir … --fill-mode <blank|solid|basemap|nearest>
 * [--basemap <img>] [--json-report …]` fills the gaps, and a second
 * scan-frames refreshes the metadata so the newly-padded frames are
 * reflected in the data range. pad-missing sits between the scans and
 * compose-video so cadence gaps don't show as time-jumps in the
 * animation. The drought template fills gaps from the bundled
 * vegetation basemap (the SOS DroughtRisk product's MISSING_FRAME);
 * other datasets typically use `--fill-mode nearest`.
 *
 * The drought template is recall-enabled: it drops `compose-video`
 * and ends on the frame set at `/work/images/frames`, which the
 * runner publishes through the image-sequence asset path. The
 * transcode builds the same HLS video AND lights up the per-dataset
 * `/frames` download surface (`docs/ZYRA_INTEGRATION_PLAN.md`
 * §Real-time frame store). Templates that want a plain composed
 * video keep `compose-video` (see `http-frames-sos`).
 *
 * Padded→real freshening — what the scheduler's
 * `acquire --prefer-remote-if-meta-newer` flag does — is handled
 * runner-side, not by a template flag: the R2 frame cache keeps
 * pad-missing's synthetic frames out of the cache, so the next run's
 * `acquire --sync-dir` re-fetches the real frame once it lands. See
 * `cli/lib/r2-frames.ts` and `docs/ZYRA_INTEGRATION_PLAN.md`
 * §Real-time frame store.
 *
 * The stage snippets back the "Insert stage" palette — the
 * lightweight, textarea-native form of zyra-editor's stage palette
 * (see the plan doc's §Non-goals for why there is no node graph).
 *
 * Arg-name gotcha: `zyra run` emits a per-command list of
 * positionals as bare args and everything else as `--flags`
 * (`pipeline_runner._build_argv_for_stage`). The source URL is a
 * positional, and its key differs by backend — `acquire ftp` uses
 * `path:` (→ `zyra acquire ftp <url>`), while `acquire http` uses
 * `url:`. Using `url:` on an ftp stage produces a rejected `--url`
 * flag, so keep the ftp templates on `path:`.
 */

import type { MessageKey } from '../../i18n/messages'

export interface WorkflowTemplate {
  id: string
  /** i18n key for the picker label. */
  labelKey: MessageKey
  pipelineYaml: string
  metadataTemplate: string
}

// --- HRRR smoke volume (docs/VOLUMETRIC_PHASE4_PLAN.md §4f) -------------------
//
// One HRRR cycle every six hours, forecast hours f01-f18 (open question
// 3). The lag is three hours: on 2026-12-20 the 18Z cycle's f18 landed
// on the bucket 1 h 18 min after cycle time, so PT3H leaves well over an
// hour for a late cycle.
const HRRR_CYCLE = 'PT6H:PT3H'
const HRRR_HOURS: readonly number[] = Array.from({ length: 18 }, (_, i) => i + 1)

/** A forecast hour's GRIB2 on the NOAA HRRR bucket. `wrfsfcf` holds the
 *  column total (one record, `COLMD:entire atmosphere (considered as a
 *  single layer)`); `wrfnatf` holds the field on every native level,
 *  their geopotential height, the surface height and the 8 m smoke the
 *  volume uses below the lowest level. zyra fetches each by byte range
 *  from its `.idx`, so only those records cross the network. */
function hrrrUrl(product: 'wrfsfcf' | 'wrfnatf', hour: number): string {
  const fh = String(hour).padStart(2, '0')
  return (
    `https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{{cycle_date:${HRRR_CYCLE}}}/conus/` +
    `hrrr.t{{cycle_hour:${HRRR_CYCLE}}}z.${product}${fh}.grib2`
  )
}

/** The forecast hour's valid time, `YYYYMMDDTHHMMSS`: names that sort in
 *  time order, which both frame publishes need. */
function hrrrValid(hour: number): string {
  return `{{valid_compact:${HRRR_CYCLE}:PT${hour}H}}`
}

/** A YAML block list, one item per forecast hour, at an arg's indent. */
function hrrrList(item: (hour: number) => string): string {
  return HRRR_HOURS.map(h => `        - ${item(h)}`).join('\n')
}

/**
 * The colors both halves draw with: the node's smoke palette
 * (`public/assets/palettes/smoke-organic-matter.json`), inline so the
 * stored pipeline carries it. The same color is a different amount on
 * each (a column total in mg m-2, a concentration in µg m-3), so each
 * is read by its own legend, and the alpha works differently:
 *
 * - on the 2D map it is the opacity: columns under about 17 mg m-2
 *   are not drawn, and the blend fades them in up to about 82 mg m-2;
 * - on the volume, whose opacity follows the value, it is only a gate:
 *   data codes under about 5 µg m-3 stay clear air.
 *
 * The no-data bands differ (8 codes on the map, 1 on the volume) and the
 * palette does not move with them: zyra writes the stops over `vmin` to
 * `vmax`, and the client stretches them over the data codes
 * (`buildColorScaleLut`), so these thresholds are amounts of smoke
 * whatever the band.
 */
const HRRR_SMOKE_PALETTE =
  '{"type":"continuous","base":"YlOrBr","transparent_range":12,"blend_range":48,"overall_alpha":0.95}'

/**
 * HRRR smoke as a 3D volume over CONUS, with the column total as its 2D
 * companion: the first dataset of Phase 4 (`docs/VOLUMETRIC_PHASE4_PLAN.md`
 * §4f). Needs a zyra image with `visualize volume-atlas` (v0.1.57) and
 * `heatmap --data-min-luma` (v0.1.58).
 *
 * - **The companion** is the column total (`COLMD`), the main plan's
 *   choice of readable 2D field beside a volume: convert-format, then
 *   reproject to 4096x2048 over the volume's box, then a data-encoded
 *   heatmap. It ends on frames, not compose-video, so the transcode
 *   makes the one lossy encode (see the RRFS assets in the
 *   terraviz-data-video skill). Its scale is 0 to 350 mg m-2 (the
 *   maintainer, 2026-12-21: the fire-season p99.9 was 325), written in
 *   HRRR's kg m-2 because zyra's heatmap does not rescale units; viewers
 *   still read mg m-2, since the client restates the range in readable
 *   units (`toDisplayUnits`). No data has codes of its own:
 *   reproject fills the cells outside HRRR's grid, 27% of the box, with
 *   NaN (`dst-nodata`, quoted: a bare YAML `.nan` reaches Zyra as null,
 *   which its runner drops, and the fill goes back to 0) rather than 0,
 *   and the heatmap writes NaN as code 0 and the data from code 8
 *   (`--data-min-luma 8`, zyra v0.1.58, so `dataMinLuma` 8). Outside
 *   the grid then reads "No data", and a cell the model puts at 0 reads
 *   0. The band is 8 wide, the default `scripts/encode-geotiff-sequence.ts`
 *   picks because the codec moves codes: at 1, the transcode turned
 *   thousands of cells outside the grid a frame into readings, a few
 *   hundred of them smoke (plan §4f-2), and
 *   codes 4, 11, 18, … do not survive the video's range conversion at
 *   all, so the band must not end on one of them. A few cells still
 *   cross either way: those inside read "No data" and are drawn clear,
 *   and a handful a run beyond the edge draw in color.
 * - **The volume** is `MASSDEN` on HRRR's native levels, scaled from
 *   kg m-3 to µg m-3, 0 to 100 (the maintainer, 2026-12-20: plan §4c),
 *   with code 0 kept for no data (`dataMinLuma` 1). Its box, `--extent`
 *   west east south north, must be the companion's `dst-bounds` (west
 *   south east north). The runner sets the dataset's bounding box from
 *   the volume's layout; a metadata template cannot set one. The atlas
 *   and the companion each write to a directory of their own.
 * - **The dates come from the frames.** A closing `scan-frames` reads
 *   the companion's frame names, so `{{data_start}}` and `{{data_end}}`
 *   name the cycle the run fetched. `{{valid_iso:…}}` would be worked
 *   out again at publish, minutes later, and name the next cycle when a
 *   cycle boundary falls in between.
 *
 * The runner adds a first volume only to a draft dataset whose format is
 * a video. Both publishes are frame sequences, so `playback_fps` is set
 * on the dataset by hand, and for a volume it must divide 30 (the node
 * holds each atlas frame a whole number of output frames): 5 plays the
 * 18 hours in 3.6 s, and the RRFS smoke datasets' 4 is refused. A run
 * over two real HRRR hours on 2026-12-21 passed the runner's volume
 * checks (`prepareVolume`, `checkVolumeAgainstRow`) at 5. Unset, it
 * passes at 30 and the 18 hours flash by in 0.6 s.
 *
 * The description is a starting point: on a NOAA node it goes past the
 * Meteorologist and the Communications Clearance Officer before the
 * dataset goes live (§4f). Every run PATCHes every field of the
 * metadata template onto the dataset, so the cleared title and abstract
 * belong in the workflow's metadata template: typed into the dataset
 * form, they would be replaced by this text at the next run.
 */
const HRRR_SMOKE_VOLUME_PIPELINE = `stages:
  - stage: process
    command: convert-format
    args:
      format: geotiff
      pattern: 'COLMD:entire atmosphere'
      inputs:
${hrrrList(h => hrrrUrl('wrfsfcf', h))}
      output-dir: /work/tif
      output-names:
${hrrrList(h => `'${hrrrValid(h)}.tif'`)}
  - stage: process
    command: reproject
    args:
      inputs:
${hrrrList(h => `/work/tif/${hrrrValid(h)}.tif`)}
      output-dir: /work/wrapped
      dst-bounds: [-135, 21, -60, 53]
      width: 4096
      height: 2048
      dst-nodata: 'nan'
  - stage: visualize
    command: heatmap
    args:
      inputs:
${hrrrList(h => `/work/wrapped/${hrrrValid(h)}.tif`)}
      output-dir: /work/images/frames
      data-encoded: true
      data-min-luma: 8
      color-scale-file: /work/color-scale.json
      units: 'kg m-2'
      cmap-inline: '${HRRR_SMOKE_PALETTE}'
      vmin: 0
      vmax: 0.00035
  - stage: visualize
    command: volume-atlas
    args:
      inputs:
${hrrrList(h => hrrrUrl('wrfnatf', h))}
      var: MASSDEN
      near-surface: 'MASSDEN:8 m above ground'
      scale-factor: 1e9
      units: 'µg m-3'
      vmin: 0
      vmax: 100
      cmap-inline: '${HRRR_SMOKE_PALETTE}'
      extent: [-135, -60, 21, 53]
      output-dir: /work/atlas
      output-names:
${hrrrList(h => `'${hrrrValid(h)}.png'`)}
      layout-file: /work/volume-layout.json
      color-scale-file: /work/volume-color-scale.json
  - stage: process
    command: scan-frames
    args:
      frames-dir: /work/images/frames
      datetime-format: '%Y%m%dT%H%M%S'
      period-seconds: 3600
      output: /work/frames-meta.json
`

// i18n-exempt: the template bodies below are machine pipeline
// config (YAML/JSON handed to Zyra and the publish API), not
// user-visible UI copy.
export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'ftp-frames-sos',
    labelKey: 'publisher.workflows.template.ftpFrames',
    pipelineYaml: `stages:
  - stage: acquire
    command: ftp
    args:
      path: ftp://ftp.nnvl.noaa.gov/SOS/DroughtRisk_Weekly
      sync-dir: /work/images/frames
      since-period: P1Y
      pattern: '^DroughtRisk_Weekly_[0-9]{8}\\.png$'
      date-format: '%Y%m%d'
  - stage: process
    command: scan-frames
    args:
      frames-dir: /work/images/frames
      pattern: '^DroughtRisk_Weekly_[0-9]{8}\\.png$'
      datetime-format: '%Y%m%d'
      period-seconds: 604800
      output: /work/frames-meta.json
  - stage: process
    command: pad-missing
    args:
      frames-meta: /work/frames-meta.json
      output-dir: /work/images/frames
      fill-mode: basemap
      basemap: pkg:zyra.assets/images/earth_vegetation.jpg
      json-report: /work/pad-missing-report.json
  - stage: process
    command: scan-frames
    args:
      frames-dir: /work/images/frames
      pattern: '^DroughtRisk_Weekly_[0-9]{8}\\.png$'
      datetime-format: '%Y%m%d'
      period-seconds: 604800
      output: /work/frames-meta.json
`,
    metadataTemplate: `{
  "title": "My real-time dataset",
  "abstract": "Updated automatically. Current data range: {{data_start}} to {{data_end}}.",
  "keywords": ["real-time"],
  "start_time": "{{data_start}}",
  "end_time": "{{data_end}}",
  "period": "{{data_period}}",
  "organization": "NOAA",
  "attribution_text": "NOAA"
}`,
  },
  {
    id: 'http-frames-sos',
    labelKey: 'publisher.workflows.template.httpFrames',
    pipelineYaml: `stages:
  - stage: acquire
    command: http
    args:
      url: https://example.org/frames/
      sync-dir: /work/images/frames
      pattern: '^frame_[0-9]{8}\\.png$'
      date-format: '%Y%m%d'
  - stage: process
    command: scan-frames
    args:
      frames-dir: /work/images/frames
      pattern: '^frame_[0-9]{8}\\.png$'
      datetime-format: '%Y%m%d'
      period-seconds: 86400
      output: /work/frames-meta.json
  - stage: process
    command: pad-missing
    args:
      frames-meta: /work/frames-meta.json
      output-dir: /work/images/frames
      fill-mode: nearest
  - stage: visualize
    command: compose-video
    args:
      frames: /work/images/frames
      output: /work/output/dataset.mp4
`,
    metadataTemplate: `{
  "title": "My real-time dataset",
  "abstract": "Updated automatically. Current data range: {{data_start}} to {{data_end}}.",
  "keywords": ["real-time"],
  "start_time": "{{data_start}}",
  "end_time": "{{data_end}}",
  "period": "{{data_period}}"
}`,
  },
  {
    // The two templates above read frames whose filenames already
    // carry a date, so `scan-frames` can recover the range and the
    // `data_*` variables resolve. Model output is the other case:
    // GEFS names files by cycle hour and forecast hour with no date
    // at all, so the range has to come from the cycle arithmetic
    // instead — `{{valid_iso:INTERVAL:LAG[:OFFSET]}}`, where OFFSET
    // is the forecast hour of the frame.
    id: 'gefs-cycle-sos',
    labelKey: 'publisher.workflows.template.gefsCycle',
    pipelineYaml: `stages:
  - stage: process
    command: convert-format
    args:
      format: geotiff
      inputs:
        - https://noaa-gefs-pds.s3.amazonaws.com/gefs.{{cycle_date:PT6H:PT7H}}/{{cycle_hour:PT6H:PT7H}}/chem/pgrb2ap25/gefs.chem.t{{cycle_hour:PT6H:PT7H}}z.a2d_0p25.f000.grib2
        - https://noaa-gefs-pds.s3.amazonaws.com/gefs.{{cycle_date:PT6H:PT7H}}/{{cycle_hour:PT6H:PT7H}}/chem/pgrb2ap25/gefs.chem.t{{cycle_hour:PT6H:PT7H}}z.a2d_0p25.f006.grib2
      output-dir: /work/tif
      output-names:
        - '{{valid_compact:PT6H:PT7H}}.tif'
        - '{{valid_compact:PT6H:PT7H:PT6H}}.tif'
  - stage: process
    command: reproject
    args:
      inputs:
        - /work/tif/{{valid_compact:PT6H:PT7H}}.tif
        - /work/tif/{{valid_compact:PT6H:PT7H:PT6H}}.tif
      output-dir: /work/wrapped
  - stage: visualize
    command: heatmap
    args:
      inputs:
        - /work/wrapped/{{valid_compact:PT6H:PT7H}}.tif
        - /work/wrapped/{{valid_compact:PT6H:PT7H:PT6H}}.tif
      output-dir: /work/images/frames
  - stage: visualize
    command: compose-video
    args:
      frames: /work/images/frames
      output: /work/output/dataset.mp4
`,
    metadataTemplate: `{
  "title": "GEFS aerosol optical depth",
  "abstract": "Most recent GEFS chemistry cycle, valid {{valid_iso:PT6H:PT7H}} to {{valid_iso:PT6H:PT7H:PT6H}}.",
  "keywords": ["real-time", "forecast"],
  "start_time": "{{valid_iso:PT6H:PT7H}}",
  "end_time": "{{valid_iso:PT6H:PT7H:PT6H}}",
  "period": "PT6H",
  "organization": "NOAA",
  "attribution_text": "NOAA"
}`,
  },
  {
    id: 'hrrr-smoke-volume',
    labelKey: 'publisher.workflows.template.hrrrSmokeVolume',
    pipelineYaml: HRRR_SMOKE_VOLUME_PIPELINE,
    // Starting text only (see HRRR_SMOKE_VOLUME_PIPELINE's notes): the
    // Meteorologist and the Communications Clearance Officer see the
    // description before the dataset goes live, Clearance the AirNow
    // pointer and the credit line among it, and the cleared text
    // replaces this in the workflow's metadata template, which every
    // run writes onto the dataset.
    metadataTemplate: `{
  "title": "Smoke Forecast in 3D — Hourly, United States (HRRR)",
  "abstract": "Where smoke from fires is forecast to drift, hour by hour for 18 hours, and how high in the air it sits.\\n\\nThis is a computer forecast, not a measurement. The 3D view shows how much smoke is in each part of the air, from near the ground to about 12 km up, with heights stretched so the layers can be seen. Smoke high up can turn the sky hazy while the air at the ground stays clean, and a flat map can look clear where smoke sits in a thin layer near the ground; the 3D view shows where in the air it is. Where 3D can't be shown, you see a flat map of all the smoke overhead added together. The map and the 3D view share colors on different scales, so read each by its legend.\\n\\nThe forecast comes from NOAA's High-Resolution Rapid Refresh (HRRR) model. It covers the contiguous United States and nearby parts of Canada and Mexico, and is rebuilt from a new model run every six hours. For current air quality and health guidance, see AirNow.gov.\\n\\nForecast times (UTC): {{data_start}} to {{data_end}}.",
  "keywords": ["smoke", "wildfire", "air quality", "forecast", "real-time", "3D", "HRRR"],
  "start_time": "{{data_start}}",
  "end_time": "{{data_end}}",
  "period": "{{data_period}}",
  "organization": "NOAA National Weather Service",
  "attribution_text": "NOAA/NWS/NCEP High-Resolution Rapid Refresh (HRRR), distributed via NOAA Open Data Dissemination on AWS.",
  "website_link": "https://registry.opendata.aws/noaa-hrrr-pds/",
  "license_statement": "Output of the NOAA High-Resolution Rapid Refresh (HRRR), produced by NOAA/NWS/NCEP. As a work of the United States Government it is not subject to domestic copyright protection under 17 U.S.C. § 105 and may be freely used and redistributed. Provided without warranty; not for use as the sole basis of operational or safety-of-life decisions."
}`,
  },
]

/**
 * One indentation-ready YAML snippet per allowlisted stage/command,
 * for the "Insert stage" palette. Args are the working defaults
 * from the spike-validated pipelines; placeholders are obvious
 * enough to edit in place.
 */
// i18n-exempt: machine pipeline config, not UI copy.
export const STAGE_SNIPPETS: ReadonlyArray<{ id: string; snippet: string }> = [
  {
    id: 'acquire ftp',
    snippet: `  - stage: acquire
    command: ftp
    args:
      path: ftp://host/path
      sync-dir: /work/images/frames
      since-period: P1Y
      pattern: '^frame_[0-9]{8}\\.png$'
      date-format: '%Y%m%d'
`,
  },
  {
    id: 'acquire http',
    snippet: `  - stage: acquire
    command: http
    args:
      url: https://example.org/data
      output: /work/source.bin
`,
  },
  {
    id: 'process convert-format',
    snippet: `  - stage: process
    command: convert-format
    args:
      input: /work/source.bin
      format: netcdf
`,
  },
  {
    id: 'process scan-frames',
    snippet: `  - stage: process
    command: scan-frames
    args:
      frames-dir: /work/images/frames
      pattern: '^frame_[0-9]{8}\\.png$'
      datetime-format: '%Y%m%d'
      period-seconds: 86400
      output: /work/frames-meta.json
`,
  },
  {
    id: 'process pad-missing',
    snippet: `  - stage: process
    command: pad-missing
    args:
      frames-meta: /work/frames-meta.json
      output-dir: /work/images/frames
      fill-mode: nearest
`,
  },
  {
    id: 'visualize compose-video',
    snippet: `  - stage: visualize
    command: compose-video
    args:
      frames: /work/images/frames
      output: /work/output/dataset.mp4
`,
  },
]

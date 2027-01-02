// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Publisher / admin portal API fixtures.
 *
 * Minimal, typed responses for the `/api/v1/publish/**` endpoints the
 * portal boots and renders from. Typed against the SPA's own wire types
 * (`src/ui/publisher/types.ts`, `workflows-api.ts`) so a server-side
 * shape change that drifts from these is caught at `type-check`.
 *
 * Consumed by scenes via `Scene.fixtures` and installed by the
 * capturer/report before the scene navigates. See
 * `docs/VISUAL_REPORT_PLAN.md` (Phase V7).
 */

import type { FixtureRule } from '../core/fixtures'
// Type-only imports — erased at runtime, so this pulls no SPA runtime
// code (i18n, logger) into the node capture scripts.
import type {
  PublisherWorkflow,
  PublisherWorkflowRun,
} from '../../../src/ui/publisher/workflows-api'
import type { OrbitPlace } from '../../../src/types/orbit-places'
import type { TourListItem } from '../../../src/ui/tourAuthoring/api'
import type {
  DataNoticeEntry,
  DataNoticesResponse,
  DatasetDetailResponse,
  ListDatasetsResponse,
  ListPublishersResponse,
  NodeSettingsResponse,
  PublisherDataset,
  PublisherDatasetDetail,
  PublisherSummary,
} from '../../../src/ui/publisher/types'

/** The `/api/v1/publish/me` identity shape (mirrors the page-local
 *  PublisherMeResponse; superset also satisfies the boot's
 *  `{ role, is_admin }`). */
interface MeResponse {
  id: string
  email: string
  display_name: string
  affiliation: string | null
  role: string
  is_admin: boolean
  status: string
  created_at: string
}

const me = (admin: boolean): MeResponse => ({
  id: 'PUB_DEMO',
  email: 'demo@example.org',
  display_name: 'Demo Publisher',
  affiliation: 'Example Organization',
  role: admin ? 'admin' : 'publisher',
  is_admin: admin,
  status: 'active',
  created_at: '2026-01-02T09:00:00.000Z',
})

const dataset = (over: Partial<PublisherDataset> = {}): PublisherDataset => ({
  id: '01HEXAMPLEDATASET00000001',
  slug: 'global-sea-surface-temperature',
  title: 'Global Sea Surface Temperature',
  abstract: 'Daily blended SST anomalies from satellite and in-situ sources.',
  organization: 'NOAA',
  format: 'video/mp4',
  visibility: 'public',
  created_at: '2026-02-01T12:00:00.000Z',
  updated_at: '2026-03-15T08:30:00.000Z',
  published_at: '2026-03-16T10:00:00.000Z',
  retracted_at: null,
  publisher_id: 'PUB_DEMO',
  legacy_id: null,
  // Decided: the node's research notice (`dataNoticeLibrary` below).
  data_notice_id: DATA_NOTICE_ID,
  data_notice_decided_at: '2026-03-16T09:55:00.000Z',
  data_notice_decided_by: 'PUB_DEMO',
  ...over,
})

/** The notice the fixture datasets refer to. */
export const DATA_NOTICE_ID = 'NOTICE-GSL'

/** Nobody has decided: the two rows the *Not decided* filter lists. */
const undecided = { data_notice_id: null, data_notice_decided_at: null, data_notice_decided_by: null }

const datasets: ListDatasetsResponse = {
  datasets: [
    dataset(),
    dataset({
      id: '01HEXAMPLEDATASET00000002',
      slug: 'arctic-sea-ice-extent',
      title: 'Arctic Sea Ice Extent',
      abstract: 'Monthly sea-ice concentration and extent.',
      published_at: null, // draft
      updated_at: '2026-04-02T14:10:00.000Z',
      ...undecided,
    }),
    dataset({
      id: '01HEXAMPLEDATASET00000003',
      slug: 'global-precipitation',
      title: 'Global Precipitation (IMERG)',
      organization: 'NASA',
      abstract: 'Half-hourly precipitation estimates.',
      updated_at: '2026-04-20T06:45:00.000Z',
    }),
    // Long title → exercises truncation / wrapping in the row layout.
    dataset({
      id: '01HEXAMPLEDATASET00000004',
      slug: 'global-vegetation-index-ndvi-monthly-composite',
      title:
        'Global Vegetation Index (NDVI) — Monthly Composite from MODIS Terra & Aqua',
      organization: 'USGS',
      abstract: 'Normalized difference vegetation index, monthly mean.',
      format: 'image/png',
      updated_at: '2026-05-01T11:20:00.000Z',
      // Decided: No notice.
      data_notice_id: null,
    }),
    // Retracted → exercises the retracted state/badge.
    dataset({
      id: '01HEXAMPLEDATASET00000005',
      slug: 'experimental-aerosol-depth',
      title: 'Experimental Aerosol Optical Depth',
      organization: 'NASA',
      abstract: 'Withdrawn pending reprocessing.',
      published_at: '2026-02-20T10:00:00.000Z',
      retracted_at: '2026-04-25T16:00:00.000Z',
      updated_at: '2026-04-25T16:00:00.000Z',
      ...undecided,
    }),
  ],
  next_cursor: null,
}

const datasetsEmpty: ListDatasetsResponse = { datasets: [], next_cursor: null }

/**
 * The node's data-notice library: the plan's seed entry (GSL's wording,
 * `docs/DATA_DISCLAIMER_PLAN.md` *Seed data*), the default, assigned to
 * the two rows above that name it, with the two undecided rows counted.
 * Every portal notice surface reads this, so every capture shows them
 * populated: the list's column, the form's field, the Node profile card.
 */
const dataNoticeEntry: DataNoticeEntry = {
  id: DATA_NOTICE_ID,
  label: 'RESEARCH PURPOSES ONLY',
  text:
    'PLEASE NOTE: This dataset is for RESEARCH PURPOSES ONLY. It should not be used to make decisions ' +
    'related to the safety of life and property. There is NO GUARANTEE that the data will be updated or ' +
    'that this product will continue to be available.',
  lang: 'en',
  icon: 'research',
  isDefault: true,
  usage: 2,
  createdBy: 'PUB_DEMO',
  createdAt: '2026-03-01T09:00:00.000Z',
  updatedBy: 'PUB_DEMO',
  updatedAt: '2026-03-01T09:00:00.000Z',
}

const dataNoticeLibrary: DataNoticesResponse = { notices: [dataNoticeEntry], undecidedDatasets: 2 }

const datasetDetail: DatasetDetailResponse = {
  dataset: {
    ...dataset(),
    data_ref: 'r2://datasets/01HEXAMPLEDATASET00000001/master.m3u8',
    thumbnail_ref: null,
    legend_ref: null,
    caption_ref: null,
    website_link: 'https://www.ncei.noaa.gov/',
    start_time: '2026-01-01T00:00:00.000Z',
    end_time: '2026-03-31T00:00:00.000Z',
    period: 'P1D',
    run_tour_on_load: null,
    license_spdx: 'CC-BY-4.0',
    license_url: 'https://creativecommons.org/licenses/by/4.0/',
    license_statement: null,
    attribution_text: 'NOAA Coral Reef Watch',
    rights_holder: 'NOAA',
    doi: null,
    citation_text: null,
  } satisfies PublisherDatasetDetail,
  keywords: ['ocean', 'temperature', 'climate'],
  tags: ['featured'],
}

/** A dataset carrying a 3D volume, for the form's 3D volume step: the
 *  first dataset's plan (4096×2048, 15 levels and the ground in a 4×4
 *  grid) over CONUS, as `src/types/volume-wire.test-fixtures.ts` writes
 *  it, written out here so this module stays free of runtime imports. */
export const VOLUME_DATASET_ID = '01HEXAMPLEV0LUME000000001'
const VOLUME_HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]
const volumeBox = { n: 53, s: 21, w: -134, e: -60 }
const volumeLayout = {
  version: 1,
  box: volumeBox,
  frame: { width: 4096, height: 2048 },
  framesPerStep: 1,
  grid: { cols: 4, rows: 4 },
  tile: { width: 1008, height: 496, gutter: 8, pitch: { width: 1024, height: 512 } },
  projection: 'equirect',
  levels: VOLUME_HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
  verticalDatum: 'agl',
  heightSource: 'model-geopotential',
  nearSurface: 'field',
  surfaceTile: { at: { frame: 0, slot: VOLUME_HEIGHTS.length }, vmin: -100, vmax: 4400 },
  defaultExaggeration: 20,
  extinction: 'value',
}
const smokeScale = (vmax: number, units: string) => ({
  stops: [
    { t: 0, rgba: [0, 0, 0, 0] },
    { t: 0.4, rgba: [70, 110, 220, 120] },
    { t: 1, rgba: [255, 230, 120, 255] },
  ],
  vmin: 0,
  vmax,
  units,
  transparentRange: 12 / 256,
})
const volumeDatasetDetail: DatasetDetailResponse = {
  dataset: {
    ...datasetDetail.dataset,
    id: VOLUME_DATASET_ID,
    slug: 'hrrr-smoke-3d',
    title: 'Wildfire smoke, near the surface and aloft (HRRR)',
    abstract: 'Hourly smoke concentration from NOAA HRRR, from the ground to 12 km.',
    data_ref: `r2:videos/${VOLUME_DATASET_ID}/01HEXAMPLEC0MPANI0N000001/master.m3u8`,
    render_encoding: 'data-luma',
    color_scale: JSON.stringify(smokeScale(5e-4, 'kg m-2')),
    bbox_n: volumeBox.n,
    bbox_s: volumeBox.s,
    bbox_w: volumeBox.w,
    bbox_e: volumeBox.e,
    playback_fps: 1,
    volume_ref: `r2:videos/${VOLUME_DATASET_ID}/01HEXAMPLEATLAS0000000001/master.m3u8`,
    volume_codec: 'avc1.4d4033',
    volume_layout: JSON.stringify(volumeLayout, null, 2),
    volume_color_scale: JSON.stringify(smokeScale(2e-7, 'kg m-3'), null, 2),
  },
  volume_url: `https://assets.example.org/videos/${VOLUME_DATASET_ID}/01HEXAMPLEATLAS0000000001/master.m3u8`,
  volume_errors: [],
  volume_warnings: [],
  keywords: ['smoke', 'air quality'],
  tags: [],
}

/** {@link publisherFixtures} with the volume dataset's detail ahead of
 *  the generic one. */
export function publisherVolumeFixtures(): FixtureRule[] {
  return [
    { url: new RegExp(`/publish/datasets/${VOLUME_DATASET_ID}(\\?|$)`), json: volumeDatasetDetail },
    ...publisherFixtures(),
  ]
}

const workflow = (over: Partial<PublisherWorkflow> = {}): PublisherWorkflow => ({
  id: '01HEXAMPLEWORKFLOW0000001',
  publisher_id: 'PUB_DEMO',
  name: 'Daily SST refresh',
  description: 'Fetch, transcode and republish the SST mosaic each day.',
  pipeline_json: '{"stages":[]}',
  metadata_template: '{}',
  schedule: '0 6 * * *',
  enabled: true,
  target_dataset_id: '01HEXAMPLEDATASET00000001',
  update_mode: 'replace',
  last_run_at: '2026-04-20T06:05:00.000Z',
  next_run_at: '2026-04-21T06:00:00.000Z',
  created_at: '2026-02-01T12:00:00.000Z',
  updated_at: '2026-04-20T06:05:00.000Z',
  ...over,
})

const workflows: { workflows: PublisherWorkflow[] } = {
  workflows: [
    workflow(),
    workflow({
      id: '01HEXAMPLEWORKFLOW0000002',
      name: 'Weekly ice-extent rollup',
      schedule: '0 7 * * 1',
      enabled: false,
      next_run_at: null,
    }),
    workflow({
      id: '01HEXAMPLEWORKFLOW0000003',
      name: 'Precipitation hourly ingest',
      description: 'Append the latest IMERG half-hourly frames.',
      schedule: '*/30 * * * *',
      update_mode: 'append',
      target_dataset_id: '01HEXAMPLEDATASET00000003',
      last_run_at: '2026-04-20T05:30:00.000Z',
      next_run_at: '2026-04-20T06:00:00.000Z',
    }),
  ],
}

const workflowsEmpty: { workflows: PublisherWorkflow[] } = { workflows: [] }

/**
 * The per-workflow last-run probe.
 *
 * The workflows list page fires one of these per row to badge its last
 * run. Without a rule of its own the request falls through to the
 * `/publish/workflows` list rule — the URL contains it as a substring —
 * and the page is handed `{ workflows: [...] }`, where `data.runs` is
 * `undefined`. That threw `res.data.runs is not iterable` on every
 * capture. Same ordering trap as the dataset detail/list pair below.
 */
const workflowRuns: { runs: PublisherWorkflowRun[] } = {
  runs: [
    {
      id: '01HEXAMPLERUN00000000001',
      workflow_id: '01HEXAMPLEWORKFLOW0000001',
      status: 'succeeded',
      trigger: 'schedule',
      created_at: '2026-04-20T06:00:00.000Z',
      started_at: '2026-04-20T06:00:05.000Z',
      finished_at: '2026-04-20T06:05:00.000Z',
      gha_run_id: '9900112233',
      upload_id: null,
      error_summary: null,
    },
    {
      id: '01HEXAMPLERUN00000000002',
      workflow_id: '01HEXAMPLEWORKFLOW0000001',
      status: 'failed',
      trigger: 'manual',
      created_at: '2026-04-19T06:00:00.000Z',
      started_at: '2026-04-19T06:00:04.000Z',
      finished_at: '2026-04-19T06:02:11.000Z',
      gha_run_id: '9900112200',
      upload_id: null,
      error_summary: 'Upstream fetch returned 503',
    },
  ],
}

/** `/publish/tours` — the tour-creator landing list. */
const tours: { tours: TourListItem[]; next_cursor: string | null } = {
  next_cursor: null,
  tours: [
    {
      id: '01HEXAMPLETOUR0000000001',
      slug: 'hurricane-season-2026',
      title: 'Hurricane season 2026',
      tour_json_ref: 'tours/01HEXAMPLETOUR0000000001.json',
      updated_at: '2026-04-18T15:20:00.000Z',
      description: 'A guided pass through the season\u2019s named storms.',
      thumbnail_ref: null,
      visibility: 'published',
      published_at: '2026-04-18T16:00:00.000Z',
      retracted_at: null,
      publisher_id: 'PUB_DEMO',
    },
    {
      id: '01HEXAMPLETOUR0000000002',
      slug: 'sea-ice-decline',
      title: 'Sea-ice decline, 1979 to today',
      tour_json_ref: 'tours/01HEXAMPLETOUR0000000002.json',
      updated_at: '2026-04-11T09:05:00.000Z',
      description: null,
      thumbnail_ref: null,
      visibility: 'draft',
      published_at: null,
      retracted_at: null,
      publisher_id: 'PUB_DEMO',
    },
  ],
}

/** The **public** hero read (`/api/v1/featured-hero`), which the page
 *  loads to show the current pin. Distinct from the authed write
 *  endpoint at `/api/v1/publish/featured-hero`, which a capture never
 *  hits — and not a substring of it either, so ordering is free. */
const featuredHero = {
  hero: {
    datasetId: '01HEXAMPLEDATASET00000001',
    window: { start: '2026-04-20T00:00:00.000Z', end: '2026-04-27T00:00:00.000Z' },
    headline: 'Sea-surface temperature, this week',
  },
}

const publisher = (over: Partial<PublisherSummary> = {}): PublisherSummary => ({
  id: 'PUB_DEMO',
  email: 'demo@example.org',
  display_name: 'Demo Publisher',
  affiliation: 'Example Organization',
  role: 'publisher',
  is_admin: 0,
  status: 'active',
  created_at: '2026-01-02T09:00:00.000Z',
  ...over,
})

const publishers: ListPublishersResponse = {
  publishers: [
    publisher({ id: 'PUB_ADMIN', display_name: 'Site Admin', role: 'admin', is_admin: 1 }),
    publisher(),
    publisher({
      id: 'PUB_PENDING',
      email: 'newbie@example.org',
      display_name: 'Pending Applicant',
      status: 'pending',
    }),
    publisher({
      id: 'PUB_SUSPENDED',
      email: 'paused@example.org',
      display_name: 'Suspended Publisher',
      status: 'suspended',
    }),
  ],
  next_cursor: null,
}

const publishersEmpty: ListPublishersResponse = { publishers: [], next_cursor: null }

/** The `/api/v1/publish/events` review-queue shape (mirrors the
 *  page-local ReviewEvent in `pages/events.ts`). */
const events = {
  events: [
    {
      id: '01HEXAMPLEEVENT000000001',
      title: 'Hurricane Lena makes landfall on the Gulf Coast',
      summary: 'A category 4 hurricane reached the coast overnight, with sustained winds near 140 mph.',
      source: { name: 'NOAA / National Hurricane Center', url: 'https://www.nhc.noaa.gov/', publishedAt: '2026-06-25T02:00:00.000Z' },
      occurredStart: '2026-06-25T00:00:00.000Z',
      occurredEnd: '2026-06-26T00:00:00.000Z',
      status: 'proposed',
      geometry: { point: { lat: 29.3, lon: -90.0 } },
      categories: { 'Severe Storms': ['Hurricane'] },
      links: [
        // A graded spread so the Match Badge shows all four tones
        // (green ≥85, amber 60–84, red <60, neutral "—" for null geo).
        { datasetId: '01HEXAMPLEDATASET00000001', datasetTitle: 'Global Sea Surface Temperature', score: 0.98, signals: { lexical: 1, temporal: 1, geo: 0.83 }, status: 'proposed' },
        { datasetId: '01HEXAMPLEDATASET00000003', datasetTitle: 'Global Precipitation (IMERG)', score: 0.71, signals: { lexical: 0.9, temporal: 1, geo: 0.4 }, status: 'proposed' },
        { datasetId: '01HEXAMPLEDATASET00000005', datasetTitle: 'Climate Model — Air Temperature: SSP2', score: 0.61, signals: { lexical: 0.64, temporal: 1, geo: null }, status: 'proposed' },
      ],
    },
    {
      id: '01HEXAMPLEEVENT000000002',
      title: 'Record wildfire smoke blankets the Pacific Northwest',
      summary: 'Dense smoke pushed air-quality indices into hazardous ranges across the region.',
      source: { name: 'USGS', url: 'https://www.usgs.gov/', publishedAt: '2026-06-24T18:00:00.000Z' },
      occurredStart: '2026-06-24T12:00:00.000Z',
      // Slice C: this plain-news item arrived without date/location; the
      // ingest AI filled both — the detail pane badges them.
      geometry: { boundingBox: { n: 52, s: 40, w: -130, e: -110 }, regionName: 'Pacific Northwest' },
      inferredFields: ['occurredStart', 'geometry'],
      status: 'proposed',
      links: [
        { datasetId: '01HEXAMPLEDATASET00000004', datasetTitle: 'Global Vegetation Index (NDVI)', score: 0.64, signals: { geo: null, temporal: 0.64 }, status: 'proposed' },
      ],
    },
  ],
}

const eventsEmpty = { events: [] }

/** The `/api/v1/publish/blog` authoring list — one draft + one
 *  published post so both status badges render. */
const blogAuthoring = {
  posts: [
    {
      id: '01HXBLOGDRAFT0000000000000',
      slug: 'gulf-warming-draft',
      title: 'Watching the Gulf warm (draft)',
      summary: 'Three decades of SST in one loop.',
      bodyMd: '## The data',
      datasetIds: ['01HXDS0000000000000000000A'],
      eventId: null,
      status: 'draft',
      updatedAt: '2026-07-02T00:00:00.000Z',
      publishedAt: null,
    },
    {
      id: '01HXBLOGPUB00000000000000B',
      slug: 'city-lights-spread',
      title: 'How city lights map human growth',
      summary: 'Night-lights data as a census.',
      bodyMd: '## Lights',
      datasetIds: [],
      eventId: null,
      status: 'published',
      updatedAt: '2026-07-01T00:00:00.000Z',
      publishedAt: '2026-07-01T00:00:00.000Z',
    },
  ],
}

/** The NHC media proxy — quiet season, no cone cards in captures. */
const NHC_STORMS_RULE: FixtureRule = {
  url: '/api/v1/publish/media/nhc-storms',
  json: { activeStorms: [] },
}

/** The agency-YouTube search proxy — no key in captures, no video cards. */
const YOUTUBE_SEARCH_RULE: FixtureRule = {
  url: '/api/v1/publish/media/youtube-search',
  json: { videos: [] },
}

/** The YouTube channel allowlist — built-in defaults + one custom
 *  channel so the Feeds console's channels card renders populated. */
const YOUTUBE_CHANNELS_RULE: FixtureRule = {
  url: '/api/v1/publish/media/youtube-channels',
  json: {
    channels: [
      { channelId: 'UCLA_DiR1FfKNvjuUpBHmylQ', channelName: 'NASA', builtin: true, disabled: false },
      // One built-in switched off so the card renders both the Disable
      // and Enable (dimmed-row) states.
      { channelId: 'UCeXH8GZyV3sVqAr45AvupOA', channelName: 'USGS', builtin: true, disabled: true },
      { channelId: 'UCcustom0000000000000000', channelName: 'Coastal Science Center', builtin: false, disabled: false },
    ],
  },
}

/** Public blog fixtures — the `/blog` list + one full `/blog/:slug`
 *  post, used by the public-surface scenes/smoke. */
export function blogPublicFixtures(): FixtureRule[] {
  const post = {
    post: {
      slug: 'city-lights-spread',
      title: 'How city lights map human growth',
      summary: 'Night-lights data as a census.',
      bodyMd: '## Lights as a census\n\nWe looked at the loop and the spread of light tells the story.\n\n- Cities brighten\n- Coastlines fill in',
      publishedAt: '2026-07-01T00:00:00.000Z',
      datasets: [{ id: '01HXDS0000000000000000000A', title: 'Earth at Night' }],
      event: { id: 'EVT1', title: 'Global urbanization report released', sourceName: 'UN Habitat', sourceUrl: 'https://example.org/report' },
      // A playable companion tour → the scene shows the Play button.
      tour: { id: 'TR000AAAAAAAAAAAAAAAAAAAAA' },
    },
  }
  const list = {
    posts: [
      { slug: 'city-lights-spread', title: 'How city lights map human growth', summary: 'Night-lights data as a census.', publishedAt: '2026-07-01T00:00:00.000Z', datasetCount: 1 },
    ],
  }
  return [
    { url: '/api/v1/blog/', json: post },
    { url: '/api/v1/blog', json: list },
    // The header identity read (org name + logo). No logo in the
    // fixture — external image bytes would flake the capture.
    { url: '/api/v1/node-profile', json: { profile: { orgName: 'Coastal Science Center', logoUrl: null } } },
  ]
}

/** The `/api/v1/publish/node-profile` singleton — filled in so the
 *  profile form renders populated. */
const nodeProfile = {
  profile: {
    orgName: 'Coastal Science Center',
    mission: 'We connect visitors with live ocean and atmosphere data.',
    aboutMd: '## About us\nA science museum on the gulf coast.',
    regionFocus: 'Gulf of Mexico coast',
    defaultTone: 'educational, general public',
    links: [{ label: 'Website', url: 'https://coastal.example.org' }],
    logoUrl: null,
    tagline: 'Gulf Coast Science',
    browseSubtitle: 'Browse ocean and atmosphere datasets from the Coastal Science Center',
    updatedBy: 'PUB-ADMIN',
    updatedAt: '2026-07-01T00:00:00.000Z',
  },
}

/** The `/api/v1/publish/feeds` connector registry — the seeded EONET
 *  row plus one bring-your-own RSS feed so the console shows both an
 *  enabled and a paused connector with run bookkeeping. */
const feeds = {
  feeds: [
    {
      id: 'FEED_EONET_DEFAULT',
      kind: 'eonet',
      label: 'NASA EONET',
      url: 'https://eonet.gsfc.nasa.gov/api/v3/events?status=open&days=14',
      category: 'hazards',
      enabled: true,
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
      lastRunAt: '2026-07-02T06:00:00.000Z',
      lastRunStatus: 'ok',
      lastRunError: null,
    },
    {
      id: '01HFEEDRSSAAAAAAAAAAAAAAAA',
      kind: 'rss',
      label: 'Example Environment Desk',
      url: 'https://news.example.org/environment/rss',
      category: 'news',
      enabled: false,
      createdAt: '2026-07-01T12:00:00.000Z',
      updatedAt: '2026-07-02T08:00:00.000Z',
      lastRunAt: '2026-07-02T06:00:00.000Z',
      lastRunStatus: 'error',
      lastRunError: 'feed responded 502',
    },
  ],
}

/** The `/api/v1/publish/feeds/preview` dry-run — the latest-items list
 *  the console shows under a feed row's Preview toggle. */
const feedPreview = {
  fetched: 3,
  mappable: 3,
  items: [
    {
      title: 'Hurricane advisory 12 issued for the central Atlantic',
      publishedAt: '2026-07-01T15:00:00.000Z',
      url: 'https://news.example.org/hurricane-advisory-12',
    },
    {
      title: 'Wildfire smoke reaches the coastal cities',
      publishedAt: '2026-06-30T09:00:00.000Z',
      url: 'https://news.example.org/wildfire-smoke',
    },
    {
      title: 'Monsoon flooding displaces thousands',
      publishedAt: null,
      url: 'https://news.example.org/monsoon-flooding',
    },
  ],
}

/** A forced server error (HTTP 500) so a list page renders the shared
 *  error card — the `publisher.me.error.*` / `publisher.error.*` strings
 *  that a successful response never surfaces for translators. */
const serverError = { status: 500, json: { error: 'internal_error' } } as const

/** How a list endpoint should respond: populated rows, an empty list, or
 *  a forced 500 server error. */
export type ListState = 'populated' | 'empty' | 'error'

/**
 * Fixtures for the publisher portal. `admin: true` returns an admin
 * identity so the privileged tabs (Users / Analytics / Feedback) render.
 * The per-list state options drive the populated / empty / error scene
 * variants (the empty + error states surface translatable strings the
 * always-populated fixtures never reach). Rules are ordered specific →
 * general (detail before list).
 */
export function publisherConflictFixtures(): FixtureRule[] {
  return [{
    url: /\/api\/v1\/publish\/datasets(?:\/[^/?]+)?(?:\?|$)/,
    method: 'POST', status: 409,
    json: { errors: [{ field: 'metadata', code: 'concurrent_update', message: 'Dataset metadata changed during this save. Reload and retry.' }] },
  }, ...publisherFixtures()]
}

/** Two places that may use Orbit: a server with a key and a website. */
const orbitPlaces: OrbitPlace[] = [
  {
    id: '01JORBPLACE00000000000001',
    name: 'Coastal island',
    kind: 'key',
    origin: null,
    keyHint: 'x7Qf',
    dailyLimit: 3000,
    enabled: true,
    today: { neurons: 945, questions: 21 },
  },
  {
    id: '01JORBPLACE00000000000002',
    name: 'Visitor center site',
    kind: 'site',
    origin: 'https://www.coastal.example.org',
    keyHint: null,
    dailyLimit: 1000,
    enabled: false,
    today: { neurons: 0, questions: 0 },
  },
]

export function publisherFixtures(
  opts: {
    admin?: boolean
    datasets?: ListState
    workflows?: ListState
    publishers?: ListState
    events?: ListState
  } = {},
): FixtureRule[] {
  const datasetsState = opts.datasets ?? 'populated'
  const list = (
    state: ListState,
    url: string,
    populated: unknown,
    empty: unknown,
  ): FixtureRule =>
    state === 'error'
      ? { url, ...serverError }
      : { url, json: state === 'empty' ? empty : populated }

  return [
    { url: '/api/v1/publish/me', json: me(opts.admin ?? false) },
    // Detail before list (both share the `/datasets` prefix). The detail
    // route is only hit by the detail scene, which stays populated.
    { url: /\/publish\/datasets\/[^/?]+(\?|$)/, json: datasetDetail },
    list(datasetsState, '/api/v1/publish/datasets', datasets, datasetsEmpty),
    // Runs before the list, for the substring reason above.
    { url: /\/publish\/workflows\/[^/?]+\/runs(\?|$)/, json: workflowRuns },
    list(opts.workflows ?? 'populated', '/api/v1/publish/workflows', workflows, workflowsEmpty),
    { url: '/api/v1/publish/tours', json: tours },
    { url: '/api/v1/featured-hero', json: featuredHero },
    list(opts.publishers ?? 'populated', '/api/v1/publish/publishers', publishers, publishersEmpty),
    list(opts.events ?? 'populated', '/api/v1/publish/events', events, eventsEmpty),
    // Preview before the registry list — rules substring-match in order.
    { url: '/api/v1/publish/feeds/preview', json: feedPreview },
    { url: '/api/v1/publish/feeds', json: feeds },
    NHC_STORMS_RULE,
    YOUTUBE_SEARCH_RULE,
    YOUTUBE_CHANNELS_RULE,
    { url: '/api/v1/publish/node-profile', json: nodeProfile },
    // The bulk assignment answers for the datasets sent; the library
    // read answers GET only, so a write a scene makes is never
    // mistaken for a read. Assign first: rules substring-match in order.
    { url: '/api/v1/publish/data-notices/assign', method: 'POST', json: { assigned: 1 } },
    { url: '/api/v1/publish/data-notices', method: 'GET', json: dataNoticeLibrary },
    // The list answers GET only, so a scene's write is never mistaken
    // for a read.
    { url: '/api/v1/publish/orbit-places', method: 'GET', json: { places: orbitPlaces } },
    // Feature toggles: all-on so every portal surface stays visible in
    // captures. The authed node-settings rule backs the Features card
    // AND the gated pages' fetchFeatures(); the public node-profile
    // rule backs the chrome's org-name read (the `/api/v1/node-profile`
    // path is NOT a substring of the publish one, so both rules are
    // needed). The embedding policy is a short `list`, so the capture
    // shows the Embedding card's row editor rather than an empty card.
    {
      url: '/api/v1/publish/node-settings',
      json: {
        features: {},
        embedding: { mode: 'list', origins: ['https://www.coastal.example.org', 'https://coastal.example.org'] },
        dataNotices: { undecided: 'none', output: 'allow' },
        updatedBy: null,
        updatedAt: null,
      } satisfies NodeSettingsResponse,
    },
    { url: '/api/v1/node-profile', json: { profile: { orgName: 'Coastal Science Center', logoUrl: null }, features: {} } },
    { url: '/api/v1/publish/blog', json: blogAuthoring },
  ]
}

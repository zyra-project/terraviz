// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Catalog API fixtures for the smoke tests.
 *
 * The catalog browse surface (`/?catalog=true`) boots from this
 * deployment's `/api/v1/catalog` (+ `/api/v1/tours`). On a CI dev
 * server there is no Pages Functions backend, so those paths return the
 * bundled `index.html` — HTML that fails JSON parse, leaving the
 * catalog empty and `#browse-overlay` hidden. The smoke catalog checks
 * then race a never-arriving grid against the 30s locator timeout and
 * flake.
 *
 * Stubbing the two endpoints makes the browse overlay populate
 * deterministically. Two of the four datasets carry "Ocean" in the
 * title so the search-narrowing assertion (search "ocean" → strictly
 * fewer cards) is stable. See `docs/VISUAL_REPORT_PLAN.md`.
 */

import type { FixtureRule } from '../core/fixtures'
// Type-only import — erased at runtime, so no SPA runtime code (i18n,
// logger) is pulled into the node capture scripts.
import type { PublicEvent } from '../../../src/services/eventsService'

/** Minimal subset of the `/api/v1/catalog` wire shape the SPA consumes.
 *
 *  `format` must be one of `dataService`'s supported types — the browse
 *  list runs every row through `isSupportedDataset`, and a row whose
 *  format is not recognised is dropped silently. These fixtures used to
 *  say `'image'`, which is not in the set, so every dataset here was
 *  filtered out and the catalog scenes rendered only the two builtin
 *  tour cards. Nothing caught it because no scene asserted on a dataset
 *  card, and the smoke test's "search narrows the list" check passed
 *  vacuously against a list that was already tours-only. */
interface WireDatasetFixture {
  id: string
  title: string
  format: string
  dataLink: string
  organization?: string
  abstractTxt?: string
  tags?: string[]
  boundingBox?: { n: number; s: number; w: number; e: number }
  /** Data-encoded rows only. The colorbar renders from the sidecar
   *  alone, so a fixture needs the scale but not genuinely luma-encoded
   *  pixels — the sample PNG stands in for the frame. */
  renderEncoding?: string
  colorScale?: {
    stops: { t: number; rgba: [number, number, number, number] }[]
    vmin: number
    vmax: number
    units?: string
    transparentRange?: number
  }
  /** An operator's data notice (`docs/DATA_DISCLAIMER_PLAN.md`). */
  dataNotice?: { label: string | null; text: string; lang: string | null; icon: string }
}

const WORLDWIDE = { n: 90, s: -90, w: -180, e: 180 }

const DATASETS: WireDatasetFixture[] = [
  {
    id: 'INTERNAL_OCEAN_SST',
    title: 'Ocean Surface Temperature',
    format: 'image/png',
    dataLink: '/assets/equirect-sample.png',
    organization: 'NOAA',
    abstractTxt: 'Sea surface temperature across the global ocean.',
    tags: ['Ocean'],
    boundingBox: WORLDWIDE,
  },
  {
    id: 'INTERNAL_OCEAN_CURRENTS',
    title: 'Ocean Surface Currents',
    format: 'image/png',
    dataLink: '/assets/equirect-sample.png',
    organization: 'NOAA',
    abstractTxt: 'Surface currents across the world ocean.',
    tags: ['Ocean'],
    boundingBox: WORLDWIDE,
  },
  {
    id: 'INTERNAL_ATMO_CO2',
    title: 'Atmospheric Carbon Dioxide',
    format: 'image/png',
    dataLink: '/assets/equirect-sample.png',
    organization: 'NASA',
    abstractTxt: 'Global atmospheric carbon dioxide concentration.',
    tags: ['Atmosphere'],
    boundingBox: WORLDWIDE,
  },
  {
    // The data-encoded row, mirroring the shipped RRFS smoke rows:
    // a regional North America bbox, kg m-2 at 5e-4 full scale, and the
    // 12/256 transparent band. Drives the colorbar scenes.
    id: 'INTERNAL_SMOKE_COLUMN',
    title: 'Wildfire Smoke Overhead',
    format: 'image/png',
    dataLink: '/assets/equirect-sample.png',
    organization: 'NOAA',
    abstractTxt: 'Vertically integrated smoke, data-encoded so the globe reports values.',
    tags: ['Atmosphere'],
    boundingBox: { n: 85, s: 5, w: -175, e: -20 },
    renderEncoding: 'data-luma',
    colorScale: {
      stops: [
        { t: 0, rgba: [255, 255, 229, 0] },
        { t: 0.5, rgba: [254, 153, 41, 128] },
        { t: 1, rgba: [102, 37, 6, 255] },
      ],
      vmin: 0,
      vmax: 0.0005,
      units: 'kg m-2',
      transparentRange: 0.046875,
    },
  },
  {
    id: 'INTERNAL_LAND_NDVI',
    title: 'Vegetation Index',
    format: 'image/png',
    dataLink: '/assets/equirect-sample.png',
    organization: 'NASA',
    abstractTxt: 'Land vegetation greenness from satellite.',
    tags: ['Land'],
    boundingBox: WORLDWIDE,
  },
]

/** A dataset carrying GSL's data notice, and a tour that loads it. */
export const NOTICE_DATASET_ID = 'INTERNAL_NOTICE_SMOKE'
export const NOTICE_TOUR_ID = 'INTERNAL_NOTICE_TOUR'
const NOTICE_TOUR_URL = '/api/fixtures/notice-tour.json'

const NOTICE_DATASETS: WireDatasetFixture[] = [
  {
    id: NOTICE_DATASET_ID,
    title: 'Experimental Smoke Forecast',
    format: 'image/png',
    dataLink: '/assets/equirect-sample.png',
    organization: 'NOAA GSL',
    abstractTxt: 'Near-surface smoke from an experimental research forecast.',
    tags: ['Atmosphere'],
    boundingBox: { n: 55, s: 20, w: -130, e: -60 },
    dataNotice: {
      label: 'RESEARCH PURPOSES ONLY',
      text:
        'PLEASE NOTE: This dataset is for RESEARCH PURPOSES ONLY. It should not be used to make decisions ' +
        'related to the safety of life and property. There is NO GUARANTEE that the data will be updated or ' +
        'that this product will continue to be available.',
      lang: 'en',
      icon: 'research',
    },
  },
  {
    id: NOTICE_TOUR_ID,
    title: 'Experimental Smoke Tour',
    format: 'tour/json',
    dataLink: NOTICE_TOUR_URL,
    organization: 'NOAA GSL',
    abstractTxt: 'A tour that loads the experimental smoke forecast.',
    tags: ['Tours'],
  },
]

/**
 * The catalog with a noticed dataset and a tour that loads it, ahead of
 * `base`. Rules match first to last, so the catalog rule here wins for
 * the data notice's scenes and checks, and every other scene keeps its
 * catalog, and its baseline, unchanged.
 */
export function dataNoticeFixtures(base: FixtureRule[]): FixtureRule[] {
  return [
    { url: '/api/v1/catalog', json: { datasets: [...DATASETS, ...NOTICE_DATASETS] } },
    {
      url: NOTICE_TOUR_URL,
      // A tour that does what a real one would to the notice: opens the
      // info body (`showLegend`, which a desktop-width tour honours) and
      // lays a wide caption across the bottom of the screen, where the
      // panel sits.
      json: {
        tourTasks: [
          { loadDataset: { id: NOTICE_DATASET_ID, showLegend: true } },
          {
            showRect: {
              rectID: 'notice-caption',
              caption: 'Smoke from western wildfires drifts east across the continent.',
              xPct: 40,
              yPct: 85,
              widthPct: 80,
              heightPct: 30,
            },
          },
          { pauseForInput: '' },
        ],
      },
    },
    ...base,
  ]
}

/**
 * The output page (`/output/output?dataset=…`) showing the noticed
 * dataset: its record, its manifest, and a node that allows noticed
 * datasets there. The page reads the record and the manifest by id
 * rather than through the catalog, and the manifest's rule comes first
 * because the record's address is a prefix of it.
 */
export function outputNoticeFixtures(): FixtureRule[] {
  const record = `/api/v1/datasets/${NOTICE_DATASET_ID}`
  return [
    {
      url: `${record}/manifest`,
      json: { kind: 'image', variants: [], fallback: '/assets/equirect-sample.png' },
    },
    { url: record, json: NOTICE_DATASETS[0] },
    { url: '/api/v1/node-profile', json: { profile: null, features: {}, dataNotices: { output: 'allow' } } },
  ]
}

/**
 * Orbit answering with the noticed dataset, ahead of the notice
 * catalog. The catalog fixtures' trailing passthrough would otherwise
 * send both of the turn's reads through the dev server's proxy to the
 * live node: the search Orbit runs before asking the model (a degraded
 * answer there skips the model for the local engine, and live titles
 * can add Load buttons), and the model, whose answer changes from run
 * to run and may not offer the dataset at all. So the search finds the
 * noticed dataset, and the model's reply is a canned stream in the
 * OpenAI-compatible shape `/api/chat/completions` serves. Its words are
 * a model's, never a translated string; the line under them is what the
 * scene is for.
 */
export function orbitNoticeFixtures(): FixtureRule[] {
  const chunk = (delta: Record<string, string>, finish: string | null = null): string =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const body =
    chunk({ role: 'assistant', content: 'The Experimental Smoke Forecast shows near-surface smoke ' }) +
    chunk({ content: `from a research forecast over North America. <<LOAD:${NOTICE_DATASET_ID}>>` }) +
    chunk({}, 'stop') +
    'data: [DONE]\n\n'
  const hit = {
    id: NOTICE_DATASET_ID,
    title: NOTICE_DATASETS[0]!.title,
    abstract_snippet: NOTICE_DATASETS[0]!.abstractTxt ?? '',
    categories: ['Atmosphere'],
    peer_id: 'local',
    score: 0.9,
  }
  return [
    { url: '/api/v1/search', json: { datasets: [hit] } },
    { url: '/api/chat/completions', method: 'POST', contentType: 'text/event-stream', body },
    ...dataNoticeFixtures(catalogReportFixtures()),
  ]
}

/** Route-stub rules for the catalog + tours endpoints. */
export function catalogFixtures(): FixtureRule[] {
  return [
    { url: '/api/v1/catalog', json: { datasets: DATASETS } },
    { url: '/api/v1/tours', json: { tours: [] } },
    // Boot reads the node's feature toggles to decide whether Orbit is
    // offered. Pinned all-enabled (`features: {}` normalizes to every
    // feature on) so the live node's toggle — reached through the dev
    // server's `/api` proxy — cannot change what a scene or smoke test
    // sees. The `orbit-disabled` scene overrides it.
    { url: '/api/v1/node-profile', json: { profile: null, features: {} } },
  ]
}

/** One approved current event linked to a fixture dataset — typed
 *  against the SPA's own wire shape so drift is caught at type-check,
 *  and the catalog Map / Timeline event overlays render (and diff)
 *  deterministically. */
const EVENT: PublicEvent = {
  id: '01HFIXTUREEVENT000000001',
  title: 'Marine heatwave develops in the North Pacific',
  summary: 'Sea surface temperatures are running well above average across the basin.',
  source: { name: 'Example Science Desk', url: 'https://news.example.org/heatwave', publishedAt: '2026-06-20T12:00:00.000Z' },
  occurredStart: '2026-06-18T00:00:00.000Z',
  geometry: { point: { lat: 40, lon: -150 } },
  datasetIds: ['INTERNAL_OCEAN_SST'],
}

/**
 * The full fixture set for **visual-report** SPA scenes.
 *
 * The catalog scenes used to capture the *live* production catalog
 * (the dev server proxies `/api` upstream), so every content change or
 * slow thumbnail diffed against the baseline — the report's residual
 * churn after the globe backdrop was stabilised. This pins every
 * content endpoint the SPA reads on boot; the trailing catch-all lets
 * everything else (the GIBS tile proxy, telemetry ingest) through so
 * those behave exactly as before.
 */
export function catalogReportFixtures(): FixtureRule[] {
  return [
    ...catalogFixtures(),
    { url: '/api/v1/featured-event', json: { event: null } },
    // The hero's operator-override read (`heroService.backendUrl()`) —
    // `{ hero: null }` is the endpoint's documented no-override shape.
    { url: '/api/v1/featured-hero', json: { hero: null } },
    { url: '/api/v1/events', json: { events: [EVENT] } },
    // Orbit settings' model dropdown — a fixed list, not the live
    // provider's.
    { url: '/api/models', json: { data: [{ id: 'llama-3.1-70b' }] } },
    // The info panel's semantic "more like this" read, which fires
    // whenever a dataset is loaded. Unstubbed it 404s and the scene
    // reports a console error for what is really the documented
    // degrade-to-lexical path. `degraded: true` is the endpoint's own
    // way of saying "use the lexical list", so the panel behaves
    // exactly as it does against a backend without embeddings.
    { url: '/related', json: { datasets: [], degraded: true } },
    { url: '/api/', passthrough: true },
  ]
}

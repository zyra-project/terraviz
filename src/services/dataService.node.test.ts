// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the node-mode catalog fetch path in `dataService.ts`.
 *
 * Coverage:
 *   - VITE_CATALOG_SOURCE=node hits `/api/v1/catalog`, maps wire
 *     fields to the Dataset shape, and injects the local sample
 *     tours.
 *   - The supported-format filter and weight-DESC sort apply.
 *   - Hidden / HIDDEN_TOUR_IDS rows are filtered out.
 *   - A non-2xx response surfaces as a thrown error.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { DataService } from './dataService'
import {
  VOLUME_ATLAS_URL,
  VOLUME_BOX,
  VOLUME_CODEC,
  VOLUME_SCALE,
  volumeLayoutJson,
} from '../types/volume-wire.test-fixtures'

const ORIGINAL_SOURCE = import.meta.env.VITE_CATALOG_SOURCE
const ORIGINAL_SAMPLE_TOURS = import.meta.env.VITE_SAMPLE_TOURS

function mockNodeCatalog(datasets: unknown[], tours: unknown[] = []) {
  return vi.fn(async (input: RequestInfo | URL | string) => {
    const url = String(input)
    if (url === '/api/v1/catalog') {
      return new Response(JSON.stringify({ datasets }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url === '/api/v1/tours') {
      return new Response(JSON.stringify({ tours }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    throw new Error(`Unexpected fetch URL: ${url}`)
  }) as unknown as typeof fetch
}

describe('DataService — node-mode', () => {
  beforeEach(() => {
    ;(import.meta.env as Record<string, string>).VITE_CATALOG_SOURCE = 'node'
  })

  afterEach(() => {
    if (ORIGINAL_SOURCE === undefined) {
      delete (import.meta.env as Record<string, string>).VITE_CATALOG_SOURCE
    } else {
      ;(import.meta.env as Record<string, string>).VITE_CATALOG_SOURCE = ORIGINAL_SOURCE
    }
    if (ORIGINAL_SAMPLE_TOURS === undefined) {
      delete (import.meta.env as Record<string, string>).VITE_SAMPLE_TOURS
    } else {
      ;(import.meta.env as Record<string, string>).VITE_SAMPLE_TOURS =
        ORIGINAL_SAMPLE_TOURS
    }
    vi.unstubAllGlobals()
  })

  it('fetches /api/v1/catalog and maps the wire shape into Dataset', async () => {
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog([
        {
          id: 'DS001',
          title: 'Hurricane Helene 2024',
          format: 'video/mp4',
          dataLink: '/api/v1/datasets/DS001/manifest',
          organization: 'NOAA',
          weight: 100,
          enriched: { categories: { Theme: ['Atmosphere'] }, keywords: ['hurricane'] },
        },
        {
          id: 'DS002',
          title: 'Nighttime Lights',
          format: 'image/jpg',
          dataLink: '/api/v1/datasets/DS002/manifest',
          weight: 50,
        },
      ]),
    )
    const svc = new DataService()
    const datasets = await svc.fetchDatasets()

    // Two real datasets + two sample tours.
    expect(datasets).toHaveLength(4)

    const helene = datasets.find(d => d.id === 'DS001')!
    expect(helene.title).toBe('Hurricane Helene 2024')
    expect(helene.format).toBe('video/mp4')
    expect(helene.dataLink).toBe('/api/v1/datasets/DS001/manifest')
    expect(helene.organization).toBe('NOAA')
    expect(helene.enriched?.categories?.Theme).toEqual(['Atmosphere'])

    // Weight-descending sort puts the higher-weighted item first.
    expect(datasets[0].id).toBe('DS001')
  })

  it('restates a data-encoded scale in units a person would read', async () => {
    // The RRFS near-surface smoke case: the model file states the
    // field in `kg m-3` over a range whose top is 2e-7, so every
    // surface downstream of this boundary would print six leading
    // zeros. It is the same measurement as 0 to 200 µg m-3, and this
    // is the one seam that says so.
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog([
        {
          id: 'RRFS_SMOKE',
          title: 'Near-surface smoke',
          format: 'video/mp4',
          dataLink: '/api/v1/datasets/RRFS_SMOKE/manifest',
          renderEncoding: 'data-luma',
          colorScale: {
            stops: [
              { t: 0, rgba: [255, 255, 255, 0] },
              { t: 1, rgba: [90, 30, 10, 255] },
            ],
            vmin: 0,
            vmax: 2e-7,
            units: 'kg m-3',
            dataMinLuma: 12,
          },
        },
      ]),
    )
    const svc = new DataService()
    const smoke = (await svc.fetchDatasets()).find(d => d.id === 'RRFS_SMOKE')!

    expect(smoke.renderEncoding).toBe('data-luma')
    expect(smoke.colorScale?.vmin).toBe(0)
    expect(smoke.colorScale?.vmax).toBe(200)
    expect(smoke.colorScale?.units).toBe('µg m-3')
    // The publisher's own units survive as provenance for the CSV.
    expect(smoke.colorScale?.sourceUnits).toBe('kg m-3')
    // Luma-space fields describe the transport, not the quantity, so a
    // change of unit must leave them exactly as published.
    expect(smoke.colorScale?.dataMinLuma).toBe(12)
    expect(smoke.colorScale?.stops).toHaveLength(2)
  })

  it('leaves a scale that already reads well exactly as published', async () => {
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog([
        {
          id: 'SST',
          title: 'Sea surface temperature',
          format: 'video/mp4',
          dataLink: '/api/v1/datasets/SST/manifest',
          renderEncoding: 'data-luma',
          colorScale: {
            stops: [
              { t: 0, rgba: [0, 0, 80, 255] },
              { t: 1, rgba: [255, 240, 200, 255] },
            ],
            vmin: 271,
            vmax: 305,
            units: 'K',
          },
        },
      ]),
    )
    const svc = new DataService()
    const sst = (await svc.fetchDatasets()).find(d => d.id === 'SST')!

    expect(sst.colorScale?.vmin).toBe(271)
    expect(sst.colorScale?.vmax).toBe(305)
    expect(sst.colorScale?.units).toBe('K')
    expect(sst.colorScale?.sourceUnits).toBeUndefined()
  })

  it('reads a data notice leniently, and gives a dataset without one no key', async () => {
    // A notice past this build's producer bounds is still shown: a
    // later build or a peer may send one, and its producer is required
    // to show it (docs/DATA_DISCLAIMER_PLAN.md).
    const longText = 'Research purposes only. '.repeat(40).trim()
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog([
        {
          id: 'SMOKE',
          title: 'HRRR Smoke',
          format: 'video/mp4',
          dataLink: '/api/v1/datasets/SMOKE/manifest',
          dataNotice: { label: 'RESEARCH PURPOSES ONLY', text: longText, lang: 'en', icon: 'research' },
        },
        {
          id: 'ODD',
          title: 'A notice with an unusable label',
          format: 'video/mp4',
          dataLink: '/api/v1/datasets/ODD/manifest',
          dataNotice: { label: 7, text: 'Provisional\ndata.', icon: 'skull' },
        },
        {
          id: 'EMPTY',
          title: 'A notice with no text',
          format: 'video/mp4',
          dataLink: '/api/v1/datasets/EMPTY/manifest',
          dataNotice: { label: 'Label', text: '​' },
        },
        {
          id: 'PLAIN',
          title: 'No notice',
          format: 'video/mp4',
          dataLink: '/api/v1/datasets/PLAIN/manifest',
        },
      ]),
    )
    const datasets = await new DataService().fetchDatasets()
    const byId = (id: string) => datasets.find(d => d.id === id)!

    expect(longText.length).toBeGreaterThan(600)
    expect(byId('SMOKE').dataNotice).toEqual({
      label: 'RESEARCH PURPOSES ONLY',
      text: longText,
      lang: 'en',
      icon: 'research',
    })
    expect(byId('ODD').dataNotice).toEqual({ label: null, text: 'Provisional data.', lang: null, icon: 'notice' })
    expect('dataNotice' in byId('EMPTY')).toBe(false)
    expect('dataNotice' in byId('PLAIN')).toBe(false)
  })

  it('copies a volume in against the record’s own box, in display units', async () => {
    // docs/VOLUMETRIC_PHASE4_PLAN.md 4a. The volume is parsed rather than
    // trusted, and checked against the box the record carries, not the
    // whole-globe default this boundary gives a record with none: a
    // regional atlas over that default would be stretched over the planet.
    const volume = {
      atlasLink: VOLUME_ATLAS_URL,
      codec: VOLUME_CODEC,
      layout: volumeLayoutJson(),
      colorScale: VOLUME_SCALE,
    }
    const record = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      title: id,
      format: 'video/mp4',
      dataLink: `/api/v1/datasets/${id}/manifest`,
      // The companion: a data-encoded video of the column's total.
      renderEncoding: 'data-luma',
      colorScale: { ...VOLUME_SCALE, vmax: 5e-4, units: 'kg m-2' },
      boundingBox: { ...VOLUME_BOX },
      volume,
      ...over,
    })
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog([
        record('VOL'),
        record('NOBOX', { boundingBox: undefined }),
        record('MARS', { celestialBody: 'Mars' }),
        record('V2', { volume: { ...volume, layout: volumeLayoutJson({ version: 2 }) } }),
        record('AV1', { volume: { ...volume, codec: 'av01.0.12M.08' } }),
        record('PICTURE', { renderEncoding: undefined }),
        record('BADSCALE', { colorScale: { stops: [] } }),
        record('PLAIN', { volume: undefined }),
      ]),
    )
    const datasets = await new DataService().fetchDatasets()
    const byId = (id: string) => datasets.find(d => d.id === id)!

    const vol = byId('VOL').volume!
    expect(vol.atlasLink).toBe(VOLUME_ATLAS_URL)
    expect(vol.codec).toBe(VOLUME_CODEC)
    expect(vol.layout.levels).toHaveLength(15)
    // kg m-3 up to 2e-7 is 0 to 200 µg m-3, restated at the same seam as
    // the companion's scale.
    expect(vol.colorScale.vmax).toBe(200)
    expect(vol.colorScale.units).toBe('µg m-3')
    expect(vol.colorScale.sourceUnits).toBe('kg m-3')

    // The record with no box still gets the whole-globe default, and no volume.
    expect(byId('NOBOX').boundingBox).toEqual({ n: 90, s: -90, w: -180, e: 180 })
    for (const id of ['NOBOX', 'MARS', 'V2', 'AV1', 'PICTURE', 'BADSCALE', 'PLAIN']) {
      expect('volume' in byId(id), id).toBe(false)
      expect(byId(id).dataLink, id).toBe(`/api/v1/datasets/${id}/manifest`)
    }
  })

  it('injects the built-in sample tours so they show up in browse', async () => {
    vi.stubGlobal('fetch', mockNodeCatalog([]))
    const svc = new DataService()
    const datasets = await svc.fetchDatasets()
    const ids = datasets.map(d => d.id)
    expect(ids).toContain('SAMPLE_TOUR')
    expect(ids).toContain('SAMPLE_TOUR_CLIMATE_FUTURES')
  })

  it('omits the sample tours when VITE_SAMPLE_TOURS=false', async () => {
    ;(import.meta.env as Record<string, string>).VITE_SAMPLE_TOURS = 'false'
    vi.stubGlobal('fetch', mockNodeCatalog([]))
    const svc = new DataService()
    const datasets = await svc.fetchDatasets()
    // A downstream node with nothing published shows nothing — no
    // tour card pointing at SOS handles it never held.
    expect(datasets).toEqual([])
  })

  it('keeps the node’s own published tours when VITE_SAMPLE_TOURS=false', async () => {
    ;(import.meta.env as Record<string, string>).VITE_SAMPLE_TOURS = 'false'
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog(
        [],
        [
          {
            id: '01HXPUB000000000000000002',
            slug: 'local-tour',
            title: 'Our Own Tour',
            description: null,
            tour_json_url: 'https://r2.example.com/tours/01HX/published/01HZ.json',
            thumbnail_url: null,
            visibility: 'public',
            schema_version: 1,
            created_at: '2026-05-01T00:00:00.000Z',
            updated_at: '2026-05-01T00:00:00.000Z',
            published_at: '2026-05-01T00:00:00.000Z',
            origin_node: 'NODE000',
          },
        ],
      ),
    )
    const svc = new DataService()
    const ids = (await svc.fetchDatasets()).map(d => d.id)
    // The flag drops the two bundled samples only. It is not the
    // `tours` node-feature toggle, which gates every tour.
    expect(ids).toEqual(['01HXPUB000000000000000002'])
  })

  it('merges publisher tours from /api/v1/tours into the dataset list', async () => {
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog(
        [],
        [
          {
            id: '01HXPUB000000000000000001',
            slug: 'hurricane-tour',
            title: 'Hurricane Tour',
            description: 'A guided look at hurricane formation.',
            tour_json_url: 'https://r2.example.com/tours/01HX/published/01HY.json',
            thumbnail_url: 'https://r2.example.com/tours/01HX/thumb.jpg',
            visibility: 'public',
            schema_version: 1,
            created_at: '2026-05-01T00:00:00.000Z',
            updated_at: '2026-05-01T00:00:00.000Z',
            published_at: '2026-05-01T00:00:00.000Z',
            origin_node: 'NODE000',
          },
        ],
      ),
    )
    const svc = new DataService()
    const datasets = await svc.fetchDatasets()
    const tour = datasets.find(d => d.id === '01HXPUB000000000000000001')
    expect(tour).toBeDefined()
    expect(tour!.format).toBe('tour/json')
    expect(tour!.title).toBe('Hurricane Tour')
    expect(tour!.tourJsonUrl).toBe(
      'https://r2.example.com/tours/01HX/published/01HY.json',
    )
    expect(tour!.tags).toEqual(['Tours'])
  })

  it('drops tours with null tour_json_url (server could not resolve R2)', async () => {
    // R2_PUBLIC_BASE unset on the deployment → the server
    // returns tour_json_url: null. A card pointing nowhere
    // would `fetch('')` on launch and confuse on the HTML
    // response. The dataService filters these out and warns;
    // operators see the log and wire the bucket up.
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog(
        [],
        [
          {
            id: '01HXOK00000000000000000001',
            slug: 'launchable',
            title: 'Launchable',
            description: null,
            tour_json_url: 'https://r2.example.com/tours/ok/published/1.json',
            thumbnail_url: null,
            visibility: 'public',
            schema_version: 1,
            created_at: '2026-05-01T00:00:00.000Z',
            updated_at: '2026-05-01T00:00:00.000Z',
            published_at: '2026-05-01T00:00:00.000Z',
            origin_node: 'NODE000',
          },
          {
            id: '01HXBAD00000000000000000001',
            slug: 'broken',
            title: 'Broken — no R2 URL',
            description: null,
            tour_json_url: null,
            thumbnail_url: null,
            visibility: 'public',
            schema_version: 1,
            created_at: '2026-05-01T00:00:00.000Z',
            updated_at: '2026-05-01T00:00:00.000Z',
            published_at: '2026-05-01T00:00:00.000Z',
            origin_node: 'NODE000',
          },
        ],
      ),
    )
    const svc = new DataService()
    const datasets = await svc.fetchDatasets()
    const ids = datasets.map(d => d.id)
    expect(ids).toContain('01HXOK00000000000000000001')
    expect(ids).not.toContain('01HXBAD00000000000000000001')
  })

  it('tolerates a tours-endpoint failure and still returns datasets', async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL | string) => {
      const url = String(input)
      if (url === '/api/v1/catalog') {
        return new Response(JSON.stringify({ datasets: [] }), { status: 200 })
      }
      if (url === '/api/v1/tours') {
        return new Response('boom', { status: 500 })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }) as unknown as typeof fetch
    vi.stubGlobal('fetch', fetchStub)
    const svc = new DataService()
    // No throw — the dataset path is intact even though tours
    // failed. Sample tours still injected.
    const datasets = await svc.fetchDatasets()
    expect(datasets.map(d => d.id)).toContain('SAMPLE_TOUR')
  })

  it('filters hidden datasets and HIDDEN_TOUR_IDS', async () => {
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog([
        {
          id: 'INTERNAL_SOS_687', // in HIDDEN_TOUR_IDS
          title: '360 Media',
          format: 'tour/json',
          dataLink: '/api/v1/datasets/INTERNAL_SOS_687/manifest',
        },
        {
          id: 'HIDDEN1',
          title: 'Hidden one',
          format: 'video/mp4',
          dataLink: '/api/v1/datasets/HIDDEN1/manifest',
          isHidden: true,
        },
        {
          id: 'BAD_FORMAT',
          title: 'Unsupported',
          format: 'audio/mpeg', // not supported
          dataLink: '/api/v1/datasets/BAD_FORMAT/manifest',
        },
      ]),
    )
    const svc = new DataService()
    const datasets = await svc.fetchDatasets()
    // Only the sample tours survive the filter.
    expect(datasets.map(d => d.id).sort()).toEqual(
      ['SAMPLE_TOUR', 'SAMPLE_TOUR_CLIMATE_FUTURES'].sort(),
    )
  })

  it('throws on a non-2xx response from the backend', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 503 })) as unknown as typeof fetch,
    )
    const svc = new DataService()
    await expect(svc.fetchDatasets()).rejects.toThrow(/Failed to fetch datasets/)
  })

  it('caches across calls so a second fetch does not re-hit the backend', async () => {
    const fetchStub = mockNodeCatalog([
      {
        id: 'DS001',
        title: 'One',
        format: 'video/mp4',
        dataLink: '/api/v1/datasets/DS001/manifest',
      },
    ])
    vi.stubGlobal('fetch', fetchStub)
    const svc = new DataService()
    await svc.fetchDatasets()
    await svc.fetchDatasets()
    // Phase 3pt/G follow-up — node mode now hits two endpoints
    // per fetch (catalog + tours). The cache wraps the merged
    // result so the second fetchDatasets should re-hit neither.
    expect(fetchStub).toHaveBeenCalledTimes(2)
    expect(fetchStub).toHaveBeenNthCalledWith(1, '/api/v1/catalog', expect.anything())
    expect(fetchStub).toHaveBeenNthCalledWith(2, '/api/v1/tours', expect.anything())
  })

  it('preserves legacyId from the wire shape and falls back on lookup (1d/T)', async () => {
    // Tour files and other long-lived references hard-code SOS
    // legacy IDs (e.g. INTERNAL_SOS_768); post-cutover the catalog's
    // primary `id` is a ULID. The dataService maps the wire
    // `legacyId` field through and `getDatasetById` consults it as
    // a fallback so tours keep resolving without rewrites.
    vi.stubGlobal(
      'fetch',
      mockNodeCatalog([
        {
          id: '01KQFFCEE4Q7NQGJNFB0Z042MC',
          legacyId: 'INTERNAL_SOS_768',
          title: 'Hurricane Season - 2024',
          format: 'video/mp4',
          dataLink: '/api/v1/datasets/01KQFFCEE4Q7NQGJNFB0Z042MC/manifest',
        },
      ]),
    )
    const svc = new DataService()
    const datasets = await svc.fetchDatasets()
    const hurricane = datasets.find(d => d.id === '01KQFFCEE4Q7NQGJNFB0Z042MC')
    expect(hurricane?.legacyId).toBe('INTERNAL_SOS_768')

    // Direct ULID lookup still works.
    expect(svc.getDatasetById('01KQFFCEE4Q7NQGJNFB0Z042MC')?.id).toBe(
      '01KQFFCEE4Q7NQGJNFB0Z042MC',
    )
    // Legacy-ID lookup resolves to the same row via the fallback.
    expect(svc.getDatasetById('INTERNAL_SOS_768')?.id).toBe(
      '01KQFFCEE4Q7NQGJNFB0Z042MC',
    )
    // Unknown id still misses.
    expect(svc.getDatasetById('NONEXISTENT')).toBeUndefined()
  })
})

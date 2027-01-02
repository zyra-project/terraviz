// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the catalog wire-shape serializer.
 *
 * Today this just locks in the tour-row case — tour datasets must
 * carry a `tourJsonUrl` derived from the row's `data_ref` so the
 * SPA's tour engine can fetch the JSON directly instead of hitting
 * the manifest endpoint (which 415s tour formats by design).
 *
 * The video / image cases are exercised end-to-end by the manifest
 * endpoint tests; this file just covers the new tour branch and
 * the fall-back behaviour when the resolver is absent.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  groupCategories,
  serializeDataset,
  type DataRefResolver,
} from './dataset-serializer'
import type { DatasetRow, DecorationRows, NodeIdentityRow } from './catalog-store'
import { parseVolumeLayout } from '../../../../src/types/volume-layout'
import {
  twoFrameLayoutJson,
  VOLUME_ATLAS_URL,
  VOLUME_CODEC,
  VOLUME_ROW_BOX,
  VOLUME_SCALE,
  volumeColumns,
  volumeLayoutJson,
} from '../../../../src/types/volume-wire.test-fixtures'

function fakeRow(overrides: Partial<DatasetRow> = {}): DatasetRow {
  return {
    id: 'DS_TEST',
    slug: 'ds-test',
    origin_node: 'NODE001',
    title: 'Test Tour',
    abstract: null,
    organization: null,
    format: 'tour/json',
    data_ref: 'url:https://example.com/tour.json',
    thumbnail_ref: null,
    sphere_thumbnail_ref: null,
    sphere_thumbnail_ref_lg: null,
    legend_ref: null,
    caption_ref: null,
    website_link: null,
    start_time: null,
    end_time: null,
    period: null,
    weight: 0,
    visibility: 'public',
    is_hidden: 0,
    run_tour_on_load: null,
    license_spdx: null,
    license_url: null,
    license_statement: null,
    attribution_text: null,
    rights_holder: null,
    doi: null,
    citation_text: null,
    schema_version: 1,
    created_at: '2026-05-01T00:00:00.000Z',
    updated_at: '2026-05-01T00:00:00.000Z',
    published_at: '2026-05-01T00:00:00.000Z',
    retracted_at: null,
    publisher_id: null,
    legacy_id: null,
    color_table_ref: null,
    probing_info: null,
    bbox_n: null,
    bbox_s: null,
    bbox_w: null,
    bbox_e: null,
    bbox_provenance: 'unknown',
    bbox_evidence: null,
    temporal_semantics: 'unknown',
    temporal_evidence: null,
    resource_kind: 'unknown',
    celestial_body: null,
    radius_mi: null,
    lon_origin: null,
    is_flipped_in_y: null,
    render_encoding: null,
    playback_fps: null,
    color_scale: null,
    transcoding: null,
    active_transcode_upload_id: null,
    frame_count: null,
    frame_extension: null,
    frame_source_filenames_ref: null,
    content_digest: null,
    source_digest: null,
    ...overrides,
  }
}

const emptyDecoration: DecorationRows = {
  tags: [],
  categories: [],
  keywords: [],
  developers: [],
  related: [],
}

const fakeIdentity: NodeIdentityRow = {
  node_id: 'NODE001',
  display_name: 'Test Node',
  base_url: 'https://test.example.com',
  description: null,
  contact_email: null,
  public_key: 'abc123',
  created_at: '2026-05-01T00:00:00.000Z',
}

const passthroughResolver: DataRefResolver = (ref) =>
  ref.startsWith('url:') ? ref.slice(4) : null

describe('developer provenance', () => {
  it('preserves every producer while retaining the legacy singular credit', () => {
    const developers = [
      { role: 'data' as const, name: 'Producer One', affiliation_url: null },
      { role: 'data' as const, name: 'Producer Two', affiliation_url: 'https://example.org' },
      { role: 'vis' as const, name: 'Visualizer', affiliation_url: null },
    ]
    const wire = serializeDataset(fakeRow(), { ...emptyDecoration, developers }, fakeIdentity, passthroughResolver)
    expect(wire.enriched?.datasetDevelopers?.map(developer => developer.name)).toEqual(['Producer One', 'Producer Two'])
    expect(wire.enriched?.datasetDeveloper?.name).toBe('Producer Two')
    expect(wire.enriched?.visDevelopers?.map(developer => developer.name)).toEqual(['Visualizer'])
  })
})

describe('serializeDataset — tour rows', () => {
  it('sets tourJsonUrl when format is tour/json and the resolver finds a URL', () => {
    const wire = serializeDataset(
      fakeRow({ format: 'tour/json', data_ref: 'url:https://cdn.example.com/t.json' }),
      emptyDecoration,
      fakeIdentity,
      passthroughResolver,
    )
    expect(wire.tourJsonUrl).toBe('https://cdn.example.com/t.json')
    // The manifest dataLink stays put — older clients fall back to
    // it; new clients prefer tourJsonUrl. Both shapes coexist.
    expect(wire.dataLink).toBe('/api/v1/datasets/DS_TEST/manifest')
  })

  it('omits tourJsonUrl when no resolver is supplied', () => {
    // This is the unit-test-friendly call form: skip the resolver,
    // get a wire row that explicitly doesn't claim tourJsonUrl.
    const wire = serializeDataset(
      fakeRow({ format: 'tour/json', data_ref: 'url:https://x.example/y.json' }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.tourJsonUrl).toBeUndefined()
  })

  it('omits tourJsonUrl when the resolver returns null (unsupported scheme)', () => {
    // A tour row with a scheme the resolver can't handle (e.g. a
    // misconfigured `vimeo:` data_ref) should leave tourJsonUrl
    // unset rather than emit a string that won't fetch.
    const wire = serializeDataset(
      fakeRow({ format: 'tour/json', data_ref: 'vimeo:123' }),
      emptyDecoration,
      fakeIdentity,
      passthroughResolver,
    )
    expect(wire.tourJsonUrl).toBeUndefined()
  })

  it('does not set tourJsonUrl on non-tour rows even when the resolver is present', () => {
    // The branch is gated on `format === 'tour/json'` — video and
    // image rows must never carry tourJsonUrl, since their assets
    // legitimately go through the manifest indirection.
    const wire = serializeDataset(
      fakeRow({ format: 'video/mp4', data_ref: 'url:https://example.com/v.mp4' }),
      emptyDecoration,
      fakeIdentity,
      passthroughResolver,
    )
    expect(wire.tourJsonUrl).toBeUndefined()
  })
})

describe('serializeDataset — Phase 3b columns', () => {
  // The three columns added in migration 0009: color_table_ref
  // (auxiliary asset URL, serialized verbatim) plus probing_info
  // and bounding_variables (JSON-stringified text in D1, parsed
  // to objects on the wire).
  it('emits colorTableLink from color_table_ref verbatim', () => {
    const wire = serializeDataset(
      fakeRow({ color_table_ref: 'https://example.org/colortable.png' }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.colorTableLink).toBe('https://example.org/colortable.png')
  })

  it('omits colorTableLink when color_table_ref is null', () => {
    const wire = serializeDataset(fakeRow({ color_table_ref: null }), emptyDecoration, fakeIdentity)
    expect(wire.colorTableLink).toBeUndefined()
  })

  it('parses probing_info JSON text on read', () => {
    const probing = {
      units: 'psu',
      minVal: 20,
      maxVal: 38,
      minPos: { x: 45, y: 99, XUnits: 'Pixels', YUnits: 'Pixels' },
      maxPos: { x: 277, y: 99, XUnits: 'Pixels', YUnits: 'Pixels' },
    }
    const wire = serializeDataset(
      fakeRow({ probing_info: JSON.stringify(probing) }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.probingInfo).toEqual(probing)
  })

  it('returns undefined for malformed probing_info JSON rather than 500-ing', () => {
    // The validator gates write-side shape, so the only way a row
    // ends up with malformed JSON here is an out-of-band DB edit.
    // We surface that as a missing field rather than a hard
    // serializer failure (the read endpoint stays available).
    const wire = serializeDataset(
      fakeRow({ probing_info: 'not json {' }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.probingInfo).toBeUndefined()
  })

  it('omits probing_info when the column is null (default state)', () => {
    const wire = serializeDataset(fakeRow({}), emptyDecoration, fakeIdentity)
    expect(wire.probingInfo).toBeUndefined()
  })
})

describe('serializeDataset — Phase 3d columns (non-global metadata)', () => {
  // Migration 0010 promoted bounding_variables (JSON text) to four
  // typed columns and added celestialBody / radiusMi / lonOrigin /
  // isFlippedInY for non-Earth + dateline-centered + flipped
  // datasets. Serializer surfaces them when populated, omits when
  // NULL so the common (Earth, global, prime-meridian, no-flip)
  // case stays terse on the wire.

  it('assembles boundingBox from all four bbox_* columns', () => {
    const wire = serializeDataset(
      fakeRow({ bbox_n: 52.621, bbox_s: 21.1381, bbox_w: -134.099, bbox_e: -60.9016 }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.boundingBox).toEqual({
      n: 52.621,
      s: 21.1381,
      w: -134.099,
      e: -60.9016,
    })
  })

  it('omits boundingBox if any corner is null (defensive — a partial bbox is useless)', () => {
    // A row with bbox_n / bbox_s / bbox_w populated but bbox_e
    // missing can't drive the SPA's regional projection — better
    // to drop the field than emit a half-box.
    const wire = serializeDataset(
      fakeRow({ bbox_n: 90, bbox_s: -90, bbox_w: -180, bbox_e: null }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.boundingBox).toBeUndefined()
  })

  it('omits boundingBox when all four corners are null (global dataset)', () => {
    const wire = serializeDataset(fakeRow({}), emptyDecoration, fakeIdentity)
    expect(wire.boundingBox).toBeUndefined()
  })

  it('surfaces celestialBody / radiusMi when populated (non-Earth row)', () => {
    const wire = serializeDataset(
      fakeRow({ celestial_body: 'Mars', radius_mi: 2106.1 }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.celestialBody).toBe('Mars')
    expect(wire.radiusMi).toBe(2106.1)
  })

  it('omits celestialBody / radiusMi when null (Earth default)', () => {
    const wire = serializeDataset(fakeRow({}), emptyDecoration, fakeIdentity)
    expect(wire.celestialBody).toBeUndefined()
    expect(wire.radiusMi).toBeUndefined()
  })

  it('omits celestialBody when the column is an empty / whitespace string (legacy data)', () => {
    // Defense in depth — the importer strips empties on the write
    // side, but if a row sneaked through with `celestial_body = ''`
    // we don't want to surface `celestialBody: ""` on the wire and
    // confuse the SPA's "omitted == Earth" convention.
    expect(
      serializeDataset(fakeRow({ celestial_body: '' }), emptyDecoration, fakeIdentity).celestialBody,
    ).toBeUndefined()
    expect(
      serializeDataset(fakeRow({ celestial_body: '   ' }), emptyDecoration, fakeIdentity).celestialBody,
    ).toBeUndefined()
  })

  it('surfaces lonOrigin when non-null (dateline-centered datasets)', () => {
    const wire = serializeDataset(
      fakeRow({ lon_origin: 180 }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.lonOrigin).toBe(180)
  })

  it('preserves lonOrigin = 0 explicitly (caller asked for prime meridian)', () => {
    // A row with lon_origin = 0 (vs NULL) means the publisher
    // explicitly set prime-meridian; we round-trip it rather than
    // collapsing 0 → undefined which would lose the publisher's
    // intent on the next read.
    const wire = serializeDataset(
      fakeRow({ lon_origin: 0 }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.lonOrigin).toBe(0)
  })

  it('surfaces isFlippedInY as true only when the column == 1', () => {
    const wire = serializeDataset(
      fakeRow({ is_flipped_in_y: 1 }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.isFlippedInY).toBe(true)
  })

  it('omits isFlippedInY when the column == 0 or null (no flip is the default)', () => {
    const zero = serializeDataset(
      fakeRow({ is_flipped_in_y: 0 }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(zero.isFlippedInY).toBeUndefined()
    const nullCase = serializeDataset(fakeRow({}), emptyDecoration, fakeIdentity)
    expect(nullCase.isFlippedInY).toBeUndefined()
  })

  it('serves playback_fps, which the tour frame-rate maths divides by', () => {
    // The column existed for a while without being served, so a tour
    // asking for a rate on a slow dataset divided by 30 and came out
    // wrong by the ratio between the two. Nothing on the client can
    // recover a field the wire never carries.
    const wire = serializeDataset(
      fakeRow({ playback_fps: 2 }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.playbackFps).toBe(2)
  })

  it('omits playbackFps when the column is null (30 is the default)', () => {
    const wire = serializeDataset(fakeRow({}), emptyDecoration, fakeIdentity)
    expect(wire.playbackFps).toBeUndefined()
  })
})

describe('serializeDataset — asset-ref resolution (3b/N)', () => {
  // After Phase 3b's migrate-r2-assets writes `r2:datasets/<id>/<asset>.<ext>`
  // to the *_ref columns, the serializer MUST resolve them back to
  // public HTTPS URLs before handing the row to the SPA. Otherwise
  // the browser tries to load `<img src="r2:...">` and the asset
  // 404s. Phase 3b/N added the AssetRefResolver callback parameter;
  // these tests pin the contract.
  const noaaThumbnail = 'https://d3sik7mbbzunjo.cloudfront.net/x/thumb.jpg'
  const r2Thumbnail = 'r2:datasets/DS_TEST/thumbnail.jpg'

  function r2Resolver(ref: string | null | undefined): string | null {
    if (!ref) return null
    if (ref.startsWith('r2:')) {
      return `https://video.example.com/${ref.slice('r2:'.length)}`
    }
    return ref
  }

  it('resolves r2: asset refs to public URLs via the callback', () => {
    const wire = serializeDataset(
      fakeRow({
        thumbnail_ref: r2Thumbnail,
        legend_ref: 'r2:datasets/DS_TEST/legend.png',
        caption_ref: 'r2:datasets/DS_TEST/caption.vtt',
        color_table_ref: 'r2:datasets/DS_TEST/color-table.png',
      }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      r2Resolver,
    )
    expect(wire.thumbnailLink).toBe('https://video.example.com/datasets/DS_TEST/thumbnail.jpg')
    expect(wire.legendLink).toBe('https://video.example.com/datasets/DS_TEST/legend.png')
    expect(wire.closedCaptionLink).toBe('https://video.example.com/datasets/DS_TEST/caption.vtt')
    expect(wire.colorTableLink).toBe('https://video.example.com/datasets/DS_TEST/color-table.png')
  })

  it('sends the legend’s description only beside a legend', () => {
    const send = (row: Parameters<typeof fakeRow>[0]) => serializeDataset(fakeRow(row), emptyDecoration, fakeIdentity, undefined, r2Resolver).legendDescription
    expect(send({ legend_ref: 'https://x.example/l.png', legend_description: 'Red: 5.' })).toBe('Red: 5.')
    expect(send({ legend_ref: 'https://x.example/l.png', legend_description: ' ' })).toBeUndefined()
    // Old Second Life scripts read the start of the record by bytes.
    const keys = Object.keys(serializeDataset(fakeRow({}), emptyDecoration, fakeIdentity, undefined, r2Resolver))
    expect(keys.indexOf('legendDescription')).toBeGreaterThan(keys.indexOf('createdAt'))
    expect(send({ legend_ref: null, legend_description: 'Red: 5.' })).toBeUndefined()
    expect(send({ legend_ref: 'https://x.example/l.png' })).toBeUndefined()
  })

  it('passes bare https URLs through unchanged (pre-migration rows)', () => {
    const wire = serializeDataset(
      fakeRow({
        thumbnail_ref: noaaThumbnail,
        legend_ref: 'https://d3sik7mbbzunjo.cloudfront.net/x/legend.png',
      }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      r2Resolver,
    )
    expect(wire.thumbnailLink).toBe(noaaThumbnail)
    expect(wire.legendLink).toBe('https://d3sik7mbbzunjo.cloudfront.net/x/legend.png')
  })

  it('drops a stored auxiliary ref that does not resolve to an http(s) URL', () => {
    // Rows written before the publish API validated these refs can hold
    // anything; the resolver passes non-r2 values through verbatim.
    const wire = serializeDataset(
      fakeRow({
        thumbnail_ref: 'javascript:alert(1)',
        legend_ref: 'https://example.org/a.png" onerror="alert(1)',
        caption_ref: '&#x6a;avascript:alert(1)',
        color_table_ref: 'vimeo:123',
      }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      r2Resolver,
    )
    expect(wire.thumbnailLink).toBeUndefined()
    expect(wire.legendLink).toBeUndefined()
    expect(wire.closedCaptionLink).toBeUndefined()
    expect(wire.colorTableLink).toBeUndefined()
  })

  it('serves a single quote in a link percent-encoded', () => {
    const wire = serializeDataset(
      fakeRow({ thumbnail_ref: "https://upload.wikimedia.org/a/Earth's_City_Lights.jpg" }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      r2Resolver,
    )
    expect(wire.thumbnailLink).toBe('https://upload.wikimedia.org/a/Earth%27s_City_Lights.jpg')
  })

  it('omits fields when null even with the resolver bound', () => {
    const wire = serializeDataset(
      fakeRow({
        thumbnail_ref: null,
        legend_ref: null,
        caption_ref: null,
        color_table_ref: null,
      }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      r2Resolver,
    )
    expect(wire.thumbnailLink).toBeUndefined()
    expect(wire.legendLink).toBeUndefined()
    expect(wire.closedCaptionLink).toBeUndefined()
    expect(wire.colorTableLink).toBeUndefined()
  })

  it('omits fields when the resolver itself returns null (orphaned r2: ref with no R2_PUBLIC_BASE)', () => {
    // Production behavior when R2_PUBLIC_BASE is unset and the row
    // is on r2: — `resolveAssetRef` returns null. Better to omit
    // the field entirely than to send the unrenderable r2: string
    // to the SPA.
    const nullingResolver = () => null
    const wire = serializeDataset(
      fakeRow({ thumbnail_ref: r2Thumbnail }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      nullingResolver,
    )
    expect(wire.thumbnailLink).toBeUndefined()
  })

  it('resolves r2: runTourOnLoad refs (Phase 3c)', () => {
    // Phase 3c/B migrates run_tour_on_load from NOAA CloudFront
    // to `r2:tours/<id>/tour.json`. The serializer must flip
    // that to a fetchable URL — same resolver, same contract as
    // the *_ref columns from 3b/N.
    const wire = serializeDataset(
      fakeRow({ run_tour_on_load: 'r2:tours/DS_TEST/tour.json' }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      r2Resolver,
    )
    expect(wire.runTourOnLoad).toBe('https://video.example.com/tours/DS_TEST/tour.json')
  })

  it('passes bare https runTourOnLoad through unchanged (pre-3c rows)', () => {
    const wire = serializeDataset(
      fakeRow({
        run_tour_on_load: 'https://d3sik7mbbzunjo.cloudfront.net/extras/foo/tour.json',
      }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      r2Resolver,
    )
    expect(wire.runTourOnLoad).toBe(
      'https://d3sik7mbbzunjo.cloudfront.net/extras/foo/tour.json',
    )
  })

  it('omits runTourOnLoad when the resolver returns null', () => {
    // Same fail-soft posture as the *_ref columns: an r2: ref
    // with no R2_PUBLIC_BASE produces null; we drop the field
    // rather than send an unfetchable string to the SPA.
    const nullingResolver = () => null
    const wire = serializeDataset(
      fakeRow({ run_tour_on_load: 'r2:tours/DS_TEST/tour.json' }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      nullingResolver,
    )
    expect(wire.runTourOnLoad).toBeUndefined()
  })

  it('with no resolver, passes http(s) refs through and omits an unresolved r2: ref', () => {
    // Existing tests don't pass a resolver, and every production
    // route does. An auxiliary link is served only as an http(s) URL,
    // so an `r2:` string nothing resolved (unrenderable anyway) is
    // omitted rather than served verbatim.
    const wire = serializeDataset(
      fakeRow({ thumbnail_ref: r2Thumbnail, legend_ref: 'https://d3sik7mbbzunjo.cloudfront.net/x/legend.png' }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.thumbnailLink).toBeUndefined()
    expect(wire.legendLink).toBe('https://d3sik7mbbzunjo.cloudfront.net/x/legend.png')
  })
})

describe('serializeDataset — frames envelope (3pg/A)', () => {
  const DS = '01HXAAAAAAAAAAAAAAAAAAAAAA'
  const UP = '01HYAAAAAAAAAAAAAAAAAAAAAA'
  const FRAMES_REF = `r2:uploads/${DS}/${UP}/source_filenames.json`
  // The dataset-level urlTemplate now points at the /frames/{index}
  // redirect endpoint (content-addressed frames have no direct-R2
  // {index} template); the resolver builds it from (datasetId, baseUrl).
  const tmpl = (datasetId: string) =>
    `https://test.example.com/api/v1/datasets/${datasetId}/frames/{index}`
  const stubFramesResolver = (datasetId: string, baseUrl: string) =>
    `${baseUrl.replace(/\/$/, '')}/api/v1/datasets/${datasetId}/frames/{index}`

  it('omits frames when frame_count is null (legacy video / non-sequence row)', () => {
    const wire = serializeDataset(
      fakeRow(),
      emptyDecoration,
      fakeIdentity,
      undefined,
      undefined,
      stubFramesResolver,
    )
    expect(wire.frames).toBeUndefined()
  })

  it('populates frames when frame_count, frame_extension, and ref are all set', () => {
    const wire = serializeDataset(
      fakeRow({
        id: DS,
        format: 'video/mp4',
        frame_count: 240,
        frame_extension: 'png',
        frame_source_filenames_ref: FRAMES_REF,
        source_digest: 'sha256:' + 'a'.repeat(64),
      }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      undefined,
      stubFramesResolver,
    )
    expect(wire.frames).toEqual({
      count: 240,
      urlTemplate: tmpl(DS),
      framesDigest: 'sha256:' + 'a'.repeat(64),
    })
  })

  it('omits framesDigest when source_digest is null but still emits the envelope', () => {
    // Pre-3pf rows that get retroactively flagged could plausibly
    // arrive here without source_digest; the envelope is still
    // useful for the per-frame URL template.
    const wire = serializeDataset(
      fakeRow({
        frame_count: 5,
        frame_extension: 'png',
        frame_source_filenames_ref: FRAMES_REF,
        source_digest: null,
      }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      undefined,
      stubFramesResolver,
    )
    expect(wire.frames).toEqual({ count: 5, urlTemplate: tmpl('DS_TEST') })
  })

  it('omits frames when no resolver is supplied (legacy call sites pre-3pg)', () => {
    // Backwards compat: every test fixture in this file that pre-
    // dates 3pg/A skips the resolver arg. A frames row with no
    // resolver passed must NOT throw or emit a partial envelope.
    const wire = serializeDataset(
      fakeRow({
        frame_count: 5,
        frame_extension: 'png',
        frame_source_filenames_ref: FRAMES_REF,
      }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.frames).toBeUndefined()
  })

  it('omits frames when the resolver returns null (R2_PUBLIC_BASE unbound)', () => {
    const wire = serializeDataset(
      fakeRow({
        frame_count: 5,
        frame_extension: 'png',
        frame_source_filenames_ref: FRAMES_REF,
      }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      undefined,
      () => null,
    )
    expect(wire.frames).toBeUndefined()
  })

  it('omits frames when frame_extension is null even with a non-null count', () => {
    // The schema requires the three columns to land atomically via
    // clearTranscoding; a row with mixed nulls would indicate a
    // hand-edit. Refuse to emit a partial envelope.
    const wire = serializeDataset(
      fakeRow({
        frame_count: 5,
        frame_extension: null,
        frame_source_filenames_ref: FRAMES_REF,
      }),
      emptyDecoration,
      fakeIdentity,
      undefined,
      undefined,
      stubFramesResolver,
    )
    expect(wire.frames).toBeUndefined()
  })
})

describe('data-encoded video (renderEncoding / colorScale)', () => {
  const SCALE = JSON.stringify({
    stops: [
      { t: 0, rgba: [0, 0, 0, 0] },
      { t: 1, rgba: [255, 0, 0, 255] },
    ],
    vmin: 0,
    vmax: 50,
    units: 'mg m-2',
    transparentRange: 12 / 256,
  })

  it('serializes the pair when both halves are valid', () => {
    const wire = serializeDataset(
      fakeRow({ render_encoding: 'data-luma', color_scale: SCALE }),
      emptyDecoration,
      fakeIdentity,
    )
    expect(wire.renderEncoding).toBe('data-luma')
    const scale = wire.colorScale as { vmin: number; vmax: number; units: string; stops: unknown[] }
    expect(scale.vmin).toBe(0)
    expect(scale.vmax).toBe(50)
    expect(scale.units).toBe('mg m-2')
    expect(scale.stops).toHaveLength(2)
  })

  it('omits both when the row is a legacy picture', () => {
    // This is the backwards-compatibility guarantee at the wire:
    // a row that predates the columns serializes exactly as before.
    const wire = serializeDataset(fakeRow(), emptyDecoration, fakeIdentity)
    expect(wire.renderEncoding).toBeUndefined()
    expect(wire.colorScale).toBeUndefined()
  })

  it.each([
    ['an encoding with no sidecar', { render_encoding: 'data-luma', color_scale: null }],
    ['a sidecar with no encoding', { render_encoding: null, color_scale: SCALE }],
    ['an unknown encoding', { render_encoding: 'data-rgb', color_scale: SCALE }],
    ['a malformed sidecar', { render_encoding: 'data-luma', color_scale: '{nope' }],
    ['a sidecar with one stop', { render_encoding: 'data-luma', color_scale: '{"stops":[],"vmin":0,"vmax":1}' }],
  ])('serves %s as a plain picture', (_label, over) => {
    // All-or-nothing. A half-written row degrades to raw grayscale
    // rather than to confidently-wrong colours, and the client is
    // never handed an encoding it cannot interpret.
    const wire = serializeDataset(fakeRow(over), emptyDecoration, fakeIdentity)
    expect(wire.renderEncoding).toBeUndefined()
    expect(wire.colorScale).toBeUndefined()
  })
})

describe('serializeDataset — what the Second Life globe scripts read', () => {
  // scripts/second-life-probe/terraviz-globe.lsl reads only the first
  // CHECK_MAX bytes of GET /api/v1/datasets/:id, since a whole record can
  // cost an LSL script twice its size in memory, and the exhibit's globe
  // script, which once had this check, ran out of memory in-world with
  // web replies in hand and now makes no request at all. It cuts that
  // at `,"format":"`, parses what is before as an object of id, slug and
  // title, and reads the format after it to refuse anything but an image
  // or a video. So it depends on this field order, which is not part of
  // the published contract (docs/protocol/README.md). This pins it: a
  // reorder that fails here needs the script changed with it.
  // The exhibit's info script leans on the order further down the record,
  // which scripts/second-life-exhibit/exhibit.test.ts pins.
  it.each([
    'scripts/second-life-probe/terraviz-globe.lsl',
  ])('puts id, slug, title and format first, inside what %s reads', script => {
    const source = readFileSync(resolve(process.cwd(), script), 'utf8')
    const max = Number(source.match(/^integer\s+CHECK_MAX\s*=\s*(\d+);/m)?.[1])
    expect(max).toBeGreaterThan(0)
    expect(source).toContain('[HTTP_BODY_MAXLENGTH, CHECK_MAX]')
    // The longest title and slug the validators allow, at three bytes a
    // character, the most a JavaScript string's code unit can cost.
    const title = '€'.repeat(200)
    const slug = `s${'a'.repeat(63)}`
    const wire = serializeDataset(
      fakeRow({ id: '01KQG611HF8YXJNRBEHT0757KT', slug, title, format: 'tour/json' }),
      emptyDecoration,
      fakeIdentity,
      passthroughResolver,
    )
    // What the route sends: functions/api/v1/datasets/[id].ts.
    const head = new TextDecoder().decode(new TextEncoder().encode(JSON.stringify(wire)).slice(0, max))
    const cut = head.indexOf(',"format":"')
    expect(cut).toBeGreaterThan(0)
    expect(JSON.parse(`${head.slice(0, cut)}}`)).toEqual({ id: '01KQG611HF8YXJNRBEHT0757KT', slug, title })
    expect(head.slice(cut + ',"format":"'.length)).toMatch(/^tour\/json"/)
  })
})

describe('serializeDataset — the data notice', () => {
  const notice = {
    notice_label: 'RESEARCH PURPOSES ONLY',
    notice_text: 'PLEASE NOTE: This dataset is for RESEARCH PURPOSES ONLY.',
    notice_lang: 'en',
    notice_icon: 'research',
  }

  it('serves the resolved notice', () => {
    expect(serializeDataset(fakeRow(notice), emptyDecoration, fakeIdentity).dataNotice).toEqual({
      text: notice.notice_text,
      label: notice.notice_label,
      lang: 'en',
      icon: 'research',
    })
  })

  it('omits the field, not nulls it, when the row resolves to no notice', () => {
    for (const over of [
      {},
      { notice_label: null, notice_text: null, notice_lang: null, notice_icon: null },
    ]) {
      const wire = JSON.parse(JSON.stringify(serializeDataset(fakeRow(over), emptyDecoration, fakeIdentity)))
      expect(Object.keys(wire)).not.toContain('dataNotice')
    }
  })

  it('is the last key of the record, after every object the record can carry', () => {
    // Rezzed Second Life scripts read a record by byte position; a
    // 600-character notice earlier in it would push the fields they read
    // out of their budgets (docs/DATA_DISCLAIMER_PLAN.md, "Last in the
    // record"). scripts/second-life-exhibit/exhibit.test.ts pins it too.
    const wire = serializeDataset(
      fakeRow({ ...notice, abstract: 'An abstract.', bbox_n: 10, bbox_s: 0, bbox_w: 0, bbox_e: 10 }),
      { ...emptyDecoration, keywords: ['k'], tags: ['t'] },
      fakeIdentity,
    )
    const keys = Object.keys(JSON.parse(JSON.stringify(wire)))
    expect(keys[keys.length - 1]).toBe('dataNotice')
    expect(keys.indexOf('enriched')).toBeGreaterThan(-1)
  })

  it('never puts the assignment or the decision on the wire', () => {
    const wire = serializeDataset(
      fakeRow({
        ...notice,
        data_notice_id: 'NOTICE-ID-SENTINEL',
        data_notice_decided_at: '2026-02-01T00:00:00.000Z',
        data_notice_decided_by: 'PUBLISHER-SENTINEL',
      }),
      emptyDecoration,
      fakeIdentity,
    )
    const text = JSON.stringify(wire)
    for (const leak of ['NOTICE-ID-SENTINEL', 'PUBLISHER-SENTINEL', '2026-02-01', 'decided', 'data_notice', 'notice_']) {
      expect(text, leak).not.toContain(leak)
    }
  })

  it('serves no notice, never a partial one, when the stored value no longer passes', () => {
    for (const over of [
      { notice_text: '   ' },
      { notice_text: 'x'.repeat(601) },
      { notice_text: 'two\nlines' },
      { notice_label: 'x'.repeat(41) },
      { notice_lang: 'not a tag' },
    ]) {
      expect(serializeDataset(fakeRow({ ...notice, ...over }), emptyDecoration, fakeIdentity).dataNotice).toBeUndefined()
    }
  })

  it('serves an icon it does not know as the default, and keeps the notice', () => {
    expect(
      serializeDataset(fakeRow({ ...notice, notice_icon: 'triangle' }), emptyDecoration, fakeIdentity).dataNotice?.icon,
    ).toBe('notice')
  })
})

describe('groupCategories', () => {
  // A facet name is publisher text. On an object literal, each of these
  // reads an inherited member rather than `undefined`, and grouping by
  // `out[facet] ?? []` called `push` on it and threw — which took down
  // /api/v1/catalog for every visitor.
  const INHERITED = ['toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'constructor', '__proto__']

  it.each(INHERITED)('keeps a facet named %s as an ordinary own key', facet => {
    const out = groupCategories([
      { facet, value: 'a' },
      { facet: 'Theme', value: 'Climate' },
      { facet, value: 'b' },
    ])
    expect(Object.keys(out)).toEqual([facet, 'Theme'])
    expect(Object.getOwnPropertyDescriptor(out, facet)?.value).toEqual(['a', 'b'])
    expect(JSON.parse(JSON.stringify(out))).toEqual(JSON.parse(`{"${facet}":["a","b"],"Theme":["Climate"]}`))
  })

  // `__proto__` in particular must not have become the object's
  // prototype on the way through.
  it('returns a plain object whose prototype is untouched', () => {
    const out = groupCategories([{ facet: '__proto__', value: 'x' }])
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
  })

  it('reaches the wire through serializeDataset', () => {
    const wire = serializeDataset(
      fakeRow(),
      { ...emptyDecoration, categories: [{ facet: 'toString', value: 'x' }] },
      fakeIdentity,
    )
    expect(JSON.parse(JSON.stringify(wire.enriched?.categories))).toEqual({ toString: ['x'] })
  })
})

describe('serializeDataset — the volume (Phase 4a)', () => {
  // A volume row: the companion is a data-luma video over the layout's
  // box, and the four 0063 columns hold the atlas.
  const companion = {
    format: 'video/mp4',
    data_ref: 'r2:videos/VOL/companion/master.m3u8',
    render_encoding: 'data-luma',
    color_scale: JSON.stringify({ ...VOLUME_SCALE, vmax: 5e-4, units: 'kg m-2' }),
    ...VOLUME_ROW_BOX,
  }
  const volumeRow = (over: Partial<DatasetRow> = {}) => fakeRow({ ...companion, ...volumeColumns(), ...over })
  const r2Resolver = (ref: string | null | undefined) =>
    ref?.startsWith('r2:') ? `https://assets.example.org/${ref.slice(3)}` : ref ?? null
  const json = (v: unknown) => JSON.parse(JSON.stringify(v)) as Record<string, unknown>

  it('serves the atlas link, codec, parsed layout and own scale', () => {
    const wire = serializeDataset(volumeRow(), emptyDecoration, fakeIdentity)
    expect(wire.volume).toEqual({
      atlasLink: VOLUME_ATLAS_URL,
      codec: VOLUME_CODEC,
      layout: parseVolumeLayout(volumeLayoutJson()),
      colorScale: VOLUME_SCALE,
    })
  })

  it('resolves an r2: atlas to an absolute URL through the asset resolver, and omits one that does not resolve', () => {
    const row = volumeRow({ volume_ref: 'r2:videos/VOL/atlas/master.m3u8' })
    expect(serializeDataset(row, emptyDecoration, fakeIdentity, undefined, r2Resolver).volume?.atlasLink)
      .toBe('https://assets.example.org/videos/VOL/atlas/master.m3u8')
    // No resolver, or one with no public base bound: no URL, no volume.
    expect(serializeDataset(row, emptyDecoration, fakeIdentity).volume).toBeUndefined()
    expect(serializeDataset(row, emptyDecoration, fakeIdentity, undefined, () => null).volume).toBeUndefined()
    // An empty key would resolve to the bucket's root.
    expect(serializeDataset(volumeRow({ volume_ref: 'r2:' }), emptyDecoration, fakeIdentity, undefined, r2Resolver).volume)
      .toBeUndefined()
  })

  it.each([
    ['no atlas', { volume_ref: null }],
    ['a Vimeo atlas, which is an ABR ladder', { volume_ref: 'vimeo:123' }],
    ['a Stream atlas, which is an ABR ladder', { volume_ref: 'stream:abc' }],
    ['a bare URL, outside data_ref’s vocabulary', { volume_ref: VOLUME_ATLAS_URL }],
    ['a url: ref to another scheme', { volume_ref: 'url:javascript:alert(1)' }],
    ['a url: ref a client could not quote', { volume_ref: 'url:https://a.example/x"onerror=1' }],
    ['an atlas that is an MP4, not a playlist', { volume_ref: 'url:https://a.example/atlas.mp4' }],
    ['a link with no host', { volume_ref: 'url:https:///master.m3u8' }],
    ['a link with a port out of range', { volume_ref: 'url:https://h:99999/master.m3u8' }],
    ['a link past the reader’s cap', { volume_ref: `url:https://a.example/${'x'.repeat(2048)}/master.m3u8` }],
    ['no codec', { volume_codec: null }],
    ['a codec list', { volume_codec: 'avc1.640033, mp4a.40.2' }],
    ['no layout', { volume_layout: null }],
    ['a layout that is not JSON', { volume_layout: '{' }],
    ['a version-2 layout', { volume_layout: JSON.stringify(volumeLayoutJson({ version: 2 })) }],
    ['a layout past the 16 KB cap', { volume_layout: JSON.stringify(volumeLayoutJson({ pad: 'x'.repeat(16_400) })) }],
    ['no scale', { volume_color_scale: null }],
    ['a scale that does not parse', { volume_color_scale: '{"stops":[],"vmin":0,"vmax":1}' }],
    ['a scale past its cap', { volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, pad: 'x'.repeat(16_400) }) }],
    ['a value volume whose scale does not start at 0', { volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, vmin: 1e-9 }) }],
    ['a row with no box', { bbox_n: null }],
    ['a box edited after packing', { bbox_e: -61 }],
    ['a row on another body', { celestial_body: 'Mars' }],
    ['a rate that does not divide 30', { playback_fps: 7 }],
    ['a rate so small the hold count overflows', { playback_fps: 1e-307 }],
    ['two frames a timestep at the default 30 fps', { volume_layout: JSON.stringify(twoFrameLayoutJson()) }],
  ])('omits the volume for %s, and serves the companion unchanged', (_label, over) => {
    const wire = serializeDataset(volumeRow(over as Partial<DatasetRow>), emptyDecoration, fakeIdentity)
    expect(wire.volume).toBeUndefined()
    expect('volume' in json(wire)).toBe(false)
    expect(wire.renderEncoding).toBe('data-luma')
    expect(wire.dataLink).toBe('/api/v1/datasets/DS_TEST/manifest')
  })

  it.each([
    ['an image', { format: 'image/png' }],
    ['a tour', { format: 'tour/json' }],
    ['a picture video, not data-encoded', { render_encoding: null }],
    ['a data-encoded video whose own scale does not parse', { color_scale: '{' }],
  ])('omits the volume over a companion that is %s', (_label, over) => {
    const wire = serializeDataset(volumeRow(over as Partial<DatasetRow>), emptyDecoration, fakeIdentity)
    expect(wire.volume).toBeUndefined()
    expect('volume' in json(wire)).toBe(false)
  })

  it('serves a palette volume whose scale does not start at 0', () => {
    const row = volumeRow({
      volume_layout: JSON.stringify(volumeLayoutJson({ extinction: 'palette' })),
      volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, vmin: 200, vmax: 320, units: 'K' }),
    })
    expect(serializeDataset(row, emptyDecoration, fakeIdentity).volume?.layout?.extinction).toBe('palette')
  })

  it('serves a volume over two frames once the rate divides 30 across them', () => {
    const row = volumeRow({ volume_layout: JSON.stringify(twoFrameLayoutJson()), playback_fps: 15 })
    expect(serializeDataset(row, emptyDecoration, fakeIdentity).volume?.layout?.framesPerStep).toBe(2)
  })

  it('reads an empty or Earth body as Earth, as the app does', () => {
    for (const celestial_body of ['', '   ', 'Earth']) {
      expect(serializeDataset(volumeRow({ celestial_body }), emptyDecoration, fakeIdentity).volume).toBeDefined()
    }
  })

  it('serves the parse, never null: absent optionals are omitted and a bad block dropped', () => {
    const layout = volumeLayoutJson({ surfaceTile: { at: { frame: 0, slot: 15 }, vmin: 9, vmax: 1 } })
    layout.tile = { ...(layout.tile as object), transposed: false }
    delete layout.nearSurface
    delete layout.defaultExaggeration
    delete layout.extinction
    const wire = serializeDataset(volumeRow({ volume_layout: JSON.stringify(layout) }), emptyDecoration, fakeIdentity)
    const sent = json(wire).volume as { layout: Record<string, unknown> }
    expect(JSON.stringify(sent)).not.toContain('null')
    for (const key of ['nearSurface', 'defaultExaggeration', 'extinction', 'surfaceTile', 'pressure', 'header']) {
      expect(key in sent.layout, key).toBe(false)
    }
    expect('transposed' in (sent.layout.tile as object)).toBe(false)
  })

  it('never throws, whatever the columns hold', () => {
    for (const over of [
      { volume_layout: 'null' },
      { volume_layout: '[]' },
      { volume_layout: '"string"' },
      { volume_layout: JSON.stringify({ ...volumeLayoutJson(), levels: 'many' }) },
      { volume_color_scale: '1e999' },
      { volume_codec: 'x'.repeat(10_000) },
      { volume_ref: 'r2:' },
      { volume_ref: 'url:' },
    ]) {
      expect(() => serializeDataset(volumeRow(over), emptyDecoration, fakeIdentity)).not.toThrow()
    }
  })

  it('changes no other field: a reader that ignores it reads the companion it always did', () => {
    // The gate of docs/VOLUMETRIC_PHASE4_PLAN.md 4a. Every key but
    // `volume` is the same, with the same value, as the same row with
    // no volume, so an old reader is shown exactly the 2D dataset.
    const without = json(serializeDataset(fakeRow(companion), emptyDecoration, fakeIdentity))
    const withVolume = json(serializeDataset(volumeRow(), emptyDecoration, fakeIdentity))
    expect(withVolume.volume).toBeDefined()
    const { volume: _volume, ...rest } = withVolume
    expect(rest).toEqual(without)
    expect(Object.keys(rest)).toEqual(Object.keys(without))
  })

  it('sits after every other object and before the notice, which stays last', () => {
    const wire = serializeDataset(
      volumeRow({
        abstract: 'An abstract.',
        notice_label: 'RESEARCH PURPOSES ONLY',
        notice_text: 'For research purposes only.',
        notice_lang: 'en',
        notice_icon: 'research',
      }),
      { ...emptyDecoration, keywords: ['k'] },
      fakeIdentity,
    )
    const keys = Object.keys(json(wire))
    expect(keys.slice(-3)).toEqual(['enriched', 'volume', 'dataNotice'])
    expect(keys.indexOf('volume')).toBeGreaterThan(keys.indexOf('createdAt'))
  })
})

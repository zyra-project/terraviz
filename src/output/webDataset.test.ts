// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it, vi } from 'vitest'
import {
  WebDatasetError,
  fetchNoticeState,
  fetchOutputNoticePolicy,
  fetchWebDataset,
  imageCandidates,
  overlayFromRecord,
  pickVariant,
  type WebDataset,
} from './webDataset'
import { parseColorScale } from '../types/color-scale'
import { toDisplayUnits } from '../types/unit-scale'
import { parseWireVolume } from '../types/volume-wire'
import { VOLUME_ATLAS_URL, VOLUME_BOX, VOLUME_CODEC, VOLUME_SCALE, volumeLayoutJson } from '../types/volume-wire.test-fixtures'

const ID = '01KQG611HF8YXJNRBEHT0757KT'

/** Production's record and manifest for this dataset, trimmed. */
const VIDEO_RECORD = {
  id: ID,
  slug: 'hurricane-season-2024',
  title: 'Hurricane Season - 2024',
  format: 'video/mp4',
  dataLink: `/api/v1/datasets/${ID}/manifest`,
  startTime: '2024-06-01T12:00:00Z',
  endTime: '2024-11-30T12:00:00Z',
}
const VIDEO_MANIFEST = {
  kind: 'video',
  id: ID,
  title: '',
  duration: 0,
  hls: `https://video.zyra-project.org/videos/${ID}/master.m3u8`,
  files: [],
}

const COLOR_SCALE = {
  stops: [
    { t: 0, rgba: [0, 0, 0, 0] },
    { t: 1, rgba: [255, 0, 0, 255] },
  ],
  vmin: 0,
  vmax: 50,
  units: 'mg m-2',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** A node that answers the two paths this module asks for. */
function node(record: unknown, manifest: unknown, status = { record: 200, manifest: 200 }) {
  return vi.fn(async (url: string) =>
    url.endsWith('/manifest') ? json(manifest, status.manifest) : json(record, status.record),
  )
}

/** `fetchWebDataset` for a dataset the page shows, never refused. */
async function fetchShown(...args: Parameters<typeof fetchWebDataset>): Promise<WebDataset> {
  const found = await fetchWebDataset(...args)
  if (found.refused) throw new Error('refused')
  return found
}

describe('fetchWebDataset', () => {
  it('builds the MirroredDataset a desktop output would be handed', async () => {
    const fetchFn = node(VIDEO_RECORD, VIDEO_MANIFEST)
    const { dataset: ds, alternateUrls } = await fetchShown(ID, { frameWidth: 2048, fetchFn })
    expect(fetchFn).toHaveBeenCalledWith(`/api/v1/datasets/${ID}`, expect.anything())
    expect(fetchFn).toHaveBeenCalledWith(`/api/v1/datasets/${ID}/manifest`, expect.anything())
    expect(alternateUrls).toEqual([])
    expect(ds).toEqual({
      id: ID,
      url: VIDEO_MANIFEST.hls,
      kind: 'video',
      overlay: {
        boundingBox: { n: 90, s: -90, w: -180, e: 180 },
        lonOrigin: undefined,
        isFlippedInY: undefined,
        celestialBody: undefined,
        colorScale: undefined,
        datasetId: ID,
        datasetTitle: 'Hurricane Season - 2024',
      },
      startTime: '2024-06-01T12:00:00Z',
      endTime: '2024-11-30T12:00:00Z',
    })
  })

  it("shows a volume row's companion and nothing else", async () => {
    // The output page draws no volume (docs/VOLUMETRIC_PHASE4_PLAN.md 4a):
    // a record that carries one builds the same dataset as one without.
    // The volume is one the app's reader accepts, so this fails if the
    // page ever starts honouring volumes, not only if it parses badly.
    const companion = {
      ...VIDEO_RECORD,
      renderEncoding: 'data-luma',
      colorScale: COLOR_SCALE,
      boundingBox: { ...VOLUME_BOX },
    }
    const volume = { atlasLink: VOLUME_ATLAS_URL, codec: VOLUME_CODEC, layout: volumeLayoutJson(), colorScale: VOLUME_SCALE }
    expect(parseWireVolume(volume, {
      boundingBox: companion.boundingBox,
      playbackFps: undefined,
      celestialBody: undefined,
      format: companion.format,
      renderEncoding: companion.renderEncoding,
    })).not.toBeNull()
    const plain = await fetchShown(ID, { frameWidth: 2048, fetchFn: node(companion, VIDEO_MANIFEST) })
    const withVolume = await fetchShown(ID, { frameWidth: 2048, fetchFn: node({ ...companion, volume }, VIDEO_MANIFEST) })
    expect(withVolume).toEqual(plain)
    expect(JSON.stringify(withVolume)).not.toContain('atlas')
  })

  it('takes a node on another origin when given one', async () => {
    const fetchFn = node(VIDEO_RECORD, VIDEO_MANIFEST)
    await fetchWebDataset(ID, { frameWidth: 2048, fetchFn, apiBase: 'https://node.example' })
    expect(fetchFn).toHaveBeenCalledWith(`https://node.example/api/v1/datasets/${ID}`, expect.anything())
  })

  it('plays a single file when the manifest has no HLS stream', async () => {
    const manifest = {
      ...VIDEO_MANIFEST,
      hls: '',
      files: [
        { quality: '720p', width: 1280, link: 'https://v.example/720.mp4' },
        { quality: '1080p', width: 1920, link: 'https://v.example/1080.mp4' },
      ],
    }
    const { dataset: ds } = await fetchShown(ID, { frameWidth: 2048, fetchFn: node(VIDEO_RECORD, manifest) })
    expect(ds.url).toBe('https://v.example/1080.mp4')
  })

  it('falls back from the stream to the single file, as the main app does', async () => {
    const manifest = { ...VIDEO_MANIFEST, files: [{ quality: '1080p', width: 1920, link: 'https://v.example/1080.mp4' }] }
    const { dataset: ds, alternateUrls } = await fetchShown(ID, { frameWidth: 2048, fetchFn: node(VIDEO_RECORD, manifest) })
    expect(ds.url).toBe(VIDEO_MANIFEST.hls)
    expect(alternateUrls).toEqual(['https://v.example/1080.mp4'])
  })

  it('picks the image variant the frame can use', async () => {
    const record = { ...VIDEO_RECORD, format: 'image/jpg', startTime: undefined, endTime: undefined }
    const manifest = {
      kind: 'image',
      variants: [
        { width: 4096, url: 'https://i.example/4096.jpg' },
        { width: 1024, url: 'https://i.example/1024.jpg' },
        { width: 2048, url: 'https://i.example/2048.jpg' },
      ],
      fallback: 'https://i.example/original.jpg',
    }
    const at = (w: number) => fetchShown(ID, { frameWidth: w, fetchFn: node(record, manifest) })
    expect((await at(2048)).dataset.url).toBe('https://i.example/2048.jpg')
    expect((await at(1500)).dataset.url).toBe('https://i.example/2048.jpg')
    expect((await at(8192)).dataset.url).toBe('https://i.example/4096.jpg')
    const { dataset: ds, alternateUrls } = await at(2048)
    expect(ds.kind).toBe('image')
    expect(ds.startTime).toBeNull()
    // The rest, for when the picked one is not there.
    expect(alternateUrls).toEqual([
      'https://i.example/4096.jpg',
      'https://i.example/1024.jpg',
      'https://i.example/original.jpg',
    ])
  })

  it('falls back to the original image when there are no variants', async () => {
    const record = { ...VIDEO_RECORD, format: 'image/png' }
    const manifest = { kind: 'image', variants: [], fallback: 'https://i.example/original.png' }
    expect((await fetchShown(ID, { frameWidth: 2048, fetchFn: node(record, manifest) })).dataset.url).toBe(
      'https://i.example/original.png',
    )
  })

  it('refuses a tour, which has nothing to put on a sphere', async () => {
    const fetchFn = node({ ...VIDEO_RECORD, format: 'tour/json' }, {})
    await expect(fetchWebDataset(ID, { frameWidth: 2048, fetchFn })).rejects.toMatchObject({ failure: 'not_playable' })
    // Refused before the manifest is asked for.
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('says not_found for a dataset the node does not have', async () => {
    const fetchFn = node({ error: 'not_found' }, {}, { record: 404, manifest: 200 })
    const err = await fetchWebDataset(ID, { frameWidth: 2048, fetchFn }).catch(e => e)
    expect(err).toBeInstanceOf(WebDatasetError)
    expect(err.failure).toBe('not_found')
  })

  it('says http for any other failure', async () => {
    const fetchFn = node(VIDEO_RECORD, {}, { record: 200, manifest: 503 })
    await expect(fetchWebDataset(ID, { frameWidth: 2048, fetchFn })).rejects.toMatchObject({ failure: 'http' })
  })

  it('refuses a manifest that disagrees with the record about what it is', async () => {
    const fetchFn = node(VIDEO_RECORD, { kind: 'image', variants: [] })
    await expect(fetchWebDataset(ID, { frameWidth: 2048, fetchFn })).rejects.toMatchObject({ failure: 'bad_response' })
  })

  it('refuses a manifest that names nothing to play', async () => {
    const fetchFn = node(VIDEO_RECORD, { ...VIDEO_MANIFEST, hls: '', files: [] })
    await expect(fetchWebDataset(ID, { frameWidth: 2048, fetchFn })).rejects.toMatchObject({ failure: 'not_playable' })
  })

  it('refuses a body that is not JSON', async () => {
    const fetchFn = vi.fn(async () => new Response('<!DOCTYPE html>', { status: 200 }))
    await expect(fetchWebDataset(ID, { frameWidth: 2048, fetchFn })).rejects.toMatchObject({ failure: 'bad_response' })
  })

  it('says network for a request that got no answer', async () => {
    // Said where it is known. A `TypeError` from a bug elsewhere must not
    // be reported as the network failing.
    const fetchFn = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    await expect(fetchWebDataset(ID, { frameWidth: 2048, fetchFn })).rejects.toMatchObject({ failure: 'network' })
  })

  it("refuses a record with no id rather than taking the address's", async () => {
    // The id is what the page reports as shown (`webTelemetry`), and it
    // must be one the node gave, never the text of the address.
    const fetchFn = node({ ...VIDEO_RECORD, id: undefined }, VIDEO_MANIFEST)
    await expect(fetchWebDataset(ID, { frameWidth: 2048, fetchFn })).rejects.toMatchObject({ failure: 'bad_response' })
  })

  it('escapes the id into the path', async () => {
    const fetchFn = node(VIDEO_RECORD, VIDEO_MANIFEST)
    await fetchWebDataset('a b', { frameWidth: 2048, fetchFn })
    expect(fetchFn).toHaveBeenCalledWith('/api/v1/datasets/a%20b', expect.anything())
  })
})

describe('overlayFromRecord', () => {
  it('carries the geometry the record states', () => {
    const overlay = overlayFromRecord({
      id: 'X',
      title: 'T',
      boundingBox: { n: 50, s: 20, w: -130, e: -60 },
      lonOrigin: 180,
      isFlippedInY: true,
      celestialBody: 'Mars',
    })
    expect(overlay).toMatchObject({
      boundingBox: { n: 50, s: 20, w: -130, e: -60 },
      lonOrigin: 180,
      isFlippedInY: true,
      celestialBody: 'Mars',
    })
  })

  it('carries a palette only for a record that declares itself data-encoded', () => {
    // The same rule as the control side: a colorScale without
    // renderEncoding is inert, and must not reach a shader.
    expect(overlayFromRecord({ colorScale: COLOR_SCALE }).colorScale).toBeUndefined()
    const scale = parseColorScale(COLOR_SCALE)!
    expect(overlayFromRecord({ renderEncoding: 'data-luma', colorScale: COLOR_SCALE }).colorScale).toEqual(
      toDisplayUnits(scale),
    )
  })

  it('drops a palette that does not parse rather than drawing it', () => {
    expect(overlayFromRecord({ renderEncoding: 'data-luma', colorScale: { stops: 'red' } }).colorScale).toBeUndefined()
  })

  it('falls back to worldwide for a box that is not one', () => {
    expect(overlayFromRecord({ boundingBox: { n: 'north' } }).boundingBox).toEqual({ n: 90, s: -90, w: -180, e: 180 })
  })

  it('ignores a longitude origin that is not a number', () => {
    expect(overlayFromRecord({ lonOrigin: '180' }).lonOrigin).toBeUndefined()
  })
})

describe('imageCandidates', () => {
  const v = (width: number) => ({ width, url: `w${width}` })

  it('tries the pick, then wider narrowest first, then narrower widest first, then the original', () => {
    expect(imageCandidates([v(1024), v(8192), v(2048), v(4096)], 'orig', 2048)).toEqual([
      'w2048',
      'w4096',
      'w8192',
      'w1024',
      'orig',
    ])
  })

  it('falls back to the original alone, and drops a repeat of it', () => {
    expect(imageCandidates([], 'orig', 2048)).toEqual(['orig'])
    expect(imageCandidates([{ width: 2048, url: 'orig' }], 'orig', 2048)).toEqual(['orig'])
    expect(imageCandidates([], undefined, 2048)).toEqual([])
  })
})

describe('pickVariant', () => {
  it('is undefined with nothing to pick', () => {
    expect(pickVariant([], 2048)).toBeUndefined()
  })
})

const NOTICE = { label: 'RESEARCH PURPOSES ONLY', text: 'Not for operational use.', lang: 'en', icon: 'research' }
const NOTICED_RECORD = { ...VIDEO_RECORD, dataNotice: NOTICE }

/** A node answering the record, its manifest and its profile. */
function nodeWithProfile(record: unknown, profile: unknown, profileStatus = 200) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith('/node-profile')) return json(profile, profileStatus)
    return url.endsWith('/manifest') ? json(VIDEO_MANIFEST) : json(record)
  })
}

const profileSaying = (output: unknown) => ({ profile: null, features: {}, dataNotices: { output } })

describe('the data notice (Phase 1d)', () => {
  it('reads no setting for a dataset without a notice', async () => {
    const fetchFn = nodeWithProfile(VIDEO_RECORD, profileSaying('refuse'))
    const found = await fetchShown(ID, { frameWidth: 2048, fetchFn })
    expect(found.notice).toBeNull()
    expect(fetchFn.mock.calls.map(c => c[0])).toEqual([`/api/v1/datasets/${ID}`, `/api/v1/datasets/${ID}/manifest`])
  })

  it('carries the notice beside the dataset, read leniently, on a node that allows it', async () => {
    const lenient = { ...VIDEO_RECORD, dataNotice: { ...NOTICE, label: 'x'.repeat(90), icon: 'sparkle' } }
    const fetchFn = nodeWithProfile(lenient, profileSaying('allow'))
    const found = await fetchShown(ID, { frameWidth: 2048, fetchFn })
    // No bound on a reader, and an icon it doesn't know draws the default.
    expect(found.notice).toEqual({ label: 'x'.repeat(90), text: NOTICE.text, lang: 'en', icon: 'notice' })
    // Not on the dataset the desktop link shares.
    expect(found.dataset).not.toHaveProperty('notice')
    expect(fetchFn).toHaveBeenCalledWith('/api/v1/node-profile', expect.anything())
  })

  it('resolves a noticed dataset as refused on a node that refuses, and never asks for its media', async () => {
    const fetchFn = nodeWithProfile(NOTICED_RECORD, profileSaying('refuse'))
    const found = await fetchWebDataset(ID, { frameWidth: 2048, fetchFn })
    expect(found).toEqual({
      refused: true,
      id: ID,
      notice: { label: NOTICE.label, text: NOTICE.text, lang: 'en', icon: 'research' },
    })
    expect(fetchFn.mock.calls.map(c => c[0])).not.toContain(`/api/v1/datasets/${ID}/manifest`)
  })

  it('never reads a setting it could not get as allow', async () => {
    // Each is retried by the page, which shows nothing in the meantime.
    const cases: Array<[unknown, number, string]> = [
      [{ profile: null, features: {} }, 200, 'bad_response'],
      [profileSaying('maybe'), 200, 'bad_response'],
      [{}, 404, 'http'],
      [{}, 503, 'http'],
    ]
    for (const [profile, status, failure] of cases) {
      const fetchFn = nodeWithProfile(NOTICED_RECORD, profile, status)
      const err = await fetchWebDataset(ID, { frameWidth: 2048, fetchFn }).catch(e => e)
      expect(err, `${status} ${JSON.stringify(profile)}`).toBeInstanceOf(WebDatasetError)
      expect((err as WebDatasetError).failure).toBe(failure)
    }
    const offline = vi.fn(async (url: string) => {
      if (url.endsWith('/node-profile')) throw new TypeError('Failed to fetch')
      return json(NOTICED_RECORD)
    })
    await expect(fetchWebDataset(ID, { frameWidth: 2048, fetchFn: offline })).rejects.toMatchObject({ failure: 'network' })
  })

  it('asks the node the page is told to, for the setting too', async () => {
    const fetchFn = nodeWithProfile(NOTICED_RECORD, profileSaying('allow'))
    await fetchOutputNoticePolicy({ fetchFn, apiBase: 'https://node.example' })
    expect(fetchFn).toHaveBeenCalledWith('https://node.example/api/v1/node-profile', expect.anything())
  })

  it('reads the notice state again without the manifest', async () => {
    const plain = nodeWithProfile(VIDEO_RECORD, profileSaying('refuse'))
    expect(await fetchNoticeState(ID, { fetchFn: plain })).toEqual({ notice: null, refused: false })
    expect(plain).toHaveBeenCalledTimes(1)

    const refused = nodeWithProfile(NOTICED_RECORD, profileSaying('refuse'))
    expect((await fetchNoticeState(ID, { fetchFn: refused })).refused).toBe(true)
    const allowed = nodeWithProfile(NOTICED_RECORD, profileSaying('allow'))
    const state = await fetchNoticeState(ID, { fetchFn: allowed })
    expect(state).toEqual({ notice: { label: NOTICE.label, text: NOTICE.text, lang: 'en', icon: 'research' }, refused: false })
    expect(allowed.mock.calls.map(c => c[0])).not.toContain(`/api/v1/datasets/${ID}/manifest`)
  })

  it('reads past the browser cache on a recheck, and through it on the first load', async () => {
    // The profile is max-age=300, so a recheck through the cache could see
    // a change five minutes late.
    const recheck = nodeWithProfile(NOTICED_RECORD, profileSaying('allow'))
    await fetchNoticeState(ID, { fetchFn: recheck })
    expect(recheck.mock.calls).toHaveLength(2)
    for (const [url, init] of recheck.mock.calls) expect(init?.cache, url).toBe('no-cache')

    const first = nodeWithProfile(NOTICED_RECORD, profileSaying('allow'))
    await fetchShown(ID, { frameWidth: 2048, fetchFn: first })
    expect(first.mock.calls.length).toBeGreaterThanOrEqual(3)
    for (const [url, init] of first.mock.calls) expect(init?.cache, url).toBeUndefined()
  })

  it('reads the record and the setting past the cache when asked fresh, but not the manifest', async () => {
    // A retry and a recheck's reload: a profile cached before a deploy
    // would otherwise fail or refuse again for its five minutes.
    const fetchFn = nodeWithProfile(NOTICED_RECORD, profileSaying('allow'))
    await fetchShown(ID, { frameWidth: 2048, fetchFn, fresh: true })
    const cacheOf = new Map(fetchFn.mock.calls.map(([url, init]) => [url, init?.cache]))
    expect(cacheOf).toEqual(
      new Map([
        [`/api/v1/datasets/${ID}`, 'no-cache'],
        ['/api/v1/node-profile', 'no-cache'],
        [`/api/v1/datasets/${ID}/manifest`, undefined],
      ]),
    )
  })
})

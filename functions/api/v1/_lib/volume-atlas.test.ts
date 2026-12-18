// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A volume atlas through the publisher API (Phase 4b-2), route by route:
 * minted as an image sequence (`POST .../asset`, `kind: 'volume'`),
 * dispatched (`.../asset/{upload_id}/complete`), landed
 * (`/transcode-complete`) or failed (`/transcode-failed`). The atlas
 * writes `volume_ref` and `volume_codec`, never the companion's
 * `data_ref` or its `transcoding` lock, and the newest dispatched atlas
 * upload is the only one whose encode lands.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { onRequestPost as assetInit } from '../publish/datasets/[id]/asset'
import { onRequestPost as assetComplete } from '../publish/datasets/[id]/asset/[upload_id]/complete'
import { onRequestPost as transcodeComplete } from '../publish/datasets/[id]/transcode-complete'
import { onRequestPost as transcodeFailed } from '../publish/datasets/[id]/transcode-failed'
import type { PublisherRow } from './publisher-store'
import { asD1, makeKV, seedFixtures } from './test-helpers'
import { companionFrameCount, failVolumeTranscode, isTranscodedAtlasCodec, parseVolumeCompleteBody, volumeAtlasRef } from './volume-atlas'
import type { DatasetRow } from './catalog-store'
import type { AssetUploadRow } from './asset-uploads'
import {
  twoFrameLayoutJson,
  VOLUME_BOX,
  VOLUME_SCALE,
  volumeColumns,
  volumeLayoutJson,
} from '../../../../src/types/volume-wire.test-fixtures'

const ADMIN: PublisherRow = {
  id: 'PUB-ADMIN',
  email: 'admin@example.com',
  display_name: 'Admin',
  affiliation: null,
  org_id: null,
  role: 'admin',
  is_admin: 1,
  status: 'active',
  created_at: '2026-01-01T00:00:00.000Z',
}
const SERVICE: PublisherRow = { ...ADMIN, id: 'PUB-SERVICE', email: 'transcode@service', role: 'service', is_admin: 0 }
const PUBLISHER: PublisherRow = { ...ADMIN, id: 'PUB-PUBLISHER', email: 'p@example.com', role: 'publisher', is_admin: 0 }

const DS = 'DS000' + 'A'.repeat(21)
/** The companion's image-sequence upload, 24 frames. */
const COMPANION_UP = '01HQ' + 'C'.repeat(22)
/** Atlas uploads, in mint order. */
const ATLAS_OLD = '01HR' + 'A'.repeat(22)
const ATLAS = '01HS' + 'A'.repeat(22)
const ATLAS_NEW = '01HT' + 'A'.repeat(22)
const DIGEST = `sha256:${'f'.repeat(64)}`
const CODEC = 'avc1.4d4033'
const ENCODED = { width: 4096, height: 2048, frames_per_step: 2, playback_fps: 3 }
const R2_BASE = 'https://assets.example.org'

type Sqlite = Database.Database

/** A draft volume dataset (unless `live`): a data-encoded companion of
 *  24 frames from this node's transcode, a two-frame layout at 3 fps,
 *  and no atlas yet. */
function setup(opts: { live?: boolean; env?: Record<string, unknown> } = {}) {
  const sqlite = seedFixtures({ count: 1 }) as Sqlite
  for (const p of [ADMIN, SERVICE, PUBLISHER]) {
    sqlite
      .prepare(
        `INSERT INTO publishers (id, email, display_name, role, is_admin, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(p.id, p.email, p.display_name, p.role, p.is_admin, p.status, p.created_at)
  }
  const columns = volumeColumns({
    volume_ref: null,
    volume_codec: null,
    volume_layout: JSON.stringify(twoFrameLayoutJson()),
  })
  sqlite
    .prepare(
      `UPDATE datasets SET publisher_id = ?, format = 'video/mp4', render_encoding = 'data-luma',
              color_scale = ?, bbox_n = ?, bbox_s = ?, bbox_w = ?, bbox_e = ?, playback_fps = 3,
              data_ref = ?, volume_ref = ?, volume_codec = ?, volume_layout = ?, volume_color_scale = ?,
              published_at = ?
        WHERE id = ?`,
    )
    .run(
      ADMIN.id,
      JSON.stringify({ ...VOLUME_SCALE, vmax: 5e-4, units: 'kg m-2' }),
      VOLUME_BOX.n, VOLUME_BOX.s, VOLUME_BOX.w, VOLUME_BOX.e,
      `r2:videos/${DS}/${COMPANION_UP}/master.m3u8`,
      columns.volume_ref, columns.volume_codec, columns.volume_layout, columns.volume_color_scale,
      opts.live ? '2026-02-01T00:00:00.000Z' : null,
      DS,
    )
  insertUpload(sqlite, { id: COMPANION_UP, kind: 'data', status: 'completed', frameCount: 24 })
  const env = {
    CATALOG_DB: asD1(sqlite),
    CATALOG_KV: makeKV(),
    R2_PUBLIC_BASE: R2_BASE,
    MOCK_R2: 'true',
    MOCK_GITHUB_DISPATCH: 'true',
    ...opts.env,
  }
  return { sqlite, env }
}

function insertUpload(
  sqlite: Sqlite,
  u: { id: string; kind: string; status: 'pending' | 'completed' | 'failed'; frameCount: number | null },
) {
  sqlite
    .prepare(
      `INSERT INTO asset_uploads
         (id, dataset_id, publisher_id, kind, target, target_ref, mime, declared_size, claimed_digest,
          status, failure_reason, created_at, completed_at, frame_count)
       VALUES (?, ?, ?, ?, 'r2', ?, 'image/png', 1000, ?, ?, NULL, '2026-12-18T00:00:00.000Z', NULL, ?)`,
    )
    .run(u.id, DS, ADMIN.id, u.kind, `r2:uploads/${DS}/${u.id}/frames/`, DIGEST, u.status, u.frameCount)
}

function context(env: Record<string, unknown>, path: string, params: Record<string, string>, opts: {
  publisher?: PublisherRow
  body?: unknown
} = {}) {
  const url = `https://localhost/api/v1/publish/datasets/${DS}${path}`
  return {
    request: new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    env,
    params: { id: DS, ...params },
    data: { publisher: opts.publisher ?? ADMIN },
    waitUntil: () => {},
    passThroughOnException: () => {},
    next: async () => new Response(null),
    functionPath: new URL(url).pathname,
  } as never
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return JSON.parse(await res.text()) as T
}

function codes(body: { errors?: Array<{ field: string; code: string }> }): string[] {
  return (body.errors ?? []).map(e => `${e.field}/${e.code}`)
}

function seqBody(frames: number, over: Record<string, unknown> = {}) {
  const list = Array.from({ length: frames }, (_, i) => ({
    filename: `atlas_${String(i).padStart(5, '0')}.png`,
    digest: `sha256:${String(i).padStart(64, '0')}`,
    size: 1_000_000,
  }))
  return {
    kind: 'volume',
    mime: 'image/png',
    frames: list,
    size: list.length * 1_000_000,
    source_filenames_digest: DIGEST,
    ...over,
  }
}

function row(sqlite: Sqlite): DatasetRow {
  return sqlite.prepare('SELECT * FROM datasets WHERE id = ?').get(DS) as DatasetRow
}

function upload(sqlite: Sqlite, id: string): AssetUploadRow {
  return sqlite.prepare('SELECT * FROM asset_uploads WHERE id = ?').get(id) as AssetUploadRow
}

const complete = (env: Record<string, unknown>, uploadId: string, body: Record<string, unknown> = {}, publisher = SERVICE) =>
  transcodeComplete(context(env, '/transcode-complete', {}, {
    publisher,
    body: { upload_id: uploadId, source_digest: DIGEST, codec: CODEC, encoded: ENCODED, ...body },
  }))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('POST .../asset (kind: volume)', () => {
  it('mints an atlas upload into its own frame store, beside the companion lock', async () => {
    const { sqlite, env } = setup()
    const res = await assetInit(context(env, '/asset', {}, { body: seqBody(48) }))
    expect(res.status).toBe(201)
    const body = await json<{ upload_id: string; kind: string; frames: Array<{ key: string }> }>(res)
    expect(body.kind).toBe('volume')
    expect(body.frames).toHaveLength(48)
    expect(body.frames[0].key).toBe(`videos/${DS}/volume-frames/sha256/${'0'.repeat(64)}.png`)
    const minted = upload(sqlite, body.upload_id)
    expect(minted).toMatchObject({ kind: 'volume', status: 'pending', frame_count: 48 })
    // The companion's lock is not the atlas's to take.
    expect(row(sqlite).transcoding).toBeNull()
  })

  it('mints while the companion is transcoding: the atlas holds no lock', async () => {
    const { sqlite, env } = setup()
    sqlite.prepare(`UPDATE datasets SET transcoding = 1, active_transcode_upload_id = ? WHERE id = ?`).run(COMPANION_UP, DS)
    const res = await assetInit(context(env, '/asset', {}, { body: seqBody(48) }))
    expect(res.status).toBe(201)
  })

  it('refuses an atlas the dataset cannot take, with every reason', async () => {
    const { env } = setup()
    const short = await assetInit(context(env, '/asset', {}, { body: seqBody(46) }))
    expect(short.status).toBe(400)
    expect(codes(await json(short))).toEqual(['frames/volume_duration'])

    const odd = await assetInit(context(env, '/asset', {}, { body: seqBody(47) }))
    expect(codes(await json(odd))).toEqual(['frames/volume_frame_count'])
  })

  it('refuses an atlas before the layout is saved', async () => {
    const { sqlite, env } = setup()
    sqlite.prepare('UPDATE datasets SET volume_layout = NULL WHERE id = ?').run(DS)
    const res = await assetInit(context(env, '/asset', {}, { body: seqBody(48) }))
    expect(res.status).toBe(400)
    expect(codes(await json(res))).toEqual(['volume_layout/required'])
  })

  it('refuses a JPEG atlas', async () => {
    const { env } = setup()
    const res = await assetInit(context(env, '/asset', {}, { body: seqBody(48, { mime: 'image/jpeg' }) }))
    expect(res.status).toBe(400)
    expect(codes(await json(res))).toContain('mime/mime_not_allowed')
  })

  it('answers 503 on a database without migration 0063', async () => {
    const { sqlite, env } = setup()
    for (const c of ['volume_ref', 'volume_codec', 'volume_layout', 'volume_color_scale']) {
      sqlite.prepare(`ALTER TABLE datasets DROP COLUMN ${c}`).run()
    }
    const res = await assetInit(context(env, '/asset', {}, { body: seqBody(48) }))
    expect(res.status).toBe(503)
    expect(codes(await json(res))).toEqual(['volume_layout/migration_missing'])
  })
})

describe('POST .../asset/{upload_id}/complete (atlas)', () => {
  it('dispatches kind volume with the frame count and digest, and marks the upload dispatched', async () => {
    const { sqlite, env } = setup({
      env: { MOCK_GITHUB_DISPATCH: undefined, GITHUB_OWNER: 'o', GITHUB_REPO: 'r', GITHUB_DISPATCH_TOKEN: 't' },
    })
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchSpy)
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    const res = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(res.status).toBe(202)
    expect(await json(res)).toMatchObject({ volume_transcoding: true, verified_digest: DIGEST })
    const sent = JSON.parse(String((fetchSpy.mock.calls[0] as [string, RequestInit])[1].body))
    expect(sent).toEqual({
      event_type: 'transcode-hls',
      client_payload: {
        kind: 'volume',
        dataset_id: DS,
        upload_id: ATLAS,
        frame_count: 48,
        extension: 'png',
        source_digest: DIGEST,
      },
    })
    expect(upload(sqlite, ATLAS).status).toBe('completed')
    // No companion lock, no data_ref change.
    expect(row(sqlite)).toMatchObject({ transcoding: null, data_ref: `r2:videos/${DS}/${COMPANION_UP}/master.m3u8` })
  })

  it('leaves the upload pending when the dispatch fails, so it can be retried', async () => {
    const { sqlite, env } = setup({ env: { MOCK_GITHUB_DISPATCH: undefined } })
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    const res = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(res.status).toBe(503)
    expect(upload(sqlite, ATLAS).status).toBe('pending')
  })

  it('refuses when the layout changed since the mint', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    sqlite.prepare('UPDATE datasets SET volume_layout = ? WHERE id = ?').run(JSON.stringify(volumeLayoutJson()), DS)
    const res = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(res.status).toBe(409)
    // One frame a timestep now: 48 frames against 24 companion timesteps.
    expect(codes(await json(res))).toEqual(['frames/volume_duration'])
  })

  it('refuses, and fails, an upload a later dispatched atlas already supersedes', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    insertUpload(sqlite, { id: ATLAS_NEW, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('volume_upload_superseded')
    expect(upload(sqlite, ATLAS)).toMatchObject({ status: 'failed', failure_reason: 'volume_upload_superseded' })
  })

  it('fails an atlas upload with no frame count', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: null })
    const res = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(res.status).toBe(409)
    expect(upload(sqlite, ATLAS).status).toBe('failed')
  })
})

describe('POST .../transcode-complete (atlas)', () => {
  it('writes volume_ref from the ids and the reported codec, with an audit row', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(200)
    const after = row(sqlite)
    expect(after.volume_ref).toBe(`r2:videos/${DS}/${ATLAS}/master.m3u8`)
    expect(after.volume_ref).toBe(volumeAtlasRef(DS, ATLAS))
    expect(after.volume_codec).toBe(CODEC)
    // The companion is untouched.
    expect(after.data_ref).toBe(`r2:videos/${DS}/${COMPANION_UP}/master.m3u8`)
    const audit = sqlite
      .prepare(`SELECT actor_id, metadata_json FROM audit_events WHERE action = 'dataset.update' AND subject_id = ?`)
      .all(DS) as Array<{ actor_id: string; metadata_json: string }>
    expect(audit).toHaveLength(1)
    expect(audit[0].actor_id).toBe(SERVICE.id)
    expect(JSON.parse(audit[0].metadata_json)).toMatchObject({
      fields: ['volume_ref', 'volume_codec'],
      reason: 'volume_transcode_complete',
      upload_id: ATLAS,
    })
  })

  it('answers a retry of a landed encode as idempotent', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    expect((await complete(env, ATLAS)).status).toBe(200)
    const again = await complete(env, ATLAS)
    expect(again.status).toBe(200)
    expect((await json(again)).idempotent).toBe(true)
  })

  it('is refused to a publisher-role caller', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await complete(env, ATLAS, {}, PUBLISHER)
    expect(res.status).toBe(403)
    expect(row(sqlite).volume_ref).toBeNull()
  })

  it('refuses a body without an H.264 codec or the encoded plan', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    for (const over of [{ codec: 'hvc1.1.6.L150.90' }, { codec: undefined }, { encoded: undefined }, { encoded: { ...ENCODED, width: 4096.5 } }]) {
      const res = await complete(env, ATLAS, over)
      expect(res.status).toBe(400)
      expect((await json(res)).error).toBe('invalid_body')
    }
  })

  it('refuses an encode a later dispatched atlas supersedes, and lands the newer one', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS_OLD, kind: 'volume', status: 'completed', frameCount: 48 })
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const old = await complete(env, ATLAS_OLD)
    expect(old.status).toBe(409)
    expect((await json(old)).error).toBe('volume_upload_superseded')
    expect(row(sqlite).volume_ref).toBeNull()
    expect((await complete(env, ATLAS)).status).toBe(200)
  })

  it('is not superseded by a later upload that was never dispatched or that failed', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    insertUpload(sqlite, { id: ATLAS_NEW, kind: 'volume', status: 'pending', frameCount: 48 })
    insertUpload(sqlite, { id: '01HV' + 'A'.repeat(22), kind: 'volume', status: 'failed', frameCount: 48 })
    expect((await complete(env, ATLAS)).status).toBe(200)
  })

  it('refuses an upload reported failed', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'failed', frameCount: 48 })
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('upload_failed')
  })

  it('refuses an encode planned for a rate the dataset no longer has', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    sqlite.prepare('UPDATE datasets SET playback_fps = 5 WHERE id = ?').run(DS)
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(409)
    expect(codes(await json(res))).toEqual(['volume_layout/volume_encode_stale'])
    expect(row(sqlite).volume_ref).toBeNull()
  })

  it('refuses an encode the dataset no longer takes', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    sqlite.prepare('UPDATE datasets SET playback_fps = 4 WHERE id = ?').run(DS)
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(409)
    expect(codes(await json(res))).toEqual(['playback_fps/volume_timing'])
  })

  it('refuses the wrong source digest', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await complete(env, ATLAS, { source_digest: `sha256:${'e'.repeat(64)}` })
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('source_digest_mismatch')
  })

  it("does not take another dataset's atlas upload", async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    sqlite.prepare(`INSERT INTO datasets (id, slug, origin_node, title, format, data_ref, visibility, schema_version, created_at, updated_at)
      SELECT 'DS001' || substr(id, 6), slug || '-2', origin_node, title, format, data_ref, visibility, schema_version, created_at, updated_at
      FROM datasets WHERE id = ?`).run(DS)
    sqlite.prepare('UPDATE asset_uploads SET dataset_id = ? WHERE id = ?').run('DS001' + 'A'.repeat(21), ATLAS)
    const res = await complete(env, ATLAS)
    expect(res.status).not.toBe(200)
    expect(row(sqlite).volume_ref).toBeNull()
  })

  it('on a live row, lands an atlas that passes the publish check and drops the snapshot', async () => {
    const { sqlite, env } = setup({ live: true })
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    await env.CATALOG_KV.put('catalog:snapshot:v2', 'stale')
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(200)
    expect(row(sqlite).volume_ref).toBe(volumeAtlasRef(DS, ATLAS))
    expect(await env.CATALOG_KV.get('catalog:snapshot:v2')).toBeNull()
  })

  it('on a live row, refuses an atlas the publish check refuses', async () => {
    const { sqlite, env } = setup({ live: true, env: { R2_PUBLIC_BASE: undefined, MOCK_R2: undefined } })
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(409)
    expect(codes(await json(res))).toEqual(['volume_ref/unconfigured'])
    expect(row(sqlite).volume_ref).toBeNull()
  })
})

describe('POST .../transcode-failed (atlas)', () => {
  const failed = (env: Record<string, unknown>, uploadId: string) =>
    transcodeFailed(context(env, '/transcode-failed', {}, {
      publisher: SERVICE,
      body: { upload_id: uploadId, error_summary: 'cancelled' },
    }))

  it('fails the atlas upload and leaves the companion lock and the prior atlas alone', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS_OLD, kind: 'volume', status: 'completed', frameCount: 48 })
    expect((await complete(env, ATLAS_OLD)).status).toBe(200)
    sqlite.prepare(`UPDATE datasets SET transcoding = 1, active_transcode_upload_id = ? WHERE id = ?`).run(COMPANION_UP, DS)
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await failed(env, ATLAS)
    expect(res.status).toBe(200)
    expect((await json(res)).upload_failed).toBe(true)
    expect(upload(sqlite, ATLAS)).toMatchObject({ status: 'failed', failure_reason: 'transcode_failed' })
    expect(row(sqlite)).toMatchObject({
      transcoding: 1,
      active_transcode_upload_id: COMPANION_UP,
      volume_ref: volumeAtlasRef(DS, ATLAS_OLD),
    })
    // And its encode, should it arrive after all, does not land.
    expect((await complete(env, ATLAS)).status).toBe(409)
  })

  it('changes nothing for an encode that already landed', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    expect((await complete(env, ATLAS)).status).toBe(200)
    const res = await failed(env, ATLAS)
    expect(res.status).toBe(200)
    expect((await json(res)).upload_failed).toBe(false)
    expect(upload(sqlite, ATLAS).status).toBe('completed')
  })
})

describe('the helpers', () => {
  it("counts the companion's frames only from this dataset's image-sequence upload", async () => {
    const { sqlite, env } = setup()
    const db = env.CATALOG_DB
    expect(await companionFrameCount(db, row(sqlite))).toBe(24)
    // An MP4 source (no frame count), a pasted link, another dataset's bundle.
    sqlite.prepare('UPDATE asset_uploads SET frame_count = NULL WHERE id = ?').run(COMPANION_UP)
    expect(await companionFrameCount(db, row(sqlite))).toBeNull()
    sqlite.prepare('UPDATE asset_uploads SET frame_count = 24 WHERE id = ?').run(COMPANION_UP)
    for (const ref of ['https://example.org/x/master.m3u8', `r2:videos/DS001${'A'.repeat(21)}/${COMPANION_UP}/master.m3u8`]) {
      sqlite.prepare('UPDATE datasets SET data_ref = ? WHERE id = ?').run(ref, DS)
      expect(await companionFrameCount(db, row(sqlite))).toBeNull()
    }
    // An atlas upload's bundle is not a companion.
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    sqlite.prepare('UPDATE datasets SET data_ref = ? WHERE id = ?').run(volumeAtlasRef(DS, ATLAS), DS)
    expect(await companionFrameCount(db, row(sqlite))).toBeNull()
  })

  it('takes H.264 codecs only', () => {
    expect(isTranscodedAtlasCodec('avc1.4d4033')).toBe(true)
    expect(isTranscodedAtlasCodec('avc3.640033')).toBe(true)
    expect(isTranscodedAtlasCodec('hvc1.1.6.L150.90')).toBe(false)
    expect(isTranscodedAtlasCodec(42)).toBe(false)
  })

  it('parses a body and refuses non-positive or fractional sizes', () => {
    const base = { upload_id: ATLAS, source_digest: DIGEST }
    expect(parseVolumeCompleteBody({ codec: CODEC, encoded: ENCODED }, base)).toEqual({ ...base, codec: CODEC, encoded: ENCODED })
    for (const encoded of [{ ...ENCODED, height: 0 }, { ...ENCODED, frames_per_step: 1.5 }, { ...ENCODED, playback_fps: -1 }, [1]]) {
      expect('error' in parseVolumeCompleteBody({ codec: CODEC, encoded }, base)).toBe(true)
    }
  })

  it('failVolumeTranscode does not fail a companion upload', async () => {
    const { sqlite, env } = setup()
    const marked = await failVolumeTranscode(env.CATALOG_DB, row(sqlite), upload(sqlite, COMPANION_UP), '2026-12-18T00:00:00.000Z')
    expect(marked).toBe(false)
    expect(upload(sqlite, COMPANION_UP).status).toBe('completed')
  })
})

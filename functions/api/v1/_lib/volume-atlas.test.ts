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
import { onRequestGet as datasetGet, onRequestPut as datasetPut } from '../publish/datasets/[id]'
import type { PublisherRow } from './publisher-store'
import { asD1, makeKV, seedFixtures } from './test-helpers'
import {
  atlasUploadState,
  companionFrameCount,
  failVolumeTranscode,
  isTranscodedAtlasCodec,
  parseVolumeCompleteBody,
  volumeAtlasRef,
} from './volume-atlas'
import type { DatasetRow } from './catalog-store'
import type { AssetUploadRow } from './asset-uploads'
import {
  twoFrameLayoutJson,
  VOLUME_ATLAS_URL,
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
/** May edit nothing; sees only the rows they own. */
const REVIEWER: PublisherRow = { ...ADMIN, id: 'PUB-REVIEWER', email: 'r@example.com', role: 'reviewer', is_admin: 0 }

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
  for (const p of [ADMIN, SERVICE, PUBLISHER, REVIEWER]) {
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
  method?: string
} = {}) {
  const url = `https://localhost/api/v1/publish/datasets/${DS}${path}`
  return {
    request: new Request(url, {
      method: opts.method ?? 'POST',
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

/** The atlas bundle's master playlist, as the runner's encode writes
 *  it, unless told otherwise. */
function masterPlaylist(over: { resolution?: string; codecs?: string; renditions?: number } = {}): string {
  const inf = `#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=${over.resolution ?? '4096x2048'},CODECS="${over.codecs ?? CODEC}"`
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3']
  for (let i = 0; i < (over.renditions ?? 1); i++) lines.push(inf, `stream_${i}/playlist.m3u8`)
  return lines.join('\n') + '\n'
}

const masterKey = (uploadId: string) => `videos/${DS}/${uploadId}/master.m3u8`

/** A fake CATALOG_R2 holding `objects` by key, with the two reads the
 *  routes make. */
function bucket(objects: Record<string, string>) {
  return {
    async get(key: string) {
      return key in objects ? { size: objects[key].length, text: async () => objects[key] } : null
    },
    async head(key: string) {
      return key in objects ? { size: objects[key].length } : null
    },
  }
}

/** The real-R2 env for `/transcode-complete`: the bundle `objects` in a
 *  bucket, and no mock flag. */
function realR2(objects: Record<string, string>) {
  return { MOCK_R2: undefined, CATALOG_R2: bucket(objects) }
}

/** A D1 that runs `after` once a statement matching `match` has run,
 *  `beforeBatch` before the first batch (a writer arriving in between),
 *  and `onPrepare` on every statement prepared, which may throw. */
function interleaved(
  db: D1Database,
  hooks: { match?: RegExp; after?: () => void; beforeBatch?: () => void; onPrepare?: (sql: string) => void },
): D1Database {
  let batched = false
  return {
    ...db,
    prepare(sql: string) {
      hooks.onPrepare?.(sql)
      const stmt = db.prepare(sql)
      if (!hooks.match?.test(sql)) return stmt
      return {
        ...stmt,
        bind(...values: unknown[]) {
          const bound = stmt.bind(...values)
          return {
            ...bound,
            async run() {
              const result = await bound.run()
              hooks.after?.()
              return result
            },
          } as D1PreparedStatement
        },
      } as D1PreparedStatement
    },
    async batch(statements: D1PreparedStatement[]) {
      if (!batched) hooks.beforeBatch?.()
      batched = true
      return db.batch(statements)
    },
  } as D1Database
}

const DISPATCH_ENV = { MOCK_GITHUB_DISPATCH: undefined, GITHUB_OWNER: 'o', GITHUB_REPO: 'r', GITHUB_DISPATCH_TOKEN: 't' }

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

  it('refuses a role that can see the dataset but not edit it', async () => {
    // A publisher demoted to reviewer still sees the rows they own.
    const { sqlite, env } = setup()
    sqlite.prepare('UPDATE datasets SET publisher_id = ? WHERE id = ?').run(REVIEWER.id, DS)
    const res = await assetInit(context(env, '/asset', {}, { body: seqBody(48), publisher: REVIEWER }))
    expect(res.status).toBe(403)
    expect((await json(res)).error).toBe('forbidden_role')
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM asset_uploads WHERE kind = 'volume'`).get()).toEqual({ n: 0 })
  })

  it('refuses an atlas longer than a runner can encode', async () => {
    const { env } = setup()
    // 3 fps, two frames a timestep: each frame held 5, so 7202 frames
    // make 36,010 output frames, past the 36,000 cap.
    const res = await assetInit(context(env, '/asset', {}, { body: seqBody(7202) }))
    expect(res.status).toBe(400)
    expect(codes(await json(res))).toContain('frames/volume_too_long')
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
    // `transcoding` is the companion's lock, which an atlas never takes.
    expect(await json(res)).toMatchObject({
      transcoding: false,
      volume_transcoding: true,
      volume_atlas_state: 'encoding',
      verified_digest: DIGEST,
    })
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
        // The claim, which the failure report sends back.
        claimed_at: upload(sqlite, ATLAS).completed_at,
      },
    })
    expect(sent.client_payload.claimed_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(upload(sqlite, ATLAS).status).toBe('completed')
    // No companion lock, no data_ref change.
    expect(row(sqlite)).toMatchObject({ transcoding: null, data_ref: `r2:videos/${DS}/${COMPANION_UP}/master.m3u8` })
  })

  it('dispatches once when two calls complete the same upload at once', async () => {
    const { sqlite, env } = setup({ env: DISPATCH_ENV })
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchSpy)
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    const [a, b] = await Promise.all([1, 2].map(() =>
      assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS })),
    ))
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect([a.status, b.status].sort()).toEqual([200, 202])
    const settled = a.status === 200 ? a : b
    expect(await json(settled)).toMatchObject({
      idempotent: true,
      transcoding: false,
      volume_transcoding: true,
      volume_atlas_state: 'encoding',
    })
  })

  it('fails its claim undispatched when a newer upload is claimed in between', async () => {
    const { sqlite, env } = setup({ env: DISPATCH_ENV })
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchSpy)
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    const db = interleaved(env.CATALOG_DB, {
      match: /SET status = 'completed'.*status = 'pending'/s,
      after: () => insertUpload(sqlite, { id: ATLAS_NEW, kind: 'volume', status: 'completed', frameCount: 48 }),
    })
    const res = await assetComplete(context({ ...env, CATALOG_DB: db }, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(res.status).toBe(409)
    expect(await json(res)).toMatchObject({ error: 'volume_upload_superseded', volume_atlas_state: 'superseded' })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(upload(sqlite, ATLAS)).toMatchObject({ status: 'failed', failure_reason: 'volume_upload_superseded' })
  })

  it('refuses a role that can see the dataset but not edit it', async () => {
    // Minted before the role was lowered.
    const { sqlite, env } = setup()
    sqlite.prepare('UPDATE datasets SET publisher_id = ? WHERE id = ?').run(REVIEWER.id, DS)
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    const res = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }, { publisher: REVIEWER }))
    expect(res.status).toBe(403)
    expect((await json(res)).error).toBe('forbidden_role')
    expect(upload(sqlite, ATLAS).status).toBe('pending')
  })

  it('checks the frames landed in R2 before dispatching', async () => {
    const manifest = Array.from({ length: 48 }, (_, i) => ({
      index: i,
      filename: `atlas_${String(i).padStart(5, '0')}.png`,
      digest: `sha256:${String(i).padStart(64, '0')}`,
    }))
    const objects: Record<string, string> = {
      [`uploads/${DS}/${ATLAS}/source_filenames.json`]: JSON.stringify(manifest),
    }
    for (const m of manifest) objects[`videos/${DS}/volume-frames/sha256/${m.digest.slice(7)}.png`] = 'png'
    const { sqlite, env } = setup({ env: { MOCK_R2: undefined, CATALOG_R2: bucket(objects) } })
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    const res = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(res.status).toBe(202)

    // The companion's frame store is not the atlas's: frames there do
    // not count.
    const elsewhere: Record<string, string> = { [`uploads/${DS}/${ATLAS_NEW}/source_filenames.json`]: JSON.stringify(manifest) }
    for (const m of manifest) elsewhere[`videos/${DS}/frames/sha256/${m.digest.slice(7)}.png`] = 'png'
    const missing = setup({ env: { MOCK_R2: undefined, CATALOG_R2: bucket(elsewhere) } })
    insertUpload(missing.sqlite, { id: ATLAS_NEW, kind: 'volume', status: 'pending', frameCount: 48 })
    const refused = await assetComplete(context(missing.env, `/asset/${ATLAS_NEW}/complete`, { upload_id: ATLAS_NEW }))
    expect(refused.status).toBe(409)
    expect((await json(refused)).error).toBe('asset_missing')
    expect(upload(missing.sqlite, ATLAS_NEW).status).toBe('failed')
  })

  it('puts the claim back when anything throws before the dispatch', async () => {
    const { sqlite, env } = setup({ env: DISPATCH_ENV })
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchSpy)
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    // The supersede check runs before the claim and again after it: the
    // second time, D1 fails.
    let checks = 0
    const db = interleaved(env.CATALOG_DB, {
      onPrepare: sql => {
        if (sql.includes('SELECT 1 AS held') && ++checks === 2) throw new Error('D1 unavailable')
      },
    })
    await expect(
      assetComplete(context({ ...env, CATALOG_DB: db }, `/asset/${ATLAS}/complete`, { upload_id: ATLAS })),
    ).rejects.toThrow('D1 unavailable')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(upload(sqlite, ATLAS)).toMatchObject({ status: 'pending', completed_at: null })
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
    // A retry is told the same, with where the atlas stands.
    const retry = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(retry.status).toBe(409)
    expect(await json(retry)).toMatchObject({ error: 'upload_failed', volume_atlas_state: 'superseded' })
  })

  it("answers a retry with where the atlas stands: encoding, then applied", async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    expect((await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))).status).toBe(202)
    const encoding = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(await json(encoding)).toMatchObject({ idempotent: true, volume_transcoding: true, volume_atlas_state: 'encoding' })
    expect((await complete(env, ATLAS)).status).toBe(200)
    const applied = await assetComplete(context(env, `/asset/${ATLAS}/complete`, { upload_id: ATLAS }))
    expect(await json(applied)).toMatchObject({ idempotent: true, volume_transcoding: false, volume_atlas_state: 'applied' })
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
    // Its run is over: it reads as superseded, not still encoding, and
    // the failure report the refusal sets off changes nothing.
    expect(upload(sqlite, ATLAS_OLD)).toMatchObject({ status: 'failed', failure_reason: 'volume_upload_superseded' })
    expect(await atlasUploadState(env.CATALOG_DB, row(sqlite), upload(sqlite, ATLAS_OLD))).toBe('superseded')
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
    const body = await json<{ error: string; message: string; errors: Array<{ field: string; code: string }> }>(res)
    expect(codes(body)).toEqual(['volume_layout/volume_encode_stale'])
    // A top-level code beside the list, so the runner's log names it.
    expect(body.error).toBe('volume_rejected')
    expect(body.message).toMatch(/^The atlas encode was not applied: The atlas was encoded at 4096×2048/)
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
    // The route does not treat it as an atlas of this dataset at all:
    // it falls to the companion path, which finds no transcode running.
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('not_transcoding')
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
    const { sqlite, env } = setup({
      live: true,
      env: { R2_PUBLIC_BASE: undefined, ...realR2({ [masterKey(ATLAS)]: masterPlaylist() }) },
    })
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(409)
    expect(codes(await json(res))).toEqual(['volume_ref/unconfigured'])
    expect(row(sqlite).volume_ref).toBeNull()
  })

  it('reads the codec back from the bundle in R2', async () => {
    const { sqlite, env } = setup({ env: realR2({ [masterKey(ATLAS)]: masterPlaylist() }) })
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    expect((await complete(env, ATLAS)).status).toBe(200)
    expect(row(sqlite)).toMatchObject({ volume_ref: volumeAtlasRef(DS, ATLAS), volume_codec: CODEC })
  })

  it('refuses a report whose codec is not the one the bundle names', async () => {
    const { sqlite, env } = setup({ env: realR2({ [masterKey(ATLAS)]: masterPlaylist({ codecs: 'avc1.640033' }) }) })
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('volume_codec_mismatch')
    expect(row(sqlite).volume_ref).toBeNull()
  })

  it('refuses a bundle that is missing, or is not one rendition at the planned size naming one H.264 codec', async () => {
    const cases: Array<[Record<string, string>, string, RegExp]> = [
      [{}, 'volume_bundle_missing', /is not in R2/],
      [{ [masterKey(ATLAS)]: masterPlaylist({ renditions: 2 }) }, 'volume_bundle_mismatch', /lists 2 renditions/],
      [{ [masterKey(ATLAS)]: masterPlaylist({ resolution: '2048x1024' }) }, 'volume_bundle_mismatch', /2048×1024; the atlas was planned at 4096×2048/],
      [{ [masterKey(ATLAS)]: masterPlaylist({ codecs: `${CODEC},mp4a.40.2` }) }, 'volume_bundle_mismatch', /an atlas bundle names one H\.264 codec/],
      [{ [masterKey(ATLAS)]: masterPlaylist({ codecs: 'hvc1.1.6.L150.90' }) }, 'volume_bundle_mismatch', /hvc1/],
    ]
    for (const [objects, error, message] of cases) {
      const { sqlite, env } = setup({ env: realR2(objects) })
      insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
      const res = await complete(env, ATLAS)
      expect(res.status).toBe(409)
      const body = await json<{ error: string; message: string }>(res)
      expect(body.error).toBe(error)
      expect(body.message).toMatch(message)
      expect(row(sqlite).volume_ref).toBeNull()
    }
  })

  it('answers 503 when R2 is not bound and not mocked', async () => {
    const { sqlite, env } = setup({ env: { MOCK_R2: undefined } })
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(503)
    expect((await json(res)).error).toBe('r2_unconfigured')
  })

  it('does not land when a newer upload is dispatched between the checks and the write', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const db = interleaved(env.CATALOG_DB, {
      beforeBatch: () => insertUpload(sqlite, { id: ATLAS_NEW, kind: 'volume', status: 'completed', frameCount: 48 }),
    })
    const res = await complete({ ...env, CATALOG_DB: db }, ATLAS)
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('volume_upload_superseded')
    expect(row(sqlite).volume_ref).toBeNull()
    expect(upload(sqlite, ATLAS)).toMatchObject({ status: 'failed', failure_reason: 'volume_upload_superseded' })
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE subject_id = ?`).get(DS)).toEqual({ n: 0 })
  })

  it('judges again, once, when the companion changes between the plan and the write', async () => {
    // Stamped for a re-upload of the same 24 frames: the plan holds.
    const same = setup()
    insertUpload(same.sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const sameDb = interleaved(same.env.CATALOG_DB, {
      beforeBatch: () => {
        same.sqlite.prepare(`UPDATE datasets SET transcoding = 1, active_transcode_upload_id = ? WHERE id = ?`).run(COMPANION_UP, DS)
      },
    })
    expect((await complete({ ...same.env, CATALOG_DB: sameDb }, ATLAS)).status).toBe(200)
    expect(row(same.sqlite).volume_ref).toBe(volumeAtlasRef(DS, ATLAS))

    // Stamped for a 30-frame companion: the atlas no longer lasts as long.
    const longer = setup()
    const incoming = '01HW' + 'C'.repeat(22)
    insertUpload(longer.sqlite, { id: incoming, kind: 'data', status: 'completed', frameCount: 30 })
    insertUpload(longer.sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const longerDb = interleaved(longer.env.CATALOG_DB, {
      beforeBatch: () => {
        longer.sqlite.prepare(`UPDATE datasets SET transcoding = 1, active_transcode_upload_id = ? WHERE id = ?`).run(incoming, DS)
      },
    })
    const res = await complete({ ...longer.env, CATALOG_DB: longerDb }, ATLAS)
    expect(res.status).toBe(409)
    expect(codes(await json(res))).toEqual(['frames/volume_duration'])
    expect(row(longer.sqlite).volume_ref).toBeNull()
  })

  it('answers concurrent_update when the row moves under the write twice', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    let n = 0
    const db = {
      ...env.CATALOG_DB,
      async batch(statements: D1PreparedStatement[]) {
        sqlite.prepare('UPDATE datasets SET title = ?, volume_color_scale = ? WHERE id = ?')
          .run(`moved ${++n}`, JSON.stringify({ ...VOLUME_SCALE, vmin: n }), DS)
        return env.CATALOG_DB.batch(statements)
      },
    } as unknown as D1Database
    const res = await complete({ ...env, CATALOG_DB: db }, ATLAS)
    expect(res.status).toBe(409)
    expect(codes(await json(res))).toEqual(['volume/concurrent_update'])
    expect(n).toBe(2)
  })

  it('does not land an upload whose claim was put back', async () => {
    // A dispatch that errored though GitHub had taken it: the run goes
    // ahead, but the upload is pending again, so neither the newest-wins
    // check nor an edit's sweep sees it.
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    const res = await complete(env, ATLAS)
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('upload_not_claimed')
    expect(row(sqlite).volume_ref).toBeNull()
  })
})

describe('a publisher edit of volume_ref or volume_layout and the atlas uploads', () => {
  const put = (env: Record<string, unknown>, body: Record<string, unknown>) =>
    datasetPut(context(env, '', {}, { body, method: 'PUT' }))

  it('wins: the encode still running is marked superseded and does not land', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const link = 'url:https://example.org/atlas/master.m3u8'
    const res = await put(env, { volume_ref: link })
    expect(res.status).toBe(200)
    expect(upload(sqlite, ATLAS)).toMatchObject({ status: 'failed', failure_reason: 'superseded_by_edit' })
    expect(await atlasUploadState(env.CATALOG_DB, row(sqlite), upload(sqlite, ATLAS))).toBe('superseded')
    const landed = await complete(env, ATLAS)
    expect(landed.status).toBe(409)
    expect((await json(landed)).error).toBe('upload_failed')
    expect(row(sqlite).volume_ref).toBe(link)
  })

  it('fails the atlas it replaced and older claimed ones, so a late report brings none back', async () => {
    const { sqlite, env } = setup()
    const ATLAS_OLDER = '01HQ' + 'A'.repeat(22)
    insertUpload(sqlite, { id: ATLAS_OLDER, kind: 'volume', status: 'completed', frameCount: 48 })
    insertUpload(sqlite, { id: ATLAS_OLD, kind: 'volume', status: 'completed', frameCount: 48 })
    expect((await complete(env, ATLAS_OLD)).status).toBe(200)
    const link = 'url:https://example.org/other/master.m3u8'
    expect((await put(env, { volume_ref: link })).status).toBe(200)
    for (const id of [ATLAS_OLD, ATLAS_OLDER]) {
      expect(upload(sqlite, id)).toMatchObject({ status: 'failed', failure_reason: 'superseded_by_edit' })
      // The runner retrying a report whose first answer was lost.
      const late = await complete(env, id)
      expect(late.status).toBe(409)
      expect((await json(late)).error).toBe('upload_failed')
    }
    expect(row(sqlite).volume_ref).toBe(link)
  })

  it('changes nothing for a save that sends volume_ref and the layout back unchanged', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const res = await put(env, { volume_ref: '', volume_layout: JSON.stringify(twoFrameLayoutJson()), title: 'Renamed' })
    expect(res.status).toBe(200)
    expect(upload(sqlite, ATLAS).status).toBe('completed')
    // And on a row that names its own atlas, with a newer one encoding.
    sqlite.prepare('UPDATE asset_uploads SET status = ? WHERE id = ?').run('failed', ATLAS)
    insertUpload(sqlite, { id: ATLAS_OLD, kind: 'volume', status: 'completed', frameCount: 48 })
    expect((await complete(env, ATLAS_OLD)).status).toBe(200)
    insertUpload(sqlite, { id: ATLAS_NEW, kind: 'volume', status: 'completed', frameCount: 48 })
    const again = await put(env, {
      volume_ref: volumeAtlasRef(DS, ATLAS_OLD),
      volume_layout: JSON.stringify(twoFrameLayoutJson()),
      title: 'Renamed again',
    })
    expect(again.status).toBe(200)
    expect(upload(sqlite, ATLAS_NEW).status).toBe('completed')
    expect(upload(sqlite, ATLAS_OLD).status).toBe('completed')
  })

  it('fails the encode in flight when the layout changes under it, and keeps the atlas the row names', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS_OLD, kind: 'volume', status: 'completed', frameCount: 48 })
    expect((await complete(env, ATLAS_OLD)).status).toBe(200)
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    // Two levels of frame 0 trade slots: the size, frames per timestep
    // and rate the encode is checked against are all as they were.
    const layout = twoFrameLayoutJson() as { levels: Array<{ at: unknown }> }
    ;[layout.levels[0].at, layout.levels[2].at] = [layout.levels[2].at, layout.levels[0].at]
    expect((await put(env, { volume_layout: JSON.stringify(layout) })).status).toBe(200)
    expect(upload(sqlite, ATLAS)).toMatchObject({ status: 'failed', failure_reason: 'superseded_by_edit' })
    expect(upload(sqlite, ATLAS_OLD).status).toBe('completed')
    const late = await complete(env, ATLAS)
    expect(late.status).toBe(409)
    expect((await json(late)).error).toBe('upload_failed')
    expect(row(sqlite).volume_ref).toBe(volumeAtlasRef(DS, ATLAS_OLD))
  })

  it('does nothing when the edit does not land', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    // The layout moves between the edit's read and its write, so the
    // write's volume guard holds it back, and the sweep with it.
    const db = interleaved(env.CATALOG_DB, {
      beforeBatch: () => {
        sqlite.prepare('UPDATE datasets SET volume_layout = ? WHERE id = ?').run(JSON.stringify(volumeLayoutJson()), DS)
      },
    })
    const res = await put({ ...env, CATALOG_DB: db }, { volume_ref: 'url:https://example.org/atlas/master.m3u8' })
    expect(res.status).toBe(409)
    expect(row(sqlite).volume_ref).toBeNull()
    expect(upload(sqlite, ATLAS).status).toBe('completed')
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
    expect(await json(res)).toMatchObject({ upload_failed: true, idempotent: false })
    expect(upload(sqlite, ATLAS)).toMatchObject({ status: 'failed', failure_reason: 'transcode_failed' })
    expect(row(sqlite)).toMatchObject({
      transcoding: 1,
      active_transcode_upload_id: COMPANION_UP,
      volume_ref: volumeAtlasRef(DS, ATLAS_OLD),
    })
    // And its encode, should it arrive after all, does not land.
    expect((await complete(env, ATLAS)).status).toBe(409)
  })

  it("fails only the claim the run was dispatched with", async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    sqlite.prepare('UPDATE asset_uploads SET completed_at = ? WHERE id = ?').run('2026-12-18T10:00:00.000Z', ATLAS)
    const report = (claimed_at?: string) =>
      transcodeFailed(context(env, '/transcode-failed', {}, {
        publisher: SERVICE,
        body: { upload_id: ATLAS, error_summary: 'cancelled', ...(claimed_at ? { claimed_at } : {}) },
      }))
    // A run cancelled by a retry's run reports the earlier claim.
    const stale = await report('2026-12-18T09:00:00.000Z')
    expect(await json(stale)).toMatchObject({ upload_failed: false, idempotent: true })
    expect(upload(sqlite, ATLAS).status).toBe('completed')
    // The claim's own run.
    const own = await report('2026-12-18T10:00:00.000Z')
    expect(await json(own)).toMatchObject({ upload_failed: true })
    expect(upload(sqlite, ATLAS)).toMatchObject({ status: 'failed', failure_reason: 'transcode_failed' })
  })

  it('fails a pending or claimed upload when the report names no claim, and refuses a malformed one', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'pending', frameCount: 48 })
    const bad = await transcodeFailed(context(env, '/transcode-failed', {}, {
      publisher: SERVICE,
      body: { upload_id: ATLAS, claimed_at: '18 Dec 2026' },
    }))
    expect(bad.status).toBe(400)
    expect(upload(sqlite, ATLAS).status).toBe('pending')
    expect((await failed(env, ATLAS)).status).toBe(200)
    expect(upload(sqlite, ATLAS).status).toBe('failed')
  })

  it('changes nothing for an encode that already landed', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    expect((await complete(env, ATLAS)).status).toBe(200)
    const res = await failed(env, ATLAS)
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ upload_failed: false, idempotent: true })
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

  it("counts the incoming companion's frames while a companion transcode runs", async () => {
    const { sqlite, env } = setup()
    const incoming = '01HW' + 'C'.repeat(22)
    insertUpload(sqlite, { id: incoming, kind: 'data', status: 'completed', frameCount: 30 })
    sqlite.prepare(`UPDATE datasets SET transcoding = 1, active_transcode_upload_id = ? WHERE id = ?`).run(incoming, DS)
    expect(await companionFrameCount(env.CATALOG_DB, row(sqlite))).toBe(30)
    // An incoming MP4 has no count: the rule is skipped.
    sqlite.prepare('UPDATE asset_uploads SET frame_count = NULL WHERE id = ?').run(incoming)
    expect(await companionFrameCount(env.CATALOG_DB, row(sqlite))).toBeNull()
  })

  it("failVolumeTranscode does not fail another dataset's upload", async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'completed', frameCount: 48 })
    const other = { ...row(sqlite), id: 'DS001' + 'A'.repeat(21) }
    expect(await failVolumeTranscode(env.CATALOG_DB, other, upload(sqlite, ATLAS), '2026-12-18T00:00:00.000Z')).toBe(false)
    expect(upload(sqlite, ATLAS).status).toBe('completed')
  })

  it('failVolumeTranscode does not fail a companion upload', async () => {
    const { sqlite, env } = setup()
    const marked = await failVolumeTranscode(env.CATALOG_DB, row(sqlite), upload(sqlite, COMPANION_UP), '2026-12-18T00:00:00.000Z')
    expect(marked).toBe(false)
    expect(upload(sqlite, COMPANION_UP).status).toBe('completed')
  })
})

describe('GET /publish/datasets/{id}: the volume link and its problems', () => {
  const read = async (env: Record<string, unknown>) => {
    const res = await datasetGet(context(env, '', {}, { method: 'GET' }))
    expect(res.status).toBe(200)
    type Problems = Array<{ field: string; code: string; message: string }> | null
    return json<{ volume_url: string | null; volume_errors: Problems; volume_warnings: Problems }>(res)
  }
  const land = (sqlite: Sqlite, uploadId: string, frames: number) => {
    insertUpload(sqlite, { id: uploadId, kind: 'volume', status: 'completed', frameCount: frames })
    sqlite.prepare('UPDATE datasets SET volume_ref = ?, volume_codec = ? WHERE id = ?')
      .run(volumeAtlasRef(DS, uploadId), CODEC, DS)
  }

  it('answers null for all three on a dataset without a volume', async () => {
    const { sqlite, env } = setup()
    sqlite.prepare('UPDATE datasets SET volume_layout = NULL, volume_color_scale = NULL WHERE id = ?').run(DS)
    const body = await read(env)
    expect(body.volume_url).toBeNull()
    expect(body.volume_errors).toBeNull()
    expect(body.volume_warnings).toBeNull()
  })

  it('answers null for all three on a database without migration 0063', async () => {
    const { sqlite, env } = setup()
    for (const c of ['volume_ref', 'volume_codec', 'volume_layout', 'volume_color_scale']) {
      sqlite.prepare(`ALTER TABLE datasets DROP COLUMN ${c}`).run()
    }
    const body = await read(env)
    expect(body.volume_url).toBeNull()
    expect(body.volume_errors).toBeNull()
    expect(body.volume_warnings).toBeNull()
  })

  it('lists what a publish would refuse: a volume with no atlas yet', async () => {
    const { env } = setup()
    const body = await read(env)
    expect(body.volume_url).toBeNull()
    expect(codes({ errors: body.volume_errors ?? [] })).toEqual(['volume_ref/required', 'volume_codec/required'])
    expect(body.volume_warnings).toEqual([])
  })

  it('links an atlas this node encoded, and answers no problems when the volume would publish', async () => {
    const { sqlite, env } = setup()
    land(sqlite, ATLAS, 48)
    const body = await read(env)
    expect(body.volume_url).toBe(`${R2_BASE}/videos/${DS}/${ATLAS}/master.m3u8`)
    expect(body.volume_errors).toEqual([])
    expect(body.volume_warnings).toEqual([])
  })

  it('warns, without refusing, when the companion was uploaded again and the atlas no longer lasts as long', async () => {
    const { sqlite, env } = setup()
    land(sqlite, ATLAS, 48)
    // A new companion of 26 timesteps; the atlas holds 24 (48 frames, 2 each).
    const NEXT = '01HV' + 'C'.repeat(22)
    insertUpload(sqlite, { id: NEXT, kind: 'data', status: 'completed', frameCount: 26 })
    sqlite.prepare('UPDATE datasets SET data_ref = ? WHERE id = ?').run(`r2:videos/${DS}/${NEXT}/master.m3u8`, DS)
    const body = await read(env)
    // A publish lets it through: the warning is not one of the errors.
    expect(body.volume_errors).toEqual([])
    const warnings = body.volume_warnings ?? []
    expect(codes({ errors: warnings })).toEqual(['volume_ref/volume_duration'])
    expect(warnings[0].message).toContain('has 26 timesteps')
    expect(warnings[0].message).toContain('encoded has 24 (48 frames at 2 per timestep)')
  })

  it('measures against the incoming companion while its transcode runs', async () => {
    const { sqlite, env } = setup()
    land(sqlite, ATLAS, 48)
    const NEXT = '01HV' + 'C'.repeat(22)
    insertUpload(sqlite, { id: NEXT, kind: 'data', status: 'completed', frameCount: 26 })
    sqlite.prepare('UPDATE datasets SET transcoding = 1, active_transcode_upload_id = ? WHERE id = ?').run(NEXT, DS)
    expect(codes({ errors: (await read(env)).volume_warnings ?? [] })).toEqual(['volume_ref/volume_duration'])
  })

  it('warns when the atlas is no longer whole timesteps of the layout', async () => {
    const { sqlite, env } = setup()
    land(sqlite, ATLAS, 47)
    const body = await read(env)
    expect(body.volume_errors).toEqual([])
    const warnings = body.volume_warnings ?? []
    expect(codes({ errors: warnings })).toEqual(['volume_ref/volume_frame_count'])
    expect(warnings[0].message).toContain('47 frames')
  })

  it('skips the duration rule for a companion whose length the node does not know', async () => {
    const { sqlite, env } = setup()
    // 25 timesteps: the seeded 24-timestep companion would fail it.
    land(sqlite, ATLAS, 50)
    sqlite.prepare('UPDATE datasets SET data_ref = ? WHERE id = ?').run('https://video.example.org/master.m3u8', DS)
    expect((await read(env)).volume_warnings).toEqual([])
  })

  it("measures only the dataset's own atlas upload", async () => {
    const { sqlite, env } = setup()
    // The bundle names a data upload, not an atlas.
    insertUpload(sqlite, { id: ATLAS, kind: 'data', status: 'completed', frameCount: 47 })
    sqlite.prepare('UPDATE datasets SET volume_ref = ?, volume_codec = ? WHERE id = ?')
      .run(volumeAtlasRef(DS, ATLAS), CODEC, DS)
    expect((await read(env)).volume_warnings).toEqual([])
  })

  it('measures only an atlas upload that landed', async () => {
    const { sqlite, env } = setup()
    insertUpload(sqlite, { id: ATLAS, kind: 'volume', status: 'failed', frameCount: 47 })
    sqlite.prepare('UPDATE datasets SET volume_ref = ?, volume_codec = ? WHERE id = ?')
      .run(volumeAtlasRef(DS, ATLAS), CODEC, DS)
    expect((await read(env)).volume_warnings).toEqual([])
  })

  it('links a url: atlas as written, and never measures it', async () => {
    const { sqlite, env } = setup()
    sqlite.prepare('UPDATE datasets SET volume_ref = ?, volume_codec = ? WHERE id = ?')
      .run(`url:${VOLUME_ATLAS_URL}`, CODEC, DS)
    const body = await read(env)
    expect(body.volume_url).toBe(VOLUME_ATLAS_URL)
    expect(body.volume_errors).toEqual([])
  })

  it('names the node, not the ref, when an r2: atlas has no public link here', async () => {
    const { sqlite, env } = setup({ env: { R2_PUBLIC_BASE: undefined, MOCK_R2: undefined } })
    land(sqlite, ATLAS, 48)
    const body = await read(env)
    expect(body.volume_url).toBeNull()
    expect(codes({ errors: body.volume_errors ?? [] })).toEqual(['volume_ref/unconfigured'])
  })

  it('reports the row rules a publish would refuse, beside the atlas checks', async () => {
    const { sqlite, env } = setup()
    land(sqlite, ATLAS, 48)
    sqlite.prepare('UPDATE datasets SET playback_fps = 4 WHERE id = ?').run(DS)
    const errors = codes({ errors: (await read(env)).volume_errors ?? [] })
    expect(errors).toContain('playback_fps/volume_timing')
  })
})

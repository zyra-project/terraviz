// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Wire-level tests for the publisher dataset endpoints.
 *
 * The middleware is tested separately, and `dataset-mutations.ts`
 * has its own coverage; this file only verifies that the route
 * handlers correctly delegate to those layers, return the right
 * status codes, and expose the right response shapes.
 *
 * To bypass the middleware, tests construct a context with
 * `data.publisher` already populated — that mirrors what the
 * middleware does when forwarding to a downstream handler.
 */

import { describe, expect, it } from 'vitest'
import { onRequestGet, onRequestPost } from './datasets'
import {
  onRequestGet as datasetGet,
  onRequestPut as datasetPut,
  onRequestDelete as datasetDelete,
} from './datasets/[id]'
import { onRequestPost as datasetPublish } from './datasets/[id]/publish'
import { onRequestPost as datasetReindex } from './datasets/[id]/reindex'
import { onRequestPost as datasetRetract } from './datasets/[id]/retract'
import { onRequestPost as datasetPreview } from './datasets/[id]/preview'
import { asD1, makeCtx, makeKV, seedFixtures } from '../_lib/test-helpers'
import type { PublisherRow } from '../_lib/publisher-store'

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

// A second, non-privileged publisher — used to exercise the
// read-open / write-owner-scoped split.
const PUBLISHER: PublisherRow = {
  ...ADMIN,
  id: 'PUB-COMM',
  email: 'comm@example.com',
  display_name: 'Community',
  role: 'author',
  is_admin: 0,
}

// A read-only reviewer — may read but authors nothing.
const REVIEWER: PublisherRow = { ...PUBLISHER, id: 'PUB-REVIEWER', email: 'r@e', role: 'reviewer' }
// A contributor — may create + edit own drafts, but cannot publish.
const CONTRIBUTOR: PublisherRow = { ...PUBLISHER, id: 'PUB-CONTRIB', email: 'co@e', role: 'contributor' }

function ctxWithPublisher<P extends string = never>(opts: {
  env: Record<string, unknown>
  url?: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
  params?: Record<string, string>
  /** The authenticated publisher the middleware would have attached.
   *  Defaults to ADMIN so the existing tests are unaffected. */
  publisher?: PublisherRow
}) {
  const url = opts.url ?? 'https://localhost/api/v1/publish/datasets'
  const headers = new Headers(opts.headers ?? {})
  if (opts.body !== undefined) headers.set('Content-Type', 'application/json')
  const init: RequestInit = {
    method: opts.method ?? 'GET',
    headers,
  }
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body)
  const request = new Request(url, init)
  return {
    request,
    env: opts.env,
    params: (opts.params ?? {}) as { [K in P]: string | string[] },
    data: { publisher: opts.publisher ?? ADMIN },
    waitUntil: () => {},
    passThroughOnException: () => {},
    next: async () => new Response(null),
    functionPath: new URL(url).pathname,
  } as unknown as Parameters<PagesFunction<Record<string, unknown>, P>>[0]
}

function setupEnv() {
  const sqlite = seedFixtures({ count: 0 })
  for (const p of [ADMIN, PUBLISHER, CONTRIBUTOR, REVIEWER]) {
    sqlite
      .prepare(
        `INSERT INTO publishers (id, email, display_name, role, is_admin, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(p.id, p.email, p.display_name, p.role, p.is_admin, p.status, p.created_at)
  }
  return {
    sqlite,
    env: {
      CATALOG_DB: asD1(sqlite),
      CATALOG_KV: makeKV(),
      PREVIEW_SIGNING_KEY: 'test-preview-secret',
    },
  }
}

async function readJson<T>(res: Response): Promise<T> {
  return JSON.parse(await res.text()) as T
}

describe('POST /api/v1/publish/datasets', () => {
  it('returns 201 + Location for a valid body', async () => {
    const { env } = setupEnv()
    const res = await onRequestPost(
      ctxWithPublisher({ env, method: 'POST', body: { title: 'Hello world', format: 'video/mp4' } }),
    )
    expect(res.status).toBe(201)
    expect(res.headers.get('location')).toMatch(/^\/api\/v1\/publish\/datasets\//)
    const body = await readJson<{ dataset: { id: string; slug: string } }>(res)
    expect(body.dataset.slug).toBe('hello-world')
  })

  it('returns 400 + structured errors for an invalid body', async () => {
    const { env } = setupEnv()
    const res = await onRequestPost(
      ctxWithPublisher({ env, method: 'POST', body: { title: 'a' } }),
    )
    expect(res.status).toBe(400)
    const body = await readJson<{ errors: Array<{ field: string; code: string }> }>(res)
    expect(body.errors.length).toBeGreaterThan(0)
  })

  it('returns 403 for a read-only reviewer (lacks content.create)', async () => {
    const { env } = setupEnv()
    const res = await onRequestPost(
      ctxWithPublisher({ env, method: 'POST', body: { title: 'Nope', format: 'video/mp4' }, publisher: REVIEWER }),
    )
    expect(res.status).toBe(403)
    expect((await readJson<{ error: string }>(res)).error).toBe('forbidden_role')
  })

  it('returns 503 identity_missing when node_identity has not been provisioned', async () => {
    const { env, sqlite } = setupEnv()
    sqlite.prepare('DELETE FROM node_identity').run()
    const res = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: 'Hello world', format: 'video/mp4' },
      }),
    )
    expect(res.status).toBe(503)
    expect((await readJson<{ error: string }>(res)).error).toBe('identity_missing')
  })

  it('returns 400 invalid_json on a non-JSON body', async () => {
    const { env } = setupEnv()
    const ctx = ctxWithPublisher({ env, method: 'POST' })
    // Replace request with a non-JSON body.
    const broken = new Request(ctx.request.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    })
    Object.defineProperty(ctx, 'request', { value: broken })
    const res = await onRequestPost(ctx)
    expect(res.status).toBe(400)
    expect((await readJson<{ error: string }>(res)).error).toBe('invalid_json')
  })
})

describe('GET /api/v1/publish/datasets', () => {
  it('lists datasets with cursor pagination', async () => {
    const { env } = setupEnv()
    for (let i = 0; i < 3; i++) {
      await onRequestPost(
        ctxWithPublisher({
          env,
          method: 'POST',
          body: { title: `Dataset ${i}`, format: 'video/mp4' },
        }),
      )
    }
    const res = await onRequestGet(ctxWithPublisher({ env }))
    expect(res.status).toBe(200)
    const body = await readJson<{
      datasets: Array<{ title: string }>
      next_cursor: string | null
    }>(res)
    expect(body.datasets).toHaveLength(3)
  })

  it('rejects an unknown ?status value', async () => {
    const { env } = setupEnv()
    const res = await onRequestGet(
      ctxWithPublisher({ env, url: 'https://localhost/api/v1/publish/datasets?status=bogus' }),
    )
    expect(res.status).toBe(400)
    expect((await readJson<{ error: string }>(res)).error).toBe('invalid_status')
  })

  it('rejects a ?limit that is not a positive integer', async () => {
    const { env } = setupEnv()
    for (const bad of ['0', '-1', '1.5', 'abc', 'Infinity']) {
      const res = await onRequestGet(
        ctxWithPublisher({ env, url: `https://localhost/api/v1/publish/datasets?limit=${bad}` }),
      )
      expect(res.status, bad).toBe(400)
      expect((await readJson<{ error: string }>(res)).error).toBe('invalid_limit')
    }
  })

  it('takes any spelling Number() reads as a whole number, and an empty ?limit as none', async () => {
    // Pinned, not endorsed: `1e2` and `0x10` are integers to Number(),
    // and harmless, since the value is bound and capped at 200.
    const { env } = setupEnv()
    for (const spelling of ['1e2', '0x10', '+5', '']) {
      const res = await onRequestGet(
        ctxWithPublisher({ env, url: `https://localhost/api/v1/publish/datasets?limit=${spelling}` }),
      )
      expect(res.status, spelling).toBe(200)
    }
  })
})

describe('GET /api/v1/publish/datasets?notice=', () => {
  // Ids as the store mints them: 26 Crockford base32 characters.
  const NOTICE_A = '01JA' + '0'.repeat(22)
  const NOTICE_B = '01JB' + '0'.repeat(22)
  // Four rows, one per choice: assigned A, assigned B, marked No
  // notice, and undecided. A is the default and the node shows it on
  // undecided rows, so the filter must still list only what was
  // *assigned* A, never the undecided row that shows it.
  function setupNotices() {
    const { env, sqlite } = setupEnv()
    sqlite
      .prepare(
        `INSERT INTO node_settings (id, features_json, updated_by, updated_at, data_notice_undecided)
         VALUES (1, '{}', ?, ?, 'default')`,
      )
      .run(ADMIN.id, '2026-01-01T00:00:00.000Z')
    const notice = sqlite.prepare(
      `INSERT INTO data_notices (id, label, text, lang, icon, is_default, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, 'Some text.', 'en', 'research', ?, ?, ?, ?, ?)`,
    )
    const at = '2026-01-01T00:00:00.000Z'
    notice.run(NOTICE_A, 'Notice A', 1, ADMIN.id, at, ADMIN.id, at)
    notice.run(NOTICE_B, 'Notice B', 0, ADMIN.id, at, ADMIN.id, at)
    return { env, sqlite }
  }

  async function createWith(env: ReturnType<typeof setupEnv>['env'], title: string, choice?: string) {
    const body: Record<string, unknown> = { title, format: 'video/mp4' }
    if (choice) body.data_notice_id = choice
    const res = await onRequestPost(ctxWithPublisher({ env, method: 'POST', body }))
    expect(res.status).toBe(201)
  }

  async function listTitles(env: ReturnType<typeof setupEnv>['env'], query: string) {
    const res = await onRequestGet(
      ctxWithPublisher({ env, url: `https://localhost/api/v1/publish/datasets?${query}`, publisher: PUBLISHER }),
    )
    expect(res.status).toBe(200)
    const body = await readJson<{ datasets: Array<{ title: string }> }>(res)
    return body.datasets.map(d => d.title).sort()
  }

  async function seedFour(env: ReturnType<typeof setupEnv>['env']) {
    await createWith(env, 'Assigned A', NOTICE_A)
    await createWith(env, 'Assigned B', NOTICE_B)
    await createWith(env, 'Marked none', 'none')
    await createWith(env, 'Left undecided')
  }

  it('lists the datasets assigned an entry, not the undecided ones showing it', async () => {
    const { env } = setupNotices()
    await seedFour(env)
    expect(await listTitles(env, `notice=${NOTICE_A}`)).toEqual(['Assigned A'])
    expect(await listTitles(env, `notice=${NOTICE_B}`)).toEqual(['Assigned B'])
  })

  it('lists No notice and undecided apart', async () => {
    const { env } = setupNotices()
    await seedFour(env)
    expect(await listTitles(env, 'notice=none')).toEqual(['Marked none'])
    expect(await listTitles(env, 'notice=undecided')).toEqual(['Left undecided'])
  })

  it('combines with ?status=', async () => {
    const { env } = setupNotices()
    await seedFour(env)
    expect(await listTitles(env, 'status=draft&notice=undecided')).toEqual(['Left undecided'])
    expect(await listTitles(env, 'status=published&notice=undecided')).toEqual([])
  })

  it('lists nothing for an id the library does not hold', async () => {
    const { env } = setupNotices()
    await seedFour(env)
    expect(await listTitles(env, `notice=${'01JZ' + '0'.repeat(22)}`)).toEqual([])
  })

  // Pages one row at a time, following next_cursor, so the cursor
  // predicate is exercised beside the notice and status ones.
  async function walkTitles(env: ReturnType<typeof setupEnv>['env'], query: string) {
    const titles: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 20; page++) {
      const q = cursor ? `${query}&cursor=${encodeURIComponent(cursor)}` : query
      const res = await onRequestGet(
        ctxWithPublisher({ env, url: `https://localhost/api/v1/publish/datasets?${q}&limit=1`, publisher: PUBLISHER }),
      )
      expect(res.status).toBe(200)
      const body = await readJson<{ datasets: Array<{ title: string }>; next_cursor: string | null }>(res)
      expect(body.datasets.length).toBeLessThanOrEqual(1)
      titles.push(...body.datasets.map(d => d.title))
      cursor = body.next_cursor
      if (!cursor) return titles.sort()
    }
    throw new Error('the cursor never ran out')
  }

  it('pages a notice filter through next_cursor without dropping or leaking rows', async () => {
    const { env } = setupNotices()
    await seedFour(env)
    await createWith(env, 'Also undecided')
    await createWith(env, 'Another A', NOTICE_A)
    expect(await walkTitles(env, 'notice=undecided')).toEqual(['Also undecided', 'Left undecided'])
    expect(await walkTitles(env, `notice=${NOTICE_A}&status=draft`)).toEqual(['Another A', 'Assigned A'])
  })

  it('rejects a value that is not an id, none or undecided', async () => {
    const { env } = setupNotices()
    // A typo is refused, not read as "no datasets": a choice in the
    // wrong case or cut short, an id lowercased, one a character short,
    // one with a letter Crockford base32 leaves out.
    const typos = ['None', 'UNDECIDED', 'undecide', NOTICE_A.toLowerCase(), NOTICE_A.slice(1), NOTICE_A.slice(0, -1) + 'U']
    for (const bad of ['', 'a%20b', 'x%27%20OR%201%3D1', 'a'.repeat(65), ...typos]) {
      const res = await onRequestGet(
        ctxWithPublisher({ env, url: `https://localhost/api/v1/publish/datasets?notice=${bad}` }),
      )
      expect(res.status, bad).toBe(400)
      expect((await readJson<{ error: string }>(res)).error).toBe('invalid_notice')
    }
  })

  it('answers 503 migration_missing without 0062, and lists as before without ?notice=', async () => {
    const { env, sqlite } = setupEnv()
    await createWith(env, 'Before notices')
    sqlite.exec(`
      DROP INDEX idx_datasets_data_notice;
      ALTER TABLE datasets DROP COLUMN data_notice_id;
      ALTER TABLE datasets DROP COLUMN data_notice_decided_at;
      ALTER TABLE datasets DROP COLUMN data_notice_decided_by;
      DROP TABLE data_notices;
    `)
    const res = await onRequestGet(
      ctxWithPublisher({ env, url: 'https://localhost/api/v1/publish/datasets?notice=undecided' }),
    )
    expect(res.status).toBe(503)
    expect((await readJson<{ error: string }>(res)).error).toBe('migration_missing')
    expect(await listTitles(env, 'status=draft')).toEqual(['Before notices'])
  })
})

describe('GET / PUT /api/v1/publish/datasets/{id}', () => {
  async function seedOne() {
    const { env, sqlite } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({ env, method: 'POST', body: { title: 'Original', format: 'video/mp4' } }),
    )
    const body = await readJson<{ dataset: { id: string } }>(created)
    return { env, sqlite, id: body.dataset.id }
  }

  it('GET returns the row', async () => {
    const { env, id } = await seedOne()
    const res = await datasetGet(ctxWithPublisher<'id'>({ env, params: { id } }))
    expect(res.status).toBe(200)
    const body = await readJson<{
      dataset: { id: string; title: string }
      keywords: string[]
      tags: string[]
    }>(res)
    expect(body.dataset.id).toBe(id)
    expect(body.keywords).toEqual([])
    expect(body.tags).toEqual([])
  })

  it('GET includes keywords + tags when present', async () => {
    const { env, id } = await seedOne()
    // Patch the row to attach decorations, mirroring how the form posts
    // them on save. The edit page prefills its chip inputs from these
    // arrays so the round-trip needs to survive the GET.
    await datasetPut(
      ctxWithPublisher<'id'>({
        env,
        method: 'PUT',
        body: { keywords: ['sst', 'anomaly'], tags: ['demo'] },
        params: { id },
      }),
    )
    const res = await datasetGet(ctxWithPublisher<'id'>({ env, params: { id } }))
    expect(res.status).toBe(200)
    const body = await readJson<{ keywords: string[]; tags: string[] }>(res)
    expect(body.keywords.sort()).toEqual(['anomaly', 'sst'])
    expect(body.tags).toEqual(['demo'])
  })

  it('GET 404 for an unknown id', async () => {
    const { env } = await seedOne()
    const res = await datasetGet(ctxWithPublisher<'id'>({ env, params: { id: 'NOPE' } }))
    expect(res.status).toBe(404)
  })

  it('PUT patches the row', async () => {
    const { env, id } = await seedOne()
    const res = await datasetPut(
      ctxWithPublisher<'id'>({ env, method: 'PUT', body: { title: 'Renamed' }, params: { id } }),
    )
    expect(res.status).toBe(200)
    const body = await readJson<{ dataset: { title: string } }>(res)
    expect(body.dataset.title).toBe('Renamed')
  })
})

describe('read-open / write-owner-scoped (whole-catalog visibility)', () => {
  /** Seed one admin-owned row + one community-owned row. */
  async function seedMixed() {
    const { env, sqlite } = setupEnv()
    const adminRow = await readJson<{ dataset: { id: string } }>(
      await onRequestPost(
        ctxWithPublisher({ env, method: 'POST', body: { title: 'Admin owned', format: 'video/mp4' } }),
      ),
    )
    const commRow = await readJson<{ dataset: { id: string } }>(
      await onRequestPost(
        ctxWithPublisher({
          env,
          method: 'POST',
          body: { title: 'Community owned', format: 'video/mp4' },
          publisher: PUBLISHER,
        }),
      ),
    )
    return { env, sqlite, adminId: adminRow.dataset.id, commId: commRow.dataset.id }
  }

  it('GET list shows a community publisher the whole catalog with per-row can_edit', async () => {
    const { env, adminId, commId } = await seedMixed()
    const res = await onRequestGet(ctxWithPublisher({ env, publisher: PUBLISHER }))
    expect(res.status).toBe(200)
    const body = await readJson<{
      datasets: Array<{ id: string; can_edit: boolean }>
    }>(res)
    // Both rows are visible, not just the community publisher's own.
    expect(body.datasets.map(d => d.id).sort()).toEqual([adminId, commId].sort())
    const byId = new Map(body.datasets.map(d => [d.id, d.can_edit]))
    expect(byId.get(commId)).toBe(true) // own row → editable
    expect(byId.get(adminId)).toBe(false) // someone else's → view-only
  })

  it('GET list marks every row can_edit for a privileged (admin) caller', async () => {
    const { env, adminId, commId } = await seedMixed()
    const res = await onRequestGet(ctxWithPublisher({ env, publisher: ADMIN }))
    const body = await readJson<{ datasets: Array<{ id: string; can_edit: boolean }> }>(res)
    for (const d of body.datasets) expect(d.can_edit).toBe(true)
    expect(body.datasets.map(d => d.id).sort()).toEqual([adminId, commId].sort())
  })

  it('GET detail lets a community publisher read another owner’s row with can_edit=false', async () => {
    const { env, adminId } = await seedMixed()
    const res = await datasetGet(
      ctxWithPublisher<'id'>({ env, params: { id: adminId }, publisher: PUBLISHER }),
    )
    expect(res.status).toBe(200)
    const body = await readJson<{ dataset: { id: string; can_edit: boolean } }>(res)
    expect(body.dataset.id).toBe(adminId)
    expect(body.dataset.can_edit).toBe(false)
  })

  it('PUT stays owner-scoped: a community publisher gets 404 editing another owner’s row', async () => {
    const { env, adminId } = await seedMixed()
    const res = await datasetPut(
      ctxWithPublisher<'id'>({
        env,
        method: 'PUT',
        body: { title: 'Hijack attempt' },
        params: { id: adminId },
        publisher: PUBLISHER,
      }),
    )
    expect(res.status).toBe(404)
  })

  it('PUT succeeds on the community publisher’s own row', async () => {
    const { env, commId } = await seedMixed()
    const res = await datasetPut(
      ctxWithPublisher<'id'>({
        env,
        method: 'PUT',
        body: { title: 'Renamed by owner' },
        params: { id: commId },
        publisher: PUBLISHER,
      }),
    )
    expect(res.status).toBe(200)
    const body = await readJson<{ dataset: { title: string } }>(res)
    expect(body.dataset.title).toBe('Renamed by owner')
  })
})

describe('a demoted read-only reviewer cannot edit/delete its own rows (security)', () => {
  it('403s on PUT and DELETE for a reviewer-owned dataset', async () => {
    const { env, sqlite } = setupEnv()
    // Admin creates a draft, then it is reassigned to the reviewer (models
    // an author who authored rows and was later demoted to reviewer).
    const created = await onRequestPost(
      ctxWithPublisher({ env, method: 'POST', body: { title: 'Was mine', format: 'video/mp4' } }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    sqlite.prepare('UPDATE datasets SET publisher_id = ? WHERE id = ?').run(REVIEWER.id, id)

    const put = await datasetPut(
      ctxWithPublisher<'id'>({ env, method: 'PUT', body: { title: 'edit' }, params: { id }, publisher: REVIEWER }),
    )
    expect(put.status).toBe(403)

    const del = await datasetDelete(
      ctxWithPublisher<'id'>({ env, method: 'DELETE', params: { id }, publisher: REVIEWER }),
    )
    expect(del.status).toBe(403)
  })
})

describe('contributor cannot publish (R4)', () => {
  it('lets a contributor create + edit its own draft but 403s on publish', async () => {
    const { env } = setupEnv()
    // Create as the contributor (content.create allowed).
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: 'Contrib draft', format: 'video/mp4', data_ref: 'vimeo:1', license_spdx: 'CC-BY-4.0' },
        publisher: CONTRIBUTOR,
      }),
    )
    expect(created.status).toBe(201)
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    // Edit own draft → allowed.
    const edit = await datasetPut(
      ctxWithPublisher<'id'>({ env, method: 'PUT', body: { title: 'Edited' }, params: { id }, publisher: CONTRIBUTOR }),
    )
    expect(edit.status).toBe(200)
    // Publish own draft → 403 (no content.publish.own).
    const pub = await datasetPublish(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id }, publisher: CONTRIBUTOR }),
    )
    expect(pub.status).toBe(403)
    expect((await readJson<{ error: string }>(pub)).error).toBe('forbidden_role')
  })
})

describe('POST /api/v1/publish/datasets/{id}/publish', () => {
  async function seedReady() {
    const { env, sqlite } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: {
          title: 'Ready to publish',
          format: 'video/mp4',
          data_ref: 'vimeo:1',
          license_spdx: 'CC-BY-4.0',
        },
      }),
    )
    const body = await readJson<{ dataset: { id: string } }>(created)
    return { env, sqlite, id: body.dataset.id }
  }

  it('flips a draft to published', async () => {
    const { env, id } = await seedReady()
    const res = await datasetPublish(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id } }),
    )
    expect(res.status).toBe(200)
    const body = await readJson<{ dataset: { published_at: string | null } }>(res)
    expect(body.dataset.published_at).not.toBeNull()
  })

  it('returns 400 with errors when the row is incomplete', async () => {
    const { env } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: 'Incomplete', format: 'video/mp4' },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    const res = await datasetPublish(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id } }),
    )
    expect(res.status).toBe(400)
    const body = await readJson<{ errors: Array<{ field: string }> }>(res)
    expect(body.errors.length).toBeGreaterThan(0)
  })

  it('returns 404 not_found as {error, message} (1f/A — envelope audit)', async () => {
    const { env } = setupEnv()
    const res = await datasetPublish(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id: 'NOPE' } }),
    )
    expect(res.status).toBe(404)
    // Mirror reindex.ts's 1d/O envelope so the CLI surfaces
    // top-level `error: 'not_found'` instead of collapsing to
    // `error: 'http_error'`. The route's pre-check absorbs the
    // common-case miss; the translation in the route handler covers
    // the race window between pre-check and mutation lookup.
    const body = await readJson<{ error: string; message: string }>(res)
    expect(body.error).toBe('not_found')
    expect(body.message).toMatch(/not found/i)
  })

  it('returns 409 transcoding_in_progress when the row is still transcoding', async () => {
    // The detail-page UI disables Publish while transcoding,
    // but the server gate is what makes it actually enforceable —
    // a direct API POST or CLI call could otherwise publish a row
    // mid-transcode and the workflow's later PATCH would
    // overwrite the still-good `data_ref` with the half-baked
    // new one. Phase 3pd review fix #1.
    const { env } = await seedReady()
    const body = await readJson<{ dataset: { id: string } }>(
      await onRequestPost(
        ctxWithPublisher({
          env,
          method: 'POST',
          body: {
            title: 'Mid-transcode',
            format: 'video/mp4',
            data_ref: 'r2:videos/old/master.m3u8',
            license_spdx: 'CC-BY-4.0',
          },
        }),
      ),
    )
    // Stamp the row directly to transcoding=1; this models the
    // state /asset/complete left it in after firing the dispatch.
    ;(
      env.CATALOG_DB as unknown as { prepare: (q: string) => { bind: (...a: unknown[]) => { run: () => void } } }
    )
      .prepare('UPDATE datasets SET transcoding = 1 WHERE id = ?')
      .bind(body.dataset.id)
      .run()
    const res = await datasetPublish(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id: body.dataset.id } }),
    )
    expect(res.status).toBe(409)
    const errBody = await readJson<{ errors: Array<{ code: string }> }>(res)
    expect(errBody.errors[0].code).toBe('transcoding_in_progress')
  })
})

describe('POST /api/v1/publish/datasets/{id}/reindex', () => {
  it('returns 200 + the dataset for a published row when bindings are present', async () => {
    const { env } = setupEnv()
    const envWithMocks = { ...env, MOCK_AI: 'true', MOCK_VECTORIZE: 'true' }
    const created = await onRequestPost(
      ctxWithPublisher({
        env: envWithMocks,
        method: 'POST',
        body: {
          title: 'Already published',
          format: 'video/mp4',
          data_ref: 'vimeo:1',
          license_spdx: 'CC-BY-4.0',
        },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    await datasetPublish(
      ctxWithPublisher<'id'>({ env: envWithMocks, method: 'POST', params: { id } }),
    )

    const res = await datasetReindex(
      ctxWithPublisher<'id'>({ env: envWithMocks, method: 'POST', params: { id } }),
    )
    expect(res.status).toBe(200)
    const body = await readJson<{ dataset: { id: string } }>(res)
    expect(body.dataset.id).toBe(id)
  })

  it('returns 409 not_published for a draft row', async () => {
    const { env } = setupEnv()
    const envWithMocks = { ...env, MOCK_AI: 'true', MOCK_VECTORIZE: 'true' }
    const created = await onRequestPost(
      ctxWithPublisher({
        env: envWithMocks,
        method: 'POST',
        body: { title: 'Just a draft', format: 'video/mp4' },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id

    const res = await datasetReindex(
      ctxWithPublisher<'id'>({ env: envWithMocks, method: 'POST', params: { id } }),
    )
    expect(res.status).toBe(409)
    const body = await readJson<{ errors: Array<{ code: string }> }>(res)
    expect(body.errors[0].code).toBe('not_published')
  })

  it('returns 503 embed_unconfigured as {error, message} (1d/O — structural error envelope)', async () => {
    const { env } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: {
          title: 'Pre-vectorize',
          format: 'video/mp4',
          data_ref: 'vimeo:1',
          license_spdx: 'CC-BY-4.0',
        },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    await datasetPublish(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id } }),
    )

    const res = await datasetReindex(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id } }),
    )
    expect(res.status).toBe(503)
    // Mirrors publish.ts's identity_missing envelope rather than
    // the {errors} validation shape so the CLI can surface the
    // top-level `error` code instead of collapsing to "http_error".
    const body = await readJson<{ error: string; message: string }>(res)
    expect(body.error).toBe('embed_unconfigured')
    expect(body.message).toMatch(/bindings/i)
  })

  it('returns 404 not_found as {error, message} (1d/O)', async () => {
    const { env } = setupEnv()
    const envWithMocks = { ...env, MOCK_AI: 'true', MOCK_VECTORIZE: 'true' }
    const res = await datasetReindex(
      ctxWithPublisher<'id'>({
        env: envWithMocks,
        method: 'POST',
        params: { id: 'NOPE' },
      }),
    )
    expect(res.status).toBe(404)
    // Pre-1d/O this came back as {errors:[{code:'not_found'}]} which
    // the CLI translated to top-level `error: 'http_error'`. Now
    // mirrors publish/retract's not-found envelope.
    const body = await readJson<{ error: string; message: string }>(res)
    expect(body.error).toBe('not_found')
  })
})

describe('POST /api/v1/publish/datasets/{id}/retract', () => {
  it('stamps retracted_at', async () => {
    const { env } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: 'Will go away', format: 'video/mp4' },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    const res = await datasetRetract(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id } }),
    )
    expect(res.status).toBe(200)
    const body = await readJson<{ dataset: { retracted_at: string | null } }>(res)
    expect(body.dataset.retracted_at).not.toBeNull()
  })

  it('returns 404 not_found as {error, message} (1f/A — envelope audit)', async () => {
    const { env } = setupEnv()
    const res = await datasetRetract(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id: 'NOPE' } }),
    )
    expect(res.status).toBe(404)
    const body = await readJson<{ error: string; message: string }>(res)
    expect(body.error).toBe('not_found')
    expect(body.message).toMatch(/not found/i)
  })
})

describe('audit_events writes', () => {
  interface AuditRow {
    actor_kind: string
    actor_id: string
    action: string
    subject_kind: string
    subject_id: string
    metadata_json: string | null
  }
  function readAudit(
    sqlite: ReturnType<typeof setupEnv>['sqlite'],
    subjectId: string,
  ): AuditRow[] {
    return sqlite
      .prepare(
        `SELECT actor_kind, actor_id, action, subject_kind, subject_id, metadata_json
           FROM audit_events WHERE subject_id = ? ORDER BY id`,
      )
      .all(subjectId) as AuditRow[]
  }

  it('records dataset.create on POST', async () => {
    const { env, sqlite } = setupEnv()
    const res = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: 'Audited', format: 'video/mp4' },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(res)).dataset.id
    const rows = readAudit(sqlite, id)
    expect(rows).toHaveLength(1)
    expect(rows[0].actor_kind).toBe('publisher')
    expect(rows[0].actor_id).toBe(ADMIN.id)
    expect(rows[0].action).toBe('dataset.create')
    expect(rows[0].subject_kind).toBe('dataset')
    expect(JSON.parse(rows[0].metadata_json ?? '{}')).toMatchObject({
      slug: 'audited',
      format: 'video/mp4',
    })
  })

  it('records dataset.update on PUT with the touched fields', async () => {
    const { env, sqlite } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: 'Pre-edit', format: 'video/mp4' },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    await datasetPut(
      ctxWithPublisher<'id'>({
        env,
        method: 'PUT',
        body: { title: 'Renamed', abstract: 'new copy' },
        params: { id },
      }),
    )
    const rows = readAudit(sqlite, id)
    const updateRows = rows.filter(r => r.action === 'dataset.update')
    expect(updateRows).toHaveLength(1)
    expect(JSON.parse(updateRows[0].metadata_json ?? '{}')).toEqual({
      fields: ['abstract', 'title'],
      changed: { title: { from: 'Pre-edit', to: 'Renamed' } },
      notice: { choice: 'undecided', shown: null },
    })
  })

  it('records dataset.publish on the publish route', async () => {
    const { env, sqlite } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: {
          title: 'Audit publish',
          format: 'video/mp4',
          data_ref: 'vimeo:1',
          license_spdx: 'CC-BY-4.0',
        },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    await datasetPublish(ctxWithPublisher<'id'>({ env, method: 'POST', params: { id } }))
    const rows = readAudit(sqlite, id).filter(r => r.action === 'dataset.publish')
    expect(rows).toHaveLength(1)
    expect(rows[0].actor_id).toBe(ADMIN.id)
  })

  it('records dataset.retract on the retract route', async () => {
    const { env, sqlite } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: 'Audit retract', format: 'video/mp4' },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    await datasetRetract(ctxWithPublisher<'id'>({ env, method: 'POST', params: { id } }))
    const rows = readAudit(sqlite, id).filter(r => r.action === 'dataset.retract')
    expect(rows).toHaveLength(1)
    expect(rows[0].actor_id).toBe(ADMIN.id)
  })

  it('does not record an audit row when create fails validation', async () => {
    const { env, sqlite } = setupEnv()
    const res = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: '', format: 'video/mp4' },
      }),
    )
    expect(res.status).toBe(400)
    const rowCount = (
      sqlite.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }
    ).c
    expect(rowCount).toBe(0)
  })
})

describe('POST /api/v1/publish/datasets/{id}/preview', () => {
  it('returns a token + consumer URL', async () => {
    const { env } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: 'Preview me', format: 'video/mp4' },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    const res = await datasetPreview(
      ctxWithPublisher<'id'>({ env, method: 'POST', params: { id }, body: {} }),
    )
    expect(res.status).toBe(200)
    const body = await readJson<{ token: string; url: string; expires_in: number }>(res)
    expect(body.token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(body.url).toBe(`/api/v1/datasets/${id}/preview/${body.token}`)
    expect(body.expires_in).toBe(15 * 60)
  })

  it('rejects an out-of-range ttl_seconds', async () => {
    const { env } = setupEnv()
    const created = await onRequestPost(
      ctxWithPublisher({
        env,
        method: 'POST',
        body: { title: 'Preview me', format: 'video/mp4' },
      }),
    )
    const id = (await readJson<{ dataset: { id: string } }>(created)).dataset.id
    const res = await datasetPreview(
      ctxWithPublisher<'id'>({
        env,
        method: 'POST',
        params: { id },
        body: { ttl_seconds: 9_999_999 },
      }),
    )
    expect(res.status).toBe(400)
    expect((await readJson<{ error: string }>(res)).error).toBe('invalid_ttl')
  })
})

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The data-notice library's routes and store, against real migrations
 * (`docs/DATA_DISCLAIMER_PLAN.md` §Publish API and §Propagating a
 * change).
 *
 * The parts with wrong answers available: who may write (admins only),
 * what a write refuses (a duplicate label, a notice in use, the default
 * while undecided datasets show it), which rows a write touches (exactly
 * those whose resolved notice changes, stamped in ISO form, and none for
 * a save that changes no wording), and the audit row (in the same batch,
 * with the wording as it was). The last test follows a rewording through
 * the federation feed to a subscriber whose cursor is already past it.
 */

import { describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import { onRequestGet, onRequestPost } from './data-notices'
import { onRequestDelete, onRequestPut } from './data-notices/[id]'
import { onRequestPost as onAssign } from './data-notices/assign'
import { asD1, makeKV, seedFixtures } from '../_lib/test-helpers'
import { SNAPSHOT_KEY } from '../_lib/snapshot'
import { DATA_NOTICE_ASSIGN_MAX, readPublishNoticeState } from '../_lib/data-notice-store'
import { buildFeedPage, decodeFeedCursor } from '../_lib/federation-feed'
import { d1FederationFeedStore } from '../_lib/federation-feed-d1'
import { serializeDataset } from '../_lib/dataset-serializer'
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
const PUBLISHER: PublisherRow = { ...ADMIN, id: 'PUB-PUB', email: 'p@e', role: 'publisher', is_admin: 0 }
const EDITOR: PublisherRow = { ...ADMIN, id: 'PUB-ED', email: 'e@e', role: 'editor', is_admin: 0 }
const SERVICE: PublisherRow = { ...ADMIN, id: 'PUB-SVC', email: 's@e', role: 'service', is_admin: 0 }

const D = (i: number) => `DS${String(i).padStart(3, '0')}${'A'.repeat(21)}`
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const RESEARCH = {
  label: 'RESEARCH PURPOSES ONLY',
  text: 'PLEASE NOTE: This dataset is for RESEARCH PURPOSES ONLY.',
  icon: 'research',
}

function setup(opts: { count?: number; before0062?: boolean } = {}) {
  const sqlite = seedFixtures({ count: opts.count ?? 4 })
  for (const p of [ADMIN, PUBLISHER, EDITOR, SERVICE]) {
    sqlite
      .prepare(
        `INSERT INTO publishers (id, email, display_name, role, is_admin, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(p.id, p.email, p.display_name, p.role, p.is_admin, p.status, p.created_at)
  }
  sqlite
    .prepare(`INSERT INTO node_settings (id, features_json, updated_by, updated_at) VALUES (1, '{}', ?, ?)`)
    .run(ADMIN.id, '2026-01-01T00:00:00.000Z')
  if (opts.before0062) {
    sqlite.exec(`
      DROP INDEX idx_datasets_data_notice;
      ALTER TABLE datasets DROP COLUMN data_notice_id;
      ALTER TABLE datasets DROP COLUMN data_notice_decided_at;
      ALTER TABLE datasets DROP COLUMN data_notice_decided_by;
      ALTER TABLE node_settings DROP COLUMN data_notice_undecided;
      ALTER TABLE node_settings DROP COLUMN data_notice_output;
      DROP TABLE data_notices;
    `)
  }
  const kv = makeKV()
  kv._store.set(SNAPSHOT_KEY, '{"cached":true}')
  return { sqlite, kv, env: { CATALOG_DB: asD1(sqlite), CATALOG_KV: kv } }
}

type Env = ReturnType<typeof setup>['env']

function ctx(opts: { env: Env; method: string; path?: string; id?: string; publisher?: PublisherRow; body?: unknown; rawBody?: string }) {
  const url = `https://localhost/api/v1/publish/data-notices${opts.path ?? ''}`
  const init: RequestInit = { method: opts.method, headers: new Headers() }
  if (opts.rawBody !== undefined || opts.body !== undefined) {
    ;(init.headers as Headers).set('Content-Type', 'application/json')
    init.body = opts.rawBody ?? JSON.stringify(opts.body)
  }
  return {
    request: new Request(url, init),
    env: opts.env,
    params: opts.id ? { id: opts.id } : {},
    data: { publisher: opts.publisher ?? ADMIN },
    waitUntil: () => {},
    passThroughOnException: () => {},
    next: async () => new Response(null),
    functionPath: new URL(url).pathname,
  } as never
}

async function create(env: Env, body: Record<string, unknown> = RESEARCH, publisher = ADMIN) {
  const res = await onRequestPost(ctx({ env, method: 'POST', body, publisher }))
  return { res, body: (await res.json()) as Record<string, any> }
}

async function update(env: Env, id: string, body: Record<string, unknown>, publisher = ADMIN) {
  const res = await onRequestPut(ctx({ env, method: 'PUT', path: `/${id}`, id, body, publisher }))
  return { res, body: (await res.json()) as Record<string, any> }
}

async function assign(env: Env, body: unknown, publisher = ADMIN) {
  const res = await onAssign(ctx({ env, method: 'POST', path: '/assign', body, publisher }))
  return { res, body: (await res.json()) as Record<string, any> }
}

function updatedAt(sqlite: Database.Database): Record<string, string> {
  const rows = sqlite.prepare('SELECT id, updated_at FROM datasets ORDER BY id').all() as Array<{ id: string; updated_at: string }>
  return Object.fromEntries(rows.map(r => [r.id, r.updated_at]))
}

/** Every row's `updated_at` set to a fixed past instant, then read: the
 *  `before` of a touch test. Without it a touch in the same millisecond
 *  as the setup's own writes reads as no touch, which a loaded runner
 *  hits. */
function backdated(sqlite: Database.Database): Record<string, string> {
  sqlite.prepare("UPDATE datasets SET updated_at = '2000-01-01T00:00:00.000Z'").run()
  return updatedAt(sqlite)
}

function audits(sqlite: Database.Database, action: string): Array<{ actor_id: string; subject_id: string | null; metadata: any }> {
  return (
    sqlite
      .prepare('SELECT actor_id, subject_id, metadata_json FROM audit_events WHERE action = ? ORDER BY rowid')
      .all(action) as Array<{ actor_id: string; subject_id: string | null; metadata_json: string }>
  ).map(r => ({ actor_id: r.actor_id, subject_id: r.subject_id, metadata: JSON.parse(r.metadata_json) }))
}

function setUndecided(sqlite: Database.Database, value: 'none' | 'default' | null) {
  sqlite.prepare('UPDATE node_settings SET data_notice_undecided = ? WHERE id = 1').run(value)
}

/** `env` with `action` run against the database just before the first
 *  statement starting `prefix` is prepared: another admin's write
 *  landing between a route's read and its batch. */
function raceBefore(env: Env, sqlite: Database.Database, prefix: string, action: string): Env {
  let done = false
  const db = env.CATALOG_DB
  const racing = {
    ...db,
    prepare(sql: string) {
      if (!done && sql.trimStart().startsWith(prefix)) {
        done = true
        sqlite.exec(action)
      }
      return db.prepare(sql)
    },
  }
  return { ...env, CATALOG_DB: racing as typeof db }
}

describe('reading the library', () => {
  it('is empty on a new node, and counts every dataset as undecided', async () => {
    const { env } = setup({ count: 3 })
    const res = await onRequestGet(ctx({ env, method: 'GET', publisher: PUBLISHER }))
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await res.json()).toEqual({ notices: [], undecidedDatasets: 3 })
  })

  it('lists the default first, with usage counted over drafts too', async () => {
    const { env, sqlite } = setup()
    const a = (await create(env, { label: 'Zeta', text: 'Z.' })).body.notice
    const b = (await create(env, { ...RESEARCH, isDefault: true })).body.notice
    sqlite.prepare('UPDATE datasets SET published_at = NULL WHERE id = ?').run(D(0))
    await assign(env, { datasetIds: [D(0), D(1)], noticeId: a.id })
    const body = (await (await onRequestGet(ctx({ env, method: 'GET' }))).json()) as any
    expect(body.notices.map((n: any) => [n.id, n.isDefault, n.usage])).toEqual([
      [b.id, true, 0],
      [a.id, false, 2],
    ])
    expect(body.undecidedDatasets).toBe(2)
  })

  it('flags an entry a hand edit has made unreadable, rather than hiding it', async () => {
    const { env, sqlite } = setup()
    const id = (await create(env)).body.notice.id
    sqlite.prepare(`UPDATE data_notices SET text = 'two' || char(10) || 'lines' WHERE id = ?`).run(id)
    const body = (await (await onRequestGet(ctx({ env, method: 'GET' }))).json()) as any
    expect(body.notices[0]).toMatchObject({ id, problem: 'unreadable' })
  })

  it('marks an icon this build does not draw apart from an entry that shows nothing', async () => {
    const { env, sqlite } = setup()
    const id = (await create(env)).body.notice.id
    sqlite.prepare(`UPDATE data_notices SET icon = 'sparkle' WHERE id = ?`).run(id)
    const read = async () => ((await (await onRequestGet(ctx({ env, method: 'GET' }))).json()) as any).notices[0]
    // Shown with the default icon, so visitors still see it.
    expect(await read()).toMatchObject({ id, problem: 'unknown-icon' })
    // A language that is not a tag drops the notice, whatever the icon.
    sqlite.prepare(`UPDATE data_notices SET lang = 'not a tag' WHERE id = ?`).run(id)
    expect(await read()).toMatchObject({ id, problem: 'unreadable' })
    sqlite.prepare(`UPDATE data_notices SET lang = 'en', icon = 'research' WHERE id = ?`).run(id)
    expect(await read()).not.toHaveProperty('problem')
  })
})

describe('creating a notice', () => {
  it('stores it with the defaults filled, audits it and busts the snapshot', async () => {
    const { env, sqlite, kv } = setup()
    const { res, body } = await create(env, { label: ' Provisional ', text: 'Subject to revision.' })
    expect(res.status).toBe(201)
    expect(body.notice).toMatchObject({
      label: 'Provisional',
      text: 'Subject to revision.',
      lang: 'en',
      icon: 'notice',
      isDefault: false,
      usage: 0,
      createdBy: ADMIN.id,
    })
    expect(body.notice.createdAt).toMatch(ISO)
    expect(kv._store.has(SNAPSHOT_KEY)).toBe(false)
    expect(audits(sqlite, 'data_notice.create')).toEqual([
      {
        actor_id: ADMIN.id,
        subject_id: body.notice.id,
        metadata: { next: { label: 'Provisional', text: 'Subject to revision.', lang: 'en', icon: 'notice', isDefault: false } },
      },
    ])
  })

  it.each([
    ['a publisher', PUBLISHER],
    ['an editor', EDITOR],
    ['a service token', SERVICE],
  ])('is refused to %s', async (_label, publisher) => {
    const { env, sqlite } = setup()
    const { res, body } = await create(env, RESEARCH, publisher)
    expect(res.status).toBe(403)
    expect(body.error).toBe('forbidden_role')
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM data_notices').get()).toEqual({ n: 0 })
  })

  it('refuses field problems with field errors, and bad JSON', async () => {
    const { env } = setup()
    const { res, body } = await create(env, { label: '', text: 'x'.repeat(601), icon: 'triangle', isDefault: 'yes' })
    expect(res.status).toBe(400)
    expect(body.errors.map((e: any) => [e.field, e.code])).toEqual([
      ['label', 'required'],
      ['text', 'too_long'],
      ['icon', 'invalid'],
      ['isDefault', 'invalid'],
    ])
    const bad = await onRequestPost(ctx({ env, method: 'POST', rawBody: '{' }))
    expect(bad.status).toBe(400)
  })

  it('refuses a label another notice has, ignoring case', async () => {
    const { env } = setup()
    await create(env)
    const { res, body } = await create(env, { label: 'research purposes only', text: 'Other.' })
    expect(res.status).toBe(409)
    expect(body.errors).toEqual([{ field: 'label', code: 'label_taken', message: expect.any(String) }])
  })

  it('moves the default here, so there is only ever one', async () => {
    const { env, sqlite } = setup()
    const first = (await create(env, { ...RESEARCH, isDefault: true })).body.notice
    const second = (await create(env, { label: 'Provisional', text: 'P.', isDefault: true })).body.notice
    const defaults = sqlite.prepare('SELECT id FROM data_notices WHERE is_default = 1').all()
    expect(defaults).toEqual([{ id: second.id }])
    expect(first.id).not.toBe(second.id)
  })

  it('touches the undecided datasets when a new default replaces the one they show', async () => {
    const { env, sqlite } = setup({ count: 3 })
    await create(env, { ...RESEARCH, isDefault: true })
    const decided = (await create(env, { label: 'Other', text: 'O.' })).body.notice
    await assign(env, { datasetIds: [D(0)], noticeId: decided.id })
    setUndecided(sqlite, 'default')
    const before = backdated(sqlite)
    await create(env, { label: 'Provisional', text: 'P.', isDefault: true })
    const after = updatedAt(sqlite)
    expect(after[D(0)]).toBe(before[D(0)])
    for (const id of [D(1), D(2)]) {
      expect(after[id]).not.toBe(before[id])
      expect(after[id]).toMatch(ISO)
    }
  })

  it('touches nothing for a new default while undecided datasets show nothing', async () => {
    const { env, sqlite } = setup({ count: 2 })
    const before = backdated(sqlite)
    await create(env, { ...RESEARCH, isDefault: true })
    expect(updatedAt(sqlite)).toEqual(before)
  })
})

describe('rewording a notice', () => {
  async function library() {
    const s = setup({ count: 4 })
    const research = (await create(s.env, { ...RESEARCH, isDefault: true })).body.notice
    const other = (await create(s.env, { label: 'Provisional', text: 'P.' })).body.notice
    await assign(s.env, { datasetIds: [D(0)], noticeId: research.id })
    await assign(s.env, { datasetIds: [D(1)], noticeId: other.id })
    await assign(s.env, { datasetIds: [D(2)], noticeId: null })
    // D(3) stays undecided.
    return { ...s, research, other }
  }

  it('refuses a save that would keep a broken stored language, and takes one that sends it', async () => {
    const { env, sqlite, other } = await library()
    sqlite.prepare(`UPDATE data_notices SET lang = 'not a tag' WHERE id = ?`).run(other.id)
    const before = backdated(sqlite)
    // Leaving `lang` out keeps the stored one, which shows visitors
    // nothing: a 200 here would say the entry was repaired.
    const kept = await update(env, other.id, { label: 'Provisional', text: 'Reworded.' })
    expect(kept.res.status).toBe(400)
    expect(kept.body.errors).toEqual([expect.objectContaining({ field: 'lang', code: 'required' })])
    expect(audits(sqlite, 'data_notice.update')).toEqual([])
    expect(updatedAt(sqlite)).toEqual(before)
    const sent = await update(env, other.id, { label: 'Provisional', text: 'Reworded.', lang: 'en' })
    expect(sent.res.status).toBe(200)
    expect(sent.body.notice).not.toHaveProperty('problem')
  })

  it('touches exactly the datasets assigned it, in ISO form', async () => {
    const { env, sqlite, other } = await library()
    const before = backdated(sqlite)
    const { res, body } = await update(env, other.id, { label: 'Provisional', text: 'Reworded.' })
    expect(res.status).toBe(200)
    expect(body.notice.text).toBe('Reworded.')
    const after = updatedAt(sqlite)
    expect(after[D(1)]).not.toBe(before[D(1)])
    expect(after[D(1)]).toMatch(ISO)
    for (const id of [D(0), D(2), D(3)]) expect(after[id], id).toBe(before[id])
  })

  it('also touches the undecided datasets when the default is reworded and they show it', async () => {
    const { env, sqlite, research } = await library()
    setUndecided(sqlite, 'default')
    const before = backdated(sqlite)
    await update(env, research.id, { ...RESEARCH, text: 'Reworded research notice.' })
    const after = updatedAt(sqlite)
    for (const id of [D(0), D(3)]) expect(after[id], id).not.toBe(before[id])
    for (const id of [D(1), D(2)]) expect(after[id], id).toBe(before[id])
  })

  it('leaves the undecided datasets when they show nothing', async () => {
    const { env, sqlite, research } = await library()
    const before = backdated(sqlite)
    await update(env, research.id, { ...RESEARCH, text: 'Reworded research notice.' })
    expect(updatedAt(sqlite)[D(3)]).toBe(before[D(3)])
  })

  it.each([
    ['label', { label: 'Research only' }],
    ['lang', { lang: 'en-US' }],
    ['icon', { icon: 'info' }],
  ])('touches on a change to the %s alone, since all four reach the wire', async (_f, change) => {
    const { env, sqlite, research } = await library()
    const before = backdated(sqlite)
    await update(env, research.id, { ...RESEARCH, ...change })
    expect(updatedAt(sqlite)[D(0)]).not.toBe(before[D(0)])
  })

  it('touches nothing for a save that changes no wording', async () => {
    const { env, sqlite, research } = await library()
    setUndecided(sqlite, 'default')
    const before = backdated(sqlite)
    const { res } = await update(env, research.id, { ...RESEARCH, lang: 'en' })
    expect(res.status).toBe(200)
    expect(updatedAt(sqlite)).toEqual(before)
  })

  it('touches the undecided datasets when the default moves to it', async () => {
    const { env, sqlite, other } = await library()
    setUndecided(sqlite, 'default')
    const before = backdated(sqlite)
    await update(env, other.id, { label: 'Provisional', text: 'P.', isDefault: true })
    const after = updatedAt(sqlite)
    expect(after[D(3)]).not.toBe(before[D(3)])
    for (const id of [D(0), D(1), D(2)]) expect(after[id], id).toBe(before[id])
    expect(sqlite.prepare('SELECT id FROM data_notices WHERE is_default = 1').all()).toEqual([{ id: other.id }])
  })

  it('keeps the default flag when isDefault is left out', async () => {
    const { env, research } = await library()
    const { body } = await update(env, research.id, { ...RESEARCH, text: 'New.' })
    expect(body.notice.isDefault).toBe(true)
  })

  it('keeps a stored lang and icon the body leaves out, and resets one sent as null', async () => {
    const { env, other } = await library()
    await update(env, other.id, { label: 'Provisional', text: 'P.', lang: 'es-MX', icon: 'info' })
    const kept = await update(env, other.id, { label: 'Provisional', text: 'Reworded.' })
    expect(kept.body.notice).toMatchObject({ text: 'Reworded.', lang: 'es-MX', icon: 'info' })
    const reset = await update(env, other.id, { label: 'Provisional', text: 'Reworded.', lang: null, icon: null })
    expect(reset.body.notice).toMatchObject({ lang: 'en', icon: 'notice' })
  })

  it('keeps a lang and icon another admin set since the read, when the body leaves them out', async () => {
    const { env, sqlite, other } = await library()
    const racing = raceBefore(
      env,
      sqlite,
      'INSERT INTO audit_events',
      `UPDATE data_notices SET lang = 'fr', icon = 'info' WHERE id = '${other.id}'`,
    )
    const { res, body } = await update(racing, other.id, { label: 'Provisional', text: 'Reworded.' })
    expect(res.status).toBe(200)
    expect(body.notice).toMatchObject({ text: 'Reworded.', lang: 'fr', icon: 'info' })
    expect(audits(sqlite, 'data_notice.update').at(-1)?.metadata.next).toMatchObject({ lang: 'fr', icon: 'info' })
  })

  it('does not move back a default another admin moved, when isDefault is left out', async () => {
    const { env, sqlite, research, other } = await library()
    // Read while `other` is not the default; written after it became one.
    const racing = raceBefore(
      env,
      sqlite,
      'INSERT INTO audit_events',
      `UPDATE data_notices SET is_default = 0; UPDATE data_notices SET is_default = 1 WHERE id = '${other.id}'`,
    )
    const { res, body } = await update(racing, other.id, { label: 'Provisional', text: 'Reworded.' })
    expect(res.status).toBe(200)
    expect(body.notice.isDefault).toBe(true)
    expect(audits(sqlite, 'data_notice.update').at(-1)?.metadata.next.isDefault).toBe(true)
    expect(sqlite.prepare('SELECT id FROM data_notices WHERE is_default = 1').all()).toEqual([{ id: other.id }])
    void research
  })

  it('takes the default back from whichever entry holds it at write time', async () => {
    const { env, sqlite, research, other } = await library()
    const third = (await create(env, { label: 'Third', text: 'T.' })).body.notice
    // Read while `research` is the default; written after `third` took it.
    const racing = raceBefore(
      env,
      sqlite,
      'INSERT INTO audit_events',
      `UPDATE data_notices SET is_default = 0; UPDATE data_notices SET is_default = 1 WHERE id = '${third.id}'`,
    )
    const { res } = await update(racing, research.id, { ...RESEARCH, isDefault: true })
    expect(res.status).toBe(200)
    expect(sqlite.prepare('SELECT id FROM data_notices WHERE is_default = 1').all()).toEqual([{ id: research.id }])
    void other
  })

  it('answers 404 for a notice deleted between the read and the write', async () => {
    const { env, sqlite, other } = await library()
    sqlite.prepare("UPDATE datasets SET data_notice_id = NULL WHERE data_notice_id = ?").run(other.id)
    const racing = raceBefore(env, sqlite, 'INSERT INTO audit_events', `DELETE FROM data_notices WHERE id = '${other.id}'`)
    expect((await update(racing, other.id, { label: 'Provisional', text: 'Reworded.' })).res.status).toBe(404)
    expect(audits(sqlite, 'data_notice.update')).toEqual([])
  })

  it('leaves the default where it was when the notice made the default is deleted mid-write', async () => {
    const { env, sqlite, research, other } = await library()
    sqlite.prepare("UPDATE datasets SET data_notice_id = NULL WHERE data_notice_id = ?").run(other.id)
    const racing = raceBefore(env, sqlite, 'INSERT INTO audit_events', `DELETE FROM data_notices WHERE id = '${other.id}'`)
    const { res } = await update(racing, other.id, { label: 'Provisional', text: 'P.', isDefault: true })
    expect(res.status).toBe(404)
    expect(sqlite.prepare('SELECT id FROM data_notices WHERE is_default = 1').all()).toEqual([{ id: research.id }])
    expect(audits(sqlite, 'data_notice.update')).toEqual([])
  })

  it('refuses to unmark the default while undecided datasets show it, and audits nothing', async () => {
    const { env, sqlite, research } = await library()
    setUndecided(sqlite, 'default')
    const { res, body } = await update(env, research.id, { ...RESEARCH, isDefault: false })
    expect(res.status).toBe(409)
    expect(body.error).toBe('default_in_use')
    expect(audits(sqlite, 'data_notice.update')).toEqual([])
    expect(sqlite.prepare('SELECT is_default FROM data_notices WHERE id = ?').get(research.id)).toEqual({ is_default: 1 })
  })

  it('records the wording as it was and as it is, in the same batch', async () => {
    const { env, sqlite, other } = await library()
    await update(env, other.id, { label: 'Provisional data', text: 'Reworded.', lang: 'en-US', icon: 'info' })
    expect(audits(sqlite, 'data_notice.update')).toEqual([
      {
        actor_id: ADMIN.id,
        subject_id: other.id,
        metadata: {
          previous: { label: 'Provisional', text: 'P.', lang: 'en', icon: 'notice', isDefault: false },
          next: { label: 'Provisional data', text: 'Reworded.', lang: 'en-US', icon: 'info', isDefault: false },
        },
      },
    ])
  })

  it('refuses a label another notice has, a missing notice, and non-admins', async () => {
    const { env, research, other } = await library()
    expect((await update(env, other.id, { label: 'Research Purposes Only', text: 'P.' })).res.status).toBe(409)
    expect((await update(env, 'NOPE', RESEARCH)).res.status).toBe(404)
    expect((await update(env, research.id, RESEARCH, EDITOR)).res.status).toBe(403)
  })
})

describe('deleting a notice', () => {
  it('removes an unused notice, audits its wording and busts the snapshot', async () => {
    const { env, sqlite, kv } = setup()
    const id = (await create(env, { label: 'Provisional', text: 'P.' })).body.notice.id
    kv._store.set(SNAPSHOT_KEY, 'x')
    const res = await onRequestDelete(ctx({ env, method: 'DELETE', path: `/${id}`, id }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ deleted: true })
    expect(kv._store.has(SNAPSHOT_KEY)).toBe(false)
    expect(audits(sqlite, 'data_notice.delete')).toEqual([
      {
        actor_id: ADMIN.id,
        subject_id: id,
        metadata: { previous: { label: 'Provisional', text: 'P.', lang: 'en', icon: 'notice', isDefault: false } },
      },
    ])
  })

  it('refuses a notice in use, with the count, drafts included', async () => {
    const { env, sqlite } = setup()
    const id = (await create(env)).body.notice.id
    sqlite.prepare('UPDATE datasets SET published_at = NULL WHERE id = ?').run(D(2))
    await assign(env, { datasetIds: [D(1), D(2)], noticeId: id })
    const res = await onRequestDelete(ctx({ env, method: 'DELETE', path: `/${id}`, id }))
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'notice_in_use', count: 2 })
    expect(audits(sqlite, 'data_notice.delete')).toEqual([])
  })

  it('refuses the default while undecided datasets show it', async () => {
    const { env, sqlite } = setup()
    const id = (await create(env, { ...RESEARCH, isDefault: true })).body.notice.id
    setUndecided(sqlite, 'default')
    const res = await onRequestDelete(ctx({ env, method: 'DELETE', path: `/${id}`, id }))
    expect(res.status).toBe(409)
    expect(((await res.json()) as any).error).toBe('default_in_use')
  })

  it('answers 404, not default_in_use, for a notice someone else deleted first', async () => {
    const { env, sqlite } = setup()
    const notice = (await create(env)).body.notice
    const racing = raceBefore(env, sqlite, 'INSERT INTO audit_events', `DELETE FROM data_notices WHERE id = '${notice.id}'`)
    const res = await onRequestDelete(ctx({ env: racing, method: 'DELETE', path: `/${notice.id}`, id: notice.id }))
    expect(res.status).toBe(404)
    expect(audits(sqlite, 'data_notice.delete')).toEqual([])
  })

  it('refuses non-admins, and a missing notice', async () => {
    const { env } = setup()
    const id = (await create(env)).body.notice.id
    expect((await onRequestDelete(ctx({ env, method: 'DELETE', id, publisher: PUBLISHER }))).status).toBe(403)
    expect((await onRequestDelete(ctx({ env, method: 'DELETE', id: 'NOPE' }))).status).toBe(404)
  })
})

describe('assigning in bulk', () => {
  it('assigns, stamps the decision, and touches only rows whose notice changes', async () => {
    const { env, sqlite } = setup({ count: 3 })
    const research = (await create(env, { ...RESEARCH, isDefault: true })).body.notice
    setUndecided(sqlite, 'default')
    const before = backdated(sqlite)
    // D(0) and D(1) already show the default as undecided rows, so
    // assigning it to them changes nothing anyone sees.
    const { res, body } = await assign(env, { datasetIds: [D(0), D(1), D(0)], noticeId: research.id })
    expect(res.status).toBe(200)
    expect(body).toEqual({ assigned: 2 })
    expect(updatedAt(sqlite)).toEqual(before)
    const rows = sqlite
      .prepare('SELECT id, data_notice_id, data_notice_decided_at, data_notice_decided_by FROM datasets ORDER BY id')
      .all() as any[]
    expect(rows[0]).toMatchObject({ data_notice_id: research.id, data_notice_decided_by: ADMIN.id })
    expect(rows[0].data_notice_decided_at).toMatch(ISO)
    expect(rows[2]).toMatchObject({ data_notice_id: null, data_notice_decided_at: null })

    // No notice on D(0) changes what it shows: touched.
    await assign(env, { datasetIds: [D(0)], noticeId: null })
    const after = updatedAt(sqlite)
    expect(after[D(0)]).not.toBe(before[D(0)])
    expect(after[D(0)]).toMatch(ISO)
    expect(after[D(1)]).toBe(before[D(1)])
  })

  it('records every dataset with what it was before, in one audit row', async () => {
    const { env, sqlite } = setup({ count: 3 })
    const research = (await create(env)).body.notice
    await assign(env, { datasetIds: [D(0)], noticeId: research.id })
    await assign(env, { datasetIds: [D(1)], noticeId: null })
    await assign(env, { datasetIds: [D(0), D(1), D(2)], noticeId: null })
    const rows = audits(sqlite, 'data_notice.assign')
    expect(rows).toHaveLength(3)
    expect(rows[2]).toEqual({
      actor_id: ADMIN.id,
      subject_id: null,
      metadata: {
        noticeId: null,
        previous: {
          [D(0)]: { choice: research.id, shown: research.id },
          [D(1)]: { choice: 'none', shown: null },
          [D(2)]: { choice: 'undecided', shown: null },
        },
      },
    })
  })

  it('records the default an undecided dataset showed as what it showed', async () => {
    const { env, sqlite } = setup({ count: 1 })
    const research = (await create(env, { ...RESEARCH, isDefault: true })).body.notice
    setUndecided(sqlite, 'default')
    await assign(env, { datasetIds: [D(0)], noticeId: null })
    expect(audits(sqlite, 'data_notice.assign')[0].metadata.previous).toEqual({
      [D(0)]: { choice: 'undecided', shown: research.id },
    })
  })

  it('refuses the whole call for an unknown dataset or notice, naming each unknown index', async () => {
    const { env, sqlite } = setup({ count: 2 })
    const research = (await create(env)).body.notice
    const one = await assign(env, { datasetIds: ['MISSING', D(0), 'GONE', 'MISSING'], noticeId: research.id })
    expect(one.res.status).toBe(400)
    expect(one.body.errors.map((e: any) => [e.field, e.code])).toEqual([
      ['datasetIds[0]', 'unknown'],
      ['datasetIds[2]', 'unknown'],
      ['datasetIds[3]', 'unknown'],
    ])
    const two = await assign(env, { datasetIds: [D(0)], noticeId: 'MISSING' })
    expect(two.body.errors[0]).toMatchObject({ field: 'noticeId', code: 'unknown' })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets WHERE data_notice_decided_at IS NOT NULL').get()).toEqual({ n: 0 })
  })

  it('refuses an entry marked unreadable, which would show visitors nothing, assigning nothing', async () => {
    const { env, sqlite } = setup({ count: 2 })
    const research = (await create(env)).body.notice
    sqlite.prepare(`UPDATE data_notices SET text = 'two' || char(10) || 'lines' WHERE id = ?`).run(research.id)
    const res = await assign(env, { datasetIds: [D(0), D(1)], noticeId: research.id })
    expect(res.res.status).toBe(400)
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'noticeId', code: 'unreadable' })])
    expect(audits(sqlite, 'data_notice.assign')).toEqual([])
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets WHERE data_notice_decided_at IS NOT NULL').get()).toEqual({ n: 0 })
    // Readable again but with an icon this build does not draw, it is
    // shown with the default icon, so it assigns.
    sqlite.prepare(`UPDATE data_notices SET text = 'One line.', icon = 'sparkle' WHERE id = ?`).run(research.id)
    expect((await assign(env, { datasetIds: [D(0)], noticeId: research.id })).res.status).toBe(200)
  })

  it('refuses a notice deleted between the check and the batch as unknown, assigning nothing', async () => {
    const { env, sqlite } = setup({ count: 2 })
    const research = (await create(env)).body.notice
    const racing = raceBefore(env, sqlite, 'INSERT INTO audit_events', `DELETE FROM data_notices WHERE id = '${research.id}'`)
    const res = await assign(racing, { datasetIds: [D(0), D(1)], noticeId: research.id })
    expect(res.res.status).toBe(400)
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'noticeId', code: 'unknown' })])
    expect(audits(sqlite, 'data_notice.assign')).toEqual([])
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets WHERE data_notice_decided_at IS NOT NULL').get()).toEqual({ n: 0 })
  })

  it('refuses a dataset deleted between the check and the batch, assigning nothing', async () => {
    const { env, sqlite } = setup({ count: 3 })
    const research = (await create(env)).body.notice
    const racing = raceBefore(env, sqlite, 'INSERT INTO audit_events', `DELETE FROM datasets WHERE id = '${D(1)}'`)
    const res = await assign(racing, { datasetIds: [D(0), D(1), D(2)], noticeId: research.id })
    expect(res.res.status).toBe(400)
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'datasetIds[1]', code: 'unknown' })])
    expect(audits(sqlite, 'data_notice.assign')).toEqual([])
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets WHERE data_notice_decided_at IS NOT NULL').get()).toEqual({ n: 0 })
  })

  it('counts each dataset once, however often it is named', async () => {
    const { env } = setup({ count: 2 })
    const { body } = await assign(env, { datasetIds: [D(0), D(1), D(0)], noticeId: null })
    expect(body.assigned).toBe(2)
  })

  it('refuses a malformed body and more than the cap', async () => {
    const { env } = setup({ count: 1 })
    for (const body of [{}, { datasetIds: 'x', noticeId: null }, { datasetIds: [], noticeId: null }, { datasetIds: [D(0)] }, { datasetIds: [1], noticeId: null }]) {
      expect((await assign(env, body)).res.status, JSON.stringify(body)).toBe(400)
    }
    // Ids that cannot name a row are refused by index, and a notice id
    // the same way, before the database is asked.
    const shapes = await assign(env, { datasetIds: [D(0), 'x'.repeat(65), 'a\u0007b', ''], noticeId: 'n\u0000' })
    expect(shapes.body.errors.map((e: any) => e.field)).toEqual(['datasetIds[1]', 'datasetIds[2]', 'datasetIds[3]', 'noticeId'])
    const many = Array.from({ length: DATA_NOTICE_ASSIGN_MAX + 1 }, (_, i) => `ID${i}`)
    const res = await assign(env, { datasetIds: many, noticeId: null })
    expect(res.body.errors[0]).toMatchObject({ field: 'datasetIds', code: 'too_many' })
    // The cap is on the array as sent, checked first, so an oversized
    // body costs one error, not one per entry.
    const junk = await assign(env, { datasetIds: Array(10_000).fill(1), noticeId: null })
    expect(junk.body.errors).toEqual([expect.objectContaining({ field: 'datasetIds', code: 'too_many' })])
    const repeated = await assign(env, { datasetIds: Array(DATA_NOTICE_ASSIGN_MAX + 1).fill(D(0)), noticeId: null })
    expect(repeated.body.errors).toEqual([expect.objectContaining({ field: 'datasetIds', code: 'too_many' })])
  })

  it('takes the full cap in one call, past D1’s bound-parameter limit', async () => {
    const { env, sqlite } = setup({ count: 120 })
    const ids = Array.from({ length: 120 }, (_, i) => D(i))
    // Count every statement's bound parameters: D1 refuses more than
    // 100, and the in-memory shim would not.
    const db = env.CATALOG_DB
    const bound: number[] = []
    const counting = {
      ...db,
      prepare(sql: string) {
        const stmt = db.prepare(sql)
        const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
          Object.assign(Object.create(s), {
            bind(...values: unknown[]) {
              bound.push(values.length)
              return wrap(s.bind(...values))
            },
          })
        return wrap(stmt)
      },
    }
    const { res } = await assign({ ...env, CATALOG_DB: counting as typeof db }, { datasetIds: ids, noticeId: null })
    expect(res.status).toBe(200)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets WHERE data_notice_decided_at IS NOT NULL').get()).toEqual({ n: 120 })
    expect(bound.length).toBeGreaterThan(0)
    expect(Math.max(...bound)).toBeLessThanOrEqual(100)
  })

  it('is admin-only', async () => {
    const { env } = setup({ count: 1 })
    expect((await assign(env, { datasetIds: [D(0)], noticeId: null }, EDITOR)).res.status).toBe(403)
  })
})

describe('the publish rule’s inputs', () => {
  it('counts an undecided row as showing the default only while a reader can draw that entry', async () => {
    const { env, sqlite } = setup({ count: 1 })
    const db = env.CATALOG_DB
    expect((await readPublishNoticeState(db, D(0))).context).toEqual({ libraryCount: 0, shows: 'nothing' })
    const entry = (await create(env)).body.notice
    setUndecided(sqlite, 'default')
    // The option with no default entry shows nothing.
    expect((await readPublishNoticeState(db, D(0))).context).toEqual({ libraryCount: 1, shows: 'nothing' })
    sqlite.prepare('UPDATE data_notices SET is_default = 1').run()
    expect((await readPublishNoticeState(db, D(0))).context).toEqual({ libraryCount: 1, shows: 'notice' })
    // A default a hand edit broke shows nothing either, and is named.
    sqlite.prepare("UPDATE data_notices SET text = ''").run()
    expect((await readPublishNoticeState(db, D(0))).context).toEqual({ libraryCount: 1, shows: 'nothing', noticeId: entry.id })
  })

  it('reads an assigned entry the way the write does', async () => {
    const { env, sqlite } = setup({ count: 1 })
    const db = env.CATALOG_DB
    const research = (await create(env)).body.notice
    await assign(env, { datasetIds: [D(0)], noticeId: research.id })
    expect((await readPublishNoticeState(db, D(0))).context).toEqual({ libraryCount: 1, shows: 'notice' })
    // An icon this build does not know is drawn with the default one.
    sqlite.prepare("UPDATE data_notices SET icon = 'sparkles'").run()
    expect((await readPublishNoticeState(db, D(0))).context).toEqual({ libraryCount: 1, shows: 'notice' })
    sqlite.prepare("UPDATE data_notices SET lang = 'not a tag'").run()
    expect((await readPublishNoticeState(db, D(0))).context).toEqual({
      libraryCount: 1,
      shows: 'unreadable',
      noticeId: research.id,
    })
    await assign(env, { datasetIds: [D(0)], noticeId: null })
    expect((await readPublishNoticeState(db, D(0))).context).toEqual({ libraryCount: 1, shows: 'none' })
    expect((await readPublishNoticeState(db, 'gone')).context).toEqual({ libraryCount: 0, shows: 'none' })
  })
})

describe('a database without 0062', () => {
  it('answers 503 migration_missing on every route', async () => {
    const { env } = setup({ before0062: true })
    const responses = [
      await onRequestGet(ctx({ env, method: 'GET' })),
      await onRequestPost(ctx({ env, method: 'POST', body: RESEARCH })),
      await onRequestPut(ctx({ env, method: 'PUT', id: 'X', body: RESEARCH })),
      await onRequestDelete(ctx({ env, method: 'DELETE', id: 'X' })),
      await onAssign(ctx({ env, method: 'POST', body: { datasetIds: [D(0)], noticeId: null } })),
    ]
    for (const res of responses) {
      expect(res.status).toBe(503)
      expect(((await res.json()) as any).error).toBe('migration_missing')
    }
    expect((await readPublishNoticeState(env.CATALOG_DB, D(0))).context).toEqual({ libraryCount: 0, shows: 'none' })
  })
})

describe('a rewording reaches a subscriber already past the rows', () => {
  it('carries the new text on the next page of the feed', async () => {
    const { env, sqlite } = setup({ count: 3 })
    const research = (await create(env)).body.notice
    await assign(env, { datasetIds: [D(1)], noticeId: research.id })
    // The assignment was made long before the subscriber's first pull.
    sqlite.prepare(`UPDATE datasets SET updated_at = '2026-02-01T00:00:00.000Z' WHERE id = ?`).run(D(1))
    const store = d1FederationFeedStore(env.CATALOG_DB)
    const identity = (await store.getNodeIdentity())!
    const serialize = (row: any, decorations: any, id: any) => serializeDataset(row, decorations, id)

    // A subscriber pulls everything; its cursor ends at the settle
    // watermark, past every row.
    const first = await buildFeedPage(store, { identity, after: null, limit: 100, nowMs: Date.now(), serialize })
    expect(first.datasets.find(d => d.id === D(1))?.dataNotice?.text).toBe(RESEARCH.text)
    const cursor = decodeFeedCursor(first.cursor)!

    // Nothing has changed: the next pull is empty.
    const idle = await buildFeedPage(store, { identity, after: cursor, limit: 100, nowMs: Date.now(), serialize })
    expect(idle.datasets).toEqual([])

    // The notice is reworded; the dataset's own fields are not touched.
    await update(env, research.id, { ...RESEARCH, text: 'Reworded for counsel.' })
    // Once the touch has settled (the feed stops 30 s short of now):
    const next = await buildFeedPage(store, { identity, after: cursor, limit: 100, nowMs: Date.now() + 60_000, serialize })
    expect(next.datasets.map(d => [d.id, d.dataNotice?.text])).toEqual([[D(1), 'Reworded for counsel.']])
    expect(sqlite.prepare('SELECT title FROM datasets WHERE id = ?').get(D(1))).toEqual({ title: 'Test Dataset 1' })
  })
})

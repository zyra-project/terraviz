// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A dataset's data-notice choice, the publish rule and the node's
 * data-notice options, against real migrations
 * (`docs/DATA_DISCLAIMER_PLAN.md` §API and §Undecided datasets).
 *
 * The parts with wrong answers available: `'none'` is "No notice" and
 * `null` only takes an assigned notice off, so a row sent back as it was
 * read stays undecided; an unknown notice id is a field error and a
 * database without 0062 refuses a choice rather than failing on a
 * column; the decision is stamped (when and who) only when it changes;
 * only an editor or admin may take a notice off a dataset or replace it
 * with another, including the default an undecided dataset shows, and a
 * service token never may (question 18),
 * with the same rule held in the write against a notice assigned since
 * the read; an entry that shows visitors nothing may not be assigned,
 * though a row holding one may be sent back as it was; the dataset's audit row carries the old and
 * new choice and what was shown before; the publish rule refuses an
 * undecided dataset on a node with a library unless the node shows its
 * default, and never applies to an update; and the node option refuses
 * `default` with no default entry, touches exactly the undecided rows
 * when it flips, and busts the snapshot. And every dataset audit row
 * records the notice the row showed, a delete the slug and legacy_id of
 * the row it removed (read as it deleted it), and an update the
 * identity columns it changed, before and after, so a dataset moved
 * onto a row without a notice can be followed (question 19).
 */

import { describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { onRequestPost as onCreateDataset } from './datasets'
import { onRequestDelete as onDeleteDataset, onRequestPut as onUpdateDataset } from './datasets/[id]'
import { onRequestPost as onPublishDataset } from './datasets/[id]/publish'
import { onRequestPost as onRetractDataset } from './datasets/[id]/retract'
import { onRequestGet as onGetSettings, onRequestPut as onPutSettings } from './node-settings'
import { createDataset, publishDataset, updateDataset } from '../_lib/dataset-mutations'
import { validateForPublish, type PublishNoticeContext } from '../_lib/validators'
import { asD1, makeKV, seedFixtures } from '../_lib/test-helpers'
import { SNAPSHOT_KEY } from '../_lib/snapshot'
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
const EDITOR: PublisherRow = { ...ADMIN, id: 'PUB-ED', email: 'e@e', role: 'editor', is_admin: 0 }
const AUTHOR: PublisherRow = { ...ADMIN, id: 'PUB-AU', email: 'a@e', role: 'author', is_admin: 0 }
const SERVICE: PublisherRow = { ...ADMIN, id: 'PUB-SVC', email: 's@e', role: 'service', is_admin: 0 }

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const OLD = '2026-01-01T00:00:00.000Z'
const DIGEST = 'sha256:' + 'a'.repeat(64)
const DRAFT = {
  title: 'Smoke',
  format: 'image/png',
  data_ref: 'url:https://example.com/smoke.png',
  license_spdx: 'CC0-1.0',
}

function setup(opts: { count?: number; before0062?: boolean } = {}) {
  const sqlite = seedFixtures({ count: opts.count ?? 0 })
  for (const p of [ADMIN, EDITOR, AUTHOR, SERVICE]) {
    sqlite
      .prepare(
        `INSERT INTO publishers (id, email, display_name, role, is_admin, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(p.id, p.email, p.display_name, p.role, p.is_admin, p.status, p.created_at)
  }
  sqlite
    .prepare(`INSERT INTO node_settings (id, features_json, updated_by, updated_at) VALUES (1, '{}', ?, ?)`)
    .run(ADMIN.id, OLD)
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

function addNotice(sqlite: Database.Database, id: string, opts: { isDefault?: boolean } = {}) {
  sqlite
    .prepare(
      `INSERT INTO data_notices (id, label, text, lang, icon, is_default, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, 'PLEASE NOTE: research only.', 'en', 'research', ?, ?, ?, ?, ?)`,
    )
    .run(id, `Notice ${id}`, opts.isDefault ? 1 : 0, ADMIN.id, OLD, ADMIN.id, OLD)
}

function setUndecided(sqlite: Database.Database, value: 'none' | 'default' | null) {
  sqlite.prepare('UPDATE node_settings SET data_notice_undecided = ? WHERE id = 1').run(value)
}

function noticeColumns(sqlite: Database.Database, id: string) {
  return sqlite
    .prepare('SELECT data_notice_id, data_notice_decided_at, data_notice_decided_by, updated_at FROM datasets WHERE id = ?')
    .get(id) as {
    data_notice_id: string | null
    data_notice_decided_at: string | null
    data_notice_decided_by: string | null
    updated_at: string
  }
}

function audits(sqlite: Database.Database, action: string): Array<{ subject_id: string | null; metadata: any }> {
  return (
    sqlite
      .prepare('SELECT subject_id, metadata_json FROM audit_events WHERE action = ? ORDER BY rowid')
      .all(action) as Array<{ subject_id: string | null; metadata_json: string }>
  ).map(r => ({ subject_id: r.subject_id, metadata: JSON.parse(r.metadata_json) }))
}

function ctx(opts: { env: Env; method: string; url: string; id?: string; publisher?: PublisherRow; body?: unknown }) {
  const init: RequestInit = { method: opts.method, headers: new Headers() }
  if (opts.body !== undefined) {
    ;(init.headers as Headers).set('Content-Type', 'application/json')
    init.body = JSON.stringify(opts.body)
  }
  return {
    request: new Request(opts.url, init),
    env: opts.env,
    params: opts.id ? { id: opts.id } : {},
    data: { publisher: opts.publisher ?? ADMIN },
    waitUntil: () => {},
    passThroughOnException: () => {},
    next: async () => new Response(null),
    functionPath: new URL(opts.url).pathname,
  } as never
}

/** `env` with `action` run against the database just before the first
 *  statement starting `prefix` is prepared: a write landing between a
 *  mutation's read and its own write. */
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

async function make(env: Env, publisher: PublisherRow, body: Record<string, unknown> = {}) {
  const result = await createDataset(env as never, publisher, { ...DRAFT, ...body })
  if (!result.ok) throw new Error(JSON.stringify(result.errors))
  return result.dataset.id
}

describe('choosing a notice on create', () => {
  it('stamps the choice with when and who, and leaves a dataset that sends null or nothing undecided', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const chosen = await make(env, AUTHOR, { data_notice_id: 'N1' })
    const none = await make(env, AUTHOR, { data_notice_id: 'none' })
    const silent = await make(env, AUTHOR)
    const sentNull = await make(env, AUTHOR, { data_notice_id: null })
    expect(noticeColumns(sqlite, chosen)).toMatchObject({ data_notice_id: 'N1', data_notice_decided_by: AUTHOR.id })
    expect(noticeColumns(sqlite, chosen).data_notice_decided_at).toMatch(ISO)
    expect(noticeColumns(sqlite, none)).toMatchObject({ data_notice_id: null, data_notice_decided_by: AUTHOR.id })
    expect(noticeColumns(sqlite, none).data_notice_decided_at).toMatch(ISO)
    for (const undecided of [silent, sentNull]) {
      expect(noticeColumns(sqlite, undecided)).toMatchObject({
        data_notice_id: null,
        data_notice_decided_at: null,
        data_notice_decided_by: null,
      })
    }
  })

  it('refuses an unknown id as a field error and a malformed one before reading anything', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const unknown = await createDataset(env as never, AUTHOR, { ...DRAFT, data_notice_id: 'NOPE' })
    expect(unknown).toMatchObject({ ok: false, status: 400, errors: [{ field: 'data_notice_id', code: 'unknown' }] })
    for (const bad of ['', 'x'.repeat(65), 'a\u0000b', 42, ['N1']]) {
      const res = await createDataset(env as never, AUTHOR, { ...DRAFT, data_notice_id: bad as never })
      expect(res).toMatchObject({ ok: false, status: 400, errors: [{ field: 'data_notice_id', code: 'invalid' }] })
    }
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets').get()).toEqual({ n: 0 })
  })

  it('keeps working without 0062 when no choice is made, and refuses one that is', async () => {
    const { sqlite, env } = setup({ before0062: true })
    expect(await createDataset(env as never, AUTHOR, DRAFT)).toMatchObject({ ok: true })
    // A null records nothing on create, so it asks nothing of the schema.
    expect(await createDataset(env as never, AUTHOR, { ...DRAFT, data_notice_id: null })).toMatchObject({ ok: true })
    for (const choice of ['N1', 'none']) {
      const res = await createDataset(env as never, AUTHOR, { ...DRAFT, data_notice_id: choice })
      expect(res).toMatchObject({ ok: false, status: 503, errors: [{ field: 'data_notice_id', code: 'migration_missing' }] })
    }
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets').get()).toEqual({ n: 2 })
  })

  it('lets an author create a dataset marked No notice unless the node would show its default', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1', { isDefault: true })
    expect(await createDataset(env as never, AUTHOR, { ...DRAFT, data_notice_id: 'none' })).toMatchObject({ ok: true })
    setUndecided(sqlite, 'default')
    expect(await createDataset(env as never, AUTHOR, { ...DRAFT, data_notice_id: 'none' })).toMatchObject({
      ok: false,
      status: 403,
      errors: [{ field: 'data_notice_id', code: 'forbidden' }],
    })
    // An editor may. A service token may not, on create either, or a
    // leaked one could delete a dataset and create it again as No notice.
    expect(await createDataset(env as never, EDITOR, { ...DRAFT, data_notice_id: 'none' })).toMatchObject({ ok: true })
    expect(await createDataset(env as never, SERVICE, { ...DRAFT, data_notice_id: 'none' })).toMatchObject({
      ok: false,
      status: 403,
      errors: [{ field: 'data_notice_id', code: 'forbidden' }],
    })
    // With the default off nothing shows on a new row, so the snapshot
    // importer's service token can still mark SOS content No notice.
    setUndecided(sqlite, 'none')
    expect(await createDataset(env as never, SERVICE, { ...DRAFT, data_notice_id: 'none' })).toMatchObject({ ok: true })
  })

  it('refuses an entry marked unreadable on create and update, since it would show visitors nothing', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    addNotice(sqlite, 'BAD')
    sqlite.prepare(`UPDATE data_notices SET text = 'two' || char(10) || 'lines' WHERE id = 'BAD'`).run()
    const unreadable = { ok: false, status: 400, errors: [{ field: 'data_notice_id', code: 'unreadable' }] }
    // An author could otherwise take a notice off by swapping it for one
    // visitors cannot be shown.
    expect(await createDataset(env as never, AUTHOR, { ...DRAFT, data_notice_id: 'BAD' })).toMatchObject(unreadable)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets').get()).toEqual({ n: 0 })
    const id = await make(env, AUTHOR, { data_notice_id: 'N1' })
    expect(await updateDataset(env as never, AUTHOR, id, { data_notice_id: 'BAD' })).toMatchObject(unreadable)
    expect(noticeColumns(sqlite, id).data_notice_id).toBe('N1')
  })

  it('lets a row holding an unreadable entry be sent back as it was, and assigns one whose icon is unknown', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, AUTHOR, { data_notice_id: 'N1' })
    sqlite.prepare(`UPDATE data_notices SET text = 'two' || char(10) || 'lines' WHERE id = 'N1'`).run()
    // The portal sends the whole row on every save, so refusing the
    // entry it already holds would block every edit to the dataset
    // until an admin repairs the library.
    expect(await updateDataset(env as never, AUTHOR, id, { title: 'Renamed', data_notice_id: 'N1' })).toMatchObject({
      ok: true,
    })
    // An icon this build does not draw is shown with the default one,
    // so the entry still shows visitors something. Replacing the notice
    // the dataset holds is an editor's (question 18).
    addNotice(sqlite, 'NEW')
    sqlite.prepare(`UPDATE data_notices SET icon = 'sparkle' WHERE id = 'NEW'`).run()
    expect(await updateDataset(env as never, EDITOR, id, { data_notice_id: 'NEW' })).toMatchObject({ ok: true })
    expect(noticeColumns(sqlite, id).data_notice_id).toBe('NEW')
  })

  it('refuses a notice deleted between the check and the insert as an unknown id', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const racing = raceBefore(env, sqlite, 'INSERT INTO datasets', "DELETE FROM data_notices WHERE id = 'N1'")
    expect(await createDataset(racing as never, AUTHOR, { ...DRAFT, data_notice_id: 'N1' })).toMatchObject({
      ok: false,
      status: 400,
      errors: [{ field: 'data_notice_id', code: 'unknown' }],
    })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets').get()).toEqual({ n: 0 })
  })

  it('holds the default it read in the insert: one turned on or moved since is refused, with nothing written', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'D1', { isDefault: true })
    addNotice(sqlite, 'D2')
    const datasets = () => sqlite.prepare('SELECT COUNT(*) AS n FROM datasets').get()
    const concurrent = (action: string) => raceBefore(env, sqlite, 'INSERT INTO datasets', action)
    const turnOn = "UPDATE node_settings SET data_notice_undecided = 'default'"
    const conflict = { ok: false, status: 409, errors: [{ field: 'data_notice_id', code: 'concurrent_update' }] }

    // Read with nothing shown on undecided datasets, so the gate let an
    // author mark it No notice; by the insert, the default shows, and an
    // author may not take it off.
    expect(await createDataset(concurrent(turnOn) as never, AUTHOR, { ...DRAFT, data_notice_id: 'none' })).toMatchObject({
      ok: false,
      status: 403,
      errors: [{ field: 'data_notice_id', code: 'forbidden' }],
    })
    expect(datasets()).toEqual({ n: 0 })

    // An editor may take it off, but the audit row would say nothing was
    // shown before; so may an editor's choice of a notice, for the same
    // reason, and an author's choice of the default that came on.
    setUndecided(sqlite, 'none')
    expect(await createDataset(concurrent(turnOn) as never, EDITOR, { ...DRAFT, data_notice_id: 'none' })).toMatchObject(conflict)
    setUndecided(sqlite, 'none')
    expect(await createDataset(concurrent(turnOn) as never, EDITOR, { ...DRAFT, data_notice_id: 'D2' })).toMatchObject(conflict)
    setUndecided(sqlite, 'none')
    expect(await createDataset(concurrent(turnOn) as never, AUTHOR, { ...DRAFT, data_notice_id: 'D1' })).toMatchObject(conflict)
    expect(datasets()).toEqual({ n: 0 })

    // An author's choice of another notice was allowed when read, since
    // nothing showed; by the insert the default shows, and an author may
    // not replace it (question 18).
    setUndecided(sqlite, 'none')
    expect(await createDataset(concurrent(turnOn) as never, AUTHOR, { ...DRAFT, data_notice_id: 'D2' })).toMatchObject({
      ok: false,
      status: 403,
      errors: [{ field: 'data_notice_id', code: 'forbidden' }],
    })
    expect(datasets()).toEqual({ n: 0 })

    // Read with D1 as the default, inserted after it moved to D2. Its
    // categories, keywords and tags are held with it.
    const moveDefault = "UPDATE data_notices SET is_default = 0; UPDATE data_notices SET is_default = 1 WHERE id = 'D2'"
    const decorated = { ...DRAFT, data_notice_id: 'none', keywords: ['k'], tags: ['t'], categories: { Theme: ['Air'] } }
    expect(await createDataset(concurrent(moveDefault) as never, ADMIN, decorated)).toMatchObject(conflict)
    expect(datasets()).toEqual({ n: 0 })
    for (const table of ['dataset_categories', 'dataset_keywords', 'dataset_tags']) {
      expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 })
    }

    // An author keeping the default it read, D1, inserted after the
    // default moved to D2: D1 would now replace what shows (question 18).
    sqlite.exec("UPDATE data_notices SET is_default = 0; UPDATE data_notices SET is_default = 1 WHERE id = 'D1'")
    expect(await createDataset(concurrent(moveDefault) as never, AUTHOR, { ...DRAFT, data_notice_id: 'D1' })).toMatchObject({
      ok: false,
      status: 403,
      errors: [{ field: 'data_notice_id', code: 'forbidden' }],
    })
    expect(datasets()).toEqual({ n: 0 })

    // A create that makes no choice is not held: it records nothing.
    const turnOff = "UPDATE node_settings SET data_notice_undecided = 'none'"
    expect(await createDataset(concurrent(turnOff) as never, AUTHOR, DRAFT)).toMatchObject({ ok: true })
    expect(await createDataset(concurrent(turnOn) as never, AUTHOR, { ...DRAFT, data_notice_id: null })).toMatchObject({ ok: true })

    // Through the route, a refused create leaves no audit row.
    setUndecided(sqlite, 'none')
    const before = audits(sqlite, 'dataset.create').length
    const res = await onCreateDataset(
      ctx({
        env: concurrent(turnOn),
        method: 'POST',
        url: 'https://localhost/api/v1/publish/datasets',
        publisher: AUTHOR,
        body: { ...DRAFT, data_notice_id: 'none' },
      }),
    )
    expect(res.status).toBe(403)
    expect(audits(sqlite, 'dataset.create')).toHaveLength(before)
    expect(datasets()).toEqual({ n: 2 })
  })

  it('records the choice in the create audit row', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const res = await onCreateDataset(
      ctx({ env, method: 'POST', url: 'https://localhost/api/v1/publish/datasets', publisher: AUTHOR, body: { ...DRAFT, data_notice_id: 'N1' } }),
    )
    expect(res.status).toBe(201)
    expect(audits(sqlite, 'dataset.create')[0].metadata.dataNotice).toEqual({ from: 'undecided', to: 'N1', shownBefore: null })
  })
})

describe('changing the choice on update', () => {
  it('stamps the decision only when it changes, and touches updated_at as every update does', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    addNotice(sqlite, 'N2')
    const id = await make(env, AUTHOR, { data_notice_id: 'N1' })
    sqlite
      .prepare('UPDATE datasets SET data_notice_decided_at = ?, data_notice_decided_by = ?, updated_at = ? WHERE id = ?')
      .run(OLD, EDITOR.id, OLD, id)

    // The form sends every field on save: the same choice keeps its decider.
    expect(await updateDataset(env as never, AUTHOR, id, { data_notice_id: 'N1' })).toMatchObject({ ok: true })
    expect(noticeColumns(sqlite, id)).toMatchObject({ data_notice_decided_at: OLD, data_notice_decided_by: EDITOR.id })
    expect(noticeColumns(sqlite, id).updated_at).not.toBe(OLD)

    const changed = await updateDataset(env as never, ADMIN, id, { data_notice_id: 'N2' })
    expect(changed).toMatchObject({ ok: true, dataNotice: { from: 'N1', to: 'N2' } })
    expect(noticeColumns(sqlite, id)).toMatchObject({ data_notice_id: 'N2', data_notice_decided_by: ADMIN.id })
    expect(noticeColumns(sqlite, id).data_notice_decided_at).toMatch(ISO)
    expect(noticeColumns(sqlite, id).data_notice_decided_at).not.toBe(OLD)

    // An update that does not mention the notice leaves it alone.
    expect(await updateDataset(env as never, AUTHOR, id, { title: 'Renamed' })).toMatchObject({ ok: true })
    expect(noticeColumns(sqlite, id).data_notice_id).toBe('N2')
  })

  it('stamps an undecided row that is given No notice, and leaves one sent back with null undecided', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, AUTHOR)
    // The read gives an undecided row data_notice_id null; saving the
    // form as it was read must not decide it.
    const roundTrip = await updateDataset(env as never, AUTHOR, id, { title: 'Saved as read', data_notice_id: null })
    expect(roundTrip).toMatchObject({ ok: true })
    expect('dataNotice' in roundTrip).toBe(false)
    expect(noticeColumns(sqlite, id)).toMatchObject({ data_notice_decided_at: null, data_notice_decided_by: null })

    const res = await updateDataset(env as never, AUTHOR, id, { data_notice_id: 'none' })
    expect(res).toMatchObject({ ok: true, dataNotice: { from: 'undecided', to: 'none', shownBefore: null } })
    expect(noticeColumns(sqlite, id)).toMatchObject({ data_notice_id: null, data_notice_decided_by: AUTHOR.id })
    expect(noticeColumns(sqlite, id).data_notice_decided_at).toMatch(ISO)
  })

  it('lets only an editor or admin take a notice off a dataset, by null or by none, or replace it', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    addNotice(sqlite, 'N2')
    const id = await make(env, AUTHOR, { data_notice_id: 'N1' })
    // Replacing a notice with another trades a strict one for a milder
    // one as surely as taking it off (question 18), and a service token
    // could do it across the catalog.
    for (const who of [AUTHOR, SERVICE]) {
      for (const change of [null, 'none', 'N2']) {
        expect(await updateDataset(env as never, who, id, { data_notice_id: change }), `${who.role} ${change}`).toMatchObject({
          ok: false,
          status: 403,
          errors: [{ field: 'data_notice_id', code: 'forbidden' }],
        })
      }
    }
    expect(noticeColumns(sqlite, id)).toMatchObject({ data_notice_id: 'N1', data_notice_decided_by: AUTHOR.id })
    for (const who of [EDITOR, ADMIN]) {
      sqlite.prepare("UPDATE datasets SET data_notice_id = 'N1' WHERE id = ?").run(id)
      expect(await updateDataset(env as never, who, id, { data_notice_id: 'N2' })).toMatchObject({
        ok: true,
        dataNotice: { from: 'N1', to: 'N2', shownBefore: 'N1' },
      })
    }
    for (const who of [EDITOR, ADMIN]) {
      for (const off of [null, 'none']) {
        sqlite.prepare("UPDATE datasets SET data_notice_id = 'N1' WHERE id = ?").run(id)
        expect(await updateDataset(env as never, who, id, { data_notice_id: off })).toMatchObject({
          ok: true,
          dataNotice: { from: 'N1', to: 'none', shownBefore: 'N1' },
        })
      }
    }
    // A dataset already marked No notice can be saved as such by its
    // author, either way the form spells it.
    for (const off of [null, 'none']) {
      expect(await updateDataset(env as never, AUTHOR, id, { data_notice_id: off })).toMatchObject({ ok: true })
    }
  })

  it('lets anyone who may edit a dataset give it a notice where none shows, or keep the one it shows', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'D', { isDefault: true })
    addNotice(sqlite, 'N2')
    // Undecided, with no default shown: nothing shows, so a notice adds one.
    const undecided = await make(env, AUTHOR)
    expect(await updateDataset(env as never, AUTHOR, undecided, { data_notice_id: 'N2' })).toMatchObject({
      ok: true,
      dataNotice: { from: 'undecided', to: 'N2', shownBefore: null },
    })
    // Marked No notice: the same.
    const none = await make(env, AUTHOR, { data_notice_id: 'none' })
    expect(await updateDataset(env as never, SERVICE, none, { data_notice_id: 'D' })).toMatchObject({ ok: true })

    // Undecided while the default shows: choosing the default records
    // what visitors already see; choosing another replaces it.
    setUndecided(sqlite, 'default')
    const shown = await make(env, AUTHOR)
    expect(await updateDataset(env as never, AUTHOR, shown, { data_notice_id: 'N2' })).toMatchObject({ ok: false, status: 403 })
    expect(noticeColumns(sqlite, shown)).toMatchObject({ data_notice_id: null, data_notice_decided_at: null })
    expect(await updateDataset(env as never, AUTHOR, shown, { data_notice_id: 'D' })).toMatchObject({
      ok: true,
      dataNotice: { from: 'undecided', to: 'D', shownBefore: 'D' },
    })

    // On create the same, since a new dataset shows the default.
    expect(await createDataset(env as never, AUTHOR, { ...DRAFT, data_notice_id: 'N2' })).toMatchObject({
      ok: false,
      status: 403,
      errors: [{ field: 'data_notice_id', code: 'forbidden' }],
    })
    expect(await createDataset(env as never, SERVICE, { ...DRAFT, data_notice_id: 'N2' })).toMatchObject({ ok: false, status: 403 })
    expect(await createDataset(env as never, AUTHOR, { ...DRAFT, data_notice_id: 'D' })).toMatchObject({ ok: true })
    // What import-snapshot --data-notice=<default> sends.
    expect(await createDataset(env as never, SERVICE, { ...DRAFT, data_notice_id: 'D' })).toMatchObject({ ok: true })
    expect(await createDataset(env as never, EDITOR, { ...DRAFT, data_notice_id: 'N2' })).toMatchObject({ ok: true })
  })

  it('counts an unreadable entry as shown: an author may not replace it, an editor may', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    addNotice(sqlite, 'N2')
    const id = await make(env, AUTHOR, { data_notice_id: 'N1' })
    sqlite.prepare(`UPDATE data_notices SET text = 'two' || char(10) || 'lines' WHERE id = 'N1'`).run()
    // It shows visitors nothing, but the gate errs toward keeping a
    // notice, so repairing it is an admin's (the library) or an editor's.
    expect(await updateDataset(env as never, AUTHOR, id, { data_notice_id: 'N2' })).toMatchObject({
      ok: false,
      status: 403,
      errors: [{ field: 'data_notice_id', code: 'forbidden' }],
    })
    expect(noticeColumns(sqlite, id).data_notice_id).toBe('N1')
    expect(await updateDataset(env as never, EDITOR, id, { data_notice_id: 'N2' })).toMatchObject({
      ok: true,
      dataNotice: { from: 'N1', to: 'N2', shownBefore: 'N1' },
    })

    // The same for an unreadable default on an undecided dataset.
    addNotice(sqlite, 'D', { isDefault: true })
    sqlite.prepare(`UPDATE data_notices SET text = 'two' || char(10) || 'lines' WHERE id = 'D'`).run()
    setUndecided(sqlite, 'default')
    const undecided = await make(env, AUTHOR)
    expect(await updateDataset(env as never, AUTHOR, undecided, { data_notice_id: 'N2' })).toMatchObject({ ok: false, status: 403 })
    expect(await createDataset(env as never, SERVICE, { ...DRAFT, data_notice_id: 'N2' })).toMatchObject({ ok: false, status: 403 })
  })

  it('refuses a service token taking a notice off a dataset that exists', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, AUTHOR, { data_notice_id: 'N1' })
    expect(await updateDataset(env as never, SERVICE, id, { data_notice_id: 'none' })).toMatchObject({
      ok: false,
      status: 403,
      errors: [{ field: 'data_notice_id', code: 'forbidden' }],
    })
    expect(noticeColumns(sqlite, id).data_notice_id).toBe('N1')
  })

  it('counts the default an undecided dataset shows as a notice an author may not take off', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1', { isDefault: true })
    const id = await make(env, AUTHOR)
    setUndecided(sqlite, 'default')
    expect(await updateDataset(env as never, AUTHOR, id, { data_notice_id: 'none' })).toMatchObject({ ok: false, status: 403 })
    setUndecided(sqlite, 'none')
    expect(await updateDataset(env as never, AUTHOR, id, { data_notice_id: 'none' })).toMatchObject({ ok: true })
  })

  it('holds the rule in the write: a notice assigned since the read is not taken off by an author', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, AUTHOR)
    const racing = raceBefore(env, sqlite, 'UPDATE datasets SET', `UPDATE datasets SET data_notice_id = 'N1' WHERE id = '${id}'`)
    expect(await updateDataset(racing as never, AUTHOR, id, { title: 'Raced', data_notice_id: 'none' })).toMatchObject({
      ok: false,
      status: 403,
      errors: [{ field: 'data_notice_id', code: 'forbidden' }],
    })
    expect(noticeColumns(sqlite, id)).toMatchObject({ data_notice_id: 'N1', data_notice_decided_at: null })
    expect(sqlite.prepare('SELECT title FROM datasets WHERE id = ?').get(id)).toEqual({ title: DRAFT.title })

    // So is the default an undecided dataset comes to show.
    addNotice(sqlite, 'D', { isDefault: true })
    sqlite.prepare("UPDATE datasets SET data_notice_id = NULL WHERE id = ?").run(id)
    const defaulting = raceBefore(env, sqlite, 'UPDATE datasets SET', "UPDATE node_settings SET data_notice_undecided = 'default'")
    expect(await updateDataset(defaulting as never, AUTHOR, id, { data_notice_id: 'none' })).toMatchObject({ ok: false, status: 403 })
    expect(noticeColumns(sqlite, id).data_notice_decided_at).toBeNull()
  })

  it('holds the rule in the write: a notice assigned since the read is not replaced by an author', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    addNotice(sqlite, 'N2')
    const id = await make(env, AUTHOR)
    const assign = `UPDATE datasets SET data_notice_id = 'N1' WHERE id = '${id}'`
    // Read showing nothing, so the author's N2 was allowed; by the write,
    // N1 shows, and an author may not replace it.
    expect(
      await updateDataset(raceBefore(env, sqlite, 'UPDATE datasets SET', assign) as never, AUTHOR, id, { data_notice_id: 'N2' }),
    ).toMatchObject({ ok: false, status: 403, errors: [{ field: 'data_notice_id', code: 'forbidden' }] })
    expect(noticeColumns(sqlite, id)).toMatchObject({ data_notice_id: 'N1', data_notice_decided_at: null })

    // Choosing the notice that came to show passes the gate, but the
    // choice was judged against what was read, so it is a conflict.
    sqlite.prepare('UPDATE datasets SET data_notice_id = NULL WHERE id = ?').run(id)
    expect(
      await updateDataset(raceBefore(env, sqlite, 'UPDATE datasets SET', assign) as never, AUTHOR, id, { data_notice_id: 'N1' }),
    ).toMatchObject({ ok: false, status: 409, errors: [{ field: 'data_notice_id', code: 'concurrent_update' }] })

    // An editor racing the same assignment gets the conflict, not a refusal.
    sqlite.prepare('UPDATE datasets SET data_notice_id = NULL WHERE id = ?').run(id)
    expect(
      await updateDataset(raceBefore(env, sqlite, 'UPDATE datasets SET', assign) as never, EDITOR, id, { data_notice_id: 'N2' }),
    ).toMatchObject({ ok: false, status: 409 })
  })

  it('refuses an author keeping what it read once that has changed, rather than putting it back', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    addNotice(sqlite, 'N3')
    const id = await make(env, AUTHOR, { data_notice_id: 'N1' })
    // The form sends N1 back as read; an admin replaces it with N3 first.
    // Before question 18 that was a 409 whose retry restored N1.
    const replace = `UPDATE datasets SET data_notice_id = 'N3' WHERE id = '${id}'`
    expect(
      await updateDataset(raceBefore(env, sqlite, 'UPDATE datasets SET', replace) as never, AUTHOR, id, {
        title: 'Raced',
        data_notice_id: 'N1',
      }),
    ).toMatchObject({ ok: false, status: 403, errors: [{ field: 'data_notice_id', code: 'forbidden' }] })
    expect(noticeColumns(sqlite, id).data_notice_id).toBe('N3')
    expect(sqlite.prepare('SELECT title FROM datasets WHERE id = ?').get(id)).toEqual({ title: DRAFT.title })

    // An undecided dataset kept on the default D1 it read, written after
    // the default moved to D2: D1 would replace what shows.
    addNotice(sqlite, 'D1', { isDefault: true })
    addNotice(sqlite, 'D2')
    setUndecided(sqlite, 'default')
    const undecided = await make(env, AUTHOR)
    const moveDefault = "UPDATE data_notices SET is_default = 0; UPDATE data_notices SET is_default = 1 WHERE id = 'D2'"
    expect(
      await updateDataset(raceBefore(env, sqlite, 'UPDATE datasets SET', moveDefault) as never, AUTHOR, undecided, {
        data_notice_id: 'D1',
      }),
    ).toMatchObject({ ok: false, status: 403 })
    expect(noticeColumns(sqlite, undecided).data_notice_decided_at).toBeNull()

    // Turned off instead, nothing shows by the write, so D1 adds a
    // notice and the gate passes; what was read changed, so it is a
    // conflict and safe to send again.
    sqlite.exec("UPDATE data_notices SET is_default = 0; UPDATE data_notices SET is_default = 1 WHERE id = 'D1'")
    const turnOff = "UPDATE node_settings SET data_notice_undecided = 'none'"
    expect(
      await updateDataset(raceBefore(env, sqlite, 'UPDATE datasets SET', turnOff) as never, AUTHOR, undecided, {
        data_notice_id: 'D1',
      }),
    ).toMatchObject({ ok: false, status: 409, errors: [{ field: 'data_notice_id', code: 'concurrent_update' }] })
    expect(await updateDataset(env as never, AUTHOR, undecided, { data_notice_id: 'D1' })).toMatchObject({ ok: true })
  })

  it('answers 404 for a dataset deleted between the read and a guarded write', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, AUTHOR)
    const racing = raceBefore(env, sqlite, 'UPDATE datasets SET', `DELETE FROM datasets WHERE id = '${id}'`)
    expect(await updateDataset(racing as never, AUTHOR, id, { data_notice_id: 'none' })).toMatchObject({
      ok: false,
      status: 404,
      errors: [{ field: 'id', code: 'not_found' }],
    })
  })

  it('refuses a notice deleted between the check and the update as an unknown id', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, AUTHOR)
    const racing = raceBefore(env, sqlite, 'UPDATE datasets SET', "DELETE FROM data_notices WHERE id = 'N1'")
    expect(await updateDataset(racing as never, AUTHOR, id, { data_notice_id: 'N1' })).toMatchObject({
      ok: false,
      status: 400,
      errors: [{ field: 'data_notice_id', code: 'unknown' }],
    })
    expect(noticeColumns(sqlite, id).data_notice_decided_at).toBeNull()
  })

  it('refuses an unknown id, and a choice without 0062, leaving the row as it was', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, AUTHOR, { data_notice_id: 'N1' })
    expect(await updateDataset(env as never, AUTHOR, id, { title: 'Changed with a bad notice', data_notice_id: 'NOPE' })).toMatchObject({
      ok: false,
      status: 400,
      errors: [{ field: 'data_notice_id', code: 'unknown' }],
    })
    expect(sqlite.prepare('SELECT title FROM datasets WHERE id = ?').get(id)).toEqual({ title: DRAFT.title })

    const old = setup({ before0062: true })
    const oldId = await make(old.env, AUTHOR)
    expect(await updateDataset(old.env as never, AUTHOR, oldId, { title: 'Still editable' })).toMatchObject({ ok: true })
    expect(await updateDataset(old.env as never, AUTHOR, oldId, { data_notice_id: 'none' })).toMatchObject({
      ok: false,
      status: 503,
      errors: [{ field: 'data_notice_id', code: 'migration_missing' }],
    })
    // The form's round trip of an undecided row still saves.
    expect(await updateDataset(old.env as never, AUTHOR, oldId, { title: 'Round trip', data_notice_id: null })).toMatchObject({ ok: true })
  })

  it('writes the old and new choice into the dataset.update audit row, and nothing when it is unchanged', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, AUTHOR)
    const put = (body: unknown, publisher = AUTHOR) =>
      onUpdateDataset(
        ctx({ env, method: 'PUT', url: `https://localhost/api/v1/publish/datasets/${id}`, id, publisher, body }),
      )
    expect((await put({ data_notice_id: 'N1' })).status).toBe(200)
    expect((await put({ data_notice_id: 'N1', title: 'Again' })).status).toBe(200)
    expect((await put({ data_notice_id: 'none' }, EDITOR)).status).toBe(200)
    const rows = audits(sqlite, 'dataset.update')
    expect(rows.map(r => r.metadata.dataNotice)).toEqual([
      { from: 'undecided', to: 'N1', shownBefore: null },
      undefined,
      { from: 'N1', to: 'none', shownBefore: 'N1' },
    ])
    expect(rows[0].metadata.fields).toEqual(['data_notice_id'])
  })

  it('refuses a write whose notice changed since the read, rather than overwriting it unaudited', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    addNotice(sqlite, 'N2')
    const id = await make(env, ADMIN, { data_notice_id: 'N1' })
    const read = noticeColumns(sqlite, id)
    const concurrent = (action: string) => raceBefore(env, sqlite, 'UPDATE datasets SET', action)
    const assignN2 = `UPDATE datasets SET data_notice_id = 'N2' WHERE id = '${id}'`
    const conflict = { ok: false, status: 409, errors: [{ field: 'data_notice_id', code: 'concurrent_update' }] }

    // Read with N1, written after another admin assigned N2: sending N1
    // back would restore it, stamp a new decision and record no change.
    expect(await updateDataset(concurrent(assignN2) as never, ADMIN, id, { title: 'Raced', data_notice_id: 'N1' })).toMatchObject(conflict)
    expect(noticeColumns(sqlite, id)).toMatchObject({ data_notice_id: 'N2', data_notice_decided_at: read.data_notice_decided_at })
    expect(sqlite.prepare('SELECT title FROM datasets WHERE id = ?').get(id)).toEqual({ title: DRAFT.title })

    // An editor taking it off: the audit would name N1 as what came off.
    sqlite.prepare("UPDATE datasets SET data_notice_id = 'N1' WHERE id = ?").run(id)
    expect(await updateDataset(concurrent(assignN2) as never, EDITOR, id, { data_notice_id: 'none' })).toMatchObject(conflict)
    expect(noticeColumns(sqlite, id).data_notice_id).toBe('N2')

    // An undecided dataset whose shown default moved: the audit would
    // name the old default as what visitors saw.
    addNotice(sqlite, 'D1', { isDefault: true })
    addNotice(sqlite, 'D2')
    setUndecided(sqlite, 'default')
    const undecided = await make(env, ADMIN)
    const moveDefault = "UPDATE data_notices SET is_default = 0; UPDATE data_notices SET is_default = 1 WHERE id = 'D2'"
    expect(await updateDataset(concurrent(moveDefault) as never, ADMIN, undecided, { data_notice_id: 'N1' })).toMatchObject(conflict)
    expect(noticeColumns(sqlite, undecided)).toMatchObject({ data_notice_id: null, data_notice_decided_at: null })

    // Assigned without a stamp since the read (a hand edit), showing the
    // same default: only the id moved.
    const handEdit = `UPDATE datasets SET data_notice_id = 'D2' WHERE id = '${undecided}'`
    expect(await updateDataset(concurrent(handEdit) as never, ADMIN, undecided, { data_notice_id: 'N1' })).toMatchObject(conflict)
    expect(noticeColumns(sqlite, undecided).data_notice_id).toBe('D2')

    // Given No notice since the read, while undecided datasets show
    // nothing: only the decision moved, and the audit would say the
    // dataset was undecided.
    setUndecided(sqlite, 'none')
    sqlite.prepare('UPDATE datasets SET data_notice_id = NULL WHERE id = ?').run(undecided)
    const decideNone = `UPDATE datasets SET data_notice_decided_at = '${OLD}' WHERE id = '${undecided}'`
    expect(await updateDataset(concurrent(decideNone) as never, ADMIN, undecided, { data_notice_id: 'N1' })).toMatchObject(conflict)
    expect(noticeColumns(sqlite, undecided)).toMatchObject({ data_notice_id: null, data_notice_decided_at: OLD })

    // Through the route, a refused write leaves no audit row.
    const before = audits(sqlite, 'dataset.update').length
    const racing = concurrent(`UPDATE datasets SET data_notice_id = 'N1' WHERE id = '${id}'`)
    const res = await onUpdateDataset(
      ctx({ env: racing, method: 'PUT', url: `https://localhost/api/v1/publish/datasets/${id}`, id, publisher: ADMIN, body: { data_notice_id: 'N2' } }),
    )
    expect(res.status).toBe(409)
    expect(audits(sqlite, 'dataset.update')).toHaveLength(before)

    // Nor does it touch the decorations it named: the ones it would have
    // replaced, or cleared, are kept.
    sqlite.prepare("INSERT INTO dataset_keywords (dataset_id, keyword) VALUES (?, 'kept')").run(id)
    sqlite.prepare("INSERT INTO dataset_tags (dataset_id, tag) VALUES (?, 'kept')").run(id)
    const held = concurrent(`UPDATE datasets SET data_notice_id = 'N2' WHERE id = '${id}'`)
    expect(await updateDataset(held as never, ADMIN, id, { data_notice_id: 'N1', keywords: ['other'], tags: [] })).toMatchObject(conflict)
    expect(sqlite.prepare('SELECT keyword FROM dataset_keywords WHERE dataset_id = ?').all(id)).toEqual([{ keyword: 'kept' }])
    expect(sqlite.prepare('SELECT tag FROM dataset_tags WHERE dataset_id = ?').all(id)).toEqual([{ tag: 'kept' }])
  })

  it('audits a notice taken off when the body repeats a tag, keyword or category', async () => {
    // A repeat would fail on the decoration tables' keys after the row
    // was written, ending the request before its audit row.
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, ADMIN, { data_notice_id: 'N1' })
    const res = await onUpdateDataset(
      ctx({
        env,
        method: 'PUT',
        url: `https://localhost/api/v1/publish/datasets/${id}`,
        id,
        publisher: EDITOR,
        body: { data_notice_id: 'none', tags: ['t', 't'], keywords: ['k', 'k'], categories: { Theme: ['Air', 'Air'] } },
      }),
    )
    expect(res.status).toBe(200)
    expect(noticeColumns(sqlite, id).data_notice_id).toBeNull()
    const [audit] = audits(sqlite, 'dataset.update')
    expect(audit.metadata.dataNotice).toEqual({ from: 'N1', to: 'none', shownBefore: 'N1' })
    expect(sqlite.prepare('SELECT tag FROM dataset_tags WHERE dataset_id = ?').all(id)).toEqual([{ tag: 't' }])
    expect(sqlite.prepare('SELECT keyword FROM dataset_keywords WHERE dataset_id = ?').all(id)).toEqual([{ keyword: 'k' }])
    expect(sqlite.prepare('SELECT value FROM dataset_categories WHERE dataset_id = ?').all(id)).toEqual([{ value: 'Air' }])

    // And on create, where the dataset is new.
    setUndecided(sqlite, 'none')
    const created = await onCreateDataset(
      ctx({
        env,
        method: 'POST',
        url: 'https://localhost/api/v1/publish/datasets',
        publisher: EDITOR,
        body: { ...DRAFT, data_notice_id: 'none', tags: ['t', 't'] },
      }),
    )
    expect(created.status).toBe(201)
    expect(audits(sqlite, 'dataset.create').at(-1)?.metadata.dataNotice).toEqual({ from: 'undecided', to: 'none', shownBefore: null })
  })

  it('refuses a write whose notice moved and moved back, since nothing was written', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'D1', { isDefault: true })
    const id = await make(env, ADMIN)
    // The default is turned on before the write, so the write's guard
    // holds the row back, and off again before the re-read, which finds
    // the dataset as it was read.
    const aba = raceBefore(
      raceBefore(env, sqlite, 'UPDATE datasets SET', "UPDATE node_settings SET data_notice_undecided = 'default'"),
      sqlite,
      'SELECT data_notice_id AS id',
      "UPDATE node_settings SET data_notice_undecided = 'none'",
    )
    expect(await updateDataset(aba as never, EDITOR, id, { title: 'Moved back', data_notice_id: 'none' })).toMatchObject({
      ok: false,
      status: 409,
      errors: [{ field: 'data_notice_id', code: 'concurrent_update' }],
    })
    expect(noticeColumns(sqlite, id)).toMatchObject({ data_notice_id: null, data_notice_decided_at: null })
    expect(sqlite.prepare('SELECT title FROM datasets WHERE id = ?').get(id)).toEqual({ title: DRAFT.title })
  })
})

describe('the publish rule', () => {
  it('is pure: refused for a dataset that would show nothing undecided, or an entry a reader cannot draw', () => {
    const body = { ...DRAFT, slug: 'smoke', visibility: 'public' }
    const rule = (libraryCount: number, shows: PublishNoticeContext['shows'], noticeId?: string) =>
      validateForPublish(body, { libraryCount, shows, noticeId }).filter(e => e.field === 'data_notice')
    expect(rule(1, 'nothing')).toEqual([expect.objectContaining({ field: 'data_notice', code: 'required' })])
    expect(rule(0, 'nothing')).toEqual([])
    expect(rule(1, 'notice')).toEqual([])
    expect(rule(1, 'none')).toEqual([])
    expect(rule(1, 'unreadable', 'N1')).toEqual([
      expect.objectContaining({ field: 'data_notice', code: 'unreadable', message: expect.stringContaining('N1') }),
    ])
    // Without the context (every caller but the publish step) there is no rule.
    expect(validateForPublish(body).filter(e => e.field === 'data_notice')).toEqual([])
  })

  it('refuses an undecided dataset on a node with a library, as a 400 field error', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    addNotice(sqlite, 'N1')
    const res = await onPublishDataset(
      ctx({ env, method: 'POST', url: `https://localhost/api/v1/publish/datasets/${id}/publish`, id }),
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      errors: [expect.objectContaining({ field: 'data_notice', code: 'required' })],
    })
    expect(sqlite.prepare('SELECT published_at FROM datasets WHERE id = ?').get(id)).toEqual({ published_at: null })
  })

  it('passes a decided dataset, either way it was decided', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const withNotice = await make(env, ADMIN, { data_notice_id: 'N1' })
    const noNotice = await make(env, ADMIN, { data_notice_id: 'none' })
    expect(await publishDataset(env as never, withNotice, { actor: null })).toMatchObject({ ok: true })
    expect(await publishDataset(env as never, noNotice, { actor: null })).toMatchObject({ ok: true })
  })

  it('passes an undecided dataset while the node shows its default, and only while a default exists', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, ADMIN)
    setUndecided(sqlite, 'default')
    // The option on with no default entry shows nothing: still refused.
    expect(await publishDataset(env as never, id, { actor: null })).toMatchObject({ ok: false, status: 400 })
    sqlite.prepare("UPDATE data_notices SET is_default = 1 WHERE id = 'N1'").run()
    expect(await publishDataset(env as never, id, { actor: null })).toMatchObject({ ok: true })
  })

  it('refuses an undecided dataset whose default a reader cannot draw', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    sqlite.prepare("UPDATE data_notices SET is_default = 1 WHERE id = 'N1'").run()
    setUndecided(sqlite, 'default')
    const id = await make(env, ADMIN)
    sqlite.prepare("UPDATE data_notices SET text = '' WHERE id = 'N1'").run()
    expect(await publishDataset(env as never, id, { actor: null })).toMatchObject({
      ok: false,
      status: 400,
      errors: [expect.objectContaining({ field: 'data_notice', code: 'required' })],
    })
    expect(sqlite.prepare('SELECT published_at FROM datasets WHERE id = ?').get(id)).toEqual({ published_at: null })
  })

  it('refuses a draft assigned an entry that broke after it was chosen, naming the entry', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, ADMIN, { data_notice_id: 'N1' })
    sqlite.prepare("UPDATE data_notices SET text = '' WHERE id = 'N1'").run()
    const res = await onPublishDataset(
      ctx({ env, method: 'POST', url: `https://localhost/api/v1/publish/datasets/${id}/publish`, id }),
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      errors: [expect.objectContaining({ field: 'data_notice', code: 'unreadable', message: expect.stringContaining('N1') })],
    })
    expect(sqlite.prepare('SELECT published_at FROM datasets WHERE id = ?').get(id)).toEqual({ published_at: null })
    // An icon this build does not know is drawn, so it does not hold a publish back.
    sqlite.prepare("UPDATE data_notices SET text = 'Restored.', icon = 'sparkles' WHERE id = 'N1'").run()
    expect(await publishDataset(env as never, id, { actor: null })).toMatchObject({ ok: true })
  })

  it('does not apply on a node with no library, or without 0062', async () => {
    const empty = setup()
    expect(await publishDataset(empty.env as never, await make(empty.env, ADMIN), { actor: null })).toMatchObject({ ok: true })
    const old = setup({ before0062: true })
    expect(await publishDataset(old.env as never, await make(old.env, ADMIN), { actor: null })).toMatchObject({ ok: true })
  })

  it('never applies to an update of a published dataset', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    expect(await publishDataset(env as never, id, { actor: null })).toMatchObject({ ok: true })
    addNotice(sqlite, 'N1')
    expect(await updateDataset(env as never, ADMIN, id, { title: 'Edited after the library arrived' })).toMatchObject({ ok: true })
  })
})

describe('the node option', () => {
  async function put(env: Env, body: unknown, publisher = ADMIN) {
    const res = await onPutSettings(
      ctx({ env, method: 'PUT', url: 'https://localhost/api/v1/publish/node-settings', publisher, body }),
    )
    return { res, body: (await res.json()) as Record<string, any> }
  }

  it('reads as the defaults when never set, and is absent without 0062', async () => {
    const { env } = setup()
    const res = await onGetSettings(ctx({ env, method: 'GET', url: 'https://localhost/api/v1/publish/node-settings', publisher: AUTHOR }))
    expect(((await res.json()) as any).dataNotices).toEqual({ undecided: 'none', output: 'allow' })
    const old = setup({ before0062: true })
    const oldRes = await onGetSettings(ctx({ env: old.env, method: 'GET', url: 'https://localhost/api/v1/publish/node-settings' }))
    expect(oldRes.status).toBe(200)
    expect('dataNotices' in ((await oldRes.json()) as any)).toBe(false)
  })

  it('is admin-only, needs both keys, and refuses values it does not know', async () => {
    const { env } = setup()
    for (const who of [EDITOR, SERVICE]) {
      expect((await put(env, { dataNotices: { undecided: 'none', output: 'allow' } }, who)).res.status).toBe(403)
    }
    const missing = await put(env, { dataNotices: { undecided: 'none' } })
    expect(missing.res.status).toBe(400)
    expect(missing.body.errors).toEqual([expect.objectContaining({ field: 'dataNotices.output', code: 'invalid' })])
    const wrong = await put(env, { dataNotices: { undecided: 'always', output: 'maybe' } })
    expect(wrong.body.errors.map((e: any) => e.field)).toEqual(['dataNotices.undecided', 'dataNotices.output'])
    expect((await put(env, { dataNotices: 'default' })).body.errors).toEqual([
      expect.objectContaining({ field: 'dataNotices', code: 'invalid' }),
    ])
  })

  it('refuses default with no default entry and writes nothing, the features in the same body included', async () => {
    const { sqlite, env, kv } = setup()
    addNotice(sqlite, 'N1')
    const res = await put(env, { features: { orbit: false }, dataNotices: { undecided: 'default', output: 'refuse' } })
    expect(res.res.status).toBe(409)
    expect(res.body.error).toBe('no_default_notice')
    expect(sqlite.prepare('SELECT features_json, data_notice_undecided, data_notice_output FROM node_settings').get()).toEqual({
      features_json: '{}',
      data_notice_undecided: null,
      data_notice_output: null,
    })
    expect(kv._store.has(SNAPSHOT_KEY)).toBe(true)
  })

  it('saves both options, audits them and busts the snapshot', async () => {
    const { sqlite, env, kv } = setup()
    addNotice(sqlite, 'N1', { isDefault: true })
    const res = await put(env, { dataNotices: { undecided: 'default', output: 'refuse' } })
    expect(res.res.status).toBe(200)
    expect(res.body.dataNotices).toEqual({ undecided: 'default', output: 'refuse' })
    expect(audits(sqlite, 'node_settings.update').at(-1)?.metadata.dataNotices).toEqual({
      previous: { undecided: 'none', output: 'allow' },
      next: { undecided: 'default', output: 'refuse' },
    })
    expect(kv._store.has(SNAPSHOT_KEY)).toBe(false)
  })

  it('marks every answer private and uncacheable, errors included', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const answers = [
      (await put(env, { dataNotices: { undecided: 'always' } })).res, // 400
      (await put(env, { dataNotices: { undecided: 'default', output: 'allow' } })).res, // 409
      (await put(env, { dataNotices: { undecided: 'none', output: 'allow' } }, EDITOR)).res, // 403
      (await put(setup({ before0062: true }).env, { dataNotices: { undecided: 'none', output: 'allow' } })).res, // 503
      (await put(env, { dataNotices: { undecided: 'none', output: 'allow' } })).res, // 200
    ]
    expect(answers.map(r => r.status)).toEqual([400, 409, 403, 503, 200])
    for (const r of answers) expect(r.headers.get('Cache-Control'), String(r.status)).toBe('private, no-store')
  })

  it('reads a missing schema as no options, and throws anything else rather than hiding them', async () => {
    const { env } = setup()
    const db = env.CATALOG_DB
    const failing = {
      ...db,
      prepare(sql: string) {
        if (sql.includes('data_notice_undecided, data_notice_output')) throw new Error('D1_ERROR: Network connection lost.')
        return db.prepare(sql)
      },
    }
    await expect(
      onGetSettings(ctx({ env: { ...env, CATALOG_DB: failing as typeof db }, method: 'GET', url: 'https://localhost/api/v1/publish/node-settings' })),
    ).rejects.toThrow(/Network connection lost/)
  })

  it('touches exactly the undecided rows when it flips, in ISO form, and none when it does not', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1', { isDefault: true })
    const undecided = await make(env, ADMIN)
    const assigned = await make(env, ADMIN, { data_notice_id: 'N1' })
    const none = await make(env, ADMIN, { data_notice_id: 'none' })
    sqlite.prepare('UPDATE datasets SET updated_at = ?').run(OLD)
    const stamps = () => [undecided, assigned, none].map(id => noticeColumns(sqlite, id).updated_at)

    // The output option alone changes no resolved notice.
    await put(env, { dataNotices: { undecided: 'none', output: 'refuse' } })
    expect(stamps()).toEqual([OLD, OLD, OLD])

    await put(env, { dataNotices: { undecided: 'default', output: 'refuse' } })
    const [on, ...rest] = stamps()
    expect(on).toMatch(ISO)
    expect(on).not.toBe(OLD)
    expect(rest).toEqual([OLD, OLD])

    sqlite.prepare('UPDATE datasets SET updated_at = ?').run(OLD)
    await put(env, { dataNotices: { undecided: 'default', output: 'allow' } })
    expect(stamps()).toEqual([OLD, OLD, OLD])

    await put(env, { dataNotices: { undecided: 'none', output: 'allow' } })
    expect(stamps()[0]).toMatch(ISO)
    expect(stamps().slice(1)).toEqual([OLD, OLD])
  })

  it('touches nothing when turned off on a library with no default', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, ADMIN)
    setUndecided(sqlite, 'default')
    sqlite.prepare('UPDATE datasets SET updated_at = ?').run(OLD)
    expect((await put(env, { dataNotices: { undecided: 'none', output: 'allow' } })).res.status).toBe(200)
    expect(noticeColumns(sqlite, id).updated_at).toBe(OLD)
  })

  it('answers 503 for a data-notice write without 0062 and keeps other sections working', async () => {
    const { env } = setup({ before0062: true })
    const res = await put(env, { dataNotices: { undecided: 'none', output: 'allow' } })
    expect(res.res.status).toBe(503)
    expect(res.body.error).toBe('migration_missing')
    expect((await put(env, { features: { orbit: false } })).res.status).toBe(200)
  })
})

describe('what the audit records of each row (question 19)', () => {
  const url = (id: string, tail = '') => `https://localhost/api/v1/publish/datasets/${id}${tail}`
  const del = (env: Env, id: string, publisher: PublisherRow = ADMIN) =>
    onDeleteDataset(ctx({ env, method: 'DELETE', url: url(id), id, publisher }))
  const put = (env: Env, id: string, body: Record<string, unknown>, publisher: PublisherRow = ADMIN) =>
    onUpdateDataset(ctx({ env, method: 'PUT', url: url(id), id, publisher, body }))

  it('records a deleted row by what identified it and its notice, beside the row created in its place', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, ADMIN, { data_notice_id: 'N1', legacy_id: 'INTERNAL_SOS_1' })
    // The bytes' digest, which a re-upload elsewhere would carry too.
    sqlite.prepare('UPDATE datasets SET content_digest = ? WHERE id = ?').run(DIGEST, id)
    expect((await del(env, id)).status).toBe(200)
    // Nothing shows on a new row while the node shows no default, so a
    // service token may create it again as "No notice": accepted, and
    // visible here by the slug, legacy_id and data the two rows share.
    const res = await onCreateDataset(
      ctx({
        env,
        method: 'POST',
        url: 'https://localhost/api/v1/publish/datasets',
        publisher: SERVICE,
        body: { ...DRAFT, legacy_id: 'INTERNAL_SOS_1', data_notice_id: 'none' },
      }),
    )
    expect(res.status).toBe(201)
    expect(audits(sqlite, 'dataset.delete')).toEqual([
      {
        subject_id: id,
        metadata: {
          slug: 'smoke',
          legacy_id: 'INTERNAL_SOS_1',
          title: 'Smoke',
          data_ref: 'url:https://example.com/smoke.png',
          content_digest: DIGEST,
          source_digest: null,
          notice: { choice: 'N1', shown: 'N1' },
        },
      },
    ])
    expect(audits(sqlite, 'dataset.create')).toEqual([
      // The row deleted, as it was created.
      {
        subject_id: id,
        metadata: {
          slug: 'smoke',
          title: 'Smoke',
          legacy_id: 'INTERNAL_SOS_1',
          data_ref: 'url:https://example.com/smoke.png',
          format: 'image/png',
          visibility: 'public',
          dataNotice: { from: 'undecided', to: 'N1', shownBefore: null },
          notice: { choice: 'N1', shown: 'N1' },
        },
      },
      {
        subject_id: expect.not.stringMatching(id),
        metadata: {
          slug: 'smoke',
          title: 'Smoke',
          legacy_id: 'INTERNAL_SOS_1',
          data_ref: 'url:https://example.com/smoke.png',
          format: 'image/png',
          visibility: 'public',
          dataNotice: { from: 'undecided', to: 'none', shownBefore: null },
          notice: { choice: 'none', shown: null },
        },
      },
    ])
  })

  it('records each kind of choice a deleted row held, as the read path resolves it', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'D', { isDefault: true })
    addNotice(sqlite, 'N1')
    setUndecided(sqlite, 'default')
    const rows = {
      assigned: await make(env, ADMIN, { data_notice_id: 'N1' }),
      none: await make(env, ADMIN, { data_notice_id: 'none' }),
      undecided: await make(env, AUTHOR),
    }
    for (const id of Object.values(rows)) expect((await del(env, id)).status).toBe(200)
    const notices = Object.fromEntries(audits(sqlite, 'dataset.delete').map(a => [a.subject_id, a.metadata.notice]))
    expect(notices).toEqual({
      [rows.assigned]: { choice: 'N1', shown: 'N1' },
      [rows.none]: { choice: 'none', shown: null },
      // The default an undecided row showed.
      [rows.undecided]: { choice: 'undecided', shown: 'D' },
    })
  })

  it('records the notice the row held as it was deleted, not as first read', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    addNotice(sqlite, 'N2')
    const id = await make(env, ADMIN, { data_notice_id: 'N1' })
    // An admin assigns N2 after the delete's first read and before the
    // delete itself.
    const racing = raceBefore(env, sqlite, 'INSERT INTO audit_events', `UPDATE datasets SET data_notice_id = 'N2'`)
    expect((await del(racing, id)).status).toBe(200)
    expect(audits(sqlite, 'dataset.delete')[0].metadata.notice).toEqual({ choice: 'N2', shown: 'N2' })
  })

  it('answers 404, and audits nothing, when the row was deleted after its first read', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    const gone = raceBefore(env, sqlite, 'INSERT INTO audit_events', `DELETE FROM datasets WHERE id = '${id}'`)
    expect((await del(gone, id)).status).toBe(404)
    // The racing delete was not this call's, and wrote no row here.
    expect(audits(sqlite, 'dataset.delete')).toEqual([])
  })

  it('writes the audit row exactly when the row is deleted', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    // Published after the delete's first read: the guard keeps the row,
    // and no audit row claims a delete.
    const published = raceBefore(env, sqlite, 'INSERT INTO audit_events', `UPDATE datasets SET published_at = '${OLD}'`)
    expect((await del(published, id)).status).toBe(409)
    expect(audits(sqlite, 'dataset.delete')).toEqual([])
    // A delete whose audit row cannot be written does not happen.
    sqlite.prepare('UPDATE datasets SET published_at = NULL').run()
    const unaudited = raceBefore(env, sqlite, 'INSERT INTO audit_events', 'DROP TABLE audit_events')
    await expect(del(unaudited, id)).rejects.toThrow(/audit_events/)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets').get()).toEqual({ n: 1 })
  })

  it('records the notice of a row created through the route, and no legacy_id it lacks', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const res = await onCreateDataset(
      ctx({ env, method: 'POST', url: 'https://localhost/api/v1/publish/datasets', body: { ...DRAFT, data_notice_id: 'N1' } }),
    )
    expect(res.status).toBe(201)
    const metadata = audits(sqlite, 'dataset.create')[0].metadata
    expect(metadata).toMatchObject({ slug: 'smoke', notice: { choice: 'N1', shown: 'N1' } })
    expect(metadata).not.toHaveProperty('legacy_id')
  })

  it('records the identity columns an update changed, before and after, with the notice after', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const id = await make(env, ADMIN, { data_notice_id: 'N1' })
    const changed = await put(env, id, {
      title: 'Smoke, renamed',
      slug: 'smoke-old',
      data_ref: 'url:https://example.com/other.png',
      legacy_id: 'INTERNAL_SOS_3',
      visibility: 'federated',
      is_hidden: true,
    })
    expect(changed.status).toBe(200)
    expect(audits(sqlite, 'dataset.update')[0].metadata).toEqual({
      fields: ['data_ref', 'is_hidden', 'legacy_id', 'slug', 'title', 'visibility'],
      changed: {
        slug: { from: 'smoke', to: 'smoke-old' },
        title: { from: 'Smoke', to: 'Smoke, renamed' },
        data_ref: { from: 'url:https://example.com/smoke.png', to: 'url:https://example.com/other.png' },
        legacy_id: { from: null, to: 'INTERNAL_SOS_3' },
        visibility: { from: 'public', to: 'federated' },
        is_hidden: { from: 0, to: 1 },
      },
      notice: { choice: 'N1', shown: 'N1' },
    })
    // The same values sent back change nothing, and say so.
    expect((await put(env, id, { slug: 'smoke-old', data_ref: 'url:https://example.com/other.png' })).status).toBe(200)
    expect(audits(sqlite, 'dataset.update')[1].metadata).toEqual({
      fields: ['data_ref', 'slug'],
      notice: { choice: 'N1', shown: 'N1' },
    })
  })

  /** `env` with `action` run just before the first statement whose text
   *  is exactly `sql` is prepared. */
  function raceOn(env: Env, sqlite: Database.Database, sql: string, action: string): Env {
    let done = false
    const db = env.CATALOG_DB
    const racing = {
      ...db,
      prepare(text: string) {
        if (!done && text.trim() === sql) {
          done = true
          sqlite.exec(action)
        }
        return db.prepare(text)
      },
    }
    return { ...env, CATALOG_DB: racing as typeof db }
  }

  it("records a change of identity as this write made it, not another writer's", async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    // Another writer renames the slug after this write's first read; the
    // write, sending the slug it read, moves it back. That move is real
    // and is recorded.
    const renamed = raceBefore(env, sqlite, 'UPDATE datasets SET', `UPDATE datasets SET slug = 'smoke-elsewhere'`)
    expect((await put(renamed, id, { slug: 'smoke', visibility: 'public' })).status).toBe(200)
    expect(audits(sqlite, 'dataset.update')[0].metadata.changed).toEqual({
      slug: { from: 'smoke-elsewhere', to: 'smoke' },
    })
    // Another writer hides the dataset after this write landed and
    // before the route reads the row back: not this write's change.
    const hidden = raceOn(env, sqlite, 'SELECT * FROM datasets WHERE id = ?', `UPDATE datasets SET visibility = 'private'`)
    expect((await put(hidden, id, { visibility: 'public', title: 'Smoke' })).status).toBe(200)
    expect(audits(sqlite, 'dataset.update')[1].metadata).not.toHaveProperty('changed')
  })

  it('answers 404 and audits nothing when the row is deleted before the update lands, whichever guard it carries', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    const bodies = {
      unguarded: { title: 'Renamed' },
      // Source metadata: compared atomically, so the write is guarded.
      metadata: { start_time: '2020-01-01T00:00:00Z' },
      // A new data_ref: guarded on the transcode state as well.
      data: { data_ref: 'url:https://example.com/other.png' },
      // A notice: guarded on the notice as read.
      notice: { data_notice_id: 'N1' },
    }
    for (const [guard, body] of Object.entries(bodies)) {
      const id = await make(env, ADMIN)
      const gone = raceBefore(env, sqlite, 'UPDATE datasets SET', `DELETE FROM datasets WHERE id = '${id}'`)
      const res = await put(gone, id, body)
      expect({ guard, status: res.status }).toEqual({ guard, status: 404 })
    }
    expect(audits(sqlite, 'dataset.update')).toEqual([])
  })

  it('keeps the audit rows small when the row holds a title stored before titles were bounded', async () => {
    const { sqlite, env } = setup()
    const padded = 'Smoke' + ' '.repeat(1_100_000)
    const marked = `${padded.slice(0, 1024)}… [${padded.length - 1024} more characters]`
    // A move away from the padded title: the title's before and after
    // would have made the row about the size D1 refuses, and the move
    // would have landed with no audit row (found in review).
    const moved = await make(env, ADMIN)
    sqlite.prepare('UPDATE datasets SET title = ? WHERE id = ?').run(padded, moved)
    expect((await put(env, moved, { slug: 'smoke-moved', title: 'Smoke' })).status).toBe(200)
    const update = sqlite.prepare(`SELECT metadata_json FROM audit_events WHERE action = 'dataset.update'`).get() as { metadata_json: string }
    expect(update.metadata_json.length).toBeLessThan(5000)
    expect(JSON.parse(update.metadata_json).changed.title).toEqual({ from: marked, to: 'Smoke' })
    // The delete writes its row in SQL, cut the same way.
    const deleted = await make(env, ADMIN)
    sqlite.prepare('UPDATE datasets SET title = ? WHERE id = ?').run(padded, deleted)
    expect((await del(env, deleted)).status).toBe(200)
    const row = sqlite.prepare(`SELECT metadata_json FROM audit_events WHERE action = 'dataset.delete'`).get() as { metadata_json: string }
    expect(row.metadata_json.length).toBeLessThan(5000)
    expect(JSON.parse(row.metadata_json).title).toBe(marked)
  })

  it('cuts every value the delete records, one SQLite reads as short because of a NUL included', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    const long = (lead: string) => lead + 'x'.repeat(5000)
    const cut = (lead: string) => `${long(lead).slice(0, 1024)}… [${long(lead).length - 1024} more characters]`
    // SQLite's length() stops at the NUL, so this title reads as two
    // characters long while json_object() writes all 1.9 MB of it,
    // near D1's 2 MB cap, which would make the delete's batch fail
    // with its audit row (found in review). A short value holding a NUL
    // is cut at the NUL and marked too, so no NUL value is recorded
    // whole. A NUL past the cut is still a NUL: the value is marked by
    // its bytes, since length() would count only what precedes it.
    const nul = 'ab\u0000' + 'x'.repeat(1_900_000)
    const lateNul = 'c'.repeat(2000) + '\u0000tail'
    sqlite
      .prepare(`UPDATE datasets SET slug = ?, legacy_id = ?, data_ref = ?, content_digest = ?, source_digest = ?, title = ? WHERE id = ?`)
      .run(long('s'), 'L\u0000tail', long('d'), lateNul, long('g'), nul, id)
    expect((await del(env, id)).status).toBe(200)
    const row = sqlite.prepare(`SELECT metadata_json FROM audit_events WHERE action = 'dataset.delete'`).get() as { metadata_json: string }
    expect(row.metadata_json.length).toBeLessThan(10_000)
    expect(JSON.parse(row.metadata_json)).toMatchObject({
      slug: cut('s'),
      legacy_id: 'L… [6 bytes in all]',
      data_ref: cut('d'),
      content_digest: `${'c'.repeat(1024)}… [2005 bytes in all]`,
      source_digest: cut('g'),
      title: `ab… [${new TextEncoder().encode(nul).length} bytes in all]`,
    })
  })

  it('answers a row deleted under the write in the envelope GET and DELETE use', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    const racing = raceBefore(env, sqlite, 'UPDATE datasets SET', `DELETE FROM datasets WHERE id = '${id}'`)
    const res = await put(racing, id, { title: 'Renamed' })
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'not_found' })
    expect(audits(sqlite, 'dataset.update')).toEqual([])
  })

  it('writes the row, its audit row and its decorations together, or none of them', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    const slugOf = () => (sqlite.prepare('SELECT slug FROM datasets WHERE id = ?').get(id) as { slug: string }).slug
    const decorations = () => ({
      categories: sqlite.prepare('SELECT facet, value FROM dataset_categories WHERE dataset_id = ? ORDER BY facet, value').all(id),
      keywords: sqlite.prepare('SELECT keyword FROM dataset_keywords WHERE dataset_id = ? ORDER BY keyword').all(id),
      tags: sqlite.prepare('SELECT tag FROM dataset_tags WHERE dataset_id = ? ORDER BY tag').all(id),
    })
    // A decoration that fails as the batch runs takes the write and its
    // audit row with it: the write used to commit first, and fail with
    // its decorations half written and no audit row (found in security
    // review).
    sqlite.exec(`CREATE TRIGGER keywords_down BEFORE INSERT ON dataset_keywords BEGIN SELECT RAISE(ABORT, 'D1 is down'); END`)
    const body = {
      slug: 'smoke-moved',
      categories: { Theme: ['Air', 'Air'], Region: ['Global'] },
      keywords: ['smoke', 'smoke', 'fire'],
      tags: ['wildfire'],
    }
    await expect(put(env, id, body)).rejects.toThrow('D1 is down')
    expect(slugOf()).toBe('smoke')
    expect(decorations()).toEqual({ categories: [], keywords: [], tags: [] })
    expect(audits(sqlite, 'dataset.update')).toEqual([])
    // With nothing failing, all of it lands, each list once per value.
    sqlite.exec('DROP TRIGGER keywords_down')
    expect((await put(env, id, body)).status).toBe(200)
    expect(slugOf()).toBe('smoke-moved')
    expect(decorations()).toEqual({
      categories: [{ facet: 'Region', value: 'Global' }, { facet: 'Theme', value: 'Air' }],
      keywords: [{ keyword: 'fire' }, { keyword: 'smoke' }],
      tags: [{ tag: 'wildfire' }],
    })
    expect(audits(sqlite, 'dataset.update')[0].metadata.changed).toEqual({ slug: { from: 'smoke', to: 'smoke-moved' } })
    // A list sent empty clears it; one left out is kept.
    expect((await put(env, id, { keywords: [] })).status).toBe(200)
    expect(decorations()).toMatchObject({ keywords: [], tags: [{ tag: 'wildfire' }] })
  })

  it('answers 404 and writes nothing when the row is deleted before the batch carrying its decorations', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    const racing = raceBefore(env, sqlite, 'DELETE FROM dataset_categories', `DELETE FROM datasets WHERE id = '${id}'`)
    const res = await put(racing, id, { slug: 'smoke-moved', categories: { Theme: ['Air'] }, keywords: ['smoke'], tags: ['wildfire'] })
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'not_found' })
    expect(audits(sqlite, 'dataset.update')).toEqual([])
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM dataset_keywords WHERE dataset_id = ?').get(id)).toEqual({ n: 0 })
  })

  it('makes as many D1 queries for a PUT naming every decoration as for one naming none', async () => {
    // Written one statement a value after the row, 6 categories, 20
    // keywords and 20 tags made a PUT 55 to 58 D1 calls, past the 50 the
    // Free plan allows an invocation (found in security review). In the
    // write's batch they cost nothing more.
    const { env } = setup()
    const queriesFor = async (body: Record<string, unknown>) => {
      const id = await make(env, ADMIN)
      let n = 0
      const db = env.CATALOG_DB
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
        const s = statement as unknown as Record<string, (...args: unknown[]) => unknown>
        const counted = (name: string) => (...args: unknown[]) => {
          n++
          return s[name](...args)
        }
        return {
          ...s,
          bind: (...values: unknown[]) => wrap(s.bind(...values) as D1PreparedStatement),
          first: counted('first'),
          all: counted('all'),
          run: counted('run'),
          raw: counted('raw'),
        } as unknown as D1PreparedStatement
      }
      const counting = {
        ...db,
        prepare: (sql: string) => wrap(db.prepare(sql)),
        batch: (statements: D1PreparedStatement[]) => {
          n++
          return db.batch(statements)
        },
      }
      const res = await put({ ...env, CATALOG_DB: counting as typeof db }, id, body)
      expect({ status: res.status, body: res.status === 200 ? null : await res.json() }).toEqual({ status: 200, body: null })
      return n
    }
    const words = (prefix: string) => Array.from({ length: 20 }, (_, i) => `${prefix}${i}`)
    const everything = await queriesFor({
      title: 'Renamed',
      categories: Object.fromEntries(['A', 'B', 'C', 'D', 'E', 'F'].map(facet => [facet, ['x']])),
      keywords: words('k'),
      tags: words('t'),
    })
    const nothing = await queriesFor({ title: 'Renamed' })
    expect(everything).toBe(nothing)
    expect(everything).toBeLessThan(20)
  })

  it('audits a write that committed, then answers 404 when the row was deleted before it was read back', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    // The delete lands after the UPDATE's batch and before the read of
    // the row to return: exactly that read, not the earlier ones.
    const db = env.CATALOG_DB
    let done = false
    const racing = {
      ...db,
      prepare(sql: string) {
        if (!done && sql === 'SELECT * FROM datasets WHERE id = ?') {
          done = true
          sqlite.prepare('DELETE FROM datasets WHERE id = ?').run(id)
        }
        return db.prepare(sql)
      },
    }
    const res = await put({ ...env, CATALOG_DB: racing as typeof db }, id, { slug: 'smoke-moved' })
    expect(done).toBe(true)
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'not_found' })
    expect(audits(sqlite, 'dataset.update')[0].metadata).toMatchObject({
      fields: ['slug'],
      changed: { slug: { from: expect.any(String), to: 'smoke-moved' } },
    })
  })

  it('refuses, and audits nothing, when the write changed no row and no guard explains it', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    // No guard can hold back a write to a row that is there, so the
    // write is faked: a batch that writes nothing, as one whose WHERE
    // clause matched nothing would. What is pinned is that an
    // unexplained 0 is refused rather than answered 200.
    const db = env.CATALOG_DB
    const silent = {
      ...db,
      async batch(statements: Parameters<typeof db.batch>[0]) {
        return statements.map(() => ({ success: true, results: [], meta: { changes: 0 } }))
      },
    }
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await put({ ...env, CATALOG_DB: silent as unknown as typeof db }, id, { title: 'Renamed' })
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ errors: [{ field: 'id', code: 'concurrent_update' }] })
      expect(audits(sqlite, 'dataset.update')).toEqual([])
      // Logged, since only the code can fix a guard that lost its answer.
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('no guard explains it'))
    } finally {
      logged.mockRestore()
    }
  })

  it('records the draft fields a body named and only counts the keys it ignores', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    // Enough junk keys to make the audit row too large to write, had
    // they been listed: the move must still be audited.
    const padding = Object.fromEntries(Array.from({ length: 20000 }, (_, i) => [`junk_${i}_${'x'.repeat(100)}`, 1]))
    const res = await put(env, id, { ...padding, slug: 'smoke-moved' })
    expect(res.status).toBe(200)
    expect(audits(sqlite, 'dataset.update')[0].metadata).toEqual({
      fields: ['slug'],
      ignoredFields: 20000,
      changed: { slug: { from: 'smoke', to: 'smoke-moved' } },
      notice: { choice: 'undecided', shown: null },
    })
    // A body with nothing but draft fields counts nothing.
    expect((await put(env, id, { title: 'Smoke' })).status).toBe(200)
    expect(audits(sqlite, 'dataset.update')[1].metadata).not.toHaveProperty('ignoredFields')
  })

  it('records the notice after the step on publish, retract and a change of choice', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'N1')
    addNotice(sqlite, 'N2')
    const id = await make(env, ADMIN, { data_notice_id: 'N1' })
    expect((await onPublishDataset(ctx({ env, method: 'POST', url: url(id, '/publish'), id }))).status).toBe(200)
    expect((await onRetractDataset(ctx({ env, method: 'POST', url: url(id, '/retract'), id }))).status).toBe(200)
    expect((await put(env, id, { data_notice_id: 'N2' })).status).toBe(200)
    expect(audits(sqlite, 'dataset.publish')[0].metadata).toMatchObject({ notice: { choice: 'N1', shown: 'N1' } })
    expect(audits(sqlite, 'dataset.retract')[0].metadata).toEqual({ slug: 'smoke', notice: { choice: 'N1', shown: 'N1' } })
    expect(audits(sqlite, 'dataset.update')[0].metadata).toEqual({
      fields: ['data_notice_id'],
      dataNotice: { from: 'N1', to: 'N2', shownBefore: 'N1' },
      notice: { choice: 'N2', shown: 'N2' },
    })
  })

  it('audits no publish a transcode stamped after the read held back', async () => {
    const { sqlite, env } = setup()
    const id = await make(env, ADMIN)
    // The transcode is stamped between the publish's read and its batch.
    const racing = raceBefore(env, sqlite, 'UPDATE datasets SET published_at', `UPDATE datasets SET transcoding = 1`)
    const res = await onPublishDataset(ctx({ env: racing, method: 'POST', url: url(id, '/publish'), id }))
    expect(res.status).toBe(409)
    expect(sqlite.prepare('SELECT published_at FROM datasets WHERE id = ?').get(id)).toEqual({ published_at: null })
    expect(audits(sqlite, 'dataset.publish')).toEqual([])
  })

  it('holds a publish back when the notice it was judged on changes before it lands', async () => {
    const { sqlite, env } = setup()
    addNotice(sqlite, 'D', { isDefault: true })
    setUndecided(sqlite, 'default')
    const id = await make(env, ADMIN)
    // Judged showing the default; the option is turned off before the
    // publish lands, so it would go public showing nothing.
    const turnedOff = raceBefore(env, sqlite, 'UPDATE datasets SET published_at', "UPDATE node_settings SET data_notice_undecided = 'none'")
    const res = await onPublishDataset(ctx({ env: turnedOff, method: 'POST', url: url(id, '/publish'), id }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ errors: [expect.objectContaining({ field: 'data_notice', code: 'concurrent_update' })] })
    expect(sqlite.prepare('SELECT published_at FROM datasets WHERE id = ?').get(id)).toEqual({ published_at: null })
    expect(audits(sqlite, 'dataset.publish')).toEqual([])
    // Asked again, the rule refuses it.
    expect(await publishDataset(env as never, id, { actor: null })).toMatchObject({
      ok: false,
      status: 400,
      errors: [expect.objectContaining({ field: 'data_notice', code: 'required' })],
    })

    // Judged on an empty library, which gains its first notice first.
    const fresh = setup()
    const draft = await make(fresh.env, ADMIN)
    const firstNotice = raceBefore(
      fresh.env,
      fresh.sqlite,
      'UPDATE datasets SET published_at',
      `INSERT INTO data_notices (id, label, text, lang, icon, is_default, created_by, created_at, updated_by, updated_at)
       VALUES ('N1', 'Notice N1', 'Research only.', 'en', 'research', 0, '${ADMIN.id}', '${OLD}', '${ADMIN.id}', '${OLD}')`,
    )
    expect(await publishDataset(firstNotice as never, draft, { actor: null })).toMatchObject({
      ok: false,
      status: 409,
      errors: [expect.objectContaining({ field: 'data_notice', code: 'concurrent_update' })],
    })
  })

  it('answers 404, keeping the write and its audit row, when the row is deleted after a publish or retract commits', async () => {
    const { sqlite, env } = setup()
    for (const [tail, handler, action] of [
      ['/publish', onPublishDataset, 'dataset.publish'],
      ['/retract', onRetractDataset, 'dataset.retract'],
    ] as const) {
      const id = await make(env, ADMIN)
      // The row goes between the batch and the read back.
      const db = env.CATALOG_DB
      let committed = false
      const racing = {
        ...db,
        batch(statements: Parameters<typeof db.batch>[0]) {
          committed = true
          return db.batch(statements)
        },
        prepare(sql: string) {
          if (committed && sql.startsWith('SELECT * FROM datasets WHERE id = ?')) {
            committed = false
            sqlite.prepare('DELETE FROM datasets WHERE id = ?').run(id)
          }
          return db.prepare(sql)
        },
      }
      const res = await handler(ctx({ env: { ...env, CATALOG_DB: racing as typeof db }, method: 'POST', url: url(id, tail), id }))
      expect(res.status).toBe(404)
      expect(await res.json()).toMatchObject({ error: 'not_found' })
      expect(audits(sqlite, action).map(a => a.subject_id)).toEqual([id])
    }
  })

  it('answers 404, and audits nothing, when the row is deleted before a publish or retract lands', async () => {
    const { sqlite, env } = setup()
    for (const [tail, handler, action] of [
      ['/publish', onPublishDataset, 'dataset.publish'],
      ['/retract', onRetractDataset, 'dataset.retract'],
    ] as const) {
      const id = await make(env, ADMIN)
      const gone = raceBefore(env, sqlite, 'INSERT INTO audit_events', `DELETE FROM datasets WHERE id = '${id}'`)
      const res = await handler(ctx({ env: gone, method: 'POST', url: url(id, tail), id }))
      expect(res.status).toBe(404)
      expect(audits(sqlite, action)).toEqual([])
    }
  })

  it('deletes and audits without 0062, with no notice to record', async () => {
    const { sqlite, env } = setup({ before0062: true })
    const id = await make(env, ADMIN)
    expect((await put(env, id, { title: 'Smoke' })).status).toBe(200)
    expect(audits(sqlite, 'dataset.update')[0].metadata).toEqual({ fields: ['title'] })
    expect((await del(env, id)).status).toBe(200)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM datasets').get()).toEqual({ n: 0 })
    expect(audits(sqlite, 'dataset.delete')[0].metadata).toEqual({
      slug: 'smoke',
      legacy_id: null,
      title: 'Smoke',
      data_ref: 'url:https://example.com/smoke.png',
      content_digest: null,
      source_digest: null,
    })
  })
})

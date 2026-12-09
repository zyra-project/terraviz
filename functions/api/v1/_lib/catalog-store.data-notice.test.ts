// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Data notices on the read path (`docs/DATA_DISCLAIMER_PLAN.md`
 * §Resolution and §Failure modes): every public reader resolves a
 * row's notice in the same statement as the row, against real
 * migrations. What could go wrong here is quiet: the notice's own `id`
 * or `updated_at` replacing the dataset's (the join shares those
 * names), a default leaking onto a row someone marked "No notice", or
 * a fork that deployed before migrating losing its catalog.
 */

import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listMigrations, MIGRATIONS_DIR } from '../../../../scripts/lib/catalog-migrations'
import {
  DATA_NOTICE_CHOICE_SQL,
  dataNoticeChoice,
  getDatasetWithNotice,
  getNodeIdentity,
  getPublicDataset,
  isMissingDataNoticeSchema,
  listPublicDatasets,
  withDataNotices,
  type DatasetRow,
} from './catalog-store'
import { serializeDataset } from './dataset-serializer'
import { d1FederationFeedStore } from './federation-feed-d1'
import { asD1, seedFixtures } from './test-helpers'

const D0 = `DS000${'A'.repeat(21)}`
const D1 = `DS001${'A'.repeat(21)}`
const D2 = `DS002${'A'.repeat(21)}`
const ADMIN = 'PUB-ADMIN'
const RESEARCH = 'NOTICE-RESEARCH'
const PROVISIONAL = 'NOTICE-PROVISIONAL'
const RESEARCH_TEXT = 'PLEASE NOTE: This dataset is for RESEARCH PURPOSES ONLY.'
const PROVISIONAL_TEXT = 'Provisional data, subject to revision.'
const noDecorations = { tags: [], categories: [], keywords: [], developers: [], related: [] }

/** Three published fixture rows (D0..D2), an admin, and two notices
 *  whose own ids and timestamps differ from every dataset's. */
function seedNotices(): Database.Database {
  const db = seedFixtures({ count: 3 })
  db.prepare(
    `INSERT INTO publishers (id, email, display_name, role, is_admin, status, created_at)
     VALUES (?, 'a@example.com', 'Admin', 'admin', 1, 'active', '2026-01-01T00:00:00.000Z')`,
  ).run(ADMIN)
  const insert = db.prepare(
    `INSERT INTO data_notices (id, label, text, lang, icon, is_default, created_by, created_at, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '2030-01-01T00:00:00.000Z', ?, '2030-06-01T00:00:00.000Z')`,
  )
  insert.run(RESEARCH, 'RESEARCH PURPOSES ONLY', RESEARCH_TEXT, 'en', 'research', 1, ADMIN, ADMIN)
  insert.run(PROVISIONAL, 'Provisional', PROVISIONAL_TEXT, 'en', 'info', 0, ADMIN, ADMIN)
  db.prepare(
    `INSERT INTO node_settings (id, features_json, updated_by, updated_at) VALUES (1, '{}', ?, '2026-01-01T00:00:00.000Z')`,
  ).run(ADMIN)
  return db
}

function assign(db: Database.Database, id: string, noticeId: string | null, decided = true): void {
  db.prepare(
    `UPDATE datasets SET data_notice_id = ?, data_notice_decided_at = ?, data_notice_decided_by = ? WHERE id = ?`,
  ).run(noticeId, decided ? '2026-02-01T00:00:00.000Z' : null, decided ? ADMIN : null, id)
}

function setUndecided(db: Database.Database, value: 'none' | 'default' | null): void {
  db.prepare('UPDATE node_settings SET data_notice_undecided = ? WHERE id = 1').run(value)
}

async function wireFor(db: Database.Database, id: string) {
  const d1 = asD1(db)
  const [identity, row] = await Promise.all([getNodeIdentity(d1), getPublicDataset(d1, id)])
  return serializeDataset(row!, noDecorations, identity!)
}

describe('resolving a dataset’s notice', () => {
  it('serves the assigned notice, as the library holds it now', async () => {
    const db = seedNotices()
    assign(db, D0, PROVISIONAL)
    expect((await wireFor(db, D0)).dataNotice).toEqual({
      text: PROVISIONAL_TEXT,
      label: 'Provisional',
      lang: 'en',
      icon: 'info',
    })
    db.prepare(`UPDATE data_notices SET text = 'Reworded.' WHERE id = ?`).run(PROVISIONAL)
    expect((await wireFor(db, D0)).dataNotice?.text).toBe('Reworded.')
  })

  it('serves nothing on an undecided row while the node shows nothing', async () => {
    const db = seedNotices()
    for (const option of [null, 'none'] as const) {
      setUndecided(db, option)
      expect((await wireFor(db, D1)).dataNotice, String(option)).toBeUndefined()
    }
  })

  it('serves the default on an undecided row when the node shows it', async () => {
    const db = seedNotices()
    setUndecided(db, 'default')
    expect((await wireFor(db, D1)).dataNotice).toMatchObject({ label: 'RESEARCH PURPOSES ONLY', icon: 'research' })
  })

  it('never serves the default on a row marked No notice', async () => {
    const db = seedNotices()
    setUndecided(db, 'default')
    assign(db, D1, null)
    expect((await wireFor(db, D1)).dataNotice).toBeUndefined()
  })

  it('serves the assigned notice over the default', async () => {
    const db = seedNotices()
    setUndecided(db, 'default')
    assign(db, D2, PROVISIONAL)
    expect((await wireFor(db, D2)).dataNotice?.label).toBe('Provisional')
  })

  it('serves nothing on an undecided row when the library has no default', async () => {
    const db = seedNotices()
    setUndecided(db, 'default')
    db.prepare('UPDATE data_notices SET is_default = 0').run()
    expect((await wireFor(db, D1)).dataNotice).toBeUndefined()
  })

  it('serves nothing from an empty library', async () => {
    const db = seedFixtures({ count: 1 })
    const wire = await wireFor(db, D0)
    expect(wire.dataNotice).toBeUndefined()
    expect(Object.keys(wire)).not.toContain('dataNotice')
  })

  it('keeps the dataset’s id, created_at and updated_at, not the notice’s', async () => {
    const db = seedNotices()
    assign(db, D1, RESEARCH)
    const d1 = asD1(db)
    const rows = await listPublicDatasets(d1)
    const row = rows.find(r => r.id === D1)!
    expect(row).toMatchObject({ id: D1, created_at: '2026-01-02T00:00:00.000Z', updated_at: '2026-01-02T00:00:00.000Z' })
    expect(row.notice_label).toBe('RESEARCH PURPOSES ONLY')
    expect(rows.map(r => r.id)).toEqual([D2, D1, D0])
    const one = await getPublicDataset(d1, D1)
    expect(one).toMatchObject({ id: D1, updated_at: '2026-01-02T00:00:00.000Z' })
  })

  it('keeps the since filter on the dataset’s updated_at', async () => {
    const db = seedNotices()
    assign(db, D0, RESEARCH)
    const rows = await listPublicDatasets(asD1(db), { since: '2026-01-01T12:00:00.000Z' })
    expect(rows.map(r => r.id).sort()).toEqual([D1, D2])
  })

  it('resolves a draft for the preview route the way the catalog will', async () => {
    const db = seedNotices()
    db.prepare('UPDATE datasets SET published_at = NULL WHERE id = ?').run(D0)
    setUndecided(db, 'default')
    const d1 = asD1(db)
    expect(await getPublicDataset(d1, D0)).toBeNull()
    const draft = await getDatasetWithNotice(d1, D0)
    expect(draft).toMatchObject({ id: D0, notice_label: 'RESEARCH PURPOSES ONLY' })
  })

  it('resolves the notice on the federation feed, with the cursor on the dataset’s own columns', async () => {
    const db = seedNotices()
    assign(db, D1, PROVISIONAL)
    const store = d1FederationFeedStore(asD1(db))
    const page = await store.listFederatedRows({
      nodeId: 'NODE000',
      after: { updatedAt: '2026-01-01T00:00:00.000Z', id: D0 },
      until: '2026-12-31T00:00:00.000Z',
      limit: 10,
    })
    expect(page.map(p => [p.row.id, p.row.updated_at, p.visible])).toEqual([
      [D1, '2026-01-02T00:00:00.000Z', true],
      [D2, '2026-01-03T00:00:00.000Z', true],
    ])
    expect(page[0].row.notice_text).toBe(PROVISIONAL_TEXT)
    expect(page[1].row.notice_text).toBeNull()
  })
})

describe('a database that has not run 0062', () => {
  function dbBefore0062(): Database.Database {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    for (const name of listMigrations().filter(n => n < '0062')) {
      db.exec(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'))
    }
    db.prepare(
      `INSERT INTO node_identity (node_id, display_name, base_url, public_key, created_at)
       VALUES ('NODE000', 'Test', 'https://test.local', 'k', '2026-01-01T00:00:00.000Z')`,
    ).run()
    db.prepare(
      `INSERT INTO datasets (id, slug, origin_node, title, format, data_ref, visibility, is_hidden,
         schema_version, created_at, updated_at, published_at)
       VALUES (?, 'd', 'NODE000', 'D', 'image/png', 'url:https://e.example/i.png', 'public', 0, 1,
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run(D0)
    return db
  }

  it('keeps the catalog, the dataset, the preview read and the feed, with no notice', async () => {
    const d1 = asD1(dbBefore0062())
    const rows = await listPublicDatasets(d1)
    expect(rows.map(r => r.id)).toEqual([D0])
    expect(rows[0].notice_text).toBeUndefined()
    expect((await getPublicDataset(d1, D0))?.id).toBe(D0)
    expect((await getDatasetWithNotice(d1, D0))?.id).toBe(D0)
    const identity = await getNodeIdentity(d1)
    expect(serializeDataset(rows[0], noDecorations, identity!).dataNotice).toBeUndefined()
    const feed = await d1FederationFeedStore(d1).listFederatedRows({
      nodeId: 'NODE000',
      after: null,
      until: '2026-12-31T00:00:00.000Z',
      limit: 10,
    })
    expect(feed.map(p => p.row.id)).toEqual([D0])
  })
})

describe('isMissingDataNoticeSchema', () => {
  it('matches the errors a database without 0062 gives', () => {
    for (const message of [
      'D1_ERROR: no such table: data_notices: SQLITE_ERROR',
      'no such column: datasets.data_notice_id',
      'D1_ERROR: no such column: data_notice_undecided: SQLITE_ERROR',
    ]) {
      expect(isMissingDataNoticeSchema(new Error(message)), message).toBe(true)
    }
  })

  it('matches nothing else, so a one-off failure is not read as no notices', () => {
    for (const err of [
      new Error('no such table: datasets'),
      new Error('no such column: bbox_n'),
      new Error('D1_ERROR: database is locked'),
      'no such table: data_notices',
      null,
    ]) {
      expect(isMissingDataNoticeSchema(err), String(err)).toBe(false)
    }
  })

  it('lets any other error through rather than retrying without notices', async () => {
    const calls: boolean[] = []
    await expect(
      withDataNotices(async withNotices => {
        calls.push(withNotices)
        throw new Error('D1_ERROR: database is locked')
      }),
    ).rejects.toThrow('database is locked')
    expect(calls).toEqual([true])
  })

  it('retries once without notices on a missing table', async () => {
    const calls: boolean[] = []
    const out = await withDataNotices(async withNotices => {
      calls.push(withNotices)
      if (withNotices) throw new Error('no such table: data_notices')
      return [] as DatasetRow[]
    })
    expect(out).toEqual([])
    expect(calls).toEqual([true, false])
  })
})

describe('the data-notice choice in SQL and in TypeScript', () => {
  it('names the same choice for every row state', () => {
    const db = seedNotices()
    const set = db.prepare('UPDATE datasets SET data_notice_id = ?, data_notice_decided_at = ? WHERE id = ?')
    const states: Array<[string | null, string | null]> = [
      [RESEARCH, '2026-02-01T00:00:00.000Z'], // assigned
      [null, '2026-02-01T00:00:00.000Z'], // "No notice"
      [null, null], // undecided
      [RESEARCH, null], // assigned with no decision time (an imported row)
      [null, ''], // a decision time that is set but empty
    ]
    for (const [notice, decidedAt] of states) {
      set.run(notice, decidedAt, D0)
      const row = db
        .prepare(`SELECT data_notice_id, data_notice_decided_at, ${DATA_NOTICE_CHOICE_SQL} AS choice FROM datasets WHERE id = ?`)
        .get(D0) as Pick<DatasetRow, 'data_notice_id' | 'data_notice_decided_at'> & { choice: string }
      expect({ notice, decidedAt, choice: dataNoticeChoice(row) }).toEqual({ notice, decidedAt, choice: row.choice })
    }
  })
})

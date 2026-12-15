// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Unit tests for the `audit-store` helpers. The route-layer call sites
 * also have integration tests in
 * `functions/api/v1/publish/datasets.test.ts` and
 * `data-notice-choice.test.ts` that assert on the resulting rows; these
 * cover the helpers in isolation: `writeAuditEvent`'s no-throw
 * guarantee on a failing insert, and the dataset audit row built in SQL
 * for its write's own batch, with the data notice every dataset row
 * records (question 19 of `docs/DATA_DISCLAIMER_PLAN.md`).
 */

import { describe, expect, it, vi } from 'vitest'
import {
  AUDIT_TEXT_MAX,
  auditRowText,
  auditRowWritten,
  boundAuditText,
  changedValue,
  datasetAuditNoticeStatement,
  datasetAuditStatement,
  writeAuditEvent,
} from './audit-store'
import { isMissingDataNoticeSchema } from './catalog-store'
import { asD1, seedFixtures } from './test-helpers'

function makeDb() {
  return asD1(seedFixtures({ count: 0 }))
}

describe('writeAuditEvent', () => {
  it('inserts a row with the supplied fields and a generated ULID', async () => {
    const db = makeDb()
    const id = await writeAuditEvent(db, {
      actor_kind: 'publisher',
      actor_id: 'PUB123',
      action: 'dataset.create',
      subject_kind: 'dataset',
      subject_id: 'DS01',
      metadata_json: JSON.stringify({ slug: 'hello' }),
    })
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)

    const row = await db
      .prepare(
        `SELECT actor_kind, actor_id, action, subject_kind, subject_id, metadata_json
           FROM audit_events WHERE id = ?`,
      )
      .bind(id!)
      .first<{
        actor_kind: string
        actor_id: string
        action: string
        subject_kind: string
        subject_id: string
        metadata_json: string
      }>()
    expect(row).not.toBeNull()
    expect(row!.actor_kind).toBe('publisher')
    expect(row!.actor_id).toBe('PUB123')
    expect(row!.action).toBe('dataset.create')
    expect(row!.subject_id).toBe('DS01')
    expect(JSON.parse(row!.metadata_json)).toEqual({ slug: 'hello' })
  })

  it('returns null and does not throw when the insert fails', async () => {
    // Use a fake D1 that rejects every prepare/run pair, so we can
    // verify the helper swallows the error rather than re-raising
    // (the user-facing mutation has already succeeded).
    const failingDb = {
      prepare: () => ({
        bind: () => ({
          run: async () => {
            throw new Error('simulated D1 failure')
          },
        }),
      }),
    } as unknown as D1Database

    const consoleSpy = console.error
    let captured: unknown = null
    console.error = (...args: unknown[]) => {
      captured = args
    }
    try {
      const id = await writeAuditEvent(failingDb, {
        actor_kind: 'publisher',
        actor_id: 'PUB123',
        action: 'dataset.create',
        subject_kind: 'dataset',
        subject_id: 'DS01',
      })
      expect(id).toBeNull()
      expect(captured).not.toBeNull()
    } finally {
      console.error = consoleSpy
    }
  })
})

describe('datasetAuditStatement', () => {
  const NOW = '2026-12-10T00:00:00.000Z'
  const OLD = '2026-01-01T00:00:00.000Z'

  /** A database with one dataset holding the given choice, and one
   *  library entry, `N1`. */
  function withDataset(notice: { id: string | null; decided: boolean } = { id: null, decided: false }) {
    const sqlite = seedFixtures({ count: 1 })
    sqlite
      .prepare(
        `INSERT INTO publishers (id, email, display_name, role, is_admin, status, created_at)
         VALUES ('P', 'p@e', 'P', 'admin', 1, 'active', ?)`,
      )
      .run(OLD)
    sqlite
      .prepare(
        `INSERT INTO data_notices (id, label, text, lang, icon, is_default, created_by, created_at, updated_by, updated_at)
         VALUES ('N1', 'Research', 'PLEASE NOTE: research only.', 'en', 'research', 0, 'P', ?, 'P', ?)`,
      )
      .run(OLD, OLD)
    sqlite
      .prepare('UPDATE datasets SET data_notice_id = ?, data_notice_decided_at = ?')
      .run(notice.id, notice.decided ? OLD : null)
    const row = sqlite.prepare('SELECT id, slug FROM datasets').get() as { id: string; slug: string }
    return { sqlite, db: asD1(sqlite), ...row }
  }

  function rowsOf(sqlite: ReturnType<typeof seedFixtures>) {
    return (
      sqlite
        .prepare('SELECT actor_kind, actor_id, action, subject_kind, subject_id, metadata_json, created_at FROM audit_events')
        .all() as Array<{ metadata_json: string | null } & Record<string, unknown>>
    ).map(row => ({ ...row, metadata: row.metadata_json == null ? null : JSON.parse(row.metadata_json) }))
  }

  it('writes the row from the dataset it names, at the write time', async () => {
    const { sqlite, db, id, slug } = withDataset({ id: 'N1', decided: true })
    const audit = datasetAuditStatement(db, {
      actorId: 'P',
      action: 'dataset.publish',
      datasetId: id,
      now: NOW,
      metadata: { reason: 'test' },
      fromRow: [{ key: 'slug', sql: auditRowText('datasets.slug') }],
      notice: true,
    })
    expect(audit.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    await db.batch([audit.statement])
    expect(rowsOf(sqlite)).toEqual([
      expect.objectContaining({
        actor_kind: 'publisher',
        actor_id: 'P',
        action: 'dataset.publish',
        subject_kind: 'dataset',
        subject_id: id,
        created_at: NOW,
        metadata: { reason: 'test', slug, notice: { choice: 'N1', shown: 'N1' } },
      }),
    ])
  })

  it('writes nothing where the row is missing or its guard does not hold', async () => {
    const { sqlite, db, id } = withDataset()
    const write = (datasetId: string, guard?: { sql: string; binds: unknown[] }) =>
      db.batch([datasetAuditStatement(db, { actorId: 'P', action: 'dataset.retract', datasetId, now: NOW, notice: true, guard }).statement])
    await write('MISSING')
    await write(id, { sql: 'published_at IS NULL', binds: [] })
    await write(id, { sql: 'slug = ?', binds: ['elsewhere'] })
    expect(rowsOf(sqlite)).toEqual([])
    await write(id, { sql: 'slug IS NOT ?', binds: ['elsewhere'] })
    expect(rowsOf(sqlite)).toHaveLength(1)
  })

  it('records NULL metadata when there is nothing to record', async () => {
    const { sqlite, db, id } = withDataset()
    await db.batch([datasetAuditStatement(db, { actorId: 'P', action: 'dataset.retract', datasetId: id, now: NOW, notice: false }).statement])
    expect(rowsOf(sqlite)[0].metadata_json).toBeNull()
  })

  it('records each kind of choice, as the read path resolves it', async () => {
    const cases = [
      { notice: { id: 'N1', decided: true }, recorded: { choice: 'N1', shown: 'N1' } },
      { notice: { id: null, decided: true }, recorded: { choice: 'none', shown: null } },
      { notice: { id: null, decided: false }, recorded: { choice: 'undecided', shown: null } },
    ]
    for (const { notice, recorded } of cases) {
      const { sqlite, db, id } = withDataset(notice)
      await db.batch([datasetAuditStatement(db, { actorId: 'P', action: 'dataset.retract', datasetId: id, now: NOW, notice: true }).statement])
      expect(rowsOf(sqlite)[0].metadata).toEqual({ notice: recorded })
    }
  })

  it('fails on a node without 0062 in the way withDataNotices retries', async () => {
    const { sqlite, db, id } = withDataset()
    sqlite.exec('DROP INDEX idx_datasets_data_notice; ALTER TABLE datasets DROP COLUMN data_notice_id;')
    const run = () =>
      db.batch([datasetAuditStatement(db, { actorId: 'P', action: 'dataset.retract', datasetId: id, now: NOW, notice: true }).statement])
    const err = await run().then(() => null, (e: unknown) => e)
    expect(isMissingDataNoticeSchema(err)).toBe(true)
  })

  it('sets a value only where its condition holds, keeping its nulls', async () => {
    const { sqlite, db, id, slug } = withDataset()
    await db.batch([
      datasetAuditStatement(db, {
        actorId: 'P',
        action: 'dataset.update',
        datasetId: id,
        now: NOW,
        metadata: { fields: ['slug', 'legacy_id', 'title'] },
        fromRow: [changedValue('slug', slug), changedValue('legacy_id', 'L1'), changedValue('title', 'Renamed')],
        notice: false,
      }).statement,
    ])
    const { metadata } = rowsOf(sqlite)[0]
    expect(metadata.changed).toEqual({
      legacy_id: { from: null, to: 'L1' },
      title: { from: expect.any(String), to: 'Renamed' },
    })
    // No trace of the skipped value.
    expect(JSON.stringify(metadata)).not.toContain('"-"')
    // Nothing moved: no `changed` at all.
    await db.batch([
      datasetAuditStatement(db, {
        actorId: 'P', action: 'dataset.update', datasetId: id, now: NOW,
        metadata: { fields: ['slug'] }, fromRow: [changedValue('slug', slug)], notice: false,
      }).statement,
    ])
    expect(rowsOf(sqlite)[1].metadata).toEqual({ fields: ['slug'] })
  })

  it('bounds what it records, from the caller and from the row', async () => {
    const { sqlite, db, id } = withDataset()
    sqlite.prepare('UPDATE datasets SET title = ?').run('T'.repeat(500_000))
    await db.batch([
      datasetAuditStatement(db, {
        actorId: 'P', action: 'dataset.update', datasetId: id, now: NOW,
        metadata: { note: 'N'.repeat(500_000) },
        fromRow: [changedValue('title', 'U'.repeat(500_000))],
        notice: false,
      }).statement,
    ])
    const { metadata_json, metadata } = rowsOf(sqlite)[0]
    expect(metadata_json!.length).toBeLessThan(4 * AUDIT_TEXT_MAX)
    expect(metadata.note).toMatch(/… \[498976 more characters\]$/)
    expect(metadata.changed.title.from).toMatch(/… \[498976 more characters\]$/)
    expect(metadata.changed.title.to).toMatch(/… \[498976 more characters\]$/)
  })

  it('refuses a key that is not a fixed name', () => {
    const { db, id } = withDataset()
    expect(() =>
      datasetAuditStatement(db, {
        actorId: 'P', action: 'dataset.update', datasetId: id, now: NOW,
        fromRow: [{ key: "x', 1) --", sql: '1' }], notice: false,
      }),
    ).toThrow(/Not an audit metadata key/)
  })

  it('refuses a column that is not a fixed name, and more values than D1 lets one function take', () => {
    const { db, id } = withDataset()
    expect(() => auditRowText("slug) || (SELECT 1")).toThrow(/Not an audit column/)
    expect(() => changedValue('slug = 1 OR 1', 'x')).toThrow(/Not an audit column/)
    expect(auditRowText('datasets.slug')).toContain('datasets.slug')
    const values = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `k_${'x'.repeat(i + 1)}`, sql: '1' }))
    const build = (n: number) => datasetAuditStatement(db, {
      actorId: 'P', action: 'dataset.update', datasetId: id, now: NOW, fromRow: values(n), notice: false,
    })
    expect(() => build(15)).not.toThrow()
    expect(() => build(16)).toThrow(/at most 15/)
  })

  it('records the notice a write left, and adds nothing where no row was written', async () => {
    const { sqlite, db, id } = withDataset()
    const audit = datasetAuditStatement(db, {
      actorId: 'P', action: 'dataset.update', datasetId: id, now: NOW, metadata: { fields: [] }, notice: false,
    })
    await db.batch([
      audit.statement,
      db.prepare("UPDATE datasets SET data_notice_id = 'N1', data_notice_decided_at = ? WHERE id = ?").bind(NOW, id),
      datasetAuditNoticeStatement(db, audit.id, id),
    ])
    expect(rowsOf(sqlite)[0].metadata).toEqual({ fields: [], notice: { choice: 'N1', shown: 'N1' } })
    // A guard that held the write back wrote no audit row, and the patch
    // does not make one.
    const held = datasetAuditStatement(db, {
      actorId: 'P', action: 'dataset.update', datasetId: id, now: NOW, notice: false,
      guard: { sql: 'slug = ?', binds: ['elsewhere'] },
    })
    await db.batch([held.statement, datasetAuditNoticeStatement(db, held.id, id)])
    expect(rowsOf(sqlite)).toHaveLength(1)
  })

  it('gates the rest of a batch on its audit row', async () => {
    const { sqlite, db, id } = withDataset()
    const run = async (guard: { sql: string; binds: unknown[] }) => {
      const audit = datasetAuditStatement(db, { actorId: 'P', action: 'dataset.update', datasetId: id, now: NOW, notice: false, guard })
      const written = auditRowWritten(audit.id)
      await db.batch([
        audit.statement,
        db.prepare(`INSERT INTO dataset_tags (dataset_id, tag) SELECT ?, ? WHERE ${written.sql}`).bind(id, guard.binds[0], ...written.binds),
      ])
    }
    await run({ sql: 'slug = ?', binds: ['elsewhere'] })
    await run({ sql: 'slug IS NOT ?', binds: ['landed'] })
    expect(sqlite.prepare("SELECT tag FROM dataset_tags WHERE tag IN ('elsewhere', 'landed')").all()).toEqual([{ tag: 'landed' }])
  })
})

describe('boundAuditText', () => {
  it('keeps a string up to the bound whole and cuts a longer one, marked', () => {
    const whole = 'a'.repeat(AUDIT_TEXT_MAX)
    expect(boundAuditText(whole)).toBe(whole)
    expect(boundAuditText(whole + 'bc')).toBe(`${whole}… [2 more characters]`)
  })

  it('walks objects and arrays and leaves other values alone', () => {
    const long = 'x'.repeat(AUDIT_TEXT_MAX + 5)
    expect(boundAuditText({ changed: { title: { from: long, to: 'Smoke' } }, fields: [long], n: 3, ok: true, none: null })).toEqual({
      changed: { title: { from: `${'x'.repeat(AUDIT_TEXT_MAX)}… [5 more characters]`, to: 'Smoke' } },
      fields: [`${'x'.repeat(AUDIT_TEXT_MAX)}… [5 more characters]`],
      n: 3,
      ok: true,
      none: null,
    })
  })

  it('does not split a surrogate pair at the cut', () => {
    const value = 'a'.repeat(AUDIT_TEXT_MAX - 1) + '😀' + 'b'
    const cut = boundAuditText(value)
    expect(cut).toBe(`${'a'.repeat(AUDIT_TEXT_MAX - 1)}… [3 more characters]`)
  })
})

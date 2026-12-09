// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Unit tests for the `audit-store` helper. The four route-layer
 * call sites also have integration tests in
 * `functions/api/v1/publish/datasets.test.ts` that assert on the
 * resulting row shape; these tests cover the helper in isolation —
 * specifically the no-throw guarantee on a failing insert, and the
 * data notice every dataset row records (question 19 of
 * `docs/DATA_DISCLAIMER_PLAN.md`), which a failed read costs the field
 * of and never the row.
 */

import { describe, expect, it, vi } from 'vitest'
import { AUDIT_TEXT_MAX, boundAuditText, writeAuditEvent, writeDatasetAudit } from './audit-store'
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

describe('writeDatasetAudit', () => {
  it('stamps actor_kind=publisher and subject_kind=dataset', async () => {
    const db = makeDb()
    const id = await writeDatasetAudit(
      db,
      { id: 'PUB456', role: 'admin' },
      'dataset.publish',
      'DS02',
      { slug: 'auto' },
    )
    const row = await db
      .prepare(
        `SELECT actor_kind, subject_kind, metadata_json FROM audit_events WHERE id = ?`,
      )
      .bind(id!)
      .first<{ actor_kind: string; subject_kind: string; metadata_json: string }>()
    expect(row!.actor_kind).toBe('publisher')
    expect(row!.subject_kind).toBe('dataset')
    expect(JSON.parse(row!.metadata_json)).toEqual({ slug: 'auto' })
  })

  it('writes a NULL metadata_json when no metadata is supplied', async () => {
    const db = makeDb()
    const id = await writeDatasetAudit(
      db,
      { id: 'PUB456', role: 'admin' },
      'dataset.retract',
      'DS03',
    )
    const row = await db
      .prepare(`SELECT metadata_json FROM audit_events WHERE id = ?`)
      .bind(id!)
      .first<{ metadata_json: string | null }>()
    expect(row!.metadata_json).toBeNull()
  })
})

describe('writeDatasetAudit: the notice', () => {
  const PUB = { id: 'PUB456', role: 'admin' }
  const OLD = '2026-01-01T00:00:00.000Z'

  /** A database with one dataset holding the given choice, and one
   *  library entry, `N1`. */
  function withDataset(notice: { id: string | null; decided: boolean }) {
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
    const { id } = sqlite.prepare('SELECT id FROM datasets').get() as { id: string }
    return { db: asD1(sqlite), id }
  }

  async function metadataOf(db: D1Database, id: string | null) {
    const row = await db
      .prepare('SELECT metadata_json FROM audit_events WHERE id = ?')
      .bind(id)
      .first<{ metadata_json: string | null }>()
    return row?.metadata_json == null ? null : JSON.parse(row.metadata_json)
  }

  it('records the notice the dataset shows, read as the row is written', async () => {
    const { db, id } = withDataset({ id: 'N1', decided: true })
    expect(await metadataOf(db, await writeDatasetAudit(db, PUB, 'dataset.retract', id))).toEqual({
      notice: { choice: 'N1', shown: 'N1' },
    })
    const none = withDataset({ id: null, decided: true })
    expect(
      await metadataOf(none.db, await writeDatasetAudit(none.db, PUB, 'dataset.update', none.id, { fields: [] })),
    ).toEqual({
      fields: [],
      notice: { choice: 'none', shown: null },
    })
  })

  function failingRead(db: D1Database, message: string): D1Database {
    return {
      ...db,
      prepare(sql: string) {
        if (sql.startsWith('SELECT')) throw new Error(message)
        return db.prepare(sql)
      },
    } as D1Database
  }

  it('logs a failed read and still writes the row, without the notice', async () => {
    const { db, id } = withDataset({ id: 'N1', decided: true })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const auditId = await writeDatasetAudit(failingRead(db, 'D1_ERROR: disk I/O error'), PUB, 'dataset.retract', id, {
        slug: 'smoke',
      })
      expect(await metadataOf(db, auditId)).toEqual({ slug: 'smoke' })
      expect(error).toHaveBeenCalledWith(
        '[audit] failed to read the dataset notice for its audit row',
        expect.objectContaining({ subject_id: id }),
      )
    } finally {
      error.mockRestore()
    }
  })

  it('leaves the notice out without a word on a node without 0062', async () => {
    const { db, id } = withDataset({ id: 'N1', decided: true })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const auditId = await writeDatasetAudit(
        failingRead(db, 'D1_ERROR: no such column: datasets.data_notice_id'),
        PUB,
        'dataset.retract',
        id,
      )
      expect(await metadataOf(db, auditId)).toBeNull()
      expect(error).not.toHaveBeenCalled()
    } finally {
      error.mockRestore()
    }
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

  it('bounds what writeDatasetAudit records', async () => {
    const sqlite = seedFixtures({ count: 1 })
    const db = asD1(sqlite)
    const { id } = sqlite.prepare('SELECT id FROM datasets LIMIT 1').get() as { id: string }
    await writeDatasetAudit(db, { id: 'P', role: 'admin' }, 'dataset.update', id, { title: 'T'.repeat(500_000) })
    const row = sqlite.prepare('SELECT metadata_json FROM audit_events').get() as { metadata_json: string }
    expect(row.metadata_json.length).toBeLessThan(2 * AUDIT_TEXT_MAX)
    expect(JSON.parse(row.metadata_json).title).toMatch(/… \[498976 more characters\]$/)
  })
})

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Append-only writes to the `audit_events` table.
 *
 * Each row records a single privileged action: who acted, what they
 * acted on, and a small JSON metadata blob the reviewer might need
 * to understand the action without joining back to the row's own
 * history. The schema lives in
 * [`migrations/catalog/0005_publishers_audit.sql`](../../../migrations/catalog/0005_publishers_audit.sql).
 *
 * ULID ordering on `id` means the per-subject timeline is queryable
 * without an extra index — newest-first traversal is just an `ORDER
 * BY id DESC`.
 *
 * `writeAuditEvent` is best-effort. A failed audit insert must not
 * block the user-facing mutation it accompanies — the mutation has
 * already succeeded by the time we reach here, and we'd rather log
 * the audit failure and move on than tell the caller their write
 * was rejected when in fact it landed.
 *
 * A dataset write is the exception: its audit row is built by
 * {@link datasetAuditStatement} and written in the write's own batch,
 * so the row exists exactly when the write lands and a write that
 * cannot write it does not land (`docs/DATA_DISCLAIMER_PLAN.md` §1b).
 */

import { DATA_NOTICE_CHOICE_SQL, RESOLVED_DATA_NOTICE_ID_SQL } from './catalog-store'
import { newUlid } from './ulid'

/** Distinct kinds of actor recognised by the schema. */
export type AuditActorKind = 'publisher' | 'peer' | 'system'

/** Distinct kinds of subject the publisher API records actions on. */
export type AuditSubjectKind =
  | 'dataset'
  | 'tour'
  | 'peer'
  | 'grant'
  | 'workflow'
  | 'analytics_day'
  | 'publisher'
  | 'event'
  | 'feed'
  | 'node_profile'
  | 'node_settings'
  | 'blog_post'
  | 'youtube_channel'
  | 'video_source'
  | 'data_notice'
  | 'orbit_place'

/**
 * `action` is a free-form, dotted token recording *what happened*.
 * Existing tokens are listed here so cross-file searches surface
 * every call site; new actions should land here too, and ideally
 * also in the actor / subject coverage matrix in
 * [`docs/CATALOG_PUBLISHING_TOOLS.md`](../../../../docs/CATALOG_PUBLISHING_TOOLS.md).
 */
export type AuditAction =
  | 'dataset.create'
  | 'dataset.update'
  | 'dataset.publish'
  | 'dataset.retract'
  | 'dataset.delete'
  | 'hero.set'
  | 'hero.clear'
  | 'workflow.create'
  | 'workflow.update'
  | 'workflow.run'
  | 'analytics.export'
  | 'publisher.approve'
  | 'publisher.reject'
  | 'publisher.suspend'
  | 'publisher.reactivate'
  | 'publisher.role_change'
  | 'event.reviewed'
  | 'event.ingested'
  | 'event.refreshed'
  | 'event.tour_generated'
  | 'event.image_upload'
  | 'youtube_channel.add'
  | 'youtube_channel.remove'
  | 'youtube_channel.disable'
  | 'youtube_channel.enable'
  | 'video_source.add'
  | 'video_source.update'
  | 'video_source.remove'
  | 'video_source.refresh'
  | 'feed.created'
  | 'feed.updated'
  | 'feed.deleted'
  | 'node_profile.update'
  | 'node_profile.logo_update'
  | 'node_settings.update'
  // Written by data-notice-store.ts in the same batch as the change,
  // not through writeAuditEvent: the previous wording is read in SQL.
  // Every `dataset.*` action above is written the same way, through
  // datasetAuditStatement.
  | 'data_notice.create'
  | 'data_notice.update'
  | 'data_notice.delete'
  | 'data_notice.assign'
  | 'orbit_place.create'
  | 'orbit_place.update'
  | 'orbit_place.delete'
  | 'orbit_place.new_key'
  | 'blog.create'
  | 'blog.update'
  | 'blog.publish'
  | 'blog.unpublish'
  | 'blog.generate'
  | 'federation_peer.add'
  | 'federation_peer.remove'
  | 'federation_peer.sync'
  | 'federation_peer.sweep_accept'

export interface AuditEventInput {
  actor_kind: AuditActorKind
  actor_id: string | null
  action: AuditAction
  subject_kind: AuditSubjectKind
  subject_id: string | null
  /** Free-form JSON blob describing the action. Already-serialised
   *  on the wire so a metadata schema change doesn't force a
   *  migration; callers stringify a plain object. Keep small —
   *  this column is read in bulk on the per-subject timeline. */
  metadata_json?: string | null
}

/**
 * Insert a single audit_events row. Returns the new id on success;
 * returns `null` on any failure and logs the error — the caller
 * has no recovery path and the user-facing action has already
 * succeeded.
 */
export async function writeAuditEvent(
  db: D1Database,
  input: AuditEventInput,
): Promise<string | null> {
  const id = newUlid()
  const now = new Date().toISOString()
  try {
    await db
      .prepare(
        `INSERT INTO audit_events
           (id, actor_kind, actor_id, action, subject_kind, subject_id,
            metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        input.actor_kind,
        input.actor_id,
        input.action,
        input.subject_kind,
        input.subject_id,
        input.metadata_json ?? null,
        now,
      )
      .run()
    return id
  } catch (err) {
    // Best-effort: the calling mutation has already committed its
    // row. Log via console.error (surfaced in `wrangler tail`) and
    // return null so the caller can react if they care, but never
    // throw — losing an audit row beats failing a write the user
    // believes succeeded.
    console.error('[audit] failed to write audit_events row', {
      action: input.action,
      subject_id: input.subject_id,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/** A value a dataset audit row reads from the `datasets` row in SQL, as
 *  its statement runs (see {@link datasetAuditStatement}). */
export interface AuditRowValue {
  /** Where it goes in the metadata: a key, or `changed.<column>`. A
   *  fixed name, never input. */
  key: string
  /** The value, as SQL over the row: a column cut by
   *  {@link auditRowText}, or JSON built from one. */
  sql: string
  binds?: unknown[]
  /** When set, the key is written only where this holds over the row. */
  when?: { sql: string; binds: unknown[] }
}

export interface DatasetAuditInput {
  actorId: string
  action: AuditAction
  datasetId: string
  /** The write's own time, which the audit row takes as its own. */
  now: string
  /** What the caller knew before the write, cut by
   *  {@link boundAuditText} and recorded as given. */
  metadata?: Record<string, unknown>
  /** What is read from the row as the statement runs. */
  fromRow?: AuditRowValue[]
  /** Record the row's notice (`notice: { choice, shown }`). Needs 0062,
   *  so a caller runs its batch through `withDataNotices`. */
  notice: boolean
  /** The write's own condition on the row beside its id, as SQL over
   *  `datasets` with its binds: the audit row is written exactly when
   *  it holds. */
  guard?: { sql: string; binds: unknown[] }
}

/** A path no audit row keeps: a value whose `when` does not hold is set
 *  here and removed with it, since `json_set` has no way to skip a pair. */
const SKIPPED = '$."-"'
const AUDIT_KEY = /^[a-z_]+(?:\.[a-z_]+)?$/
/** A column these helpers put into SQL: a fixed name, never input,
 *  checked so that holds by the code rather than by a comment (found in
 *  review). */
const AUDIT_COLUMN = /^(?:datasets\.)?[a-z_]+$/
/** D1 refuses a SQL function called with more than 32 arguments, and
 *  the metadata is one `json_set` of the base and a path and a value a
 *  pair. The test database allows far more, so this is checked here
 *  rather than found in production. */
const MAX_AUDIT_PAIRS = 15

function auditColumn(column: string): string {
  if (!AUDIT_COLUMN.test(column)) throw new Error(`Not an audit column: ${column}`)
  return column
}
const NOTICE_SQL = `json_object('choice', ${DATA_NOTICE_CHOICE_SQL}, 'shown', ${RESOLVED_DATA_NOTICE_ID_SQL})`

/**
 * The `INSERT … SELECT` that writes a dataset write's audit row from the
 * row itself, in the write's own batch (`docs/DATA_DISCLAIMER_PLAN.md`
 * §1b). It selects the row by its id and `guard`, so given the write's
 * own condition and placed beside the write, it writes exactly when the
 * write lands: a batch is one transaction, nothing runs between the two
 * statements, and a write whose audit row cannot be written does not
 * land. Placed before the write, it reads the row as the write found it
 * (what a change replaced); after, as the write left it (a new row).
 *
 * The metadata is `metadata`, with each `fromRow` value set at its key,
 * and with `notice`, the row's notice (`notice: { choice, shown }`):
 * the choice (an id, `none` or `undecided`) and the notice the row
 * resolves to, the default an undecided dataset shows included. That
 * is what a visitor reaching the row would be shown, not what anyone
 * saw: a draft, hidden or deleted row has no visitors, and an entry the
 * library cannot read shows nothing (question 19). A write that changes
 * the notice records it with {@link datasetAuditNoticeStatement}, after
 * the write.
 */
export function datasetAuditStatement(
  db: D1Database,
  input: DatasetAuditInput,
): { id: string; statement: D1PreparedStatement } {
  const id = newUlid()
  const pairs: string[] = []
  const pairBinds: unknown[] = []
  for (const value of input.fromRow ?? []) {
    if (!AUDIT_KEY.test(value.key)) throw new Error(`Not an audit metadata key: ${value.key}`)
    const path = `'$.${value.key}'`
    pairs.push(`${value.when ? `CASE WHEN ${value.when.sql} THEN ${path} ELSE '${SKIPPED}' END` : path}, ${value.sql}`)
    pairBinds.push(...(value.when?.binds ?? []), ...(value.binds ?? []))
  }
  if (input.notice) pairs.push(`'$.notice', ${NOTICE_SQL}`)
  if (pairs.length > MAX_AUDIT_PAIRS) throw new Error(`An audit row records at most ${MAX_AUDIT_PAIRS} values from the row`)
  const metadata = input.metadata === undefined ? null : JSON.stringify(boundAuditText(input.metadata))
  const metadataSql = pairs.length ? `json_remove(json_set(?, ${pairs.join(', ')}), '${SKIPPED}')` : '?'
  const statement = db
    .prepare(
      `INSERT INTO audit_events
         (id, actor_kind, actor_id, action, subject_kind, subject_id, metadata_json, created_at)
       SELECT ?, 'publisher', ?, ?, 'dataset', datasets.id, ${metadataSql}, ?
         FROM datasets WHERE datasets.id = ?${input.guard ? ` AND (${input.guard.sql})` : ''}`,
    )
    .bind(
      id,
      input.actorId,
      input.action,
      pairs.length ? (metadata ?? '{}') : metadata,
      ...pairBinds,
      input.now,
      input.datasetId,
      ...(input.guard?.binds ?? []),
    )
  return { id, statement }
}

/** Set the audit row `auditId`'s `notice` to the dataset's as it stands:
 *  placed after a write that can change the notice, in its batch, it
 *  records the notice the write left. An audit row that was not written,
 *  because the write's guard held it back, is left as it is: absent. */
export function datasetAuditNoticeStatement(
  db: D1Database,
  auditId: string,
  datasetId: string,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE audit_events
          SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.notice',
                json((SELECT ${NOTICE_SQL} FROM datasets WHERE datasets.id = ?)))
        WHERE id = ?`,
    )
    .bind(datasetId, auditId)
}

/** True, in SQL, once the audit row `auditId` is written: the condition
 *  for the rest of a write's batch (a dataset's categories, keywords and
 *  tags), so it lands exactly when the write and its audit row do. */
export function auditRowWritten(auditId: string): { sql: string; binds: unknown[] } {
  return { sql: 'EXISTS (SELECT 1 FROM audit_events WHERE id = ?)', binds: [auditId] }
}

/** SQL for `column` as a dataset audit row records it: cut to
 *  {@link AUDIT_TEXT_MAX} characters and marked, as
 *  {@link boundAuditText} cuts a value in TypeScript, though SQLite
 *  counts code points where TypeScript counts UTF-16 units, so an
 *  astral character counts once here and twice there. Both are
 *  bounded, and that is what matters.
 *
 *  SQLite's `length` and `substr` stop at a NUL while `json_set` writes
 *  the whole value, so a value holding one reads as short: at 2 MB its
 *  audit row, and with it the write, would fail. So any value with a
 *  NUL in its bytes is recorded as the text before the NUL, cut to the
 *  cap, and marked with its whole size in bytes, the one length SQLite
 *  can report for it (found in review). A title is refused with a NUL
 *  in it; `data_ref` and `legacy_id` are not checked for one, but are
 *  capped well below the size that matters. A number or NULL is
 *  recorded as it is. `column` is a fixed name, never input. */
export function auditRowText(name: string): string {
  const column = auditColumn(name)
  const bytes = `length(CAST(${column} AS BLOB))`
  return `(CASE WHEN instr(CAST(${column} AS BLOB), x'00') > 0` +
    ` THEN substr(${column}, 1, ${AUDIT_TEXT_MAX}) || '… [' || ${bytes} || ' bytes in all]'` +
    ` WHEN length(${column}) > ${AUDIT_TEXT_MAX}` +
    ` THEN substr(${column}, 1, ${AUDIT_TEXT_MAX}) || '… [' || (length(${column}) - ${AUDIT_TEXT_MAX}) || ' more characters]'` +
    ` ELSE ${column} END)`
}

/** A {@link AuditRowValue} recording that a write moves `column` to
 *  `to`: `changed.<column>: { from, to }`, with `from` read from the row
 *  as the statement runs, before the write in its batch, so another
 *  writer's change is never put down to this one, and nothing where the
 *  row already holds `to`. `column` is a fixed name, never input. */
export function changedValue(name: string, to: unknown): AuditRowValue {
  const column = auditColumn(name)
  return {
    key: `changed.${column}`,
    sql: `json_object('from', ${auditRowText(`datasets.${column}`)}, 'to', ?)`,
    binds: [boundAuditText(to)],
    when: { sql: `datasets.${column} IS NOT ?`, binds: [to] },
  }
}

/** The longest string a dataset audit row keeps whole. A row's own
 *  values are recorded, and a value stored before its validator was
 *  tightened, or one a validator measures after trimming, can be large
 *  enough to make the row too large to write. Written in the write's
 *  batch, that would fail the write itself, and written after it, as
 *  these rows once were, the change landed unaudited (found in review,
 *  through a title padded with spaces). */
export const AUDIT_TEXT_MAX = 1024

/** `value` with every string longer than {@link AUDIT_TEXT_MAX} cut to
 *  that length and marked with how much was dropped, so a cut value
 *  never reads as whole. Objects and arrays are walked; anything else
 *  is kept. A cut that would split a surrogate pair stops before it. */
export function boundAuditText<T>(value: T): T {
  if (typeof value === 'string') {
    if (value.length <= AUDIT_TEXT_MAX) return value
    const end = /[\uD800-\uDBFF]/.test(value[AUDIT_TEXT_MAX - 1]) ? AUDIT_TEXT_MAX - 1 : AUDIT_TEXT_MAX
    return `${value.slice(0, end)}… [${value.length - end} more characters]` as T
  }
  if (Array.isArray(value)) return value.map(boundAuditText) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, boundAuditText(v)])) as T
  }
  return value
}

/**
 * Convenience builder for the user-administration routes. Records an
 * admin acting on another publisher's row (`subject_kind:
 * 'publisher'`). Used by `publisher-mutations.ts` for approve /
 * reject / suspend / reactivate / role_change.
 */
export async function writePublisherAudit(
  db: D1Database,
  actor: { id: string; role: string },
  action: AuditAction,
  subjectPublisherId: string,
  metadata?: Record<string, unknown>,
): Promise<string | null> {
  return writeAuditEvent(db, {
    actor_kind: 'publisher',
    actor_id: actor.id,
    action,
    subject_kind: 'publisher',
    subject_id: subjectPublisherId,
    metadata_json: metadata ? JSON.stringify(metadata) : null,
  })
}

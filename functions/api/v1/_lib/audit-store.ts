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
 * The writer is best-effort. A failed audit insert must not block
 * the user-facing mutation it accompanies — the mutation has
 * already succeeded by the time we reach here, and we'd rather log
 * the audit failure and move on than tell the caller their write
 * was rejected when in fact it landed.
 */

import {
  DATA_NOTICE_STATE_COLUMNS,
  dataNoticeAuditState,
  isMissingDataNoticeSchema,
  type DataNoticeAuditState,
  type DataNoticeStateRow,
} from './catalog-store'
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
  // `dataset.delete` above is written the same way, by deleteDataset.
  | 'data_notice.create'
  | 'data_notice.update'
  | 'data_notice.delete'
  | 'data_notice.assign'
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

/**
 * Convenience builder for the dataset-mutation routes. Computes the
 * actor metadata from the publisher row and stamps `subject_kind:
 * 'dataset'` so the call sites stay terse. The dataset routes call it
 * after their write, best effort; the delete (`deleteDataset`) writes
 * its own row in its batch instead.
 *
 * Every row it writes also records the dataset's data notice
 * (`notice`: the choice, and the notice the row resolves to), read here
 * so no call site can leave it out. The removal gate reads only the row
 * being written, so a dataset can be moved onto a row without a notice
 * (deleted and created again, or its data given to another row); the
 * maintainer accepted that and asked that every such step show each
 * row's notice in the audit (`docs/DATA_DISCLAIMER_PLAN.md`, question
 * 19). It is read as this row is written, just after the step,
 * so a change landing between the two (itself audited) can show in it.
 * Without 0062, or with the row gone, there is no notice to record and
 * the field is left out; a failed read is logged and costs the field,
 * never the row. A delete writes its own row in its batch
 * (`deleteDataset`), since its row is gone by the time this could run.
 */
export async function writeDatasetAudit(
  db: D1Database,
  publisher: { id: string; role: string },
  action: AuditAction,
  datasetId: string,
  metadata?: Record<string, unknown>,
): Promise<string | null> {
  const notice = await readNoticeForAudit(db, datasetId)
  const recorded = boundAuditText(notice ? { ...metadata, notice } : metadata)
  return writeAuditEvent(db, {
    actor_kind: 'publisher',
    actor_id: publisher.id,
    action,
    subject_kind: 'dataset',
    subject_id: datasetId,
    metadata_json: recorded ? JSON.stringify(recorded) : null,
  })
}

/** The longest string a dataset audit row keeps whole. A row's own
 *  values are recorded, and a value stored before its validator was
 *  tightened, or one a validator measures after trimming, can be large
 *  enough to make the row too large to write; since `writeAuditEvent`
 *  swallows that failure, the change it records would land unaudited
 *  (found in review, through a title padded with spaces). */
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

async function readNoticeForAudit(db: D1Database, datasetId: string): Promise<DataNoticeAuditState | undefined> {
  try {
    const row = await db
      .prepare(`SELECT ${DATA_NOTICE_STATE_COLUMNS} FROM datasets WHERE datasets.id = ?`)
      .bind(datasetId)
      .first<DataNoticeStateRow>()
    return row ? dataNoticeAuditState(row) : undefined
  } catch (err) {
    if (!isMissingDataNoticeSchema(err)) {
      console.error('[audit] failed to read the dataset notice for its audit row', {
        subject_id: datasetId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    return undefined
  }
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

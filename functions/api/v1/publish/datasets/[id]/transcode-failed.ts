// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * POST /api/v1/publish/datasets/{id}/transcode-failed
 *
 * Failure counterpart to `/transcode-complete`. Called by the
 * `transcode-hls` GitHub Actions workflow's `if: failure()` step when
 * the transcode job fails — an encode/upload error, or (the common
 * case) the job timeout, which SIGKILLs the runner process before it
 * can post `/transcode-complete`. The runner can't self-report a
 * timeout, so this is a separate workflow step.
 *
 * Effect: releases the transcode lock on the dataset row
 * (`transcoding`, `active_transcode_upload_id` → NULL) WITHOUT touching
 * `data_ref` — the row reverts to its last good bundle (the stamp held
 * the prior published values during the transcode window). Without this
 * the row stays `transcoding=1` forever after a failed run, so the UI
 * shows a perpetual in-progress state and a fresh upload's
 * `transcoding_in_progress` guard refuses to dispatch.
 *
 * Body:
 *   {
 *     "upload_id":     "<26-char ULID>",  // required; the asset_uploads
 *                                         // row whose transcode failed.
 *     "error_summary": "string",          // optional; recorded in the
 *                                         // audit trail (sanitized,
 *                                         // length-capped).
 *     "claimed_at":    "<ISO timestamp>"  // optional; a volume atlas
 *                                         // run's claim, from its
 *                                         // dispatch payload.
 *   }
 *
 * Authorization: privileged callers only (`role='service'` or
 * `role='admin'`), exactly like `/transcode-complete` — the
 * `transcoding` column is server-managed.
 *
 * Failure envelopes:
 *   - 400 invalid_json / invalid_body
 *   - 403 transcode_failed_forbidden — non-service caller
 *   - 404 not_found — dataset doesn't exist
 *   - 409 transcode_upload_mismatch — a newer upload owns the active
 *     transcode; refuse to clear it.
 *
 * Idempotent: if the row isn't currently transcoding (a prior failure
 * callback already cleared it, or a `/transcode-complete` won the race),
 * returns 200 `{ idempotent: true }` rather than erroring — a failure
 * callback must never itself fail the workflow's cleanup step.
 *
 * **A volume atlas** (`kind = 'volume'` on the upload row) holds no
 * lock, so its failure only marks its upload `failed`
 * (`failVolumeTranscode`), which stops a later report of its encode
 * from landing and leaves the newest dispatched atlas to win. With
 * `claimed_at`, only that claim is failed: a run cancelled by a retry's
 * run does not fail the retry's claim. Always
 * 200: `{ dataset, idempotent, upload_failed }`, `upload_failed` false
 * and `idempotent` true when there was nothing to mark (already failed,
 * or its encode had already landed). No audit row, since no dataset
 * column changes.
 */

import type { CatalogEnv } from '../../../_lib/env'
import type { PublisherData } from '../../_middleware'
import type { DatasetRow } from '../../../_lib/catalog-store'
import { isPrivileged } from '../../../_lib/publisher-store'
import { abandonTranscoding, getAssetUpload } from '../../../_lib/asset-uploads'
import { failVolumeTranscode } from '../../../_lib/volume-atlas'

const CONTENT_TYPE = 'application/json; charset=utf-8'
const MAX_ERROR_SUMMARY = 500

function jsonError(status: number, error: string, message: string): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE },
  })
}

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
  })
}

interface TranscodeFailedBody {
  upload_id: string
  error_summary: string | null
  /** The claim an atlas run was dispatched under; null when absent. */
  claimed_at: string | null
}

/** What `new Date().toISOString()` writes, which is what a claim is. */
const CLAIM_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** What a release's `dataset.update` audit row records of the call. */
function failureAuditMetadata(body: TranscodeFailedBody): Record<string, unknown> {
  return {
    fields: ['transcoding', 'active_transcode_upload_id', 'source_digest'],
    reason: 'transcode_failed',
    upload_id: body.upload_id,
    error_summary: body.error_summary,
  }
}

function validateBody(raw: unknown): TranscodeFailedBody | { error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { error: 'Request body must be an object.' }
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.upload_id !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(obj.upload_id)) {
    return { error: 'upload_id must be a 26-character ULID.' }
  }
  let errorSummary: string | null = null
  if (obj.error_summary != null) {
    if (typeof obj.error_summary !== 'string') {
      return { error: 'error_summary must be a string when present.' }
    }
    // Collapse control chars to single spaces and cap the length — the
    // summary lands verbatim in the audit log.
    errorSummary = obj.error_summary
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, MAX_ERROR_SUMMARY)
  }
  let claimedAt: string | null = null
  if (obj.claimed_at != null && obj.claimed_at !== '') {
    if (typeof obj.claimed_at !== 'string' || !CLAIM_TIMESTAMP.test(obj.claimed_at)) {
      return { error: 'claimed_at must be an ISO timestamp (YYYY-MM-DDTHH:MM:SS.sssZ) when present.' }
    }
    claimedAt = obj.claimed_at
  }
  return { upload_id: obj.upload_id, error_summary: errorSummary, claimed_at: claimedAt }
}

export const onRequestPost: PagesFunction<CatalogEnv, 'id'> = async context => {
  const publisher = (context.data as unknown as PublisherData).publisher
  const idParam = context.params.id
  const id = Array.isArray(idParam) ? idParam[0] : idParam
  if (!id) return jsonError(400, 'invalid_request', 'Missing dataset id.')

  if (!isPrivileged(publisher)) {
    return jsonError(
      403,
      'transcode_failed_forbidden',
      'This endpoint is restricted to service tokens and admins.',
    )
  }

  let body: unknown
  try {
    body = await context.request.json()
  } catch {
    return jsonError(400, 'invalid_json', 'Request body is not valid JSON.')
  }
  const validated = validateBody(body)
  if ('error' in validated) {
    return jsonError(400, 'invalid_body', validated.error)
  }

  const db = context.env.CATALOG_DB!
  const existing = await db
    .prepare(`SELECT * FROM datasets WHERE id = ?`)
    .bind(id)
    .first<DatasetRow>()
  if (!existing) return jsonError(404, 'not_found', `Dataset ${id} not found.`)

  const upload = await getAssetUpload(db, validated.upload_id)
  if (upload && upload.dataset_id === id && upload.kind === 'volume') {
    // The error summary is the Actions log's pointer, which the upload
    // row has no column for; the run itself is the record. Nothing on
    // the dataset changes, so there is no audit row.
    const marked = await failVolumeTranscode(db, existing, upload, new Date().toISOString(), validated.claimed_at)
    return ok({ dataset: existing, idempotent: !marked, upload_failed: marked })
  }

  // Idempotency: a failure callback that arrives after the lock is
  // already released (a prior failure callback, or a /transcode-complete
  // that won the race) is a no-op success — the cleanup step must not
  // turn a benign double-callback into a workflow failure.
  if (!existing.transcoding) {
    // Defensive: if `transcoding` is already NULL but the active-upload
    // binding still dangles at THIS upload (a partially-applied prior
    // clear), release it too so the row can't be left half-locked.
    // Otherwise it's a clean no-op.
    if (existing.active_transcode_upload_id === validated.upload_id) {
      // Audited like the release below: it clears the same columns.
      await abandonTranscoding(db, id, validated.upload_id, new Date().toISOString(), {
        actorId: publisher.id,
        metadata: failureAuditMetadata(validated),
      })
      const refreshed = await db
        .prepare(`SELECT * FROM datasets WHERE id = ?`)
        .bind(id)
        .first<DatasetRow>()
      return ok({ dataset: refreshed, idempotent: true })
    }
    return ok({ dataset: existing, idempotent: true })
  }

  // Refuse to clear a transcode owned by a *different* (newer) upload.
  // Two re-uploads can't be disambiguated by digest, so the active-
  // upload binding is the only safe guard (migration 0012).
  if (existing.active_transcode_upload_id !== validated.upload_id) {
    return jsonError(
      409,
      'transcode_upload_mismatch',
      `Dataset ${id}'s active transcode is bound to upload ` +
        `${existing.active_transcode_upload_id ?? '(none)'}; got upload ` +
        `${validated.upload_id}. Refusing to clear — a newer upload has taken over.`,
    )
  }

  const now = new Date().toISOString()
  // The `dataset.update` audit row is written in the release's own
  // batch, under the same binding check, so it exists exactly when the
  // lock is released.
  const changes = await abandonTranscoding(db, id, validated.upload_id, now, {
    actorId: publisher.id,
    metadata: failureAuditMetadata(validated),
  })
  if (changes === 0) {
    // The binding moved between the SELECT and the UPDATE (a newer
    // /asset/.../complete swapped it). Same shape as the explicit
    // check above so the workflow treats them identically.
    return jsonError(
      409,
      'transcode_upload_mismatch',
      `Dataset ${id}'s active transcode binding changed before the lock could be released ` +
        `(upload ${validated.upload_id} was no longer active). A newer upload has taken over.`,
    )
  }

  const updated = await db
    .prepare(`SELECT * FROM datasets WHERE id = ?`)
    .bind(id)
    .first<DatasetRow>()

  // No snapshot invalidation: data_ref is unchanged, so public clients
  // keep serving the prior good bundle — nothing to refresh.

  return ok({ dataset: updated })
}

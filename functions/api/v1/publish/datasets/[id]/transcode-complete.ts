// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * POST /api/v1/publish/datasets/{id}/transcode-complete
 *
 * Called by the GitHub Actions transcode workflow once it has
 * written the HLS bundle to R2 under
 * `videos/{datasetId}/{uploadId}/`. Flips `data_ref` to the
 * `master.m3u8` path and clears `transcoding`. Restricted to
 * service-token publishers (and admins) because the
 * `transcoding` column is server-managed — community publishers
 * shouldn't be able to fake "transcode complete" through the
 * regular PUT path.
 *
 * Body:
 *   {
 *     "upload_id":      "<26-char ULID>",   // required; the
 *                                           // asset_uploads row
 *                                           // this transcode is
 *                                           // finalising.
 *     "source_digest":  "sha256:..."        // required; must match
 *                                           // the row's stored
 *                                           // source_digest. Guards
 *                                           // against a stale
 *                                           // dispatch winning
 *                                           // against a fresher
 *                                           // upload — PR #112
 *                                           // Copilot #3.
 *   }
 *
 * The server **constructs `data_ref` itself** from the route id
 * + the upload id (`r2:videos/{routeId}/{uploadId}/master.m3u8`).
 * The workflow doesn't get to choose — that's the fix for
 * PR #112 Copilot #3: a misrouted workflow could otherwise PATCH
 * dataset A with dataset B's bundle by passing the wrong path.
 *
 * Authorization: caller must be privileged (`role='service'` or
 * `role='admin'`). The publisher-store provisions Cloudflare Access
 * service tokens as `role='service'`, so the workflow's
 * `CF_Access_Client_Id` / `CF_Access_Client_Secret` carry exactly the
 * right identity by default.
 *
 * Failure envelopes match the rest of the publisher API:
 *   - 400 invalid_json / invalid_body / invalid_upload_id
 *   - 403 transcode_complete_forbidden — non-service caller
 *   - 404 not_found — dataset doesn't exist
 *   - 404 upload_not_found — upload_id doesn't exist or isn't
 *     bound to this dataset
 *   - 409 not_transcoding — the row isn't currently `transcoding=1`
 *   - 409 source_digest_mismatch — supplied digest doesn't match
 *   - 409 upload_kind_mismatch — the upload row isn't a video
 *     source (`kind != 'data'` or target_ref doesn't live under
 *     `uploads/`)
 *
 * **A volume atlas** (`kind = 'volume'` on the upload row) is completed
 * by `completeVolumeTranscode` (`_lib/volume-atlas.ts`) instead: it
 * writes `volume_ref` and `volume_codec` and never reads or clears
 * `transcoding`. Its body also carries `codec`, the RFC 6381 codec the
 * encode wrote, and `encoded`, the frame size, frames per timestep and
 * rate it encoded at. The codec written is the one the bundle's master
 * playlist in R2 names, which the reported one must match. Its
 * refusals, each with a top-level `error` and `message`:
 *   - 409 `upload_kind_mismatch`, `source_digest_mismatch`,
 *     `upload_failed` (marked failed: its run failed, or an edit or a
 *     newer upload replaced it), `volume_upload_superseded` (a newer
 *     atlas upload was dispatched)
 *   - 409 `volume_bundle_missing` / `volume_bundle_mismatch` (the master
 *     playlist is not in R2, or is not one rendition at the planned size
 *     naming one H.264 codec), `volume_codec_mismatch` (it names
 *     another codec than the runner reported)
 *   - 409 `volume_rejected` with `errors: [{field, code, message}]`
 *     when the dataset no longer takes the encode: its layout or rate
 *     changed (`volume_encode_stale`), the plan no longer holds, the
 *     row changed under the write (`volume/concurrent_update`), or, on
 *     a live row, the volume with this atlas fails the publish check
 *   - 503 `r2_unconfigured`; 503 `volume_rejected` with
 *     `migration_missing` when the node lacks migration 0063
 */

import type { CatalogEnv } from '../../../_lib/env'
import type { PublisherData } from '../../_middleware'
import type { DatasetRow } from '../../../_lib/catalog-store'
import { isPrivileged } from '../../../_lib/publisher-store'
import {
  clearTranscoding,
  extForMime,
  type FrameSourceCompleteFields,
  getAssetUpload,
  markTranscodingUploadCompleted,
} from '../../../_lib/asset-uploads'
import { invalidateSnapshot } from '../../../_lib/snapshot'
import { completeVolumeTranscode, parseVolumeCompleteBody } from '../../../_lib/volume-atlas'
import {
  buildFrameSourceFilenamesKey,
  buildVideoBundleMasterKey,
  isFrameSequencePrefix,
  isVideoSourceKey,
} from '../../../_lib/r2-store'

const CONTENT_TYPE = 'application/json; charset=utf-8'

function jsonError(status: number, error: string, message: string): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE },
  })
}

interface TranscodeCompleteBody {
  upload_id: string
  source_digest: string
}

function validateBody(raw: unknown): TranscodeCompleteBody | { error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { error: 'Request body must be an object.' }
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.upload_id !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(obj.upload_id)) {
    return { error: 'upload_id must be a 26-character ULID.' }
  }
  if (typeof obj.source_digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(obj.source_digest)) {
    return {
      error: 'source_digest is required and must be sha256:<64-hex>.',
    }
  }
  return { upload_id: obj.upload_id, source_digest: obj.source_digest }
}

export const onRequestPost: PagesFunction<CatalogEnv, 'id'> = async context => {
  const publisher = (context.data as unknown as PublisherData).publisher
  const idParam = context.params.id
  const id = Array.isArray(idParam) ? idParam[0] : idParam
  if (!id) return jsonError(400, 'invalid_request', 'Missing dataset id.')

  // Restrict to service tokens + admins. Publisher-role accounts
  // shouldn't be flipping `transcoding` through this endpoint — they
  // go through the normal upload + /complete flow, which manages the
  // column server-side.
  if (!isPrivileged(publisher)) {
    return jsonError(
      403,
      'transcode_complete_forbidden',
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

  // An atlas holds no `transcoding` lock, so it is told apart before
  // anything below reads one.
  const upload = await getAssetUpload(db, validated.upload_id)
  if (upload && upload.dataset_id === id && upload.kind === 'volume') {
    const volumeBody = parseVolumeCompleteBody(body as Record<string, unknown>, validated)
    if ('error' in volumeBody) return jsonError(400, 'invalid_body', volumeBody.error)
    const result = await completeVolumeTranscode(context.env, publisher.id, existing, upload, volumeBody)
    if (!result.ok) {
      const payload = 'errors' in result
        ? {
          error: 'volume_rejected',
          message: `The atlas encode was not applied: ${result.errors.map(e => e.message).join(' ')}`,
          errors: result.errors,
        }
        : { error: result.error, message: result.message }
      return new Response(JSON.stringify(payload), {
        status: result.status,
        headers: { 'Content-Type': CONTENT_TYPE },
      })
    }
    return new Response(
      JSON.stringify(result.idempotent ? { dataset: result.dataset, idempotent: true } : { dataset: result.dataset }),
      { status: 200, headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' } },
    )
  }

  if (!existing.transcoding) {
    // Idempotency check before returning the 409: if the row is
    // already in the post-transcode steady state for THIS upload
    // (data_ref points at the expected master.m3u8 and the
    // workflow's claimed source_digest still matches what we
    // recorded), treat the retry as success. The workflow's
    // HTTP call to this endpoint can drop its response on the
    // wire (R2 → GHA runner network blip), and the workflow's
    // retry loop would re-POST after the database has already
    // applied the change. Without this branch the retry sees
    // `transcoding IS NULL` and 409s — reporting a successful
    // transcode as a failure. PR #112 followup.
    //
    // The role guard at the top of the handler already restricts
    // callers to `role='service'` tokens (and admin staff), so
    // an attacker can't trigger this branch by planting a
    // data_ref via the publisher PUT path — only the workflow
    // can reach here, and `existing.source_digest` is set by the
    // /asset/.../complete stamp from the publisher's claim
    // (which the workflow re-verifies via streaming SHA before
    // calling here). The combination of "service-role caller" +
    // "source_digest matches the row's stored value" + "data_ref
    // already equals the path we'd compute here" is a state
    // only a previously-successful clearTranscoding for this
    // exact upload can produce.
    const expectedDataRef = `r2:${buildVideoBundleMasterKey(id, validated.upload_id)}`
    if (
      existing.data_ref === expectedDataRef &&
      existing.source_digest === validated.source_digest
    ) {
      // Re-run the asset_uploads bookkeeping before returning.
      // The first /transcode-complete call may have cleared the
      // dataset row (clearTranscoding) but failed to mark the
      // upload (transient D1 error after the first UPDATE). The
      // workflow's retry then lands here — without the catch-up
      // markTranscodingUploadCompleted, the upload row stays `pending`
      // and a later /asset/.../complete retry on the same upload
      // would re-stamp transcoding=1 and dispatch another
      // workflow. The mark step is itself idempotent
      // (`WHERE status='pending'`), so calling it on an already-
      // completed row is a no-op. PR #112 followup —
      // transcode-complete.ts:idempotent-skips-mark.
      const now = new Date().toISOString()
      await markTranscodingUploadCompleted(db, validated.upload_id, now)
      return new Response(
        JSON.stringify({ dataset: existing, idempotent: true }),
        {
          status: 200,
          headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
        },
      )
    }
    return jsonError(
      409,
      'not_transcoding',
      `Dataset ${id} is not currently transcoding (transcoding column is NULL/0). ` +
        'Did the workflow fire twice or against the wrong id?',
    )
  }

  // Look up the upload row. Two things to verify: (a) the upload
  // belongs to *this* dataset, defending against a workflow that
  // dispatched on dataset A trying to PATCH dataset B; (b) the
  // upload was a transcode source — either an MP4 (target_ref
  // points at a `source.mp4` key) or an image-sequence (target_ref
  // points at the `frames/` prefix). Anything else with the same
  // upload_id namespace (thumbnails, future asset kinds) is refused.
  // (Read above, before the atlas branch.)
  if (!upload || upload.dataset_id !== id) {
    return jsonError(
      404,
      'upload_not_found',
      `Upload ${validated.upload_id} not found for dataset ${id}.`,
    )
  }
  const targetKey = upload.target_ref.startsWith('r2:')
    ? upload.target_ref.slice('r2:'.length)
    : ''
  const isTranscodeSource =
    upload.kind === 'data' &&
    (isVideoSourceKey(targetKey) || isFrameSequencePrefix(targetKey))
  if (!isTranscodeSource) {
    return jsonError(
      409,
      'upload_kind_mismatch',
      `Upload ${validated.upload_id} is not a transcode source (kind=${upload.kind}, target=${upload.target_ref}).`,
    )
  }

  // Primary stale-callback guard: the row's `active_transcode_upload_id`
  // (set in lockstep with `transcoding=1` by /asset/.../complete) must
  // match the workflow's `upload_id`. Two re-uploads of an identical
  // MP4 produce identical `source_digest`s, so the per-upload binding
  // is the only check that disambiguates them. Migration 0012.
  if (existing.active_transcode_upload_id !== validated.upload_id) {
    return jsonError(
      409,
      'transcode_upload_mismatch',
      `Dataset ${id}'s active transcode is bound to upload ` +
        `${existing.active_transcode_upload_id ?? '(none)'}; got upload ` +
        `${validated.upload_id}. Refusing to apply — a newer upload has ` +
        'taken over, or the row was reset out of band.',
    )
  }

  // Defense-in-depth: source_digest still has to match. The active-
  // upload-id check above is the primary guard, but if a row's
  // `active_transcode_upload_id` and `source_digest` ever drift
  // (e.g. partial migration, manual D1 edit), this catches it
  // before we flip data_ref.
  if (existing.source_digest !== validated.source_digest) {
    return jsonError(
      409,
      'source_digest_mismatch',
      `Supplied source_digest does not match the value stored at upload time. ` +
        'Refusing to apply — the workflow may be PATCHing the wrong dataset.',
    )
  }

  // Build the data_ref server-side from the *route* id and the
  // *upload* id. The workflow doesn't get to choose; even a
  // forged body can't point the row at another dataset's bundle.
  const dataRef = `r2:${buildVideoBundleMasterKey(id, validated.upload_id)}`

  // Image-sequence uploads need the frame_* columns to swap
  // atomically alongside data_ref. `stampTranscodingForFrameSource`
  // intentionally withheld those writes on a published-row
  // re-upload so a mid-transcode `/frames` read wouldn't see the
  // new upload's prefix while data_ref still pointed at the old
  // bundle; the swap happens HERE (Phase 3pf-review/E).
  const frameSource: FrameSourceCompleteFields | null =
    upload.frame_count != null
      ? {
          frame_count: upload.frame_count,
          frame_extension: extForMime(upload.mime),
          frame_source_filenames_ref: `r2:${buildFrameSourceFilenamesKey(id, validated.upload_id)}`,
        }
      : null

  const now = new Date().toISOString()
  // The UPDATE itself has `AND active_transcode_upload_id = ?`,
  // so it's atomic with the JS-level check above — if a
  // different /asset/.../complete swapped the binding in the
  // gap between the SELECT and this call (TOCTOU window),
  // changes will be 0 and we refuse to apply. The 409 envelope
  // mirrors the explicit check's `transcode_upload_mismatch`
  // shape so the workflow's retry logic treats them the same
  // way: "another upload took over; this run is stale."
  const { prepareHistory, historyInsertStatements } = await import('../../../_lib/stac-history')
  const completed = { ...existing, ...(frameSource ?? {}), data_ref: dataRef, content_digest: null,
    transcoding: null, active_transcode_upload_id: null, updated_at: now }
  const history = existing.published_at && !existing.retracted_at
    ? await prepareHistory(context.env, completed, now)
    : null
  // The audit row lists every column `clearTranscoding` mutates so the
  // operator-facing history captures the full server-managed state
  // change, not just the publisher-visible columns: the companions
  // `active_transcode_upload_id` (cleared in lockstep with
  // `transcoding`) and `content_digest` (cleared atomically with the
  // data_ref swap — HLS bundles don't carry a single digest), and an
  // image sequence's frame columns, which swap here too (PR #112
  // followup; the frame columns found in review).
  //
  // It also records the data_ref it replaced, as every write that moves
  // a dataset's data does (`changed.data_ref`), read from the row as the
  // swap found it, in its batch; and the source's digest (an image
  // sequence's is its frame list's, which names the files): the digest
  // claimed at upload, which this request had to repeat. The runner
  // re-hashes the source before it encodes, but this route does not see
  // that check, so the row records the digest as claimed (found in
  // review). A video's data_ref names its row, but the same bytes carry
  // the same digest on any row, so with the notice the audit row
  // records, a video moved onto another row by a delete and a fresh
  // upload can be followed (`docs/DATA_DISCLAIMER_PLAN.md`, question
  // 19). On a draft `from` is '', since the upload that started the
  // transcode blanked it and recorded nothing (a row no visitor is
  // shown). The row is written in the swap's own batch, under the same
  // binding check, so it exists exactly when the swap lands.
  const changes = await clearTranscoding(
    db,
    id,
    validated.upload_id,
    dataRef,
    now,
    frameSource,
    history ? historyInsertStatements(db, history, existing) : [],
    {
      actorId: publisher.id,
      metadata: {
        fields: [
          'data_ref', 'transcoding', 'active_transcode_upload_id', 'content_digest',
          ...(frameSource ? Object.keys(frameSource) : []),
        ],
        reason: 'transcode_complete',
        upload_id: validated.upload_id,
      },
    },
  )
  if (changes === 0) {
    return jsonError(
      409,
      'transcode_upload_mismatch',
      `Dataset ${id}'s active transcode binding changed between the freshness check and ` +
        `the apply step (upload ${validated.upload_id} was no longer active when we tried ` +
        'to clear it). Refusing to apply — a newer upload has taken over.',
    )
  }

  // Also mark the asset_uploads row completed. The /asset/.../complete
  // route already does this after dispatch succeeds, but that step can
  // fail (transient D1 error, request abort) leaving the upload row
  // stuck `pending`. Re-marking here is the durable backstop: by the
  // time /transcode-complete runs, the dispatch has demonstrably
  // succeeded (the workflow is calling back), so the upload row's
  // `pending` state is just bookkeeping debt. PR #112 followup —
  // closes the alreadyCompleted recovery vector by making
  // `upload.status` the only signal a retry of /complete needs.
  await markTranscodingUploadCompleted(db, validated.upload_id, now)

  // Refresh the row so the response carries the latest state.
  const updated = await db
    .prepare(`SELECT * FROM datasets WHERE id = ?`)
    .bind(id)
    .first<DatasetRow>()

  // Always invalidate when transcode finishes — for a draft this
  // is a no-op (drafts don't appear in the snapshot), but for a
  // re-upload to a published row the snapshot still holds the
  // *old* data_ref and needs a refresh so public clients pick up
  // the new HLS bundle on their next read.
  if (updated?.published_at && !updated.retracted_at) {
    await invalidateSnapshot(context.env)
  }

  return new Response(
    JSON.stringify({ dataset: updated }),
    {
      status: 200,
      headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
    },
  )
}

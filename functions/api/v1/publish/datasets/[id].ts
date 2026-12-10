// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /api/v1/publish/datasets/{id}
 *
 * GET → Single dataset full body (draft, published, retracted).
 *       Readable by any authenticated publisher — the whole node
 *       catalog is visible. 404 only when the row doesn't exist. The
 *       response carries `can_edit` so the portal knows whether to
 *       offer the mutation controls.
 * PUT → Patch metadata. Owner-scoped: only the row's publisher (or a
 *       privileged caller) may write; others get 404 from the
 *       ownership gate. `data_notice_id` changes the dataset's data
 *       notice: an id, or `"none"` for "No notice"; `null` takes an
 *       assigned notice off and otherwise changes nothing. Taking a
 *       notice off where one showed (the default an undecided dataset
 *       shows included) needs an editor or admin signed in as
 *       themselves, else 403 on that field (a service token never
 *       may). An entry that shows visitors nothing is refused (400
 *       `unreadable`) unless the dataset already holds it, and a write
 *       whose notice moved between the server's own read and its write
 *       in this request is refused 409 `concurrent_update`, with
 *       nothing written; sending it again is safe. The audit row
 *       carries the notice the row resolves to after the write; the
 *       old and new choice and the notice it resolved to before, when
 *       the choice changed; the draft fields the body named (other keys
 *       only counted); and the slug, title, data, legacy_id, visibility
 *       and is_hidden before and after, where the write changed them.
 *       404 `not_found` (the `{ error, message }` envelope) when the
 *       row is deleted before the write lands, and when it is deleted
 *       after the write, while its decorations are written or before
 *       the row is read back, in which case the write and its audit
 *       row stand (with no `notice`, since the row is gone; the
 *       delete's own audit row has it). A write that changed no row
 *       for another reason is refused 409 (`concurrent_update` from a
 *       guard or the closing check, `transcoding_in_progress`) or 403
 *       when the notice re-check finds the caller may no longer take a
 *       notice off.
 *
 * DELETE → Hard-delete a non-published row (drafts + retracted).
 *       409 `published` for live rows (retract first) and
 *       `transcode_in_progress` for rows mid-encode; 404 for a row
 *       another call deleted first. The audit row is
 *       written in the delete's own batch and records the deleted row's
 *       slug, legacy_id, title, data_ref, digests and notice, since a
 *       row created in its place can carry the same ones.
 *
 * `publish`, `retract`, `preview` are sibling files under
 * [id]/ to keep each handler small.
 */

import type { CatalogEnv } from '../../_lib/env'
import type { PublisherData } from '../_middleware'
import { writeDatasetAudit } from '../../_lib/audit-store'
import { getDecorations } from '../../_lib/catalog-store'
import { auditedDraftFields } from '../../_lib/validators'
import {
  canMutateDataset,
  deleteDataset,
  getDatasetById,
  getDatasetForPublisher,
  updateDataset,
} from '../../_lib/dataset-mutations'
import { canOwnOrAny } from '../../_lib/capabilities'
import { resolveHttpAssetUrl } from '../../_lib/r2-public-url'
import { type JobQueue, WaitUntilJobQueue } from '../../_lib/job-queue'

/** Test injection point — middleware/tests can pre-populate `context.data.jobQueue`. */
interface UpdateContextData extends PublisherData {
  jobQueue?: JobQueue
}

const CONTENT_TYPE = 'application/json; charset=utf-8'

function jsonError(status: number, error: string, message: string): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE },
  })
}

function pickId(context: Parameters<PagesFunction<CatalogEnv, 'id'>>[0]): string | null {
  const idParam = context.params.id
  const id = Array.isArray(idParam) ? idParam[0] : idParam
  return id || null
}

export const onRequestGet: PagesFunction<CatalogEnv, 'id'> = async context => {
  const publisher = (context.data as unknown as PublisherData).publisher
  const id = pickId(context)
  if (!id) return jsonError(400, 'invalid_request', 'Missing dataset id.')
  const db = context.env.CATALOG_DB!
  const row = await getDatasetById(db, id)
  if (!row) return jsonError(404, 'not_found', `Dataset ${id} not found.`)
  const decorations = (await getDecorations(db, [id])).get(id)
  // Resolve the raw `data_ref` (`r2:<key>` or a bare URL) to a
  // publicly-readable URL so the publisher portal's globe-thumbnail
  // generator can fetch the dataset's own data frame ("Generate from
  // this dataset's data") without the publisher re-uploading it.
  // Null when the ref can't be resolved (no R2_PUBLIC_BASE bound, or
  // a non-resolvable scheme) — the portal then hides the one-click
  // affordance and falls back to the manual frame picker.
  const dataUrl = resolveHttpAssetUrl(context.env, row.data_ref)
  // Same resolution for the auxiliary images so the portal can render
  // an actual preview (not just the `r2:` ref text) in the edit form.
  const thumbnailUrl = resolveHttpAssetUrl(context.env, row.thumbnail_ref)
  const legendUrl = resolveHttpAssetUrl(context.env, row.legend_ref)
  return new Response(
    JSON.stringify({
      // `can_edit` / `can_publish` ride on the dataset object so the
      // portal gates edit vs publish controls independently — a
      // contributor edits its own draft (can_edit) but cannot publish
      // it (can_publish false).
      dataset: {
        ...row,
        can_edit: canMutateDataset(publisher, row),
        can_publish: canOwnOrAny(publisher, row.publisher_id, 'content.publish.own', 'content.publish.any'),
      },
      data_url: dataUrl,
      thumbnail_url: thumbnailUrl,
      legend_url: legendUrl,
      keywords: decorations?.keywords ?? [],
      tags: decorations?.tags ?? [],
    }),
    {
      status: 200,
      headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
    },
  )
}

export const onRequestPut: PagesFunction<CatalogEnv, 'id'> = async context => {
  const publisher = (context.data as unknown as PublisherData).publisher
  const id = pickId(context)
  if (!id) return jsonError(400, 'invalid_request', 'Missing dataset id.')
  const existing = await getDatasetForPublisher(context.env.CATALOG_DB!, publisher, id)
  if (!existing) return jsonError(404, 'not_found', `Dataset ${id} not found.`)
  // Ownership alone isn't enough: a caller must hold an edit capability
  // (a read-only reviewer demoted after authoring still owns rows). This
  // matches the blog/events write gates (canMutateBlogPost / canMutateEvent).
  if (!canMutateDataset(publisher, existing)) {
    return jsonError(403, 'forbidden_role', 'Editing this dataset requires an authoring role.')
  }

  let body: unknown
  try {
    body = await context.request.json()
  } catch {
    return jsonError(400, 'invalid_json', 'Request body is not valid JSON.')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'Request body must be an object.')
  }

  const jobQueue =
    (context.data as unknown as UpdateContextData).jobQueue ??
    new WaitUntilJobQueue(context.env, context.waitUntil.bind(context))
  // What the audit row records of the body, worked out before the write
  // so nothing between the write and its audit row walks a large body.
  const named = auditedDraftFields(body as Record<string, unknown>)
  const result = await updateDataset(
    context.env,
    publisher,
    id,
    body as Record<string, unknown>,
    { jobQueue },
  )
  if (!result.ok) {
    // A row deleted under the write answers as GET and DELETE answer a
    // missing row, not in the field-error envelope a 400 uses.
    if (result.status === 404) return jsonError(404, 'not_found', `Dataset ${id} not found.`)
    return new Response(JSON.stringify({ errors: result.errors }), {
      status: result.status,
      headers: { 'Content-Type': CONTENT_TYPE },
    })
  }
  await writeDatasetAudit(
    context.env.CATALOG_DB!,
    publisher,
    'dataset.update',
    id,
    {
      // The draft fields the body named; keys the write ignores are
      // counted, not listed, so the row stays small enough to write.
      ...named,
      // The old and new notice when the choice changed; who and when
      // are the audit row's own actor and time.
      ...(result.dataNotice ? { dataNotice: result.dataNotice } : {}),
      // The slug, title, data, legacy_id, visibility or is_hidden before
      // and after, where this write changed them. With the notice the audit
      // writer adds, that is how a dataset moved onto a row without a
      // notice is followed (`docs/DATA_DISCLAIMER_PLAN.md`, question 19).
      ...(result.changed ? { changed: result.changed } : {}),
    },
  )
  // The write committed and its audit row is written, but a delete
  // landed before the row could be read back: there is no dataset to
  // return, so answer as a read of it would (found in review).
  if (!result.dataset) {
    return jsonError(404, 'not_found', `Dataset ${id} was deleted after this change was saved.`)
  }
  return new Response(JSON.stringify({ dataset: result.dataset }), {
    status: 200,
    headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
  })
}

export const onRequestDelete: PagesFunction<CatalogEnv, 'id'> = async context => {
  const publisher = (context.data as unknown as PublisherData).publisher
  const id = pickId(context)
  if (!id) return jsonError(400, 'invalid_request', 'Missing dataset id.')
  // Same jobQueue wiring as PUT — without it the embedding
  // deletion would silently no-op (PR #177 Copilot review).
  const jobQueue =
    (context.data as unknown as UpdateContextData).jobQueue ??
    new WaitUntilJobQueue(context.env, context.waitUntil.bind(context))
  const result = await deleteDataset(context.env, publisher, id, { jobQueue })
  if (!result.ok) return jsonError(result.status, result.error, result.message)
  // deleteDataset wrote the `dataset.delete` audit row in the delete's
  // own batch, from the row it deleted.
  return new Response(JSON.stringify({ deleted_id: result.deleted_id }), {
    status: 200,
    headers: { 'Content-Type': CONTENT_TYPE },
  })
}

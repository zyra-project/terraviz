// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /api/v1/publish/datasets/{id}
 *
 * GET → Single dataset full body (draft, published, retracted).
 *       Readable by any authenticated publisher — the whole node
 *       catalog is visible. 404 only when the row doesn't exist. The
 *       response carries `can_edit` so the portal knows whether to
 *       offer the mutation controls, and for a 3D volume
 *       `volume_url` (the link the catalog would give the atlas, or
 *       null; whether the catalog serves the volume at all is
 *       `volume_errors`), `volume_errors` (every reason a publish
 *       would refuse the volume now) and `volume_warnings` (what a
 *       publish lets through but the publisher should fix: an atlas
 *       this node encoded that no longer matches the layout or the
 *       2D video). Both lists are null when the row has no volume or
 *       the database has no volume columns; `volume_layout` absent
 *       from `dataset` is the second.
 * PUT → Patch metadata. Owner-scoped: only the row's publisher (or a
 *       privileged caller) may write; others get 404 from the
 *       ownership gate. `data_notice_id` changes the dataset's data
 *       notice: an id, or `"none"` for "No notice"; `null` takes an
 *       assigned notice off and otherwise changes nothing. Taking a
 *       notice off where one showed (the default an undecided dataset
 *       shows included), or replacing it with another entry, needs an
 *       editor or admin signed in as themselves, else 403 on that
 *       field (a service token never may; question 18). An entry that
 *       shows visitors nothing is refused (400 `unreadable`) unless
 *       the dataset already holds it, and a write whose notice moved
 *       between the server's own read and its write in this request is
 *       refused with nothing written, 403 if the choice now takes off
 *       or replaces what the dataset shows, else 409
 *       `concurrent_update`; sending it again is safe. The audit row,
 *       written in the write's own batch with the categories, keywords
 *       and tags, so all of them land together or none does, carries
 *       the notice the row resolves to after the write; the
 *       old and new choice and the notice it resolved to before, when
 *       the choice changed; the draft fields the body named (other keys
 *       only counted); and the slug, title, data, legacy_id, visibility
 *       and is_hidden before and after, where the write changed them.
 *       404 `not_found` (the `{ error, message }` envelope) when the
 *       row is deleted before the write lands, and when it is deleted
 *       after the write's batch commits, before the row is read back,
 *       in which case the write and its audit row stand. A write that changed no row
 *       for another reason is refused 409 (`concurrent_update` from a
 *       guard or the closing check, `transcoding_in_progress`) or 403
 *       when the notice re-check finds the caller may no longer make
 *       the choice (it would take off or replace the notice shown).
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
import { getDecorations } from '../../_lib/catalog-store'
import {
  canMutateDataset,
  deleteDataset,
  getDatasetById,
  getDatasetForPublisher,
  updateDataset,
} from '../../_lib/dataset-mutations'
import { canOwnOrAny } from '../../_lib/capabilities'
import { volumeAtlasLink } from '../../_lib/dataset-serializer'
import { resolveAssetRefStrict, resolveHttpAssetUrl } from '../../_lib/r2-public-url'
import { volumeProblemsForRow } from '../../_lib/volume-atlas'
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
  // The link the catalog would give the volume's atlas, every reason a
  // publish would refuse the volume now, and what it would let through
  // that the publisher should fix (empty lists when none, null when
  // the row has no volume), so the form can show the checks only the
  // node can make: an `r2:` atlas resolving, and a node-encoded atlas
  // still matching the layout and the 2D video.
  const volumeUrl = volumeAtlasLink(row.volume_ref, ref => resolveAssetRefStrict(context.env, ref))
  const volumeProblems = await volumeProblemsForRow(context.env, row)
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
      volume_url: volumeUrl,
      volume_errors: volumeProblems?.errors ?? null,
      volume_warnings: volumeProblems?.warnings ?? null,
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
  // updateDataset writes the `dataset.update` audit row in the write's
  // own batch.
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

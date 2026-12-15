// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * POST /api/v1/publish/datasets/{id}/publish
 *
 * Flips a draft to published. Runs the stricter
 * `validateForPublish` rule set (see `validators.ts`); on success
 * stamps `published_at` and invalidates the KV catalog snapshot so
 * the next public read sees the change. That includes the data-notice
 * rule (`docs/DATA_DISCLAIMER_PLAN.md`), which asks what a visitor
 * would be shown: on a node whose library holds a notice, a dataset
 * with no decision is refused (400, field `data_notice`, code
 * `required`) unless the node shows a default a reader can draw on
 * undecided datasets; and a dataset assigned an entry a reader cannot
 * draw is refused (400, field `data_notice`, code `unreadable`, the
 * message naming the entry). The rule's read is held in the UPDATE's
 * condition, so a notice or option that changed after it answers 409
 * (field `data_notice`, code `concurrent_update`) with nothing
 * written, and a row stamped transcoding after it answers 409
 * `transcoding_in_progress`. The `dataset.publish` audit row is
 * written in the publish's own batch, so it exists exactly when the
 * row goes public. A row deleted while the request ran answers 404,
 * after the publish and its audit row if it went after they committed.
 *
 * Community publishers can only publish their own rows; staff see
 * everything. 404 — same as GET — when the row isn't visible.
 */

import type { CatalogEnv } from '../../../_lib/env'
import type { PublisherData } from '../../_middleware'
import {
  getDatasetForPublisher,
  publishDataset,
} from '../../../_lib/dataset-mutations'
import { canOwnOrAny } from '../../../_lib/capabilities'
import { type JobQueue, WaitUntilJobQueue } from '../../../_lib/job-queue'

/** Test injection point — middleware/tests can pre-populate `context.data.jobQueue`. */
interface PublishContextData extends PublisherData {
  jobQueue?: JobQueue
}

const CONTENT_TYPE = 'application/json; charset=utf-8'

function jsonError(status: number, error: string, message: string): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE },
  })
}

export const onRequestPost: PagesFunction<CatalogEnv, 'id'> = async context => {
  const publisher = (context.data as unknown as PublisherData).publisher
  const idParam = context.params.id
  const id = Array.isArray(idParam) ? idParam[0] : idParam
  if (!id) return jsonError(400, 'invalid_request', 'Missing dataset id.')

  const existing = await getDatasetForPublisher(context.env.CATALOG_DB!, publisher, id)
  if (!existing) return jsonError(404, 'not_found', `Dataset ${id} not found.`)
  // Publishing is a privilege above editing: a contributor can draft +
  // edit its own rows but cannot make them public — an author (own) or
  // an editor/admin (any) publishes.
  if (!canOwnOrAny(publisher, existing.publisher_id, 'content.publish.own', 'content.publish.any')) {
    return jsonError(403, 'forbidden_role', 'Publishing requires a publishing role.')
  }

  const jobQueue =
    (context.data as unknown as PublishContextData).jobQueue ??
    new WaitUntilJobQueue(context.env, context.waitUntil.bind(context))
  // With the actor, publishDataset writes the `dataset.publish` audit
  // row in the publish's own batch.
  const result = await publishDataset(context.env, id, { jobQueue, actor: publisher })
  if (!result.ok) {
    // Structural errors collapse to {error, message}; the structured
    // 400 validateForPublish errors keep {errors} so the CLI surfaces
    // field/code/message. Mirrors reindex.ts (1d/O) — defensive
    // against the race window between the pre-check above and the
    // mutation's row lookup.
    if (result.status === 404) {
      const e = result.errors[0]
      return jsonError(result.status, e.code, e.message)
    }
    return new Response(JSON.stringify({ errors: result.errors }), {
      status: result.status,
      headers: { 'Content-Type': CONTENT_TYPE },
    })
  }
  return new Response(JSON.stringify({ dataset: result.dataset }), {
    status: 200,
    headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
  })
}

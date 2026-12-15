// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /api/v1/publish/datasets
 *
 * GET  → List datasets visible to the caller (`?status=`,
 *        `?notice=`, `?cursor=`, `?limit=`). Every publisher sees the
 *        whole catalog; `can_edit` marks the rows the caller may
 *        mutate. `?notice=` lists one data-notice choice: a library
 *        entry's id (datasets assigned it), `none` (marked *No
 *        notice*) or `undecided` (nobody has decided; the worklist the
 *        bulk assignment serves). A well-formed id (a ULID) is
 *        matched as given, so an unknown one lists nothing (200,
 *        empty); anything else is 400 `invalid_notice`, an empty
 *        `?notice=` included, deliberately: a typo or a filter left
 *        blank by a client bug should fail loudly rather than quietly
 *        list nothing or everything. `?limit=` is any value `Number()`
 *        reads as a whole number from 1 (values above 200 are capped
 *        at 200); an empty `?limit=` is the same as none (50), as it
 *        always has been, and anything else is 400 `invalid_limit`.
 *        503
 *        `migration_missing` for `?notice=` on a database without
 *        0062.
 * POST → Create a new draft dataset. Body validated against the
 *        rules in `validators.ts` "validateDraftCreate". Server
 *        derives the slug from the title when missing and resolves
 *        slug collisions by appending `-N`. `data_notice_id` (a
 *        notice id, or `"none"` for "No notice") is checked against
 *        the library and stamped with who chose it and when; left out
 *        or `null`, the dataset is undecided
 *        (`docs/DATA_DISCLAIMER_PLAN.md`). Field errors on
 *        `data_notice_id`: 400 `unknown` (no such entry) or
 *        `unreadable` (an entry that shows visitors nothing); 403
 *        `forbidden` for "none", or any entry but the default, while
 *        the node shows its default on undecided datasets, since that
 *        takes it off or replaces it, unless an editor or admin signed
 *        in as themselves sends it (a service token never may;
 *        question 18); when that default changed between the server's
 *        own read and its write in this request, nothing is written,
 *        403 `forbidden` if the choice now takes off or replaces what
 *        the dataset shows, else 409 `concurrent_update`, and sending
 *        it again is safe. 503
 *        `migration_missing` for a choice on a node without 0062.
 *
 * Both routes assume the publish middleware has already attached
 * `context.data.publisher`.
 */

import type { CatalogEnv } from '../_lib/env'
import type { PublisherData } from './_middleware'
import { getNodeIdentity, IDENTITY_MISSING_MESSAGE, isMissingDataNoticeSchema } from '../_lib/catalog-store'
import {
  canMutateDataset,
  createDataset,
  listDatasetsForPublisher,
  type ListOptions,
} from '../_lib/dataset-mutations'
import { can, canOwnOrAny } from '../_lib/capabilities'
import { resolveHttpAssetUrl } from '../_lib/r2-public-url'

const CONTENT_TYPE = 'application/json; charset=utf-8'

function jsonError(status: number, error: string, message: string): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE },
  })
}

function validationFailure(errors: unknown[], status = 400): Response {
  return new Response(JSON.stringify({ errors }), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE },
  })
}

/** `?notice=`: an entry's id, which the store mints as a ULID
 *  (`newUlid`, Crockford base32) and nothing else writes, or one of the
 *  two choices that name no entry. Strict from the start, since
 *  loosening it later is additive and tightening it is not. */
const NOTICE_FILTER = /^(?:[0-9A-HJKMNP-TV-Z]{26}|none|undecided)$/

export const onRequestGet: PagesFunction<CatalogEnv> = async context => {
  const publisher = (context.data as unknown as PublisherData).publisher
  const url = new URL(context.request.url)

  const statusParam = url.searchParams.get('status')
  const allowedStatus = new Set(['draft', 'published', 'retracted'])
  if (statusParam && !allowedStatus.has(statusParam)) {
    return jsonError(400, 'invalid_status', '?status= must be draft|published|retracted.')
  }

  const limitRaw = url.searchParams.get('limit')
  const limit = limitRaw ? Number(limitRaw) : undefined
  if (limitRaw && (!Number.isInteger(limit) || limit! < 1)) {
    return jsonError(400, 'invalid_limit', '?limit= must be a positive integer.')
  }

  // Exactly what a filter can be, so a typo (`None`, `undecide`, an id
  // lowercased) is refused rather than read as "no datasets". The id is
  // bound either way, never spliced.
  const noticeParam = url.searchParams.get('notice')
  if (noticeParam !== null && !NOTICE_FILTER.test(noticeParam)) {
    return jsonError(400, 'invalid_notice', '?notice= must be a notice id, none or undecided.')
  }

  const options: ListOptions = {
    status: (statusParam as ListOptions['status']) ?? undefined,
    notice: noticeParam ?? undefined,
    cursor: url.searchParams.get('cursor') ?? undefined,
    limit,
  }

  let listed: Awaited<ReturnType<typeof listDatasetsForPublisher>>
  try {
    listed = await listDatasetsForPublisher(context.env.CATALOG_DB!, publisher, options)
  } catch (err) {
    if (options.notice && isMissingDataNoticeSchema(err)) {
      return jsonError(503, 'migration_missing', 'Apply catalog migration 0062 before using data notices.')
    }
    throw err
  }
  const { datasets, next_cursor } = listed
  // Resolve each row's `thumbnail_ref` to a public URL so the list
  // table can render a thumbnail cell (null when none / unresolvable),
  // and stamp `can_edit` so the portal only shows the Edit / Retract /
  // Delete controls on rows the caller may actually mutate. The whole
  // catalog is now visible to every publisher, but writes stay
  // owner-scoped.
  const withThumbnails = datasets.map(d => ({
    ...d,
    thumbnail_url: resolveHttpAssetUrl(context.env, d.thumbnail_ref),
    can_edit: canMutateDataset(publisher, d),
    can_publish: canOwnOrAny(publisher, d.publisher_id, 'content.publish.own', 'content.publish.any'),
  }))
  return new Response(JSON.stringify({ datasets: withThumbnails, next_cursor }), {
    status: 200,
    headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
  })
}

export const onRequestPost: PagesFunction<CatalogEnv> = async context => {
  const publisher = (context.data as unknown as PublisherData).publisher
  if (!can(publisher, 'content.create')) {
    return jsonError(403, 'forbidden_role', 'Creating datasets requires an authoring role.')
  }
  // The mutation embeds the node_identity row id as `origin_node`
  // via `(SELECT node_id FROM node_identity LIMIT 1)`. Before that
  // row is written — a fresh deploy, or an unseeded local database —
  // the SELECT returns NULL and the INSERT fails with a NOT NULL
  // constraint error — surface as 503 identity_missing instead so
  // the operator gets the fix-it hint rather than a stack trace.
  const identity = await getNodeIdentity(context.env.CATALOG_DB!)
  if (!identity) {
    return jsonError(
      503,
      'identity_missing',
      IDENTITY_MISSING_MESSAGE,
    )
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
  // createDataset writes the `dataset.create` audit row in the insert's
  // own batch.
  const result = await createDataset(context.env, publisher, body as Record<string, unknown>)
  if (!result.ok) return validationFailure(result.errors, result.status)
  return new Response(JSON.stringify({ dataset: result.dataset }), {
    status: 201,
    headers: { 'Content-Type': CONTENT_TYPE, Location: `/api/v1/publish/datasets/${result.dataset.id}` },
  })
}

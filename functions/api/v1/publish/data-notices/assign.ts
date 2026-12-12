// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * POST /api/v1/publish/data-notices/assign — give many datasets one data
 * notice, or "No notice", at once (`docs/DATA_DISCLAIMER_PLAN.md`): the
 * triage path for the datasets a node already has when it creates its
 * first notice.
 *
 * Body `{ datasetIds: string[], noticeId: string | null }`, at most 500
 * distinct ids (`DATA_NOTICE_ASSIGN_MAX`; a repeated id is assigned
 * once), each at most 64 characters with no control character;
 * `noticeId: null` is an explicit "No notice" (no form round trip sends
 * this body, so null cannot be ambiguous here as it is on a dataset
 * write). Every dataset named gets the choice and a decision stamp
 * (when and who); `updated_at` moves only on those whose resolved
 * notice changes, so peers receive them again. One audit row names
 * every dataset with its previous choice and the notice it showed,
 * written in the same batch.
 *
 * 200 `{ assigned }`, the distinct datasets assigned. Whole or nothing:
 * 400 `{ errors }` for a malformed body (`datasetIds[N]` for a bad id),
 * an unknown dataset (`datasetIds[N]` for each index naming one; none is
 * assigned), an unknown notice (`unknown`, a notice deleted before the
 * batch included), or one marked `unreadable`, which would show
 * visitors nothing (`unreadable`). Sending the same body again repeats only the decision
 * stamp, so a retry after a lost response is safe. Admin-only, like
 * every library write; a single dataset's notice is also set through the
 * dataset form, where an editor may change it. 503 `migration_missing`
 * without 0062. Busts the catalog snapshot once.
 */

import type { CatalogEnv } from '../../_lib/env'
import type { PublisherData } from '../_middleware'
import { isAdmin } from '../../_lib/publisher-store'
import { invalidateSnapshot } from '../../_lib/snapshot'
import {
  assignDataNotice,
  DataNoticeMigrationMissingError,
  validateAssignInput,
} from '../../_lib/data-notice-store'

const CONTENT_TYPE = 'application/json; charset=utf-8'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
  })
}

function jsonError(status: number, error: string, message: string): Response {
  return json(status, { error, message })
}

export const onRequestPost: PagesFunction<CatalogEnv> = async context => {
  if (!context.env.CATALOG_DB) {
    return jsonError(503, 'binding_missing', 'CATALOG_DB binding is not configured on this deployment.')
  }
  const publisher = (context.data as unknown as PublisherData).publisher
  if (!isAdmin(publisher)) {
    return jsonError(403, 'forbidden_role', 'Assigning data notices in bulk is restricted to admins.')
  }
  let body: unknown
  try {
    body = await context.request.json()
  } catch {
    return jsonError(400, 'invalid_json', 'Request body is not valid JSON.')
  }
  const input = validateAssignInput(body)
  if (!input.ok) return json(400, { errors: input.errors })
  try {
    const result = await assignDataNotice(context.env.CATALOG_DB, publisher.id, input.datasetIds, input.noticeId)
    if (!result.ok) return json(result.status, { errors: result.errors })
    await invalidateSnapshot(context.env)
    return json(200, { assigned: result.assigned })
  } catch (err) {
    if (err instanceof DataNoticeMigrationMissingError) {
      return jsonError(503, 'migration_missing', err.message)
    }
    throw err
  }
}

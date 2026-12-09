// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /api/v1/publish/data-notices — the node's library of data notices
 * (`docs/DATA_DISCLAIMER_PLAN.md`).
 *
 * GET  → `{ notices, undecidedDatasets }`: every entry, the default
 *        first, each with `usage` (datasets assigned it, drafts
 *        included) and a `problem` when the stored entry no longer
 *        passes the shared rules: `unreadable` when it shows visitors
 *        nothing (no write may assign it), `unknown-icon` when it is
 *        drawn with the default icon (`DATA_NOTICE_ENTRY_PROBLEMS`; a
 *        value a client does not know is a warning, and the server
 *        decides whether the entry may be assigned); and how many
 *        datasets nobody has decided for. Any signed-in publisher may read it, since the
 *        dataset form lists the notices.
 * POST → Create an entry. Body `{ label, text, lang?, icon?, isDefault? }`
 *        (`src/types/data-notice.ts`; `lang` defaults to `en`, `icon` to
 *        `notice`). `isDefault: true` moves the default here. 201
 *        `{ notice }`. 400 `{ errors }` for field problems, 409
 *        `{ errors }` with `label_taken` for a label another entry has
 *        (compared ignoring case).
 *
 * Writes are **admin-only**: a legally required notice is an admin's
 * decision, and a service token must not be able to change one. Both
 * methods answer 503 `migration_missing` on a database without 0062.
 * A write is audited in the same batch as its change and busts the
 * catalog snapshot.
 */

import type { CatalogEnv } from '../_lib/env'
import type { PublisherData } from './_middleware'
import { isAdmin } from '../_lib/publisher-store'
import { invalidateSnapshot } from '../_lib/snapshot'
import {
  createDataNotice,
  DataNoticeMigrationMissingError,
  listDataNotices,
  validateDataNoticeInput,
} from '../_lib/data-notice-store'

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

function migrationMissing(): Response {
  return jsonError(503, 'migration_missing', 'Apply catalog migration 0062 before using data notices.')
}

export const onRequestGet: PagesFunction<CatalogEnv> = async context => {
  if (!context.env.CATALOG_DB) {
    return jsonError(503, 'binding_missing', 'CATALOG_DB binding is not configured on this deployment.')
  }
  try {
    return json(200, await listDataNotices(context.env.CATALOG_DB))
  } catch (err) {
    if (err instanceof DataNoticeMigrationMissingError) return migrationMissing()
    throw err
  }
}

export const onRequestPost: PagesFunction<CatalogEnv> = async context => {
  if (!context.env.CATALOG_DB) {
    return jsonError(503, 'binding_missing', 'CATALOG_DB binding is not configured on this deployment.')
  }
  const publisher = (context.data as unknown as PublisherData).publisher
  if (!isAdmin(publisher)) {
    return jsonError(403, 'forbidden_role', 'Editing data notices is restricted to admins.')
  }
  let body: unknown
  try {
    body = await context.request.json()
  } catch {
    return jsonError(400, 'invalid_json', 'Request body is not valid JSON.')
  }
  const input = validateDataNoticeInput(body)
  if (!input.ok) return json(400, { errors: input.errors })
  try {
    const result = await createDataNotice(context.env.CATALOG_DB, publisher.id, input.value)
    if (!result.ok) {
      return 'errors' in result
        ? json(result.status, { errors: result.errors })
        : json(result.status, { error: result.error, message: result.message })
    }
    await invalidateSnapshot(context.env)
    return json(201, { notice: result.notice })
  } catch (err) {
    if (err instanceof DataNoticeMigrationMissingError) return migrationMissing()
    throw err
  }
}

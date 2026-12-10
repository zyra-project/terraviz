// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /api/v1/publish/data-notices/:id — one entry of the node's data-notice
 * library (`docs/DATA_DISCLAIMER_PLAN.md`).
 *
 * PUT    → Replace the entry's wording. Body `{ label, text, lang?,
 *          icon?, isDefault? }`. `lang` or `icon` left out keeps the
 *          stored value, and sent as `null` resets it to the default;
 *          `isDefault` left out keeps the flag as it is when written,
 *          not as it was read, and `true` takes the default from
 *          whichever entry holds it then. Every dataset using the notice
 *          changes at once, and each one whose resolved notice changes
 *          is touched so peers receive it again; a save that changes
 *          none of `label`, `text`, `lang` and `icon` touches nothing.
 *          200 `{ notice }`, which still carries `problem:
 *          'unknown-icon'` if the stored icon is one this build does
 *          not draw and `icon` was left out. 400 / 409 `{ errors }` as
 *          for POST (and 400 `required` on `lang` when it is left out
 *          and the stored one is not a language tag, which would keep
 *          the entry showing nothing), 404
 *          (deleted since the read included), and 409 `default_in_use`
 *          for `isDefault: false` on the default while undecided
 *          datasets show it, even if they began showing it after the
 *          read.
 * DELETE → Remove an entry no dataset uses. 200 `{ deleted: true }`.
 *          409 `notice_in_use` with `count` while any dataset (draft or
 *          not) is assigned it, the assignment racing the delete
 *          included; 409 `default_in_use` for the default while
 *          undecided datasets show it; 404, including for an entry
 *          someone else deleted first.
 *
 * Admin-only, audited in the same batch as the change, and every write
 * busts the catalog snapshot. 503 `migration_missing` without 0062.
 */

import type { CatalogEnv } from '../../_lib/env'
import type { PublisherData } from '../_middleware'
import { isAdmin } from '../../_lib/publisher-store'
import { invalidateSnapshot } from '../../_lib/snapshot'
import {
  DataNoticeMigrationMissingError,
  deleteDataNotice,
  updateDataNotice,
  validateDataNoticeInput,
  type DataNoticeWriteResult,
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

function paramId(context: Parameters<PagesFunction<CatalogEnv, 'id'>>[0]): string | null {
  const raw = context.params.id
  const id = Array.isArray(raw) ? raw[0] : raw
  return id || null
}

function refusal(result: Extract<DataNoticeWriteResult, { ok: false }>): Response {
  if ('errors' in result) return json(result.status, { errors: result.errors })
  return json(result.status, {
    error: result.error,
    message: result.message,
    ...(result.count !== undefined ? { count: result.count } : {}),
  })
}

/** The checks both methods share; a Response when one fails. */
function precheck(context: Parameters<PagesFunction<CatalogEnv, 'id'>>[0]): Response | { id: string; publisherId: string } {
  if (!context.env.CATALOG_DB) {
    return jsonError(503, 'binding_missing', 'CATALOG_DB binding is not configured on this deployment.')
  }
  const publisher = (context.data as unknown as PublisherData).publisher
  if (!isAdmin(publisher)) {
    return jsonError(403, 'forbidden_role', 'Editing data notices is restricted to admins.')
  }
  const id = paramId(context)
  if (!id) return jsonError(400, 'invalid_request', 'Missing notice id.')
  return { id, publisherId: publisher.id }
}

export const onRequestPut: PagesFunction<CatalogEnv, 'id'> = async context => {
  const checked = precheck(context)
  if (checked instanceof Response) return checked
  let body: unknown
  try {
    body = await context.request.json()
  } catch {
    return jsonError(400, 'invalid_json', 'Request body is not valid JSON.')
  }
  const input = validateDataNoticeInput(body)
  if (!input.ok) return json(400, { errors: input.errors })
  try {
    const result = await updateDataNotice(context.env.CATALOG_DB!, checked.publisherId, checked.id, input.value)
    if (!result.ok) return refusal(result)
    await invalidateSnapshot(context.env)
    return json(200, { notice: result.notice })
  } catch (err) {
    if (err instanceof DataNoticeMigrationMissingError) {
      return jsonError(503, 'migration_missing', err.message)
    }
    throw err
  }
}

export const onRequestDelete: PagesFunction<CatalogEnv, 'id'> = async context => {
  const checked = precheck(context)
  if (checked instanceof Response) return checked
  try {
    const result = await deleteDataNotice(context.env.CATALOG_DB!, checked.publisherId, checked.id)
    if (!result.ok) return refusal(result)
    await invalidateSnapshot(context.env)
    return json(200, { deleted: true })
  } catch (err) {
    if (err instanceof DataNoticeMigrationMissingError) {
      return jsonError(503, 'migration_missing', err.message)
    }
    throw err
  }
}

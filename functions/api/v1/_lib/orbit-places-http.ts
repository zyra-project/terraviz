// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * What the three `/api/v1/publish/orbit-places` routes share: the admin
 * check, the no-store answers and the audit row, in one place so none of
 * them can leave one out.
 */

import type { CatalogEnv } from './env'
import type { PublisherData } from '../publish/_middleware'
import { writeAuditEvent, type AuditAction } from './audit-store'
import { isMissingOrbitPlaces } from './orbit-places-store'
import { isAdmin, type PublisherRow } from './publisher-store'

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' },
  })
}

export const jsonError = (status: number, error: string, message: string): Response => json(status, { error, message })

export const notFound = (): Response => jsonError(404, 'not_found', 'No such place.')

/** Run a handler for an admin, with the database. */
export async function adminOnly(
  context: { env: CatalogEnv; data: unknown },
  run: (db: D1Database, publisher: PublisherRow) => Promise<Response>,
): Promise<Response> {
  const db = context.env.CATALOG_DB
  if (!db) return jsonError(503, 'binding_missing', 'CATALOG_DB binding is not configured on this deployment.')
  const publisher = (context.data as PublisherData).publisher
  if (!isAdmin(publisher)) return jsonError(403, 'forbidden_role', 'The places that can use Orbit are for admins only.')
  try {
    return await run(db, publisher)
  } catch (err) {
    if (isMissingOrbitPlaces(err)) {
      return jsonError(503, 'migration_missing', 'Apply catalog migration 0064 before listing places for Orbit.')
    }
    throw err
  }
}

export async function readJson(request: Request): Promise<unknown | Response> {
  try {
    return await request.json()
  } catch {
    return jsonError(400, 'invalid_json', 'Request body is not valid JSON.')
  }
}

/** One audit row for a change to the list. Never given a key. */
export async function auditPlace(
  db: D1Database,
  publisher: PublisherRow,
  action: Extract<AuditAction, `orbit_place.${string}`>,
  id: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await writeAuditEvent(db, {
    actor_kind: 'publisher',
    actor_id: publisher.id,
    action,
    subject_kind: 'orbit_place',
    subject_id: id,
    metadata_json: JSON.stringify(metadata),
  })
}

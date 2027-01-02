// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /api/v1/publish/orbit-places — the places that may use this node's
 * Orbit (`docs/ORBIT_EVERYWHERE_PLAN.md`).
 *
 * GET  → `{ places }`, by name, each with what it has spent this UTC day
 *        (`src/types/orbit-places.ts`).
 * POST → Add one. Body `{ name, kind, origin?, dailyLimit, enabled? }`.
 *        201 `{ place }`, and for a `key` place `key`: the only time it
 *        is ever sent. 400 `{ errors }` for field problems, a name or an
 *        address another place has (`taken`) and a full list
 *        (`too_many`).
 *
 * **Admins only, reading included**: the list says who the node has an
 * arrangement with and how much they use it. Stricter than `isPrivileged`
 * on purpose: a service token must not be able to hand out keys. Every
 * answer is `private, no-store`, which the one holding a key needs. Writes
 * are audited, never with the key. 503 `migration_missing` without 0064.
 */

import type { CatalogEnv } from '../_lib/env'
import { validateOrbitPlaceInput } from '../../../../src/types/orbit-places'
import { createOrbitPlace, listOrbitPlaces } from '../_lib/orbit-places-store'
import { adminOnly, auditPlace, json, readJson } from '../_lib/orbit-places-http'

export const onRequestGet: PagesFunction<CatalogEnv> = context =>
  adminOnly(context, async db => json(200, { places: await listOrbitPlaces(db) }))

export const onRequestPost: PagesFunction<CatalogEnv> = context =>
  adminOnly(context, async (db, publisher) => {
    const body = await readJson(context.request)
    if (body instanceof Response) return body
    const input = validateOrbitPlaceInput(body)
    if (!input.ok) return json(400, { errors: input.errors })
    const result = await createOrbitPlace(db, publisher, input.value)
    if (!result.ok) return json(400, { errors: result.errors })
    await auditPlace(db, publisher, 'orbit_place.create', result.place.id, { next: input.value })
    return json(201, { place: result.place, ...(result.key ? { key: result.key } : {}) })
  })

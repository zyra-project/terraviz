// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /api/v1/publish/orbit-places/:id — one place that may use this node's
 * Orbit (`docs/ORBIT_EVERYWHERE_PLAN.md`).
 *
 * PUT    → Replace its `{ name, origin?, dailyLimit, enabled? }`. Its
 *          `kind` and its key stay as they are (`:id/key` makes a new
 *          key). 200 `{ place }`, 400 `{ errors }`, 404. A lower limit or
 *          `enabled: false` holds from the next question on.
 * DELETE → Remove it and its counts. Its key stops working at once. 200
 *          `{ deleted: true }`, 404.
 *
 * Admins only, audited, `private, no-store`; 503 `migration_missing`
 * without 0064.
 */

import type { CatalogEnv } from '../../_lib/env'
import { validateOrbitPlaceInput, type OrbitPlace } from '../../../../../src/types/orbit-places'
import { deleteOrbitPlace, getOrbitPlace, updateOrbitPlace } from '../../_lib/orbit-places-store'
import { adminOnly, auditPlace, json, notFound, readJson } from '../../_lib/orbit-places-http'

const settings = ({ name, kind, origin, dailyLimit, enabled }: OrbitPlace) => ({ name, kind, origin, dailyLimit, enabled })

export const onRequestPut: PagesFunction<CatalogEnv, 'id'> = context =>
  adminOnly(context, async (db, publisher) => {
    const id = String(context.params.id)
    const before = await getOrbitPlace(db, id)
    if (!before) return notFound()
    const body = await readJson(context.request)
    if (body instanceof Response) return body
    const input = validateOrbitPlaceInput(body, before.kind)
    if (!input.ok) return json(400, { errors: input.errors })
    const result = await updateOrbitPlace(db, publisher, id, input.value)
    if (!result) return notFound()
    if (!result.ok) return json(400, { errors: result.errors })
    await auditPlace(db, publisher, 'orbit_place.update', id, { previous: settings(before), next: settings(result.place) })
    return json(200, { place: result.place })
  })

export const onRequestDelete: PagesFunction<CatalogEnv, 'id'> = context =>
  adminOnly(context, async (db, publisher) => {
    const id = String(context.params.id)
    const before = await getOrbitPlace(db, id)
    if (!before || !(await deleteOrbitPlace(db, id))) return notFound()
    await auditPlace(db, publisher, 'orbit_place.delete', id, { previous: settings(before) })
    return json(200, { deleted: true })
  })

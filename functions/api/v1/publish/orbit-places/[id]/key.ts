// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * POST /api/v1/publish/orbit-places/:id/key — give a place a new key, for
 * one that was lost or may have leaked. 200 `{ place, key }`, the only
 * time the key is sent. The old key stops working at once. 404 for a
 * place that is gone or is a website, which has no key.
 *
 * Admins only, audited (never with the key), `private, no-store`; 503
 * `migration_missing` without 0064.
 */

import type { CatalogEnv } from '../../../_lib/env'
import { replaceOrbitPlaceKey } from '../../../_lib/orbit-places-store'
import { adminOnly, auditPlace, json, notFound } from '../../../_lib/orbit-places-http'

export const onRequestPost: PagesFunction<CatalogEnv, 'id'> = context =>
  adminOnly(context, async (db, publisher) => {
    const id = String(context.params.id)
    const result = await replaceOrbitPlaceKey(db, publisher, id)
    if (!result) return notFound()
    await auditPlace(db, publisher, 'orbit_place.new_key', id, { keyHint: result.place.keyHint })
    return json(200, result)
  })

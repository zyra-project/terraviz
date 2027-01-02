// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Wire-level tests for /api/v1/publish/orbit-places and its two child
 * routes: admins only (reading included), the key sent once and never
 * stored or audited, and a removed or replaced key stopping at once.
 */

import { describe, expect, it } from 'vitest'
import { onRequestGet, onRequestPost } from './orbit-places'
import { onRequestDelete, onRequestPut } from './orbit-places/[id]'
import { onRequestPost as onRequestNewKey } from './orbit-places/[id]/key'
import { holdBudget, placeByKey, placeByOrigin, utcDay } from '../_lib/orbit-places-store'
import { asD1, seedFixtures } from '../_lib/test-helpers'
import type { OrbitPlace } from '../../../../src/types/orbit-places'
import type { PublisherRow } from '../_lib/publisher-store'

const ADMIN = { id: 'PUB-ADMIN', role: 'admin', is_admin: 1, status: 'active' } as PublisherRow
const SERVICE = { ...ADMIN, id: 'PUB-SVC', role: 'service', is_admin: 0 } as PublisherRow
const KEYED = { name: 'Meteora', kind: 'key', dailyLimit: 3000 }
const SITE = { name: 'A site', kind: 'site', origin: 'https://www.example.org', dailyLimit: 1000 }

function setup() {
  const sqlite = seedFixtures({ count: 0 })
  sqlite.prepare(`INSERT INTO publishers (id, email, display_name, role, is_admin, status, created_at) VALUES ('PUB-ADMIN', 'a@example.com', 'A', 'admin', 1, 'active', '2026-01-01')`).run()
  const db = asD1(sqlite)
  const call = async (handler: unknown, body?: unknown, id?: string, publisher = ADMIN) => {
    const res = await (handler as (c: unknown) => Promise<Response>)({
      request: new Request('https://node.example.org/x', { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }),
      env: { CATALOG_DB: db },
      data: { publisher },
      params: { id },
    })
    return { status: res.status, cache: res.headers.get('Cache-Control'), body: (await res.json()) as { place: OrbitPlace; places: OrbitPlace[]; key?: string; error?: string; errors?: Array<{ field: string; code: string }> } }
  }
  return { sqlite, db, call }
}

describe('/api/v1/publish/orbit-places', () => {
  it('is closed to anyone but an admin, on every method', async () => {
    const { call } = setup()
    const { body } = await call(onRequestPost, KEYED)
    for (const handler of [onRequestGet, onRequestPost, onRequestPut, onRequestDelete, onRequestNewKey]) {
      expect((await call(handler, handler === onRequestGet ? undefined : KEYED, body.place.id, SERVICE)).status).toBe(403)
    }
  })

  it('starts empty, and sends a key once without storing it', async () => {
    const { call, sqlite, db } = setup()
    expect((await call(onRequestGet)).body.places).toEqual([])
    const made = await call(onRequestPost, KEYED)
    expect(made.status).toBe(201)
    expect(made.cache).toBe('private, no-store')
    const key = made.body.key!
    expect(key).toMatch(/^tvo_[A-Za-z0-9_-]{43}$/)
    expect((await placeByKey(db, key))?.name).toBe('Meteora')
    const listed = await call(onRequestGet)
    expect(listed.body.places[0]).toMatchObject({ name: 'Meteora', keyHint: key.slice(-4), today: { neurons: 0, questions: 0 } })
    const everything = JSON.stringify([listed.body, sqlite.prepare('SELECT * FROM orbit_places').all(), sqlite.prepare('SELECT * FROM audit_events').all()])
    expect(everything).not.toContain(key)
    expect(JSON.stringify(listed.body)).not.toContain('hash')
  })

  it('gives a website no key and finds it by its exact address', async () => {
    const { call, db } = setup()
    const made = await call(onRequestPost, { ...SITE, origin: 'https://WWW.example.org' })
    expect(made.body.key).toBeUndefined()
    expect((await placeByOrigin(db, 'https://www.example.org'))?.name).toBe('A site')
    expect(await placeByOrigin(db, 'https://example.org')).toBeNull()
    expect((await call(onRequestNewKey, undefined, made.body.place.id)).status).toBe(404)
  })

  it.each([
    ['name', { ...KEYED, name: ' ' }],
    ['name', { ...KEYED, name: 'Two\nlines' }],
    ['kind', { ...KEYED, kind: 'robot' }],
    ['dailyLimit', { ...KEYED, dailyLimit: 999 }],
    ['dailyLimit', { ...KEYED, dailyLimit: '3000' }],
    ['enabled', { ...KEYED, enabled: 'yes' }],
    ['origin', { ...KEYED, origin: 'https://www.example.org' }],
    ['origin', { ...SITE, origin: 'https://*.example.org' }],
    ['origin', { ...SITE, origin: 'file:' }],
    ['origin', { ...SITE, origin: 'https://www.example.org:443' }],
    ['origin', { ...SITE, origin: 'http://www.example.org' }],
  ])('refuses a bad %s', async (field, body) => {
    const { call } = setup()
    const res = await call(onRequestPost, body)
    expect(res.status).toBe(400)
    expect(res.body.errors?.map(e => e.field)).toEqual([field])
  })

  it('refuses a name or an address another place has', async () => {
    const { call } = setup()
    await call(onRequestPost, SITE)
    expect((await call(onRequestPost, { ...KEYED, name: 'a SITE' })).body.errors?.[0]).toMatchObject({ field: 'name', code: 'taken' })
    expect((await call(onRequestPost, { ...SITE, name: 'Other' })).body.errors?.[0]).toMatchObject({ field: 'origin', code: 'taken' })
  })

  it('changes a limit and the switch, keeping the key', async () => {
    const { call, db } = setup()
    const { body } = await call(onRequestPost, KEYED)
    const res = await call(onRequestPut, { name: 'Meteora', dailyLimit: 1000, enabled: false }, body.place.id)
    expect(res.body.place).toMatchObject({ kind: 'key', dailyLimit: 1000, enabled: false })
    expect((await placeByKey(db, body.key!))?.enabled).toBe(false)
    expect(await holdBudget(db, body.place.id, utcDay())).toBe(false)
    // Left out, the switch must not go back on.
    expect((await call(onRequestPut, { name: 'Meteora', dailyLimit: 2000 }, body.place.id)).body.errors?.[0]).toMatchObject({ field: 'enabled' })
    expect((await call(onRequestPut, KEYED, 'GONE')).status).toBe(404)
  })

  it('stops an old key when it is replaced, and every key when the place is removed', async () => {
    const { call, db, sqlite } = setup()
    const first = (await call(onRequestPost, KEYED)).body
    const second = (await call(onRequestNewKey, undefined, first.place.id)).body
    expect(await placeByKey(db, first.key!)).toBeNull()
    expect(await placeByKey(db, second.key!)).not.toBeNull()
    await holdBudget(db, first.place.id, utcDay())
    expect((await call(onRequestDelete, undefined, first.place.id)).status).toBe(200)
    expect(await placeByKey(db, second.key!)).toBeNull()
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM orbit_usage').get()).toEqual({ n: 0 })
    expect((await call(onRequestDelete, undefined, first.place.id)).status).toBe(404)
    expect(sqlite.prepare(`SELECT action FROM audit_events WHERE subject_kind = 'orbit_place' ORDER BY rowid`).all()).toEqual(
      ['orbit_place.create', 'orbit_place.new_key', 'orbit_place.delete'].map(action => ({ action })),
    )
  })

  it('says which migration is missing', async () => {
    const { call, sqlite } = setup()
    sqlite.exec('DROP TABLE orbit_usage; DROP TABLE orbit_places')
    expect(await call(onRequestGet)).toMatchObject({ status: 503, body: { error: 'migration_missing' } })
  })
})

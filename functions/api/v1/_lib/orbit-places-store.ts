// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The `orbit_places` list and its daily spending (0064,
 * `docs/ORBIT_EVERYWHERE_PLAN.md`). Pure data access: who may write is
 * the publisher route's job, and what a caller may ask is
 * `functions/api/v1/orbit/ask.ts`'s.
 *
 * **The limit is enforced in one SQL statement.** {@link holdBudget}
 * sets aside more than a question can cost, and only if that still
 * fits, so two questions arriving together cannot both take the last of
 * a budget. {@link settleBudget} hands back what was not used. An
 * isolate that dies between the two leaves the hold spent: the budget
 * fails toward stopping, never toward overspending.
 */

import type { PublisherRow } from './publisher-store'
import { newUlid } from './ulid'
import { ORBIT_ASK_HOLD, MAX_ORBIT_PLACES, type OrbitPlace, type OrbitPlaceFieldError, type OrbitPlaceInput, type OrbitPlaceKind } from '../../../../src/types/orbit-places'

/** `tvo_` so a leaked key can be recognized; 32 random bytes after it. */
const KEY_PREFIX = 'tvo_'
const KEY_RE = /^tvo_[A-Za-z0-9_-]{43}$/

interface PlaceRow {
  id: string
  name: string
  kind: OrbitPlaceKind
  origin: string | null
  key_hint: string | null
  daily_limit: number
  enabled: number
}

/** True for the error a database without 0064 gives. Nothing broader, so
 *  a one-off failure is never read as "no place is listed". */
export function isMissingOrbitPlaces(err: unknown): boolean {
  return err instanceof Error && /no such table:?[^\n]*orbit_(?:places|usage)/i.test(err.message)
}

/** The UTC day, which is when Cloudflare's free allowance resets. */
export function utcDay(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function newKey(): Promise<{ key: string; hash: string; hint: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const key = KEY_PREFIX + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return { key, hash: await sha256Hex(key), hint: key.slice(-4) }
}

// ----- Who is asking -----

export interface AskingPlace {
  id: string
  name: string
  kind: OrbitPlaceKind
  enabled: boolean
}

const ASKING = 'SELECT id, name, kind, enabled FROM orbit_places'

function asking(row: PlaceRow | null): AskingPlace | null {
  return row ? { id: row.id, name: row.name, kind: row.kind, enabled: row.enabled === 1 } : null
}

/** The place a key belongs to. A key is 256 random bits, so finding its
 *  hash by index gives a guesser nothing to time. */
export async function placeByKey(db: D1Database, key: string): Promise<AskingPlace | null> {
  if (!KEY_RE.test(key)) return null
  return asking(await db.prepare(`${ASKING} WHERE key_hash = ? AND kind = 'key'`).bind(await sha256Hex(key)).first<PlaceRow>())
}

export async function placeByOrigin(db: D1Database, origin: string): Promise<AskingPlace | null> {
  if (!origin.startsWith('https://') || origin.length > 300) return null
  return asking(await db.prepare(`${ASKING} WHERE origin = ? AND kind = 'site'`).bind(origin).first<PlaceRow>())
}

// ----- Spending -----

/** Set one question's hold aside, or say there is no room for it. Reads
 *  the limit and the switch in the same statement, so a place turned off
 *  a moment ago is refused here too. */
export async function holdBudget(db: D1Database, placeId: string, day: string): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO orbit_usage (place_id, day, neurons, questions)
       SELECT id, ?, ?, 1 FROM orbit_places WHERE id = ? AND enabled = 1 AND daily_limit >= ?
       ON CONFLICT(place_id, day) DO UPDATE
          SET neurons = neurons + excluded.neurons, questions = questions + 1
        WHERE neurons + excluded.neurons <= (SELECT daily_limit FROM orbit_places WHERE id = excluded.place_id)`,
    )
    .bind(day, ORBIT_ASK_HOLD, placeId, ORBIT_ASK_HOLD)
    .run()
  return result.meta.changes > 0
}

/** Replace a hold with what the question really cost. */
export async function settleBudget(db: D1Database, placeId: string, day: string, used: number): Promise<void> {
  await db
    .prepare('UPDATE orbit_usage SET neurons = MAX(0, neurons + ?) WHERE place_id = ? AND day = ?')
    .bind(Math.ceil(used) - ORBIT_ASK_HOLD, placeId, day)
    .run()
}

// ----- The admin's list -----

const LIST = `SELECT p.id, p.name, p.kind, p.origin, p.key_hint, p.daily_limit, p.enabled,
                     COALESCE(u.neurons, 0) AS neurons, COALESCE(u.questions, 0) AS questions
                FROM orbit_places p LEFT JOIN orbit_usage u ON u.place_id = p.id AND u.day = ?`

function toPlace(row: PlaceRow & { neurons: number; questions: number }): OrbitPlace {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    origin: row.origin,
    keyHint: row.key_hint,
    dailyLimit: row.daily_limit,
    enabled: row.enabled === 1,
    today: { neurons: row.neurons, questions: row.questions },
  }
}

export async function listOrbitPlaces(db: D1Database): Promise<OrbitPlace[]> {
  const result = await db.prepare(`${LIST} ORDER BY lower(p.name)`).bind(utcDay()).all<Parameters<typeof toPlace>[0]>()
  return (result.results ?? []).map(toPlace)
}

export async function getOrbitPlace(db: D1Database, id: string): Promise<OrbitPlace | null> {
  const row = await db.prepare(`${LIST} WHERE p.id = ?`).bind(utcDay(), id).first<Parameters<typeof toPlace>[0]>()
  return row ? toPlace(row) : null
}

/** A unique index's refusal as a field error, or null for anything else. */
function takenField(err: unknown): OrbitPlaceFieldError | null {
  const message = err instanceof Error ? err.message : ''
  if (!/UNIQUE constraint failed/i.test(message)) return null
  if (/origin/.test(message)) return { field: 'origin', code: 'taken', message: 'Another place has this address.' }
  if (/name/.test(message)) return { field: 'name', code: 'taken', message: 'Another place has this name.' }
  return null
}

export type OrbitPlaceWrite = { ok: true; place: OrbitPlace; key?: string } | { ok: false; errors: OrbitPlaceFieldError[] }

/** Add a place. `key` is in the result of a `key` place, this once. */
export async function createOrbitPlace(db: D1Database, publisher: PublisherRow, input: OrbitPlaceInput): Promise<OrbitPlaceWrite> {
  const secret = input.kind === 'key' ? await newKey() : null
  const id = newUlid()
  const now = new Date().toISOString()
  try {
    const result = await db
      .prepare(
        `INSERT INTO orbit_places
           (id, name, kind, origin, key_hash, key_hint, daily_limit, enabled, created_by, created_at, updated_by, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM orbit_places) < ?`,
      )
      .bind(
        id, input.name, input.kind, input.origin, secret?.hash ?? null, secret?.hint ?? null,
        input.dailyLimit, input.enabled ? 1 : 0, publisher.id, now, publisher.id, now, MAX_ORBIT_PLACES,
      )
      .run()
    if (result.meta.changes === 0) {
      return { ok: false, errors: [{ field: 'body', code: 'too_many', message: `List at most ${MAX_ORBIT_PLACES} places.` }] }
    }
  } catch (err) {
    const taken = takenField(err)
    if (taken) return { ok: false, errors: [taken] }
    throw err
  }
  const place = (await getOrbitPlace(db, id))!
  return secret ? { ok: true, place, key: secret.key } : { ok: true, place }
}

/** Replace a place's name, address, limit and switch. Null if it is gone. */
export async function updateOrbitPlace(db: D1Database, publisher: PublisherRow, id: string, input: OrbitPlaceInput): Promise<OrbitPlaceWrite | null> {
  try {
    await db
      .prepare('UPDATE orbit_places SET name = ?, origin = ?, daily_limit = ?, enabled = ?, updated_by = ?, updated_at = ? WHERE id = ?')
      .bind(input.name, input.origin, input.dailyLimit, input.enabled ? 1 : 0, publisher.id, new Date().toISOString(), id)
      .run()
  } catch (err) {
    const taken = takenField(err)
    if (taken) return { ok: false, errors: [taken] }
    throw err
  }
  const place = await getOrbitPlace(db, id)
  return place ? { ok: true, place } : null
}

/** Give a `key` place a new key. The old one stops at once. Null if there
 *  is no such place or it has no key. */
export async function replaceOrbitPlaceKey(db: D1Database, publisher: PublisherRow, id: string): Promise<{ place: OrbitPlace; key: string } | null> {
  const secret = await newKey()
  const result = await db
    .prepare(`UPDATE orbit_places SET key_hash = ?, key_hint = ?, updated_by = ?, updated_at = ? WHERE id = ? AND kind = 'key'`)
    .bind(secret.hash, secret.hint, publisher.id, new Date().toISOString(), id)
    .run()
  if (result.meta.changes === 0) return null
  const place = await getOrbitPlace(db, id)
  return place ? { place, key: secret.key } : null
}

/** Remove a place and its counts. False if it was already gone. */
export async function deleteOrbitPlace(db: D1Database, id: string): Promise<boolean> {
  const [, removed] = await db.batch([
    db.prepare('DELETE FROM orbit_usage WHERE place_id = ?').bind(id),
    db.prepare('DELETE FROM orbit_places WHERE id = ?').bind(id),
  ])
  return removed.meta.changes > 0
}

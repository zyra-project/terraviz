// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A daily cap on what one address can spend through this site's own Orbit
 * chat (`/api/v1/orbit/ask`), in neurons, the unit Workers AI bills. Every
 * other place has a limit of its own (`v1/_lib/orbit-places-store.ts`).
 *
 * The per-minute limit is counted in memory on each isolate, so without
 * this one script could use up the node's whole day. A caller with many
 * addresses still gets a cap for each.
 *
 * **No address is stored.** A caller is counted in one of 4,096 buckets,
 * drawn from a hash of the day and the address, so about a million IPv4
 * addresses share each one, and a different million tomorrow. The price
 * is that two visitors can land in one bucket and share its cap for a
 * day. More buckets would make that rarer and the number more telling;
 * don't store the hash itself, which could be matched to an address by
 * trying every one. `PREVIEW_SIGNING_KEY`, when the node has one, keys
 * the hash, so a caller cannot work out which address shares a chosen
 * visitor's bucket and fill it.
 *
 * **Charged before the model runs**, at more than nearly any answer
 * costs, and set right after ({@link settleDay}). An isolate that dies in
 * between leaves the charge standing.
 *
 * **Fails open.** With no database, no 0065 or a failed write, the chat
 * answers as it did before there was a cap.
 */

import { clientRateKey } from './client-rate-key'

const BUCKETS = 4096

/** About 65 to 75 questions, and half of the free plan's 10,000 a day. */
export const DEFAULT_DAILY_CAP = 5_000

export interface ChatCapEnv {
  CATALOG_DB?: D1Database
  /** Neurons a day for one address; `0` turns the cap off. */
  ORBIT_ADDRESS_DAILY_NEURONS?: string
  PREVIEW_SIGNING_KEY?: string
}

/** The node's cap. Anything but a whole number is the default, so a typo
 *  cannot turn it off. */
export function dailyCap(env: ChatCapEnv): number {
  const raw = env.ORBIT_ADDRESS_DAILY_NEURONS?.trim() ?? ''
  return /^\d{1,9}$/.test(raw) ? Number(raw) : DEFAULT_DAILY_CAP
}

/** The bucket an address is counted in on a day. */
export async function bucketFor(address: string, day: string, secret = ''): Promise<number> {
  const text = JSON.stringify(['chat-daily-cap', secret, day, clientRateKey(address)])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return new DataView(digest).getUint16(0) % BUCKETS
}

/**
 * Charge a request to its caller's day. False when the cap has no room
 * for it, and then nothing is charged, so a smaller one may still fit.
 * One statement checks and adds, so requests arriving together cannot
 * all take the last of a day.
 */
export async function chargeDay(env: ChatCapEnv, address: string, neurons: number, now: Date = new Date()): Promise<boolean> {
  const cap = dailyCap(env)
  const db = env.CATALOG_DB
  if (cap === 0 || !db) return true
  const day = now.toISOString().slice(0, 10)
  try {
    const bucket = await bucketFor(address, day, env.PREVIEW_SIGNING_KEY)
    const [, charged] = await db.batch([
      db.prepare('DELETE FROM chat_daily_usage WHERE day < ?').bind(day),
      db
        .prepare(
          `INSERT INTO chat_daily_usage (day, bucket, neurons) SELECT ?, ?, ? WHERE ? <= ?
           ON CONFLICT(day, bucket) DO UPDATE SET neurons = neurons + excluded.neurons
            WHERE neurons + excluded.neurons <= ?`,
        )
        .bind(day, bucket, neurons, neurons, cap, cap),
    ])
    return charged.meta.changes > 0
  } catch (err) {
    console.warn('[chat] the daily cap could not be counted:', err instanceof Error ? err.message : 'UnknownError')
    return true
  }
}

/** Add what an answer cost beyond its charge, or with a negative number
 *  hand back what it did not use. A long question in a script with many
 *  tokens a letter can cost more than the charge. A failure leaves the
 *  charge standing. `now` is the charge's own
 *  time, so an answer that ends after midnight is not handed to the new
 *  day. */
export async function settleDay(env: ChatCapEnv, address: string, neurons: number, now: Date): Promise<void> {
  const db = env.CATALOG_DB
  const change = Math.ceil(neurons)
  if (dailyCap(env) === 0 || !db || change === 0) return
  const day = now.toISOString().slice(0, 10)
  const bucket = await bucketFor(address, day, env.PREVIEW_SIGNING_KEY)
  await db.prepare('UPDATE chat_daily_usage SET neurons = MAX(0, neurons + ?) WHERE day = ? AND bucket = ?').bind(change, day, bucket).run()
}

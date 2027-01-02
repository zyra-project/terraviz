// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A daily cap on what one address can spend through Orbit's chat
 * (`/api/chat/completions`), in neurons, the unit Workers AI bills.
 *
 * The chat runs the instructions its caller sends, and the per-minute
 * limit is counted in memory on each isolate, so one script could use up
 * the node's whole day. This caps the damage. It does not close the gap:
 * a caller with many addresses gets a cap for each.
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
 * **An estimate, charged before the model runs.** A streamed reply's real
 * cost is known only after it ends, and a caller who hangs up would skip
 * a charge made then. It is a usual cost, not a ceiling: text chosen to
 * make more tokens per byte is undercharged, up to about four times on
 * the input.
 *
 * **Fails open.** With no database, no 0065 or a failed write, the chat
 * answers as it did before there was a cap.
 */

import { clientRateKey } from './client-rate-key'

const BUCKETS = 4096

/** About 11 to 23 questions (a first request is about 215, and a question
 *  that uses a tool about 450), and half of the free plan's 10,000 a day. */
export const DEFAULT_DAILY_CAP = 5_000

// Neurons per token, in and out, from
// developers.cloudflare.com/workers-ai/platform/pricing (read 2027-01-02).
// The caller picks the model, so each is charged at its own rate; one not
// listed, as the 70B models are not, is charged at theirs, the dearest the
// chat offers.
const DEAREST = { in: 0.026668, out: 0.204805 }
const RATES: Record<string, { in: number; out: number }> = {
  '@cf/meta/llama-4-scout-17b-16e-instruct': { in: 0.024545, out: 0.077273 },
  '@cf/meta/llama-3.1-8b-instruct': { in: 0.025608, out: 0.075147 },
  '@cf/meta/llama-3.2-3b-instruct': { in: 0.004625, out: 0.030475 },
  '@cf/meta/llama-3.2-11b-vision-instruct': { in: 0.00441, out: 0.061493 },
}
const BYTES_PER_TOKEN = 4
/** A rough figure on the high side. */
const NEURONS_PER_IMAGE = 50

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

/** About what a request costs. `textBytes` leaves images out. */
export function estimateNeurons(model: string, textBytes: number, images: number, maxTokens: number): number {
  const rate = Object.hasOwn(RATES, model) ? RATES[model] : DEAREST
  return Math.ceil((textBytes / BYTES_PER_TOKEN) * rate.in + images * NEURONS_PER_IMAGE + maxTokens * rate.out)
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
  if (neurons > cap) return false
  const day = now.toISOString().slice(0, 10)
  try {
    const bucket = await bucketFor(address, day, env.PREVIEW_SIGNING_KEY)
    const [, charged] = await db.batch([
      db.prepare('DELETE FROM chat_daily_usage WHERE day < ?').bind(day),
      db
        .prepare(
          `INSERT INTO chat_daily_usage (day, bucket, neurons) VALUES (?, ?, ?)
           ON CONFLICT(day, bucket) DO UPDATE SET neurons = neurons + excluded.neurons
            WHERE neurons + excluded.neurons <= ?`,
        )
        .bind(day, bucket, neurons, cap),
    ])
    return charged.meta.changes > 0
  } catch (err) {
    console.warn('[chat] the daily cap could not be counted:', err instanceof Error ? err.message : 'UnknownError')
    return true
  }
}

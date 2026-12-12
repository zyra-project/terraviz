// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The key an in-memory per-caller rate limiter should count by, from a
 * `CF-Connecting-IP` value.
 *
 * Keyed on the raw address, a limit does nothing against an IPv6 client:
 * a home line or a VPS is handed a whole /64 and can send every request
 * from a new address in it. So an IPv6 address is keyed by its /64,
 * whatever its spelling. An IPv4-mapped address (`::ffff:a.b.c.d`) is one
 * IPv4 client, and every such address shares the /64 `0:0:0:0`, so it is
 * keyed as the IPv4 address it carries rather than putting all of them in
 * one bucket. An IPv4 address is keyed as it is. Anything that will not
 * parse is `unknown`, one shared bucket, which fails toward limiting.
 *
 * Written for the federation feed's limiter and moved here when the voice
 * routes needed it too, so the two cannot drift.
 */
export function clientRateKey(address: string): string {
  if (!address.includes(':')) return address
  try {
    const host = new URL(`http://[${address}]/`).hostname.slice(1, -1)
    const [left, right = ''] = host.split('::')
    const prefix = left ? left.split(':') : []
    const suffix = right ? right.split(':') : []
    const groups = host.includes('::') ? [...prefix, ...Array(8 - prefix.length - suffix.length).fill('0'), ...suffix] : prefix
    if (groups.length !== 8) return 'unknown'
    const words = groups.map(group => parseInt(group, 16))
    if (words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff) {
      return [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff].join('.')
    }
    return words.slice(0, 4).map(word => word.toString(16)).join(':') + '::/64'
  } catch { return 'unknown' }
}

// --- The limiter that counts by that key ---------------------------------
// In memory and per isolate, so it bounds one caller's pace on one
// isolate rather than across the edge: a floor, not a quota. Moved here
// from the voice routes when `/api/chat/completions` needed it, for the
// reason `clientRateKey` was: so the routes cannot drift.

interface RateEntry { count: number; resetAt: number }
export const RATE_WINDOW_MS = 60_000
/** The most callers one limiter holds before it drops the oldest. */
export const RATE_MAP_MAX = 10_000

/**
 * `limit` requests per caller per `windowMs` (a minute unless given). A
 * caller is `clientRateKey(ip)`, not the raw address: keyed raw, an IPv6
 * client rotating through its /64 never tripped the limit, and grew the
 * map by one entry per request. So devices sharing one IPv6 /64 now share
 * one count, as devices behind one IPv4 NAT always have.
 *
 * Every window in one limiter is the same length, so inserting in
 * arrival order keeps the map in expiry order and the sweep can stop at
 * the first live entry. Under a steady clock the sweep has already removed a
 * restarting entry, since everything ahead of an expired entry has
 * expired too; deleting it first is what keeps the order when the clock
 * steps back. The hard cap is the federation feed's: past it the oldest
 * caller is dropped, which costs that caller its count rather than
 * costing the isolate its memory.
 */
export function makeRateLimiter(limit: number, windowMs: number = RATE_WINDOW_MS) {
  const map = new Map<string, RateEntry>()
  return function isRateLimited(ip: string, now: number = Date.now()): boolean {
    const key = clientRateKey(ip)
    const entry = map.get(key)
    if (!entry || now > entry.resetAt) {
      if (entry) map.delete(key)
      for (const [k, v] of map) {
        if (now <= v.resetAt) break
        map.delete(k)
      }
      if (map.size >= RATE_MAP_MAX) map.delete(map.keys().next().value!)
      map.set(key, { count: 1, resetAt: now + windowMs })
      return false
    }
    entry.count++
    return entry.count > limit
  }
}

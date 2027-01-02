// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The places outside this site that may use this node's Orbit
 * (`docs/ORBIT_EVERYWHERE_PLAN.md`): the shape the publisher API
 * (`functions/`) and the portal's card (`src/`) share, and the checks
 * both run. Mirrors `node-embedding.ts`.
 *
 * Two kinds, because two kinds of caller can prove different things:
 *
 * - `site` — a website with no server of its own. Its visitors'
 *   browsers ask directly, and the browser states the page's `Origin`.
 *   That stops other websites, not a program that writes its own
 *   headers, so what bounds a site's cost is its daily limit.
 * - `key`  — a server (Meteora) or a script (Second Life) that can keep
 *   a secret. The key is made by the node and shown once.
 *
 * A node that never listed a place answers nobody: unlike embedding,
 * whose default is open, every answer here spends the node's AI
 * allowance.
 */

import { validateEmbedOrigin } from './node-embedding'

export const ORBIT_PLACE_KINDS = ['site', 'key'] as const
export type OrbitPlaceKind = (typeof ORBIT_PLACE_KINDS)[number]

/** The most places one node may list. */
export const MAX_ORBIT_PLACES = 50
export const ORBIT_PLACE_NAME_MAX_LEN = 60

/**
 * What one question sets aside before the AI is asked, in neurons: more
 * than the longest one can cost. What it did not use is handed back. So
 * a question is refused once less than this is left, and as many can be
 * answered at once as holds fit: the lowest limit allows three.
 */
export const ORBIT_ASK_HOLD = 300
export const ORBIT_LIMIT_MIN = 1_000
export const ORBIT_LIMIT_MAX = 1_000_000
/** What the card offers a new place. */
export const ORBIT_LIMIT_DEFAULT = 2_000
/** About what one question costs, for the card's "about N questions". */
export const ORBIT_NEURONS_PER_QUESTION = 45

/** A place as the publisher API returns it. Never its key or its hash. */
export interface OrbitPlace {
  id: string
  name: string
  kind: OrbitPlaceKind
  /** The website's address; null for a `key` place. */
  origin: string | null
  /** The key's last four characters; null for a `site` place. */
  keyHint: string | null
  /** Neurons a UTC day. */
  dailyLimit: number
  enabled: boolean
  /** Spent and asked so far this UTC day. */
  today: { neurons: number; questions: number }
}

/** What a write sets. `kind` is fixed when the place is made. */
export interface OrbitPlaceInput {
  name: string
  kind: OrbitPlaceKind
  origin: string | null
  dailyLimit: number
  enabled: boolean
}

export interface OrbitPlaceFieldError {
  field: string
  code: string
  message: string
}

/**
 * An address a browser can send as `Origin`, held to the embedding
 * list's grammar and then to one exact site: no wildcard, since each
 * address spends this budget; no `file:`, whose pages all send the same
 * `Origin: null`; and no default port, which no browser sends.
 */
export function validateOrbitOrigin(raw: unknown): { ok: true; value: string } | { ok: false; code: string; message: string } {
  const result = validateEmbedOrigin(raw)
  if (!result.ok) return result
  if (!result.value.startsWith('https://') || result.value.includes('*')) {
    return { ok: false, code: 'exact_site', message: 'Enter one exact address, such as https://www.example.org.' }
  }
  if (new URL(result.value).origin !== result.value) {
    return { ok: false, code: 'default_port', message: 'Remove :443, which browsers leave out.' }
  }
  return result
}

/**
 * Check a place from a request body, reporting every problem at once.
 * `kind` is the stored one on an update and is then not read from the
 * body, and `enabled` is then required: left out of a change to the
 * limit, it must not turn a place back on.
 */
export function validateOrbitPlaceInput(
  raw: unknown,
  kind?: OrbitPlaceKind,
): { ok: true; value: OrbitPlaceInput } | { ok: false; errors: OrbitPlaceFieldError[] } {
  const body = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const errors: OrbitPlaceFieldError[] = []
  const bad = (field: string, code: string, message: string): void => void errors.push({ field, code, message })

  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name) bad('name', 'required', 'Name the place.')
  else if (name.length > ORBIT_PLACE_NAME_MAX_LEN) bad('name', 'too_long', `A name can be at most ${ORBIT_PLACE_NAME_MAX_LEN} characters.`)
  // The name is read to the AI as part of its instructions, on one line.
  else if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) bad('name', 'invalid', 'Remove the line breaks or hidden characters.')

  const resolvedKind = kind ?? ORBIT_PLACE_KINDS.find(k => k === body.kind)
  if (!resolvedKind) bad('kind', 'invalid', '`kind` must be `site` or `key`.')

  let origin: string | null = null
  if (resolvedKind === 'site') {
    const result = validateOrbitOrigin(body.origin)
    if (result.ok) origin = result.value
    else bad('origin', result.code, result.message)
  } else if (resolvedKind === 'key' && body.origin != null) {
    bad('origin', 'unexpected', 'A place with a key has no address.')
  }

  const dailyLimit = body.dailyLimit
  const limitOk =
    typeof dailyLimit === 'number' && Number.isInteger(dailyLimit) && dailyLimit >= ORBIT_LIMIT_MIN && dailyLimit <= ORBIT_LIMIT_MAX
  if (!limitOk) bad('dailyLimit', 'out_of_range', `The daily limit must be a whole number from ${ORBIT_LIMIT_MIN} to ${ORBIT_LIMIT_MAX}.`)

  const enabled = kind ? body.enabled : (body.enabled ?? true)
  if (typeof enabled !== 'boolean') bad('enabled', 'invalid', '`enabled` must be true or false.')

  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: { name, kind: resolvedKind!, origin, dailyLimit: dailyLimit as number, enabled: enabled as boolean },
  }
}

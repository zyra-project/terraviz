// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

// doc-exempt: test infrastructure, not an app module — the portal's
// companion to src/test-utils.ts, imported only by tests.

import { fetchFeatures, resetFeaturesCache } from './features'
import type { FeatureMap } from '../../types/node-features'

/**
 * Prime the portal's feature-toggle cache from a stub, so a page that
 * reads the toggles never sends `GET /api/v1/publish/node-settings`.
 *
 * Every gated page calls `fetchFeatures()` first thing, with no
 * injected fetch, and the result is cached at module level. A test file
 * that never primed the cache sent that read on its first render, the
 * test-setup network guard refused it, and the fail-open path cached
 * all-on for the rest of the file. Priming gives the same all-on map —
 * `normalizeFeatures` treats a missing key as enabled — without the
 * request, and without the first test of a file behaving differently
 * from the rest.
 *
 * Call it from `beforeEach`. Pass `{ key: false }` to turn a feature
 * off; anything not named stays on. A test that primes its own map
 * afterwards (`resetFeaturesCache()` then `fetchFeatures({ fetchFn })`)
 * still wins, and its `resetFeaturesCache()` in a `finally` is undone
 * by the next test's prime.
 */
export async function primeFeatures(features: Partial<FeatureMap> = {}): Promise<FeatureMap> {
  resetFeaturesCache()
  return fetchFeatures({
    fetchFn: async () =>
      new Response(JSON.stringify({ features }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  })
}

/**
 * Stub for a page's `GET /api/v1/publish/me` role gate, answering with
 * `role`.
 *
 * The gates are fire-and-forget: the page's render resolves before its
 * gate does. A gate's last step reads `role` off the parsed body and
 * acts on it in the same synchronous callback, so once `role` has been
 * read the gate has finished — `gateDone` is the signal to wait for,
 * with `until()` from src/test-utils.ts. It cannot be true before the
 * gate has run. The body is handed back as an object rather than
 * serialized, because `JSON.stringify` would read the getter itself.
 *
 * `fetchFn` is a plain function, not a `vi.fn`, so this file stays free
 * of test-runner imports; wrap it in `vi.fn` to assert on its calls.
 */
export function meFetch(role: string): {
  fetchFn: typeof fetch
  gateDone: () => boolean
  calls: () => number
} {
  let roleReads = 0
  let calls = 0
  const body = {
    get role() {
      roleReads++
      return role
    },
  }
  const fetchFn = (async () => {
    calls++
    return {
      ok: true,
      status: 200,
      type: 'basic',
      json: async () => body,
      text: async () => JSON.stringify({ role }),
    } as unknown as Response
  }) as typeof fetch
  return { fetchFn, gateDone: () => roleReads > 0, calls: () => calls }
}

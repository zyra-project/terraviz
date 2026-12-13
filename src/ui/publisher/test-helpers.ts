// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

// doc-exempt: test infrastructure, not an app module — the portal's
// companion to src/test-utils.ts, imported only by tests.

import { fetchFeatures, resetFeaturesCache } from './features'
import { overrideDataNoticeLibraryFetch } from './data-notice-library'
import type { DataNoticeEntry, DataNoticeOptions } from './types'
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
 *
 * It also answers the pages' data-notice library read with an empty
 * library (`data-notice-library.ts`), the state of every node before an
 * admin creates a notice, so a page test sends no request for that
 * either. Call {@link primeDataNotices} afterwards to give one.
 */
export async function primeFeatures(features: Partial<FeatureMap> = {}): Promise<FeatureMap> {
  primeDataNotices({ notices: [] })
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

/** A library entry for tests: GSL's seed wording (the plan's Phase 1
 *  *Seed data*), the default, with the fields overridable. */
export function noticeEntry(overrides: Partial<DataNoticeEntry> = {}): DataNoticeEntry {
  return {
    id: 'NOTICE-GSL',
    label: 'RESEARCH PURPOSES ONLY',
    text:
      'PLEASE NOTE: This dataset is for RESEARCH PURPOSES ONLY. It should not be used to make decisions ' +
      'related to the safety of life and property. There is NO GUARANTEE that the data will be updated ' +
      'or that this product will continue to be available.',
    lang: 'en',
    icon: 'research',
    isDefault: true,
    usage: 0,
    createdBy: 'PUB-ADMIN',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedBy: 'PUB-ADMIN',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * Answer the data-notice library read (`fetchDataNoticeLibrary` with no
 * injected fetch) from a stub: the entries, the undecided count and the
 * node's options. `null` answers 503 `migration_missing`, a node
 * without 0062. Returns a counter of the requests it answered.
 */
export function primeDataNotices(
  library: {
    notices: DataNoticeEntry[]
    undecidedDatasets?: number
    options?: Partial<DataNoticeOptions>
    /** What `GET /me` answers, for a surface that explains a choice by
     *  role. Defaults to `admin`. */
    role?: string
  } | null,
): { calls: () => number } {
  let calls = 0
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  overrideDataNoticeLibraryFetch((async (input: RequestInfo | URL) => {
    calls++
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/publish/me')) return json(200, { role: library?.role ?? 'admin' })
    if (url.includes('/node-settings')) {
      if (!library) return json(200, { features: {}, updatedBy: null, updatedAt: null })
      return json(200, {
        features: {},
        dataNotices: { undecided: 'none', output: 'allow', ...library.options },
        updatedBy: null,
        updatedAt: null,
      })
    }
    if (!library) return json(503, { error: 'migration_missing', message: 'Apply catalog migration 0062.' })
    return json(200, { notices: library.notices, undecidedDatasets: library.undecidedDatasets ?? 0 })
  }) as typeof fetch)
  return { calls: () => calls }
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../../analytics', () => ({
  emit: vi.fn(),
}))

import { emit } from '../../analytics'
import {
  bootPublisherPortal,
  teardownPublisherPortal,
  routeForPath,
} from './index'
import { resetFeaturesCache } from './features'
import { until } from '../../test-utils'

describe('routeForPath', () => {
  it.each<[string, ReturnType<typeof routeForPath>]>([
    ['/publish', 'overview'],
    ['/publish/', 'overview'],
    ['/publish/overview', 'overview'],
    ['/publish/me', 'me'],
    ['/publish/me/', 'me'],
    ['/publish/datasets', 'datasets'],
    ['/publish/datasets/abc-123', 'datasets'],
    ['/publish/tours', 'tours'],
    ['/publish/import', 'import'],
    ['/publish/analytics', 'analytics'],
    ['/publish/feedback', 'feedback'],
    ['/publish/anything-else', 'unknown'],
    ['/publish/random/path', 'unknown'],
  ])('maps %s → %s', (path, expected) => {
    expect(routeForPath(path)).toBe(expected)
  })
})

const DISPLAY_NAME = 'Test Publisher'

/** The test-setup network guard, captured before any test stubs it. */
const networkGuard = globalThis.fetch

/** Bodies for the reads a boot makes: the sidebar's chrome probe
 *  (`/me`, the org name, the feature toggles) and the pages these tests
 *  land on. `NOT_FOUND` answers 404, which a page renders as its
 *  not-found state — the dataset these tests open does not exist. */
const NOT_FOUND = Symbol('404')
const ROUTES: Record<string, unknown> = {
  '/api/v1/publish/me': {
    id: 'PUB1',
    email: 'publisher@example.org',
    display_name: DISPLAY_NAME,
    affiliation: null,
    role: 'author',
    is_admin: false,
    status: 'active',
    created_at: '2026-01-01T00:00:00.000Z',
  },
  '/api/v1/node-profile': { profile: null },
  '/api/v1/publish/node-settings': { features: {} },
  // The data-notice library, read by the datasets list, the detail page
  // and the dataset form: empty, so they render as before notices.
  '/api/v1/publish/data-notices': { notices: [], undecidedDatasets: 0 },
  '/api/v1/publish/tours': { tours: [], next_cursor: null },
  '/api/v1/publish/datasets/abc-123': NOT_FOUND,
}

/**
 * Stands in for the network, which the boot reaches through the global
 * `fetch`: it has no injection seam, and neither do the pages it routes
 * to. Unstubbed, every one of these reads was refused by the test-setup
 * guard. A path not in `ROUTES` still goes to the guard, so a read the
 * boot gains later is refused and named rather than quietly answered.
 *
 * `unread` counts answered bodies whose read has not settled — every
 * read here goes through `publisherGet`, whose last async step on a 200
 * is reading the body.
 */
function stubNetwork(): { unread: () => number } {
  let unread = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const body = ROUTES[new URL(url, 'http://localhost').pathname]
      if (body === undefined) return networkGuard(input, init)
      if (body === NOT_FOUND) return new Response('{}', { status: 404 })
      const res = new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
      unread++
      let counted = false
      const settle = <T>(read: Promise<T>): Promise<T> => {
        if (counted) return read
        counted = true
        return read.finally(() => unread--)
      }
      const json = res.json.bind(res)
      const text = res.text.bind(res)
      res.json = () => settle(json())
      res.text = () => settle(text())
      return res
    }),
  )
  return { unread: () => unread }
}

describe('bootPublisherPortal', () => {
  const originalPath = window.location.pathname
  let network: ReturnType<typeof stubNetwork>

  beforeEach(() => {
    vi.mocked(emit).mockClear()
    // Each boot reads the org name and toggles afresh, through the stub.
    resetFeaturesCache()
    network = stubNetwork()
  })

  afterEach(() => {
    teardownPublisherPortal()
    window.history.replaceState(null, '', originalPath)
    vi.unstubAllGlobals()
  })

  /**
   * Boot, then wait for the reads it floats. The chrome probe ends by
   * re-rendering the sidebar with the signed-in name, so that name
   * appearing is a positive anchor — it cannot be true on arrival — and
   * by the time it is, every other chain that runs on stubbed answers has
   * had its turn; `unread` then confirms none is still holding a body.
   */
  async function boot(): Promise<void> {
    await bootPublisherPortal()
    await until(
      () =>
        document.querySelector('.publisher-sidebar-user-name')?.textContent === DISPLAY_NAME &&
        network.unread() === 0,
      "the boot's chrome probe and page reads to finish",
    )
  }

  it('emits publisher_portal_loaded with the visited route', async () => {
    window.history.replaceState(null, '', '/publish/me')
    await boot()
    expect(emit).toHaveBeenCalledWith({
      event_type: 'publisher_portal_loaded',
      route: 'me',
    })
  })

  it('emits route=datasets when landing on /publish/datasets/:id', async () => {
    window.history.replaceState(null, '', '/publish/datasets/abc-123')
    await boot()
    expect(emit).toHaveBeenCalledWith({
      event_type: 'publisher_portal_loaded',
      route: 'datasets',
    })
  })

  it('emits route=unknown for an unknown portal path', async () => {
    window.history.replaceState(null, '', '/publish/no-such-route')
    await boot()
    expect(emit).toHaveBeenCalledWith({
      event_type: 'publisher_portal_loaded',
      route: 'unknown',
    })
  })

  it('does not double-emit on a second boot call (idempotent)', async () => {
    window.history.replaceState(null, '', '/publish/tours')
    await boot()
    expect(vi.mocked(emit)).toHaveBeenCalledTimes(1)
    await bootPublisherPortal()
    expect(vi.mocked(emit)).toHaveBeenCalledTimes(1)
  })
})

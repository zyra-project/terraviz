// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderFeaturedHeroPage } from './featured-hero'
import { primeFeatures } from '../test-features'

// The portal reads the node's feature toggles through a module-level
// cache. Prime it (all on) so that read never leaves the test.
beforeEach(() => primeFeatures())

const DS = 'DS000' + 'A'.repeat(21)

interface RouteSpec { status?: number; body?: unknown }

/** Build a fetch mock routing on `${method} ${pathWithoutQuery}`. The
 *  callback param matches `typeof fetch` so the mock is assignable to
 *  the page's `fetchFn` option without a cast. */
function mockFetch(routes: Record<string, RouteSpec>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
    const method = init?.method ?? 'GET'
    const bare = String(path).split('?')[0]
    const spec = routes[`${method} ${bare}`] ?? routes[bare] ?? {}
    const status = spec.status ?? 200
    const body = spec.body ?? {}
    return {
      ok: status >= 200 && status < 300,
      status,
      type: 'basic',
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response
  })
}

const baseRoutes = (): Record<string, RouteSpec> => ({
  '/api/v1/publish/me': { body: { role: 'admin', is_admin: false } },
  '/api/v1/publish/datasets': { body: { datasets: [{ id: DS, title: 'Live Storm', thumbnail_url: null }] } },
  '/api/v1/featured-hero': { body: { hero: null } },
})

const flush = () => new Promise<void>(r => setTimeout(r, 0))

let mount: HTMLElement
beforeEach(() => {
  mount = document.createElement('div')
  document.body.replaceChildren(mount)
})

describe('renderFeaturedHeroPage', () => {
  it('shows a read-only view (no editing controls) for a non-privileged publisher with no pin', async () => {
    const routes = baseRoutes() // hero: null
    routes['/api/v1/publish/me'] = { body: { role: 'publisher', is_admin: false } }
    await renderFeaturedHeroPage(mount, { fetchFn: mockFetch(routes) })
    // No editing controls at all.
    expect(mount.querySelector('.publisher-hero-select')).toBeNull()
    expect(mount.querySelector('.publisher-button')).toBeNull()
    // The view-only notice + empty state render.
    expect(mount.querySelector('.publisher-hero-intro')?.textContent).toContain('view-only')
    expect(mount.querySelector('.publisher-hero-readonly-meta')?.textContent).toContain(
      'Nothing is pinned here',
    )
  })

  it('shows the currently-featured dataset read-only for a non-privileged publisher', async () => {
    const routes = baseRoutes()
    routes['/api/v1/publish/me'] = { body: { role: 'publisher', is_admin: false } }
    routes['/api/v1/featured-hero'] = {
      body: {
        hero: {
          datasetId: DS,
          window: { start: '2026-07-01T00:00:00Z', end: '2026-07-08T00:00:00Z' },
          headline: 'Storm of the week',
        },
      },
    }
    await renderFeaturedHeroPage(mount, { fetchFn: mockFetch(routes) })
    // Read-only preview card with the pinned dataset's title/headline.
    expect(mount.querySelector('.publisher-hero-select')).toBeNull()
    expect(mount.querySelector('.publisher-button')).toBeNull()
    expect(mount.querySelector('.hero-panel-title')?.textContent).toBe('Storm of the week')
    // Window + headline meta lines render.
    const meta = Array.from(mount.querySelectorAll('.publisher-hero-readonly-meta')).map(n => n.textContent)
    expect(meta.some(m => m?.includes('Active'))).toBe(true)
    expect(meta.some(m => m?.includes('Storm of the week'))).toBe(true)
  })

  it('renders the form with dataset options for a privileged publisher', async () => {
    await renderFeaturedHeroPage(mount, { fetchFn: mockFetch(baseRoutes()) })
    const select = mount.querySelector('.publisher-hero-select') as HTMLSelectElement
    expect(select).not.toBeNull()
    // placeholder + one dataset
    expect(select.querySelectorAll('option')).toHaveLength(2)
    expect(select.querySelector(`option[value="${DS}"]`)?.textContent).toBe('Live Storm')
  })

  it('requests only published datasets for the picker', async () => {
    const fetchFn = mockFetch(baseRoutes())
    await renderFeaturedHeroPage(mount, { fetchFn })
    const datasetsCall = fetchFn.mock.calls.find(c => String(c[0]).includes('/api/v1/publish/datasets'))
    expect(datasetsCall).toBeTruthy()
    expect(String(datasetsCall![0])).toContain('status=published')
  })

  it('prefills the form from the current pin', async () => {
    const routes = baseRoutes()
    routes['/api/v1/featured-hero'] = {
      body: { hero: { datasetId: DS, window: { start: '2026-05-01T00:00:00.000Z', end: '2026-06-01T00:00:00.000Z' }, headline: 'Pinned' } },
    }
    await renderFeaturedHeroPage(mount, { fetchFn: mockFetch(routes) })
    expect((mount.querySelector('.publisher-hero-select') as HTMLSelectElement).value).toBe(DS)
    expect((mount.querySelector('#hero-headline') as HTMLInputElement).value).toBe('Pinned')
    expect(mount.querySelector('.hero-panel-title')?.textContent).toBe('Pinned')
  })

  it('blocks Set with no dataset selected (client-side)', async () => {
    const fetchFn = mockFetch(baseRoutes())
    await renderFeaturedHeroPage(mount, { fetchFn })
    const callsBefore = fetchFn.mock.calls.length
    ;(mount.querySelector('.publisher-button-primary') as HTMLButtonElement).click()
    await flush()
    expect(mount.querySelector('.publisher-hero-status-error')?.textContent).toBeTruthy()
    // No write request fired.
    expect(fetchFn.mock.calls.length).toBe(callsBefore)
  })

  it('sends a PUT and reports success on Set', async () => {
    const routes = baseRoutes()
    routes['PUT /api/v1/publish/featured-hero'] = { body: { hero: { datasetId: DS, window: { start: '', end: '' } } } }
    const fetchFn = mockFetch(routes)
    await renderFeaturedHeroPage(mount, { fetchFn })
    ;(mount.querySelector('.publisher-hero-select') as HTMLSelectElement).value = DS
    ;(mount.querySelector('.publisher-button-primary') as HTMLButtonElement).click()
    await flush()
    const putCall = fetchFn.mock.calls.find(c => (c[1] as RequestInit)?.method === 'PUT')
    expect(putCall).toBeTruthy()
    expect(mount.querySelector('.publisher-hero-status')?.textContent).toBe('Hero set.')
  })

  it('composes the window from the separate date + time inputs', async () => {
    const routes = baseRoutes()
    routes['PUT /api/v1/publish/featured-hero'] = { body: { hero: { datasetId: DS, window: { start: '', end: '' } } } }
    const fetchFn = mockFetch(routes)
    await renderFeaturedHeroPage(mount, { fetchFn })
    ;(mount.querySelector('.publisher-hero-select') as HTMLSelectElement).value = DS
    ;(mount.querySelector('#hero-start-date') as HTMLInputElement).value = '2026-05-01'
    ;(mount.querySelector('#hero-start-time') as HTMLInputElement).value = '09:00'
    ;(mount.querySelector('#hero-end-date') as HTMLInputElement).value = '2026-06-01'
    ;(mount.querySelector('#hero-end-time') as HTMLInputElement).value = '17:30'
    ;(mount.querySelector('.publisher-button-primary') as HTMLButtonElement).click()
    await flush()
    const putCall = fetchFn.mock.calls.find(c => (c[1] as RequestInit)?.method === 'PUT')!
    const body = JSON.parse((putCall[1] as RequestInit).body as string) as { window: { start: string; end: string } }
    // Local date+time → ISO. The absolute values depend on the runner's
    // timezone, but the *delta* (2026-05-01 09:00 → 2026-06-01 17:30 =
    // 31d 8.5h) is TZ-independent since both bounds shift by the same
    // offset.
    expect(Date.parse(body.window.start)).toBeLessThan(Date.parse(body.window.end))
    const deltaDays = (Date.parse(body.window.end) - Date.parse(body.window.start)) / 86_400_000
    expect(deltaDays).toBeGreaterThan(31)
    expect(deltaDays).toBeLessThan(31.5)
  })

  it('surfaces a validation error from the API on Set', async () => {
    const routes = baseRoutes()
    routes["PUT /api/v1/publish/featured-hero"] = { status: 400, body: { errors: [{ field: 'window', code: 'invalid_range', message: 'Bad window.' }] } }
    const fetchFn = mockFetch(routes)
    await renderFeaturedHeroPage(mount, { fetchFn })
    ;(mount.querySelector('.publisher-hero-select') as HTMLSelectElement).value = DS
    ;(mount.querySelector('.publisher-button-primary') as HTMLButtonElement).click()
    await flush()
    expect(mount.querySelector('.publisher-hero-status-error')?.textContent).toBe('Bad window.')
  })

  it('sends a DELETE and reports cleared on Clear', async () => {
    const routes = baseRoutes()
    routes['/api/v1/featured-hero'] = {
      body: { hero: { datasetId: DS, window: { start: '2026-05-01T00:00:00.000Z', end: '2026-06-01T00:00:00.000Z' } } },
    }
    routes['DELETE /api/v1/publish/featured-hero'] = { status: 204 }
    const fetchFn = mockFetch(routes)
    await renderFeaturedHeroPage(mount, { fetchFn })
    ;(mount.querySelector('.publisher-button:not(.publisher-button-primary)') as HTMLButtonElement).click()
    await flush()
    const delCall = fetchFn.mock.calls.find(c => (c[1] as RequestInit)?.method === 'DELETE')
    expect(delCall).toBeTruthy()
    expect(mount.querySelector('.publisher-hero-status')?.textContent).toBe('Hero cleared.')
  })

  it('clears prior error styling when Clear succeeds', async () => {
    const routes = baseRoutes()
    routes['/api/v1/featured-hero'] = {
      body: { hero: { datasetId: DS, window: { start: '2026-05-01T00:00:00.000Z', end: '2026-06-01T00:00:00.000Z' } } },
    }
    // First DELETE errors (server), second succeeds.
    let calls = 0
    const fetchFn = mockFetch(routes)
    const orig = fetchFn.getMockImplementation()!
    fetchFn.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        calls++
        return { ok: calls > 1, status: calls > 1 ? 204 : 500, type: 'basic', json: async () => ({}), text: async () => '' } as unknown as Response
      }
      return orig(input, init)
    })
    await renderFeaturedHeroPage(mount, { fetchFn })
    const clearBtn = mount.querySelector('.publisher-button:not(.publisher-button-primary)') as HTMLButtonElement
    clearBtn.click(); await flush()
    const status = mount.querySelector('.publisher-hero-status') as HTMLElement
    expect(status.classList.contains('publisher-hero-status-error')).toBe(true) // first attempt errored
    clearBtn.click(); await flush()
    expect(status.textContent).toBe('Hero cleared.')
    expect(status.classList.contains('publisher-hero-status-error')).toBe(false) // styling cleared
  })

  it('mounts inside a publisher-shell main landmark', async () => {
    await renderFeaturedHeroPage(mount, { fetchFn: mockFetch(baseRoutes()) })
    expect(mount.querySelector('main.publisher-shell')).not.toBeNull()
    // The read-only (non-privileged) path also gets the landmark.
    const r = baseRoutes()
    r['/api/v1/publish/me'] = { body: { role: 'publisher', is_admin: false } }
    mount.replaceChildren()
    await renderFeaturedHeroPage(mount, { fetchFn: mockFetch(r) })
    expect(mount.querySelector('main.publisher-shell')).not.toBeNull()
  })

  it('renders an error card (no form) when a required fetch fails', async () => {
    const routes = baseRoutes()
    routes['/api/v1/publish/datasets'] = { status: 500 }
    await renderFeaturedHeroPage(mount, { fetchFn: mockFetch(routes) })
    expect(mount.querySelector('.publisher-hero-select')).toBeNull()
    expect(mount.querySelector('main.publisher-shell')).not.toBeNull()
  })

  it('keeps Clear disabled after a failed Set (no pin exists)', async () => {
    const routes = baseRoutes() // hero: null → no pin
    routes['PUT /api/v1/publish/featured-hero'] = { status: 500 }
    await renderFeaturedHeroPage(mount, { fetchFn: mockFetch(routes) })
    const clearBtn = mount.querySelector('.publisher-button:not(.publisher-button-primary)') as HTMLButtonElement
    expect(clearBtn.disabled).toBe(true)
    ;(mount.querySelector('.publisher-hero-select') as HTMLSelectElement).value = DS
    ;(mount.querySelector('.publisher-button-primary') as HTMLButtonElement).click()
    await flush()
    expect(clearBtn.disabled).toBe(true) // failed Set must not enable Clear
  })

  it('enables Clear after a successful Set', async () => {
    const routes = baseRoutes()
    routes['PUT /api/v1/publish/featured-hero'] = { body: { hero: { datasetId: DS, window: { start: '', end: '' } } } }
    await renderFeaturedHeroPage(mount, { fetchFn: mockFetch(routes) })
    const clearBtn = mount.querySelector('.publisher-button:not(.publisher-button-primary)') as HTMLButtonElement
    expect(clearBtn.disabled).toBe(true)
    ;(mount.querySelector('.publisher-hero-select') as HTMLSelectElement).value = DS
    ;(mount.querySelector('.publisher-button-primary') as HTMLButtonElement).click()
    await flush()
    expect(clearBtn.disabled).toBe(false)
  })
})

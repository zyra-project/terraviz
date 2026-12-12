// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderDatasetsPage, type DatasetsPageOptions } from './datasets'
import { meFetch, noticeEntry, primeDataNotices, primeFeatures } from '../test-helpers'
import { until } from '../../../test-utils'

// The portal reads the node's feature toggles through a module-level
// cache. Prime it (all on) so that read never leaves the test.
beforeEach(() => primeFeatures())

interface RawDataset {
  id: string
  slug: string
  title: string
  abstract: string | null
  organization: string | null
  format: string
  visibility: string
  created_at: string
  updated_at: string
  published_at: string | null
  retracted_at: string | null
  publisher_id: string | null
  legacy_id: string | null
  thumbnail_url?: string | null
  can_edit?: boolean
  data_notice_id?: string | null
  data_notice_decided_at?: string | null
}

function dataset(overrides: Partial<RawDataset> = {}): RawDataset {
  return {
    id: '01ABC',
    slug: 'sst-anomaly-2026-04',
    title: 'Sea Surface Temperature Anomaly — April 2026',
    abstract: null,
    organization: 'NOAA/PMEL',
    format: 'video/mp4',
    visibility: 'public',
    created_at: '2026-04-30T12:00:00Z',
    updated_at: '2026-04-30T12:00:00Z',
    published_at: '2026-04-30T12:00:00Z',
    retracted_at: null,
    publisher_id: 'PUB1',
    legacy_id: null,
    ...overrides,
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * `renderDatasetsPage` with the `/me` create-gate stubbed (as `role`)
 * and waited for, so no test ends with the gate's read still in flight.
 * Unstubbed, that read went to the network and was refused by the
 * test-setup guard — after the test had finished.
 */
async function render(
  mount: HTMLElement,
  // `meFetchFn` is the `/me` stub this wrapper owns; pass `role` instead.
  options: Omit<DatasetsPageOptions, 'meFetchFn'>,
  role = 'author',
): Promise<ReturnType<typeof meFetch>> {
  const me = meFetch(role)
  await renderDatasetsPage(mount, { ...options, meFetchFn: me.fetchFn })
  // `publisherGet` issues its fetch synchronously, so by now the gate
  // has either started or been skipped — a failed list never runs it.
  if (me.calls() > 0) {
    await until(me.gateDone, 'the /me create-gate to read the role')
  }
  return me
}

describe('renderDatasetsPage', () => {
  const originalPath = window.location.pathname + window.location.search
  let mount: HTMLDivElement

  beforeEach(() => {
    mount = document.createElement('div')
    document.body.appendChild(mount)
    sessionStorage.clear()
  })

  afterEach(() => {
    window.history.replaceState(null, '', originalPath)
  })

  it('hides the New-draft button for a reviewer (no content.create)', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ datasets: [], next_cursor: null }))
    // `render` waits for the progressive create-gate to resolve and
    // re-render.
    const me = await render(
      mount,
      { fetchFn: fetchFn as unknown as typeof fetch, fetchCounts: false },
      'reviewer',
    )
    expect(me.calls()).toBe(1)
    expect(mount.querySelector('.publisher-datasets-new-btn')).toBeNull()
  })

  it('keeps the New-draft button for an author (content.create)', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ datasets: [], next_cursor: null }))
    const me = await render(
      mount,
      { fetchFn: fetchFn as unknown as typeof fetch, fetchCounts: false },
      'author',
    )
    // The gate ran and finished (render waited on it), so the button
    // surviving means the gate kept it, not that it hadn't decided yet.
    expect(me.calls()).toBe(1)
    expect(mount.querySelector('.publisher-datasets-new-btn')).not.toBeNull()
  })

  it('renders a thumbnail image in the row when the dataset has one', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({
        datasets: [
          dataset({ id: 'WITH', thumbnail_url: 'https://assets.example/t.webp' }),
          dataset({ id: 'WITHOUT', thumbnail_url: null }),
        ],
        next_cursor: null,
      }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    const thumbs = mount.querySelectorAll<HTMLImageElement>('img.publisher-table-thumb')
    // Only the row with a resolved thumbnail renders an <img>.
    expect(thumbs).toHaveLength(1)
    expect(thumbs[0].src).toBe('https://assets.example/t.webp')
  })

  it('fetches with status=draft by default and renders three tabs', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ datasets: [], next_cursor: null }))
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })

    expect(fetchFn).toHaveBeenCalledWith(
      expect.stringContaining('status=draft'),
      expect.anything(),
    )
    const tabs = mount.querySelectorAll('.publisher-tab')
    expect(tabs.length).toBe(3)
    expect(Array.from(tabs).map(t => t.textContent)).toEqual([
      'Drafts',
      'Published',
      'Retracted',
    ])
  })

  it('reads the active status from the URL query string', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ datasets: [], next_cursor: null }))
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })

    expect(fetchFn).toHaveBeenCalledWith(
      expect.stringContaining('status=published'),
      expect.anything(),
    )
    const active = mount.querySelector('.publisher-tab-active')
    expect(active?.textContent).toBe('Published')
    expect(active?.getAttribute('aria-selected')).toBe('true')
  })

  it('falls back to draft on an invalid ?status= value', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=garbage')
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ datasets: [], next_cursor: null }))
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    expect(fetchFn).toHaveBeenCalledWith(
      expect.stringContaining('status=draft'),
      expect.anything(),
    )
  })

  it('renders a table row per dataset with a link to the detail page', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({
        datasets: [
          dataset({ id: 'A', title: 'Dataset A', slug: 'dataset-a' }),
          dataset({ id: 'B', title: 'Dataset B', slug: 'dataset-b' }),
        ],
        next_cursor: null,
      }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })

    const rows = mount.querySelectorAll('tbody tr')
    expect(rows.length).toBe(2)
    const firstLink = rows[0].querySelector<HTMLAnchorElement>('.publisher-row-link')
    expect(firstLink?.textContent).toBe('Dataset A')
    expect(firstLink?.getAttribute('href')).toBe('/publish/datasets/A')
  })

  it('filters the table client-side via the search box (title or slug)', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({
        datasets: [
          dataset({ id: 'A', title: 'Sea Surface Temperature', slug: 'sst' }),
          dataset({ id: 'B', title: 'Arctic Sea Ice', slug: 'arctic-ice' }),
          dataset({ id: 'C', title: 'Global Precipitation', slug: 'precip' }),
        ],
        next_cursor: null,
      }),
    )
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      fetchCounts: false,
    })
    const search = mount.querySelector<HTMLInputElement>('.publisher-datasets-search')!
    const visibleTitles = (): (string | null | undefined)[] =>
      Array.from(mount.querySelectorAll<HTMLElement>('tbody tr'))
        .filter(r => !r.hidden)
        .map(r => r.querySelector('.publisher-row-link')?.textContent)

    // Match by title substring — "sea" hits two rows.
    search.value = 'sea'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    expect(visibleTitles()).toEqual(['Sea Surface Temperature', 'Arctic Sea Ice'])
    expect(mount.querySelector('.publisher-list-count')?.textContent).toBe('2 of 3 shown')

    // Match by slug.
    search.value = 'precip'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    expect(visibleTitles()).toEqual(['Global Precipitation'])

    // No match → message shown, table hidden.
    search.value = 'zzz'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    expect(visibleTitles()).toHaveLength(0)
    expect(mount.querySelector<HTMLElement>('.publisher-datasets-nomatch')?.hidden).toBe(false)
    expect(mount.querySelector<HTMLElement>('.publisher-table-wrap')?.hidden).toBe(true)

    // Clear → all rows back, plain count restored.
    search.value = ''
    search.dispatchEvent(new Event('input', { bubbles: true }))
    expect(visibleTitles()).toHaveLength(3)
    expect(mount.querySelector('.publisher-list-count')?.textContent).toBe('3 datasets')
  })

  it('intercepts a plain title-link click and routes through the portal router', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({
        datasets: [dataset({ id: 'A', title: 'Dataset A' })],
        next_cursor: null,
      }),
    )
    const routerNavigate = vi.fn<(path: string) => void>()
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      routerNavigate,
    })
    const link = mount.querySelector<HTMLAnchorElement>('.publisher-row-link')!
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    link.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    expect(routerNavigate).toHaveBeenCalledWith('/publish/datasets/A')
  })

  it('lets a cmd-clicked title link fall through to the browser', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({
        datasets: [dataset({ id: 'A' })],
        next_cursor: null,
      }),
    )
    const routerNavigate = vi.fn<(path: string) => void>()
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      routerNavigate,
    })
    const link = mount.querySelector<HTMLAnchorElement>('.publisher-row-link')!
    const ev = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
      metaKey: true,
    })
    link.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(routerNavigate).not.toHaveBeenCalled()
  })

  it('renders a draft-state badge for rows with no published_at and no retracted_at', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=draft')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({
        datasets: [dataset({ published_at: null, retracted_at: null })],
        next_cursor: null,
      }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    const badge = mount.querySelector<HTMLElement>('.publisher-badge-status')
    expect(badge?.textContent).toBe('Draft')
  })

  it('renders the count via the i18n plural helper', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({ datasets: [dataset({ id: 'X' })], next_cursor: null }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    const count = mount.querySelector('.publisher-list-count')
    expect(count?.textContent).toBe('1 dataset')
  })

  it('shows the Drafts empty state when the API returns []', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=draft')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({ datasets: [], next_cursor: null }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    expect(mount.textContent).toContain('No drafts yet')
  })

  it('shows the Published empty state on the published tab', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({ datasets: [], next_cursor: null }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    expect(mount.textContent).toContain('No published datasets yet')
  })

  it('renders a Load more button when next_cursor is present', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({ datasets: [dataset()], next_cursor: 'CURSOR1' }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    const loadMore = mount.querySelector<HTMLButtonElement>('.publisher-load-more')
    expect(loadMore?.textContent).toBe('Load more')
  })

  it('hides the Load more button when next_cursor is null', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({ datasets: [dataset()], next_cursor: null }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    expect(mount.querySelector('.publisher-load-more')).toBeNull()
  })

  it('clicking Load more fetches the next cursor and appends rows in place', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          datasets: [dataset({ id: 'A', title: 'A' })],
          next_cursor: 'CUR1',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          datasets: [dataset({ id: 'B', title: 'B' })],
          next_cursor: null,
        }),
      )
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      fetchCounts: false,
    })

    expect(mount.querySelectorAll('tbody tr').length).toBe(1)

    const btn = mount.querySelector<HTMLButtonElement>('.publisher-load-more')!
    btn.click()
    // Allow the async fetch chain to settle.
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(fetchFn.mock.calls[1][0]).toContain('cursor=CUR1')
    expect(mount.querySelectorAll('tbody tr').length).toBe(2)
    expect(mount.querySelector('.publisher-load-more')).toBeNull()
  })

  it('clicking a tab calls routerNavigate with the new ?status= URL', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=draft')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({ datasets: [], next_cursor: null }),
    )
    const routerNavigate = vi.fn()
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      routerNavigate,
    })

    const published = Array.from(
      mount.querySelectorAll<HTMLAnchorElement>('.publisher-tab'),
    ).find(t => t.textContent === 'Published')!
    published.click()

    expect(routerNavigate).toHaveBeenCalledWith('/publish/datasets?status=published')
  })

  it('lets cmd-click on a tab fall through to the browser default', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=draft')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({ datasets: [], next_cursor: null }),
    )
    const routerNavigate = vi.fn()
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      routerNavigate,
    })

    const published = Array.from(
      mount.querySelectorAll<HTMLAnchorElement>('.publisher-tab'),
    ).find(t => t.textContent === 'Published')!
    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
      metaKey: true,
    })
    published.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(routerNavigate).not.toHaveBeenCalled()
  })

  it('renders the server-error card on a 5xx response', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi.fn().mockResolvedValue(new Response('', { status: 503 }))
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    expect(mount.querySelector('.publisher-error')?.getAttribute('role')).toBe('alert')
    expect(mount.textContent).toContain('server returned an error')
  })

  it('delegates session errors to the shared handler (auto-warmup on fresh tab)', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    sessionStorage.clear()
    const fetchFn = vi.fn().mockResolvedValue(new Response('', { status: 401 }))
    const navigate = vi.fn()
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      navigate,
    })
    expect(navigate).toHaveBeenCalledOnce()
    expect(mount.querySelector('.publisher-error')).toBeNull()
  })
})

describe('renderDatasetsPage — delete action', () => {
  const originalPath = window.location.pathname + window.location.search
  let mount: HTMLDivElement

  beforeEach(() => {
    mount = document.createElement('div')
    document.body.appendChild(mount)
    sessionStorage.clear()
    window.history.replaceState(null, '', '/publish/datasets')
  })

  afterEach(() => {
    window.history.replaceState(null, '', originalPath)
    vi.restoreAllMocks()
  })

  function listThen(deleteResponse: Response, rows: RawDataset[]) {
    // First call: the list fetch; subsequent: the DELETE.
    return vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ datasets: rows, next_cursor: null }))
      .mockResolvedValue(deleteResponse)
  }

  it('shows the delete button only for non-published rows', async () => {
    const fetchFn = listThen(jsonResponse({ deleted_id: 'x' }), [
      dataset({ id: '01AAA', published_at: null }),
      dataset({ id: '01BBB' }), // published
    ])
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    const rows = mount.querySelectorAll('tbody tr')
    expect(rows[0].querySelector('.publisher-row-delete')).not.toBeNull()
    expect(rows[1].querySelector('.publisher-row-delete')).toBeNull()
  })

  it('does not call DELETE when the confirm dialog is cancelled', async () => {
    const fetchFn = listThen(jsonResponse({ deleted_id: '01AAA' }), [
      dataset({ id: '01AAA', published_at: null }),
    ])
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      confirm: () => false,
      fetchCounts: false,
    })
    mount.querySelector<HTMLButtonElement>('.publisher-row-delete')?.click()
    await Promise.resolve()
    expect(fetchFn).toHaveBeenCalledTimes(1) // list only
    expect(mount.querySelector('tbody tr')).not.toBeNull()
  })

  it('removes the row after a confirmed, successful DELETE', async () => {
    const fetchFn = listThen(jsonResponse({ deleted_id: '01AAA' }), [
      dataset({ id: '01AAA', published_at: null }),
    ])
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      confirm: () => true,
      fetchCounts: false,
    })
    mount.querySelector<HTMLButtonElement>('.publisher-row-delete')?.click()
    await vi.waitFor(() => {
      expect(mount.querySelector('tbody tr')).toBeNull()
    })
    expect(fetchFn).toHaveBeenLastCalledWith(
      '/api/v1/publish/datasets/01AAA',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('published rows show Edit + Retract (not Delete)', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({ datasets: [dataset({ id: 'P', published_at: '2026-04-30T12:00:00Z' })], next_cursor: null }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch, fetchCounts: false })
    expect(mount.querySelector('.publisher-row-edit')?.getAttribute('href')).toBe('/publish/datasets/P/edit')
    expect(mount.querySelector('.publisher-row-retract')).not.toBeNull()
    expect(mount.querySelector('.publisher-row-delete')).toBeNull()
  })

  it('a row the caller cannot edit shows only a View link (no Edit/Retract/Delete)', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({
        datasets: [dataset({ id: 'OTHER', published_at: '2026-04-30T12:00:00Z', can_edit: false })],
        next_cursor: null,
      }),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch, fetchCounts: false })
    expect(mount.querySelector('.publisher-row-edit')).toBeNull()
    expect(mount.querySelector('.publisher-row-retract')).toBeNull()
    expect(mount.querySelector('.publisher-row-delete')).toBeNull()
    const view = mount.querySelector('.publisher-row-view')
    expect(view).not.toBeNull()
    expect(view?.getAttribute('href')).toBe('/publish/datasets/OTHER')
  })

  it('a confirmed Retract POSTs to the retract endpoint and drops the row', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const calls: Array<[string, RequestInit | undefined]> = []
    const fetchFn = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      calls.push([String(url), init])
      if (String(url).includes('/retract')) return Promise.resolve(jsonResponse({ dataset: {} }))
      return Promise.resolve(jsonResponse({ datasets: [dataset({ id: 'P', published_at: '2026-04-30T12:00:00Z' })], next_cursor: null }))
    })
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      confirm: () => true,
      fetchCounts: false,
    })
    mount.querySelector<HTMLButtonElement>('.publisher-row-retract')?.click()
    await vi.waitFor(() => expect(mount.querySelector('tbody tr')).toBeNull())
    const retract = calls.find(c => c[0].includes('/retract'))
    expect(retract?.[0]).toBe('/api/v1/publish/datasets/P/retract')
    expect(retract?.[1]?.method).toBe('POST')
  })

  it('folds per-lifecycle counts into the tab labels once the probe resolves', async () => {
    window.history.replaceState(null, '', '/publish/datasets?status=draft')
    // First call = the draft list; the three count probes follow.
    const fetchFn = vi.fn((url: RequestInfo | URL) => {
      const u = String(url)
      const n = u.includes('status=draft') ? 2 : u.includes('status=published') ? 8 : 1
      return Promise.resolve(
        jsonResponse({ datasets: Array.from({ length: n }, (_, i) => dataset({ id: `${u}-${i}` })), next_cursor: null }),
      )
    })
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    await vi.waitFor(() => {
      const counts = Array.from(mount.querySelectorAll('.publisher-tab-count')).map(c => c.textContent)
      expect(counts).toEqual(['2', '8', '1'])
    })
  })

  it('shows an inline error and keeps the row when DELETE fails', async () => {
    const fetchFn = listThen(
      new Response(JSON.stringify({ error: 'published' }), { status: 409 }),
      [dataset({ id: '01AAA', published_at: null })],
    )
    await render(mount, {
      fetchFn: fetchFn as unknown as typeof fetch,
      confirm: () => true,
    })
    mount.querySelector<HTMLButtonElement>('.publisher-row-delete')?.click()
    await vi.waitFor(() => {
      expect(
        mount.querySelector('.publisher-row-action-status-error')?.textContent,
      ).toBeTruthy()
    })
    expect(mount.querySelector('tbody tr')).not.toBeNull()
  })
})

describe('renderDatasetsPage: data notices', () => {
  const originalPath = window.location.pathname + window.location.search
  let mount: HTMLDivElement

  beforeEach(() => {
    mount = document.createElement('div')
    document.body.appendChild(mount)
  })

  afterEach(() => {
    mount.remove()
    window.history.replaceState(null, '', originalPath)
  })

  const OTHER = noticeEntry({ id: 'NOTICE-EXP', label: 'EXPERIMENTAL', isDefault: false })
  const rows = [
    dataset({ id: 'D1', title: 'Assigned', data_notice_id: 'NOTICE-GSL', data_notice_decided_at: '2026-12-01T00:00:00Z' }),
    dataset({ id: 'D2', title: 'Decided none', data_notice_id: null, data_notice_decided_at: '2026-12-01T00:00:00Z' }),
    dataset({ id: 'D3', title: 'Undecided', data_notice_id: null, data_notice_decided_at: null }),
    // A server from before 0062 sends no notice fields at all.
    dataset({ id: 'D4', title: 'Unknown' }),
  ]
  const listFetch = () =>
    vi.fn((_input: RequestInfo | URL) =>
      Promise.resolve(jsonResponse({ datasets: rows, next_cursor: null })),
    )

  const noticeCells = () =>
    Object.fromEntries(
      Array.from(mount.querySelectorAll('tbody tr')).map(tr => [
        tr.querySelector('.publisher-row-link')!.textContent,
        tr.querySelector('.publisher-cell-notice')!.textContent,
      ]),
    )

  it('adds no column and no filter on a node with no notices', async () => {
    window.history.replaceState(null, '', '/publish/datasets')
    await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false })
    expect(mount.querySelector('.publisher-cell-notice')).toBeNull()
    expect(mount.querySelector('#publisher-datasets-notice-filter')).toBeNull()
    expect(Array.from(mount.querySelectorAll('th')).map(th => th.textContent)).not.toContain('Data notice')
  })

  it('names each row\'s notice choice in a Data notice column', async () => {
    primeDataNotices({ notices: [noticeEntry(), OTHER] })
    window.history.replaceState(null, '', '/publish/datasets')
    await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false })
    expect(Array.from(mount.querySelectorAll('th')).map(th => th.textContent)).toContain('Data notice')
    expect(noticeCells()).toEqual({
      Assigned: 'RESEARCH PURPOSES ONLY',
      'Decided none': 'No notice',
      Undecided: 'Not decided',
      Unknown: '',
    })
  })

  it('says an undecided row shows the default while the node\'s option is on', async () => {
    primeDataNotices({ notices: [noticeEntry()], options: { undecided: 'default' } })
    window.history.replaceState(null, '', '/publish/datasets')
    await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false })
    expect(noticeCells().Undecided).toBe('Not decided (showing the default)')
    const options = Array.from(mount.querySelectorAll<HTMLOptionElement>('#publisher-datasets-notice-filter option'))
    expect(options.map(o => [o.value, o.textContent])).toEqual([
      ['', 'All'],
      ['NOTICE-GSL', 'RESEARCH PURPOSES ONLY'],
      ['none', 'No notice'],
      ['undecided', 'Not decided (showing the default)'],
    ])
  })

  it('lists every lifecycle under an All tab for ?notice= alone, and sends the filter', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?notice=undecided')
    const fetchFn = listFetch()
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch, fetchCounts: false })
    const url = String(fetchFn.mock.calls[0][0])
    expect(url).toContain('notice=undecided')
    expect(url).not.toContain('status=')
    const tabs = Array.from(mount.querySelectorAll<HTMLAnchorElement>('[role="tab"]'))
    expect(tabs.map(a => [a.textContent, a.getAttribute('aria-selected'), a.getAttribute('href')])).toEqual([
      ['All', 'true', '/publish/datasets?notice=undecided'],
      ['Drafts', 'false', '/publish/datasets?status=draft&notice=undecided'],
      ['Published', 'false', '/publish/datasets?status=published&notice=undecided'],
      ['Retracted', 'false', '/publish/datasets?status=retracted&notice=undecided'],
    ])
    expect(mount.querySelector<HTMLSelectElement>('#publisher-datasets-notice-filter')!.value).toBe('undecided')
  })

  const applyFilter = (value: string): void => {
    const select = mount.querySelector<HTMLSelectElement>('#publisher-datasets-notice-filter')!
    select.value = value
    select.dispatchEvent(new Event('change'))
    mount.querySelector<HTMLButtonElement>('#publisher-datasets-notice-apply')!.click()
  }

  it('keeps a chosen tab when the filter is applied, and drops All when it is cleared', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    const routerNavigate = vi.fn()
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false, routerNavigate })
    const select = mount.querySelector<HTMLSelectElement>('#publisher-datasets-notice-filter')!
    expect(select.labels?.[0]?.textContent).toBe('Data notice')
    // Moving through the options reloads nothing; Apply does.
    select.value = 'NOTICE-GSL'
    select.dispatchEvent(new Event('change'))
    expect(routerNavigate).not.toHaveBeenCalled()
    applyFilter('NOTICE-GSL')
    expect(routerNavigate).toHaveBeenLastCalledWith('/publish/datasets?status=published&notice=NOTICE-GSL')

    mount.replaceChildren()
    window.history.replaceState(null, '', '/publish/datasets?notice=none')
    await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false, routerNavigate })
    applyFilter('')
    expect(routerNavigate).toHaveBeenLastCalledWith('/publish/datasets')
  })

  it('opens All when a filter is applied on a tab that only defaulted to Drafts', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    const routerNavigate = vi.fn()
    window.history.replaceState(null, '', '/publish/datasets')
    await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false, routerNavigate })
    applyFilter('undecided')
    expect(routerNavigate).toHaveBeenLastCalledWith('/publish/datasets?notice=undecided')
  })

  it('puts focus back on the filter once the filtered list has drawn', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets')
    const routerNavigate = vi.fn((path: string) => window.history.replaceState(null, '', path))
    await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false, routerNavigate })
    applyFilter('NOTICE-GSL')
    // The router draws the page again for the new address.
    mount.replaceChildren()
    await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false, routerNavigate })
    expect(document.activeElement).toBe(mount.querySelector('#publisher-datasets-notice-filter'))
  })

  it('keeps focus and the caret in the search box when the tab counts repaint the page', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?notice=undecided')
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      // The counts wait; the list does not.
      if (String(input).includes('status=')) await gate
      return jsonResponse({ datasets: rows, next_cursor: null })
    })
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    const search = mount.querySelector<HTMLInputElement>('#publisher-datasets-search')!
    search.focus()
    search.value = 'assig'
    search.dispatchEvent(new Event('input'))
    search.setSelectionRange(2, 2)
    release()
    await until(() => mount.querySelector('.publisher-tab-count') !== null, 'the tab counts')
    const after = mount.querySelector<HTMLInputElement>('#publisher-datasets-search')!
    expect(after).not.toBe(search)
    expect(document.activeElement).toBe(after)
    expect(after.value).toBe('assig')
    expect(after.selectionStart).toBe(2)
  })

  it('keeps a retracted row on the All tab, drawn again as retracted', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?notice=NOTICE-GSL')
    const live = dataset({
      id: 'P',
      title: 'Live',
      published_at: '2026-04-30T12:00:00Z',
      data_notice_id: 'NOTICE-GSL',
      data_notice_decided_at: '2026-12-01T00:00:00Z',
    })
    const fetchFn = vi.fn((url: RequestInfo | URL) =>
      Promise.resolve(
        String(url).includes('/retract')
          ? jsonResponse({ dataset: { retracted_at: '2026-12-12T00:00:00Z' } })
          : jsonResponse({ datasets: [live], next_cursor: null }),
      ),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch, confirm: () => true, fetchCounts: false })
    mount.querySelector<HTMLButtonElement>('.publisher-row-retract')!.click()
    await until(() => mount.querySelector('.publisher-row-delete') !== null, 'the row drawn again')
    expect(mount.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(mount.querySelector('.publisher-badge-status')!.textContent).toBe('Retracted')
    expect(mount.querySelector('.publisher-row-retract')).toBeNull()
    expect(document.activeElement).toBe(mount.querySelector('.publisher-row-delete'))
  })

  it('keeps a retraction through a later repaint, and says it', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?notice=NOTICE-GSL')
    const announcer = document.createElement('div')
    announcer.id = 'a11y-announcer'
    mount.appendChild(announcer)
    const live = dataset({
      id: 'P',
      title: 'Live',
      published_at: '2026-04-30T12:00:00Z',
      data_notice_id: 'NOTICE-GSL',
      data_notice_decided_at: '2026-12-01T00:00:00Z',
    })
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const fetchFn = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('/retract')) return jsonResponse({ dataset: { retracted_at: '2026-12-12T00:00:00Z' } })
      // The tab counts wait, then repaint the page.
      if (String(url).includes('status=')) await gate
      return jsonResponse({ datasets: [live], next_cursor: null })
    })
    const content = document.createElement('div')
    mount.appendChild(content)
    await render(content, { fetchFn: fetchFn as unknown as typeof fetch, confirm: () => true })
    content.querySelector<HTMLButtonElement>('.publisher-row-retract')!.click()
    await until(() => content.querySelector('.publisher-row-delete') !== null, 'the row drawn again')
    await until(() => announcer.textContent !== '', 'the announcement')
    expect(announcer.textContent).toBe('Retracted “Live”.')
    release()
    await until(() => content.querySelector('.publisher-tab-count') !== null, 'the tab counts')
    expect(content.querySelector('.publisher-badge-status')!.textContent).toBe('Retracted')
    expect(content.querySelector('.publisher-row-retract')).toBeNull()
    // Focus, on Delete, came back to it through the repaint.
    expect(document.activeElement).toBe(content.querySelector('#publisher-datasets-row-P-delete'))
  })

  it('draws nothing over the next page when a retract answers after the admin left', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?status=published')
    const announcer = document.createElement('div')
    announcer.id = 'a11y-announcer'
    mount.appendChild(announcer)
    const live = dataset({ id: 'P', title: 'Live', published_at: '2026-04-30T12:00:00Z' })
    let answer!: (r: Response) => void
    const fetchFn = vi.fn((url: RequestInfo | URL) =>
      String(url).includes('/retract')
        ? new Promise<Response>(r => { answer = r })
        : Promise.resolve(jsonResponse({ datasets: [live], next_cursor: null })),
    )
    const content = document.createElement('div')
    mount.appendChild(content)
    await render(content, { fetchFn: fetchFn as unknown as typeof fetch, confirm: () => true, fetchCounts: false })
    content.querySelector<HTMLButtonElement>('.publisher-row-retract')!.click()
    await until(() => answer !== undefined, 'the held retract')
    // The router draws another page into the same mount.
    const elsewhere = document.createElement('p')
    elsewhere.textContent = 'Another page'
    content.replaceChildren(elsewhere)
    answer(jsonResponse({ dataset: { retracted_at: '2026-12-12T00:00:00Z' } }))
    // The anchor: the retract's own announcement, made just before the
    // page's list is told.
    await until(() => announcer.textContent !== '', 'the retract to land')
    expect(content.firstElementChild).toBe(elsewhere)
    expect(content.querySelector('table')).toBeNull()
  })

  it('leaves focus where the admin went when a retract on All answers late', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?notice=NOTICE-GSL')
    const live = dataset({
      id: 'P',
      title: 'Live',
      published_at: '2026-04-30T12:00:00Z',
      data_notice_id: 'NOTICE-GSL',
      data_notice_decided_at: '2026-12-01T00:00:00Z',
    })
    let answer!: (r: Response) => void
    const fetchFn = vi.fn((url: RequestInfo | URL) =>
      String(url).includes('/retract')
        ? new Promise<Response>(r => { answer = r })
        : Promise.resolve(jsonResponse({ datasets: [live], next_cursor: null })),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch, confirm: () => true, fetchCounts: false })
    mount.querySelector<HTMLButtonElement>('.publisher-row-retract')!.click()
    await until(() => answer !== undefined, 'the held retract')
    const search = mount.querySelector<HTMLInputElement>('#publisher-datasets-search')!
    search.focus()
    answer(jsonResponse({ dataset: { retracted_at: '2026-12-12T00:00:00Z' } }))
    await until(() => mount.querySelector('.publisher-row-delete') !== null, 'the row drawn again')
    expect(document.activeElement).toBe(search)
  })

  it('keeps a filter choice not yet applied through a repaint', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?notice=undecided')
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('status=')) await gate
      return jsonResponse({ datasets: rows, next_cursor: null })
    })
    const routerNavigate = vi.fn()
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch, routerNavigate })
    const select = mount.querySelector<HTMLSelectElement>('#publisher-datasets-notice-filter')!
    select.focus()
    select.value = 'none'
    select.dispatchEvent(new Event('change'))
    release()
    await until(() => mount.querySelector('.publisher-tab-count') !== null, 'the tab counts')
    const after = mount.querySelector<HTMLSelectElement>('#publisher-datasets-notice-filter')!
    expect(after).not.toBe(select)
    expect(after.value).toBe('none')
    expect(document.activeElement).toBe(after)
    expect(routerNavigate).not.toHaveBeenCalled()
  })

  it('keeps focus on a tab when the tab counts repaint the page', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?notice=undecided')
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('status=')) await gate
      return jsonResponse({ datasets: rows, next_cursor: null })
    })
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    mount.querySelector<HTMLElement>('#publisher-datasets-tab-published')!.focus()
    release()
    await until(() => mount.querySelector('.publisher-tab-count') !== null, 'the tab counts')
    expect(document.activeElement).toBe(mount.querySelector('#publisher-datasets-tab-published'))
  })

  it('says what the list holds after Apply, and after an Apply that changes nothing', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    const announcer = document.createElement('div')
    announcer.id = 'a11y-announcer'
    document.body.appendChild(announcer)
    try {
      window.history.replaceState(null, '', '/publish/datasets')
      const routerNavigate = vi.fn((path: string) => window.history.replaceState(null, '', path))
      await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false, routerNavigate })
      applyFilter('NOTICE-GSL')
      mount.replaceChildren()
      await render(mount, { fetchFn: listFetch() as unknown as typeof fetch, fetchCounts: false, routerNavigate })
      await until(() => announcer.textContent !== '', 'the announcement')
      expect(announcer.textContent).toBe('4 datasets')
      announcer.textContent = ''
      mount.querySelector<HTMLButtonElement>('#publisher-datasets-notice-apply')!.click()
      await until(() => announcer.textContent !== '', 'the second announcement')
      expect(announcer.textContent).toBe('4 datasets')
      expect(routerNavigate).toHaveBeenCalledTimes(1)
    } finally {
      announcer.remove()
    }
  })

  it('marks an entry\'s label in a cell and in the filter with its language', async () => {
    const french = noticeEntry({ id: 'NOTICE-FR', label: 'Provisoire', lang: 'fr', isDefault: false })
    primeDataNotices({ notices: [noticeEntry(), french] })
    window.history.replaceState(null, '', '/publish/datasets')
    const fetchFn = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          datasets: [dataset({ id: 'F', title: 'French', data_notice_id: 'NOTICE-FR', data_notice_decided_at: '2026-12-01T00:00:00Z' })],
          next_cursor: null,
        }),
      ),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch, fetchCounts: false })
    expect(mount.querySelector('.publisher-cell-notice [lang]')!.getAttribute('lang')).toBe('fr')
    const option = [...mount.querySelectorAll<HTMLOptionElement>('#publisher-datasets-notice-filter option')].find(
      o => o.value === 'NOTICE-FR',
    )!
    expect(option.lang).toBe('fr')
  })

  it('keeps the filter on an empty result, so it can be widened in place', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?notice=NOTICE-GONE')
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ datasets: [], next_cursor: null }))
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch, fetchCounts: false })
    expect(mount.querySelector('.publisher-empty-message')!.textContent).toContain('have that data notice')
    const select = mount.querySelector<HTMLSelectElement>('#publisher-datasets-notice-filter')!
    // An entry the library no longer holds still reads as chosen.
    expect(select.value).toBe('NOTICE-GONE')
  })

  it('sends an unrecognised ?notice= on, and shows the server\'s refusal', async () => {
    window.history.replaceState(null, '', '/publish/datasets?notice=None')
    const fetchFn = vi.fn((_input: RequestInfo | URL) =>
      Promise.resolve(
        new Response(JSON.stringify({ error: 'invalid_notice', message: '?notice= must be a notice id, none or undecided.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch, fetchCounts: false })
    expect(String(fetchFn.mock.calls[0][0])).toContain('notice=None')
    // Said, not swapped for a list the address did not ask for.
    expect(mount.querySelector('.publisher-error')).not.toBeNull()
    expect(mount.querySelector('tbody')).toBeNull()
  })

  it('counts each tab within the notice filter', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    window.history.replaceState(null, '', '/publish/datasets?notice=undecided')
    const fetchFn = listFetch()
    await render(mount, { fetchFn: fetchFn as unknown as typeof fetch })
    await until(() => mount.querySelector('.publisher-tab-count') !== null, 'the tab counts')
    const countUrls = fetchFn.mock.calls.map(c => String(c[0])).filter(u => u.includes('status='))
    expect(countUrls).toHaveLength(3)
    for (const u of countUrls) expect(u).toContain('notice=undecided')
  })
})

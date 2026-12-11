// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToursPage, type ToursPageOptions } from './tours'
import { fetchFeatures, resetFeaturesCache } from '../features'
import type { TourListItem } from '../../tourAuthoring/api'
import { until } from '../../../test-utils'

/** A 200 JSON response — as much of `Response` as `publisherGet` reads. */
function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    type: 'basic',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

/**
 * Stub for the page's `GET /me` role gate, answering with `role`.
 *
 * The gate is fire-and-forget: `renderToursPage` resolves before it
 * does. Its last step reads `role` off the parsed body and acts on it in
 * the same synchronous callback, so once `role` has been read the gate
 * has finished — `gateDone` is the signal `render` waits for.
 */
function meFetch(role: string) {
  let roleReads = 0
  const body = {
    get role() {
      roleReads++
      return role
    },
  }
  const fetchFn = vi.fn(async () => jsonResponse(body))
  return { fetchFn, gateDone: () => roleReads > 0 }
}

/**
 * `renderToursPage` with the `/me` role gate stubbed (as `role`) and
 * waited for. Every test renders through this so none ends with the
 * gate's read still in flight. Unstubbed, that read went to happy-dom's
 * default origin (`http://localhost:3000`), and its failure was logged
 * after the test had finished — on a loaded machine late enough to race
 * the worker's teardown (`Closing rpc while "onUserConsoleLog" was
 * pending`), failing a run whose tests all passed.
 */
async function render(
  content: HTMLElement,
  // `fetchFn` is the `/me` stub this wrapper owns; pass `role` instead.
  options: Omit<ToursPageOptions, 'fetchFn'>,
  role = 'author',
): Promise<ReturnType<typeof meFetch>> {
  const me = meFetch(role)
  await renderToursPage(content, { ...options, fetchFn: me.fetchFn })
  // `publisherGet` issues its fetch synchronously, so by now the gate
  // has either started or been skipped — a list error never runs it.
  if (me.fetchFn.mock.calls.length > 0) {
    await until(me.gateDone, 'the /me role gate to read the role')
  }
  return me
}

// The page reads the node's feature toggles first, through a
// module-level cache. Prime that cache from a stub (tours on) so the
// read never leaves the test either.
beforeEach(async () => {
  resetFeaturesCache()
  await fetchFeatures({
    fetchFn: vi.fn(async () => jsonResponse({ features: { tours: true } })),
  })
})

function makeTour(overrides: Partial<TourListItem> = {}): TourListItem {
  return {
    id: '01HXAAAAAAAAAAAAAAAAAAAAAA',
    slug: 'sample-tour',
    title: 'Sample tour',
    description: null,
    tour_json_ref: 'r2:tours/01HXAAAAAAAAAAAAAAAAAAAAAA/draft.json',
    thumbnail_ref: null,
    visibility: 'public',
    updated_at: '2026-05-21T12:00:00.000Z',
    published_at: null,
    retracted_at: null,
    publisher_id: 'PUB-STAFF',
    ...overrides,
  }
}

describe('renderToursPage (tour/A → /G)', () => {
  it('renders the empty-state shell when the list is empty', async () => {
    const content = document.createElement('div')
    await render(content, {
      navigate: () => {},
      createDraft: vi.fn(),
      listFn: vi.fn(async () => ({ tours: [], next_cursor: null })),
    })
    expect(content.querySelector('.publisher-page-title')?.textContent).toBe('Tours')
    expect(content.querySelector('.publisher-empty')?.textContent).toContain('No tours yet')
  })

  it('hides the New-tour button for a reviewer (no content.create)', async () => {
    const content = document.createElement('div')
    const me = await render(
      content,
      {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({ tours: [], next_cursor: null })),
      },
      'reviewer',
    )
    expect(me.fetchFn).toHaveBeenCalledOnce()
    expect(content.querySelector('.publisher-tour-new-btn')).toBeNull()
  })

  it('keeps the New-tour button for an author (content.create)', async () => {
    const content = document.createElement('div')
    const me = await render(
      content,
      {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({ tours: [], next_cursor: null })),
      },
      'author',
    )
    // The gate ran and finished (render waited on it), so the button
    // surviving means the gate kept it, not that it hadn't decided yet.
    expect(me.fetchFn).toHaveBeenCalledOnce()
    expect(content.querySelector('.publisher-tour-new-btn')).not.toBeNull()
  })

  it('renders a table of tours when the list has rows', async () => {
    const content = document.createElement('div')
    await render(content, {
      navigate: () => {},
      createDraft: vi.fn(),
      listFn: vi.fn(async () => ({
        tours: [
          makeTour({ id: '01HX01', title: 'Draft one' }),
          makeTour({
            id: '01HX02',
            title: 'Published one',
            published_at: '2026-05-21T13:00:00Z',
          }),
        ],
        next_cursor: null,
      })),
    })
    const rows = content.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('Draft one')
    expect(rows[0].textContent).toContain('Draft')
    expect(rows[1].textContent).toContain('Published one')
    expect(rows[1].textContent).toContain('Published')
  })

  it('shows per-status filter counts and filters rows in place', async () => {
    const content = document.createElement('div')
    await render(content, {
      navigate: () => {},
      createDraft: vi.fn(),
      listFn: vi.fn(async () => ({
        tours: [
          makeTour({ id: 'd1', title: 'Draft one' }),
          makeTour({ id: 'p1', title: 'Pub one', published_at: '2026-05-21T13:00:00Z' }),
          makeTour({ id: 'r1', title: 'Ret one', published_at: '2026-05-01T00:00:00Z', retracted_at: '2026-05-10T00:00:00Z' }),
        ],
        next_cursor: null,
      })),
    })
    const counts = Array.from(content.querySelectorAll('.publisher-tours-filter .publisher-tab-count')).map(c => c.textContent)
    expect(counts).toEqual(['3', '1', '1', '1'])

    // Click "Draft" → only the draft row remains visible.
    const draftTab = Array.from(content.querySelectorAll<HTMLButtonElement>('.publisher-tours-filter .publisher-tab')).find(b => b.textContent?.startsWith('Draft'))!
    draftTab.click()
    const visible = Array.from(content.querySelectorAll<HTMLElement>('tbody tr')).filter(r => !r.hidden)
    expect(visible).toHaveLength(1)
    expect(visible[0].textContent).toContain('Draft one')
  })

  it('Edit / title link navigates to /?tourEdit=<id>', async () => {
    const content = document.createElement('div')
    const navigate = vi.fn()
    await render(content, {
      navigate,
      createDraft: vi.fn(),
      listFn: vi.fn(async () => ({
        tours: [makeTour({ id: '01HX_T1' })],
        next_cursor: null,
      })),
    })
    content.querySelector<HTMLAnchorElement>('.publisher-row-link')!.click()
    expect(navigate).toHaveBeenCalledWith('/?tourEdit=01HX_T1')
  })

  it('POSTs /publish/tours/draft and navigates to /?tourEdit=<new-id> on New tour click', async () => {
    const content = document.createElement('div')
    const navigate = vi.fn()
    const createDraft = vi.fn(async () => ({
      tour: {
        id: '01HXAAAAAAAAAAAAAAAAAAAAAA',
        slug: 'untitled-tour-aaaaaa',
        title: 'Untitled tour AAAAAA',
        tour_json_ref: 'r2:tours/01HXAAAAAAAAAAAAAAAAAAAAAA/draft.json',
        updated_at: '2026-05-21T20:30:00.000Z',
      },
    }))
    await render(content, {
      navigate,
      createDraft,
      listFn: vi.fn(async () => ({ tours: [], next_cursor: null })),
    })
    content
      .querySelector<HTMLButtonElement>('button[aria-label="Start a new tour"]')!
      .click()
    await Promise.resolve()
    await Promise.resolve()
    expect(createDraft).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledWith('/?tourEdit=01HXAAAAAAAAAAAAAAAAAAAAAA')
  })

  it('surfaces a list-fetch error inline', async () => {
    const content = document.createElement('div')
    await render(content, {
      navigate: () => {},
      createDraft: vi.fn(),
      listFn: vi.fn(async () => ({
        error: 'Network unavailable',
        kind: 'network' as const,
      })),
    })
    expect(content.querySelector('.publisher-empty')?.textContent).toContain(
      'Network unavailable',
    )
  })

  it('delegates session errors to the shared warmup handler', async () => {
    // Phase 3pt-review/H — mirrors the /publish/datasets pattern.
    // A `kind: 'session'` from listTours triggers the auto-warmup
    // redirect via `handleSessionError`; the page deliberately
    // renders nothing afterwards because the navigation has
    // already unmounted it. Copilot discussion_r3291171442.
    window.history.replaceState(null, '', '/publish/tours')
    sessionStorage.clear()
    const content = document.createElement('div')
    const navigate = vi.fn()
    await render(content, {
      navigate,
      createDraft: vi.fn(),
      listFn: vi.fn(async () => ({
        error: 'Session expired — please sign in again',
        kind: 'session' as const,
      })),
    })
    expect(navigate).toHaveBeenCalledOnce()
    expect(content.querySelector('.publisher-empty')).toBeNull()
  })

  it('marks table headers with scope="col" for screen-reader navigation', async () => {
    const content = document.createElement('div')
    await render(content, {
      navigate: () => {},
      createDraft: vi.fn(),
      listFn: vi.fn(async () => ({
        tours: [makeTour({ id: '01HX01' })],
        next_cursor: null,
      })),
    })
    const ths = content.querySelectorAll('thead th')
    expect(ths.length).toBeGreaterThan(0)
    ths.forEach(th => expect(th.getAttribute('scope')).toBe('col'))
  })

  it('clears prior content (idempotent re-render)', async () => {
    const content = document.createElement('div')
    content.innerHTML = '<div class="stale">stale</div>'
    await render(content, {
      navigate: () => {},
      createDraft: vi.fn(),
      listFn: vi.fn(async () => ({ tours: [], next_cursor: null })),
    })
    expect(content.querySelector('.stale')).toBeNull()
    expect(content.querySelector('.publisher-shell')).toBeTruthy()
  })

  describe('Delete (tour/G)', () => {
    it('confirms first, then DELETEs and removes the row on success', async () => {
      const content = document.createElement('div')
      const deleteFn = vi.fn(async () => ({ deleted_id: '01HX_T1' }))
      const confirm = vi.fn<(message: string) => boolean>(() => true)
      await render(content, {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({
          tours: [makeTour({ id: '01HX_T1', title: 'Goodbye tour' })],
          next_cursor: null,
        })),
        deleteFn,
        confirm,
      })
      const deleteBtn = content.querySelector<HTMLButtonElement>(
        '.publisher-row-delete',
      )!
      deleteBtn.click()
      expect(confirm).toHaveBeenCalledOnce()
      expect(confirm.mock.calls[0]?.[0]).toContain('Goodbye tour')
      // Microtask pumps for the async delete + DOM removal.
      await Promise.resolve()
      await Promise.resolve()
      expect(deleteFn).toHaveBeenCalledWith('01HX_T1')
      expect(content.querySelector('tbody tr')).toBeNull()
    })

    it('does not DELETE when the publisher cancels the confirm', async () => {
      const content = document.createElement('div')
      const deleteFn = vi.fn()
      await render(content, {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({
          tours: [makeTour({ id: '01HX_T1' })],
          next_cursor: null,
        })),
        deleteFn,
        confirm: () => false,
      })
      content.querySelector<HTMLButtonElement>('.publisher-row-delete')!.click()
      await Promise.resolve()
      expect(deleteFn).not.toHaveBeenCalled()
      // Row stays.
      expect(content.querySelectorAll('tbody tr')).toHaveLength(1)
    })

    it('surfaces a server error inline and keeps the row visible', async () => {
      const content = document.createElement('div')
      const deleteFn = vi.fn(async () => ({ error: 'Server error (500)' }))
      await render(content, {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({
          tours: [makeTour({ id: '01HX_T1' })],
          next_cursor: null,
        })),
        deleteFn,
        confirm: () => true,
      })
      const deleteBtn = content.querySelector<HTMLButtonElement>(
        '.publisher-row-delete',
      )!
      deleteBtn.click()
      await Promise.resolve()
      await Promise.resolve()
      expect(content.querySelectorAll('tbody tr')).toHaveLength(1)
      expect(
        content.querySelector('.publisher-row-action-status')?.textContent,
      ).toContain('Server error')
      expect(deleteBtn.disabled).toBe(false)
    })
  })

  describe('Retract (tour/G follow-up)', () => {
    it('shows a Retract button only on currently-published rows', async () => {
      const content = document.createElement('div')
      await render(content, {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({
          tours: [
            makeTour({ id: '01HX_DRAFT', title: 'Draft only' }),
            makeTour({
              id: '01HX_PUB',
              title: 'Published',
              published_at: '2026-05-22T00:00:00Z',
            }),
            makeTour({
              id: '01HX_RETR',
              title: 'Already retracted',
              published_at: '2026-05-22T00:00:00Z',
              retracted_at: '2026-05-22T01:00:00Z',
            }),
          ],
          next_cursor: null,
        })),
      })
      const rows = content.querySelectorAll('tbody tr')
      expect(rows[0].querySelector('.publisher-row-retract')).toBeNull()
      expect(rows[1].querySelector('.publisher-row-retract')).not.toBeNull()
      expect(rows[2].querySelector('.publisher-row-retract')).toBeNull()
    })

    it('renders the Retracted status badge for retracted rows', async () => {
      const content = document.createElement('div')
      await render(content, {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({
          tours: [
            makeTour({
              id: '01HX_RETR',
              title: 'Retracted tour',
              published_at: '2026-05-22T00:00:00Z',
              retracted_at: '2026-05-22T01:00:00Z',
            }),
          ],
          next_cursor: null,
        })),
      })
      const badge = content.querySelector('.publisher-badge-retracted')
      expect(badge).not.toBeNull()
      expect(badge?.textContent).toBe('Retracted')
    })

    it('confirms first, then POSTs and flips the row to Retracted on success', async () => {
      const content = document.createElement('div')
      const retractFn = vi.fn(async () => ({
        tour: {
          id: '01HX_PUB',
          slug: 'p',
          title: 'Published',
          tour_json_ref: 'r2:tours/01HX_PUB/published/01HY.json',
          updated_at: '2026-05-22T02:00:00.000Z',
        },
      }))
      const confirm = vi.fn<(message: string) => boolean>(() => true)
      await render(content, {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({
          tours: [
            makeTour({
              id: '01HX_PUB',
              title: 'Published',
              published_at: '2026-05-22T00:00:00Z',
            }),
          ],
          next_cursor: null,
        })),
        retractFn,
        confirm,
      })
      const retractBtn = content.querySelector<HTMLButtonElement>(
        '.publisher-row-retract',
      )!
      retractBtn.click()
      expect(confirm).toHaveBeenCalledOnce()
      expect(confirm.mock.calls[0]?.[0]).toContain('Published')
      await Promise.resolve()
      await Promise.resolve()
      expect(retractFn).toHaveBeenCalledWith('01HX_PUB')
      // Row still present.
      expect(content.querySelectorAll('tbody tr')).toHaveLength(1)
      // Status flipped to Retracted.
      const badge = content.querySelector('.publisher-badge-retracted')
      expect(badge?.textContent).toBe('Retracted')
      // Retract button is gone.
      expect(content.querySelector('.publisher-row-retract')).toBeNull()
    })

    it('does not retract when the publisher cancels the confirm', async () => {
      const content = document.createElement('div')
      const retractFn = vi.fn()
      await render(content, {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({
          tours: [
            makeTour({
              id: '01HX_PUB',
              published_at: '2026-05-22T00:00:00Z',
            }),
          ],
          next_cursor: null,
        })),
        retractFn,
        confirm: () => false,
      })
      content.querySelector<HTMLButtonElement>('.publisher-row-retract')!.click()
      await Promise.resolve()
      expect(retractFn).not.toHaveBeenCalled()
      // Still showing Published.
      expect(
        content.querySelector('.publisher-badge-published')?.textContent,
      ).toBe('Published')
    })

    it('surfaces a server error inline and leaves the row published', async () => {
      const content = document.createElement('div')
      const retractFn = vi.fn(async () => ({ error: 'Server error (500)' }))
      await render(content, {
        navigate: () => {},
        createDraft: vi.fn(),
        listFn: vi.fn(async () => ({
          tours: [
            makeTour({
              id: '01HX_PUB',
              published_at: '2026-05-22T00:00:00Z',
            }),
          ],
          next_cursor: null,
        })),
        retractFn,
        confirm: () => true,
      })
      const retractBtn = content.querySelector<HTMLButtonElement>(
        '.publisher-row-retract',
      )!
      retractBtn.click()
      await Promise.resolve()
      await Promise.resolve()
      expect(
        content.querySelector('.publisher-row-retract ~ .publisher-row-action-status')
          ?.textContent,
      ).toContain('Server error')
      expect(retractBtn.disabled).toBe(false)
      // Still Published.
      expect(content.querySelector('.publisher-badge-published')).not.toBeNull()
    })
  })
})

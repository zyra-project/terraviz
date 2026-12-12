// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The data-notice library card on Node profile: the entries and their
 * usage, the read-only view, Delete's refusals said up front, the
 * editor's counters, local checks and the bodies it sends, the
 * undecided option's save, the assign drawer, and the live preview.
 */

import { describe, expect, it, vi } from 'vitest'
import { until } from '../../../test-utils'
import type { DataNoticeLibrary } from '../data-notice-library'
import type { DataNoticeEntry, DataNoticeOptions, PublisherDataset } from '../types'
import { noticeEntry } from '../test-helpers'
import { buildDataNoticeCard, noticeListHref } from './data-notice-card'

interface Sent {
  method: string
  url: string
  body: unknown
}

/**
 * A stand-in for the publisher API: the library reads answer from
 * `state`, which a test's writes change, and every request is kept.
 */
function fakeServer(init: {
  notices: DataNoticeEntry[]
  undecidedDatasets?: number
  options?: Partial<DataNoticeOptions>
  datasets?: Array<Pick<PublisherDataset, 'id' | 'title'>>
  answer?: (sent: Sent) => Response | undefined
}) {
  const state = {
    notices: init.notices,
    undecidedDatasets: init.undecidedDatasets ?? 0,
    options: { undecided: 'none', output: 'allow', ...init.options } as DataNoticeOptions,
  }
  const sent: Sent[] = []
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init2?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init2?.method ?? 'GET'
    const body = typeof init2?.body === 'string' ? JSON.parse(init2.body) : undefined
    const entry = { method, url, body }
    sent.push(entry)
    const custom = init.answer?.(entry)
    if (custom) return custom
    if (method === 'GET' && url.startsWith('/api/v1/publish/data-notices')) {
      return json(200, { notices: state.notices, undecidedDatasets: state.undecidedDatasets })
    }
    if (method === 'GET' && url.startsWith('/api/v1/publish/node-settings')) {
      return json(200, { features: {}, dataNotices: state.options, updatedBy: null, updatedAt: null })
    }
    if (method === 'GET' && url.startsWith('/api/v1/publish/datasets')) {
      return json(200, {
        datasets: (init.datasets ?? []).map(d => ({ ...d, slug: d.id.toLowerCase(), status: 'draft' })),
        next_cursor: null,
      })
    }
    if (method === 'PUT' && url === '/api/v1/publish/node-settings') {
      state.options = (body as { dataNotices: DataNoticeOptions }).dataNotices
      return json(200, { features: {}, dataNotices: state.options, updatedBy: 'PUB-ADMIN', updatedAt: 'now' })
    }
    if (method === 'POST' && url === '/api/v1/publish/data-notices') {
      const created = noticeEntry({ ...(body as object), id: 'NOTICE-NEW', usage: 0 })
      state.notices = [...state.notices, created]
      return json(201, { notice: created })
    }
    if (method === 'PUT' && url.startsWith('/api/v1/publish/data-notices/')) {
      const id = decodeURIComponent(url.split('/').pop()!)
      const updated = { ...state.notices.find(n => n.id === id)!, ...(body as object) }
      state.notices = state.notices.map(n => (n.id === id ? updated : n))
      return json(200, { notice: updated })
    }
    if (method === 'DELETE') {
      const id = decodeURIComponent(url.split('/').pop()!)
      state.notices = state.notices.filter(n => n.id !== id)
      return json(200, { deleted: true })
    }
    if (method === 'POST' && url === '/api/v1/publish/data-notices/assign') {
      return json(200, { assigned: (body as { datasetIds: string[] }).datasetIds.length })
    }
    return json(404, { error: 'not_found' })
  }) as unknown as typeof fetch
  return { fetchFn, sent, state }
}

function libraryOf(server: ReturnType<typeof fakeServer>): DataNoticeLibrary {
  return {
    notices: server.state.notices,
    undecidedDatasets: server.state.undecidedDatasets,
    options: server.state.options,
  }
}

function mount(card: HTMLElement): HTMLElement {
  document.body.replaceChildren(card)
  return card
}

const OTHER = noticeEntry({
  id: 'NOTICE-EXP',
  label: 'EXPERIMENTAL',
  text: 'This product is experimental and may change without notice.',
  icon: 'info',
  isDefault: false,
  usage: 0,
})

const button = (root: HTMLElement, scope: string, text: string): HTMLButtonElement =>
  [...root.querySelectorAll<HTMLButtonElement>(`${scope} button`)].find(b => b.textContent === text)!

describe('buildDataNoticeCard', () => {
  it('lists each entry with its wording, the Default badge, and usage linked to the filtered list', () => {
    const server = fakeServer({
      notices: [noticeEntry({ usage: 12 }), OTHER],
      undecidedDatasets: 180,
      options: { undecided: 'default' },
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    const gsl = card.querySelector<HTMLElement>('[data-notice-id="NOTICE-GSL"]')!
    expect(gsl.querySelector('h3')!.textContent).toBe('RESEARCH PURPOSES ONLY')
    expect(gsl.querySelector('.publisher-badge')!.textContent).toBe('Default')
    expect(gsl.textContent).toContain('should not be used to make decisions')
    const links = [...gsl.querySelectorAll<HTMLAnchorElement>('.publisher-nodeprofile-notice-usage a')]
    expect(links.map(a => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Assigned to 12 datasets', noticeListHref('NOTICE-GSL')],
      ['Also shown on 180 undecided datasets', noticeListHref('undecided')],
    ])
    // An entry nobody uses has no link and no second line.
    const exp = card.querySelector<HTMLElement>('[data-notice-id="NOTICE-EXP"]')!
    expect(exp.querySelector('.publisher-badge')).toBeNull()
    expect(exp.querySelectorAll('.publisher-nodeprofile-notice-usage a')).toHaveLength(0)
    expect(exp.querySelector('.publisher-nodeprofile-notice-usage')!.textContent).toBe('Assigned to 0 datasets')
    expect(noticeListHref('A B')).toBe('/publish/datasets?notice=A%20B')
  })

  it('follows a usage link through the router when it is given one', () => {
    const server = fakeServer({ notices: [noticeEntry({ usage: 3 })] })
    const routerNavigate = vi.fn()
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn, routerNavigate }))
    card.querySelector<HTMLAnchorElement>('.publisher-nodeprofile-notice-usage a')!.click()
    expect(routerNavigate).toHaveBeenCalledWith('/publish/datasets?notice=NOTICE-GSL')
  })

  it('shows the library read-only to a non-admin: no controls, the undecided choice in words', () => {
    const server = fakeServer({ notices: [noticeEntry()], undecidedDatasets: 4, options: { undecided: 'default' } })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: false, fetchFn: server.fetchFn }))
    // The only button is the preview strip's own disclosure.
    const controls = [...card.querySelectorAll('button, input, select, textarea')].filter(
      n => !n.closest('.publisher-notice-preview'),
    )
    expect(controls).toHaveLength(0)
    expect(card.textContent).toContain('Only an admin can change data notices.')
    expect(card.textContent).toContain('show the default notice. 4 datasets are undecided.')
    // The preview still shows what visitors get.
    expect(card.querySelector('.publisher-nodeprofile-notice-preview')!.hasAttribute('hidden')).toBe(false)
    expect(card.querySelector('.publisher-notice-preview')!.textContent).toContain('RESEARCH PURPOSES ONLY')
  })

  it('says why Delete is unavailable beside it: in use, or the default undecided datasets show', () => {
    const server = fakeServer({
      notices: [noticeEntry({ usage: 0 }), { ...OTHER, usage: 2 }],
      undecidedDatasets: 5,
      options: { undecided: 'default' },
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    for (const [id, why] of [
      ['NOTICE-GSL', "Undecided datasets show this default, so it can't be deleted while they do."],
      ['NOTICE-EXP', "In use on 2 datasets, so it can't be deleted."],
    ] as const) {
      const del = button(card, `[data-notice-id="${id}"]`, 'Delete')
      expect(del.disabled).toBe(true)
      const described = del.getAttribute('aria-describedby')!.split(' ')
      expect(described.map(d => document.getElementById(d)?.textContent)).toContain(why)
    }
  })

  it('deletes an unused entry after confirming, and reads the library again', async () => {
    const server = fakeServer({ notices: [noticeEntry(), OTHER] })
    const confirm = vi.fn(() => true)
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn, confirm }))
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Delete').click()
    expect(confirm).toHaveBeenCalledWith('Delete the notice "EXPERIMENTAL"? No dataset uses it.')
    await until(() => card.querySelector('[role="status"]')!.textContent !== '', 'the delete to finish')
    expect(server.sent.find(s => s.method === 'DELETE')!.url).toBe('/api/v1/publish/data-notices/NOTICE-EXP')
    expect(card.querySelector('[data-notice-id="NOTICE-EXP"]')).toBeNull()
    expect(card.querySelector('[role="status"]')!.textContent).toBe('Deleted "EXPERIMENTAL".')
    expect(document.activeElement?.id).toMatch(/-heading$/)
  })

  it('sends nothing when the delete is not confirmed', () => {
    const server = fakeServer({ notices: [noticeEntry(), OTHER] })
    const card = mount(
      buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn, confirm: () => false }),
    )
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Delete').click()
    expect(server.sent).toHaveLength(0)
  })

  it('counts the label and text as typed, cleaned, and marks a count over the limit', () => {
    const server = fakeServer({ notices: [] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    expect(card.textContent).toContain('No notices yet.')
    button(card, '', 'Add a notice').click()
    const label = card.querySelector<HTMLInputElement>('input[id$="-label"]')!
    expect(document.activeElement).toBe(label)
    const counter = card.querySelector<HTMLElement>(`#${label.id}-count`)!
    expect(counter.textContent).toBe('0 of 40 characters')
    expect(label.getAttribute('aria-describedby')!.split(' ')).toContain(counter.id)
    label.value = 'RESEARCH ONLY'
    label.dispatchEvent(new Event('input'))
    expect(counter.textContent).toBe('13 of 40 characters')
    // A pasted break in the text counts as the space it is saved as.
    const text = card.querySelector<HTMLTextAreaElement>('textarea[id$="-text"]')!
    text.value = 'One.\r\nTwo.'
    text.dispatchEvent(new Event('input'))
    expect(card.querySelector(`#${text.id}-count`)!.textContent).toBe('9 of 600 characters')
    label.value = 'X'.repeat(41)
    label.dispatchEvent(new Event('input'))
    expect(counter.classList.contains('publisher-nodeprofile-notice-counter-over')).toBe(true)
  })

  it('refuses an over-long label before sending, and says so under the field', () => {
    const server = fakeServer({ notices: [] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '', 'Add a notice').click()
    const label = card.querySelector<HTMLInputElement>('input[id$="-label"]')!
    label.value = 'X'.repeat(41)
    label.dispatchEvent(new Event('input'))
    const text = card.querySelector<HTMLTextAreaElement>('textarea[id$="-text"]')!
    text.value = 'Some wording.'
    text.dispatchEvent(new Event('input'))
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    expect(server.sent).toHaveLength(0)
    const labelAfter = card.querySelector<HTMLInputElement>('input[id$="-label"]')!
    expect(labelAfter.getAttribute('aria-invalid')).toBe('true')
    expect(card.querySelector(`#${labelAfter.id}-err`)!.textContent).toBe('This is too long.')
    expect(document.activeElement).toBe(labelAfter)
  })

  it('creates the first entry as the default, with the circled exclamation and the text cleaned', async () => {
    const server = fakeServer({ notices: [] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '', 'Add a notice').click()
    expect(card.querySelector<HTMLInputElement>('input[id$="-icon-notice"]')!.checked).toBe(true)
    expect(card.querySelector<HTMLInputElement>('input[id$="-default"]')!.checked).toBe(true)
    const label = card.querySelector<HTMLInputElement>('input[id$="-label"]')!
    label.value = 'PROVISIONAL'
    label.dispatchEvent(new Event('input'))
    const text = card.querySelector<HTMLTextAreaElement>('textarea[id$="-text"]')!
    text.value = 'Provisional data.\nSubject to change.'
    text.dispatchEvent(new Event('input'))
    // The preview follows the typing.
    expect(card.querySelector('.publisher-notice-preview')!.textContent).toContain('PROVISIONAL')
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    await until(() => card.querySelector('[data-notice-id="NOTICE-NEW"]') !== null, 'the new entry to list')
    expect(server.sent.find(s => s.method === 'POST')!.body).toEqual({
      label: 'PROVISIONAL',
      text: 'Provisional data. Subject to change.',
      lang: 'en',
      icon: 'notice',
      isDefault: true,
    })
    expect(card.querySelector('.publisher-nodeprofile-notice-editor')).toBeNull()
    expect(card.querySelector('[role="status"]')!.textContent).toContain('Saved')
  })

  it('edits an entry with a PUT to its id, keeping what was not changed', async () => {
    const server = fakeServer({ notices: [noticeEntry(), OTHER] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Edit').click()
    const label = card.querySelector<HTMLInputElement>('input[id$="-label"]')!
    expect(label.value).toBe('EXPERIMENTAL')
    card.querySelector<HTMLInputElement>('input[id$="-icon-research"]')!.click()
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    await until(() => server.sent.some(s => s.method === 'PUT'), 'the PUT')
    const put = server.sent.find(s => s.method === 'PUT')!
    expect(put.url).toBe('/api/v1/publish/data-notices/NOTICE-EXP')
    expect(put.body).toEqual({ label: 'EXPERIMENTAL', text: OTHER.text, lang: 'en', icon: 'research', isDefault: false })
  })

  it('puts a refusal from the server under its field', async () => {
    const server = fakeServer({
      notices: [noticeEntry(), OTHER],
      answer: s =>
        s.method === 'PUT'
          ? new Response(
              JSON.stringify({ errors: [{ field: 'label', code: 'label_taken', message: 'Another notice already has this label.' }] }),
              { status: 409 },
            )
          : undefined,
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Edit').click()
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    await until(() => card.querySelector('.publisher-form-error') !== null, 'the field error')
    const label = card.querySelector<HTMLInputElement>('input[id$="-label"]')!
    expect(card.querySelector(`#${label.id}-err`)!.textContent).toBe('Another notice already has this label.')
    expect(card.querySelector('[role="status"]')!.textContent).toBe("The notice wasn't saved. Check the fields marked above.")
  })

  it('says why unmarking the default was refused while undecided datasets show it', async () => {
    const conflict = (error: string) =>
      fakeServer({
        notices: [noticeEntry()],
        options: { undecided: 'default' },
        answer: s => (s.method === 'PUT' ? new Response(JSON.stringify({ error, message: 'x' }), { status: 409 }) : undefined),
      })
    for (const [code, said] of [
      ['default_in_use', 'Undecided datasets show this default.'],
      ['default_conflict', 'Another notice became the default while this was being saved.'],
    ] as const) {
      const server = conflict(code)
      const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
      button(card, '[data-notice-id="NOTICE-GSL"]', 'Edit').click()
      card.querySelector<HTMLInputElement>('input[id$="-default"]')!.click()
      button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
      await until(() => card.querySelector('[role="status"]')!.textContent !== '', `the ${code} message`)
      expect(card.querySelector('[role="status"]')!.textContent).toContain(said)
      expect(card.querySelector('.publisher-nodeprofile-notice-editor')).not.toBeNull()
    }
  })

  it('saves the undecided option with the stored output setting sent back unchanged', async () => {
    const server = fakeServer({ notices: [noticeEntry()], undecidedDatasets: 7, options: { undecided: 'none', output: 'refuse' } })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    const count = card.querySelector<HTMLAnchorElement>('[id$="-undecided-count"] a')!
    expect(count.textContent).toBe('7 datasets are undecided.')
    expect(count.getAttribute('href')).toBe('/publish/datasets?notice=undecided')
    card.querySelector<HTMLInputElement>('input[id$="-undecided-default"]')!.click()
    card.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-undecided-save')!.click()
    await until(() => card.querySelector('[role="status"]')!.textContent !== '', 'the save')
    expect(server.sent.find(s => s.method === 'PUT')!.body).toEqual({ dataNotices: { undecided: 'default', output: 'refuse' } })
    expect(card.querySelector<HTMLInputElement>('input[id$="-undecided-default"]')!.checked).toBe(true)
    // The default's usage now says where else it shows.
    expect(card.querySelector('[data-notice-id="NOTICE-GSL"]')!.textContent).toContain('Also shown on 7 undecided datasets')
  })

  it('cannot turn on the default for undecided datasets when there is no default entry', () => {
    const server = fakeServer({ notices: [OTHER] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    const radio = card.querySelector<HTMLInputElement>('input[id$="-undecided-default"]')!
    expect(radio.disabled).toBe(true)
    const why = radio.getAttribute('aria-describedby')!.split(' ').map(d => document.getElementById(d)?.textContent)
    expect(why.some(w => w?.includes('first mark a notice as the default'))).toBe(true)
  })

  it('assigns a notice to the datasets picked in the drawer, undecided ones listed first', async () => {
    const server = fakeServer({
      notices: [noticeEntry()],
      undecidedDatasets: 2,
      datasets: [
        { id: 'DS-A', title: 'Sea surface temperature' },
        { id: 'DS-B', title: 'Hurricane tracks' },
      ],
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    const open = button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…')
    open.click()
    const drawer = card.querySelector<HTMLElement>('[role="region"]')!
    expect(drawer.id).toBe(open.getAttribute('aria-controls'))
    expect(button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement?.id).toMatch(/-drawer-search$/)
    await until(() => drawer.querySelectorAll('input[type="checkbox"][id*="-pick-"]').length === 2, 'the dataset list')
    expect(server.sent.find(s => s.url.startsWith('/api/v1/publish/datasets'))!.url).toBe('/api/v1/publish/datasets?notice=undecided')
    const assign = drawer.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-assign')!
    expect(assign.disabled).toBe(true)
    // The search narrows the list by title.
    const search = drawer.querySelector<HTMLInputElement>('input[type="search"]')!
    search.value = 'hurr'
    search.dispatchEvent(new Event('input'))
    const picks = drawer.querySelectorAll<HTMLInputElement>('input[id*="-pick-"]')
    expect(picks).toHaveLength(1)
    picks[0].click()
    expect(assign.textContent).toBe('Assign to 1 dataset')
    assign.click()
    await until(() => card.querySelector('[role="region"]') === null, 'the drawer to close')
    expect(server.sent.find(s => s.url.endsWith('/assign'))!.body).toEqual({ datasetIds: ['DS-B'], noticeId: 'NOTICE-GSL' })
    expect(card.querySelector('[role="status"]')!.textContent).toBe(
      'Assigned to 1 dataset. Visitors see the change within about five minutes.',
    )
  })

  it('assigns No notice as a null noticeId, and lists every dataset when the box is cleared', async () => {
    const server = fakeServer({ notices: [noticeEntry()], undecidedDatasets: 0, datasets: [{ id: 'DS-A', title: 'Sea ice' }] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').click()
    const drawer = card.querySelector<HTMLElement>('[role="region"]')!
    // Nothing is undecided, so the box starts cleared and the read
    // covers every choice.
    expect(drawer.querySelector<HTMLInputElement>('input[id$="-drawer-undecided"]')!.checked).toBe(false)
    await until(() => drawer.querySelector('input[id*="-pick-"]') !== null, 'the dataset list')
    expect(server.sent.find(s => s.url.startsWith('/api/v1/publish/datasets'))!.url).toBe('/api/v1/publish/datasets')
    drawer.querySelector<HTMLSelectElement>('select')!.value = 'none'
    drawer.querySelector<HTMLInputElement>('input[id*="-pick-"]')!.click()
    drawer.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-assign')!.click()
    await until(() => server.sent.some(s => s.url.endsWith('/assign')), 'the assign')
    expect(server.sent.find(s => s.url.endsWith('/assign'))!.body).toEqual({ datasetIds: ['DS-A'], noticeId: null })
  })

  it('previews the default entry, and an editor with nothing typed says so in its place', () => {
    const server = fakeServer({ notices: [OTHER, noticeEntry()] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    expect(card.querySelector('.publisher-notice-preview')!.textContent).toContain('RESEARCH PURPOSES ONLY')
    button(card, '', 'Add a notice').click()
    const wrap = card.querySelector<HTMLElement>('.publisher-nodeprofile-notice-preview')!
    expect(wrap.hidden).toBe(false)
    expect(card.querySelector<HTMLElement>('.publisher-notice-preview')!.hidden).toBe(true)
    expect(wrap.textContent).toContain("Type the notice's text to see it here.")
  })
})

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

const TIMING =
  'Pages opened after a change show it within about five minutes; a page already open, such as a kiosk, may keep the old wording until it reloads.'

const button = (root: HTMLElement, scope: string, text: string): HTMLButtonElement =>
  [...root.querySelectorAll<HTMLButtonElement>(`${scope} button`)].find(b => b.textContent === text)!

/** The card's own status line (the drawer has one for its results). */
const status = (card: HTMLElement): HTMLElement => card.querySelector<HTMLElement>(':scope > [role="status"]')!

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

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
    expect(card.textContent).toContain('Only an admin can change this library.')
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
    expect(confirm).toHaveBeenCalledWith('Delete the notice “EXPERIMENTAL”? No dataset uses it.')
    await until(() => card.querySelector('[role="status"]')!.textContent !== '', 'the delete to finish')
    expect(server.sent.find(s => s.method === 'DELETE')!.url).toBe('/api/v1/publish/data-notices/NOTICE-EXP')
    expect(card.querySelector('[data-notice-id="NOTICE-EXP"]')).toBeNull()
    expect(card.querySelector('[role="status"]')!.textContent).toBe('Deleted “EXPERIMENTAL”.')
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
    // Said in words, not only by colour.
    expect(counter.textContent).toBe('41 of 40 characters: 1 too many')
    expect(label.getAttribute('aria-required')).toBe('true')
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
    expect(card.querySelector(`#${labelAfter.id}-err`)!.textContent).toBe('Keep this to 40 characters or fewer.')
    expect(document.activeElement).toBe(labelAfter)
    expect(card.querySelector('[role="status"]')!.textContent).toBe("The notice wasn't saved. Fix the fields marked with an error.")
    // Typing in the field takes its error away.
    labelAfter.value = 'X'.repeat(40)
    labelAfter.dispatchEvent(new Event('input'))
    expect(labelAfter.hasAttribute('aria-invalid')).toBe(false)
    expect(card.querySelector(`#${labelAfter.id}-err`)).toBeNull()
    expect(labelAfter.getAttribute('aria-describedby')).not.toContain('-err')
    // With no field marked any more, the message about them goes too.
    expect(card.querySelector('[role="status"]')!.textContent).toBe('')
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
    expect(card.querySelector('[role="status"]')!.textContent).toBe("The notice wasn't saved. Fix the fields marked with an error.")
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

  it('saves the output-page switch with the stored undecided option sent back unchanged (1d)', async () => {
    const server = fakeServer({ notices: [noticeEntry()], undecidedDatasets: 3, options: { undecided: 'default', output: 'allow' } })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    const box = card.querySelector<HTMLInputElement>('input[id$="-output"]')!
    expect(box.type).toBe('checkbox')
    expect(box.checked).toBe(true)
    expect(card.querySelector(`label[for="${box.id}"]`)!.textContent).toBe('Show datasets with a notice on the output page')
    // What it does is the box's description, not part of its name.
    const help = document.getElementById(box.getAttribute('aria-describedby')!)!
    expect(help.textContent).toContain("the output page shows the Earth with today's clouds instead")
    // It says which outputs it doesn't reach, and that undecided datasets count.
    expect(help.textContent).toContain("the desktop app's output windows aren't affected")
    expect(help.textContent).toContain('including undecided ones that show the default notice')
    box.click()
    button(card, '.publisher-nodeprofile-notice-output', 'Save output page setting').click()
    await until(() => status(card).textContent !== '', 'the save')
    expect(server.sent.filter(s => s.method === 'PUT').map(s => s.body)).toEqual([
      { dataNotices: { undecided: 'default', output: 'refuse' } },
    ])
    expect(status(card).textContent).toBe('Saved. Output pages follow it within about five minutes, including ones already open.')
    expect(status(card).classList.contains('publisher-nodeprofile-status-error')).toBe(false)
    // Repainted from the node's answer, with focus on its Save button,
    // so the box's long description isn't read again ahead of "Saved".
    const again = card.querySelector<HTMLInputElement>('input[id$="-output"]')!
    expect(again).not.toBe(box)
    expect(again.checked).toBe(false)
    expect(document.activeElement).toBe(card.querySelector('[id$="-output-save"]'))
  })

  it.each([
    ['the library', '/api/v1/publish/data-notices'],
    ['the settings', '/api/v1/publish/node-settings'],
  ])('keeps a saved output setting when %s read after it fails, so the next save sends it', async (_, failing) => {
    let saved = false
    const server = fakeServer({
      notices: [noticeEntry({ isDefault: true })],
      options: { undecided: 'none', output: 'allow' },
      answer: sent => {
        if (sent.method === 'PUT') saved = true
        return saved && sent.method === 'GET' && sent.url.startsWith(failing)
          ? new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } })
          : undefined
      },
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    card.querySelector<HTMLInputElement>('input[id$="-output"]')!.click()
    button(card, '.publisher-nodeprofile-notice-output', 'Save output page setting').click()
    await until(() => status(card).textContent !== '', 'the save')
    expect(status(card).textContent).toBe('Saved. Output pages follow it within about five minutes, including ones already open.')
    // Redrawn as saved, not as the card read it before the save.
    expect(card.querySelector<HTMLInputElement>('input[id$="-output"]')!.checked).toBe(false)
    // And the other option's save sends the saved refusal back.
    card.querySelector<HTMLInputElement>('input[id$="-undecided-default"]')!.click()
    card.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-undecided-save')!.click()
    await until(() => server.sent.filter(s => s.method === 'PUT').length === 2, 'the second save')
    expect(server.sent.filter(s => s.method === 'PUT').map(s => s.body)).toEqual([
      { dataNotices: { undecided: 'none', output: 'refuse' } },
      { dataNotices: { undecided: 'default', output: 'refuse' } },
    ])
  })

  it.each([
    ['what the node says it saved', { undecided: 'default', output: 'refuse' }, 'default'],
    ['what was sent, when the node does not say', undefined, 'none'],
  ] as const)('keeps %s through a failed read after the save', async (_, answered, undecidedShown) => {
    let saved = false
    const server = fakeServer({
      notices: [noticeEntry({ isDefault: true })],
      options: { undecided: 'none', output: 'allow' },
      answer: sent => {
        if (sent.method === 'PUT') {
          saved = true
          return new Response(JSON.stringify({ features: {}, ...(answered ? { dataNotices: answered } : {}), updatedBy: 'PUB-ADMIN', updatedAt: 'now' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return saved && sent.method === 'GET' && sent.url.startsWith('/api/v1/publish/data-notices')
          ? new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } })
          : undefined
      },
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    card.querySelector<HTMLInputElement>('input[id$="-output"]')!.click()
    button(card, '.publisher-nodeprofile-notice-output', 'Save output page setting').click()
    await until(() => status(card).textContent !== '', 'the save')
    expect(card.querySelector<HTMLInputElement>('input[id$="-output"]')!.checked).toBe(false)
    expect(card.querySelector<HTMLInputElement>(`input[id$="-undecided-${undecidedShown}"]`)!.checked).toBe(true)
  })

  it('sends one option save at a time, so the second cannot put back what the first changed', async () => {
    const server = fakeServer({ notices: [noticeEntry({ isDefault: true })], options: { undecided: 'none', output: 'allow' } })
    let release: () => void = () => {}
    const gate = new Promise<void>(r => (release = r))
    const held = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') await gate
      return server.fetchFn(input, init)
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: held }))
    card.querySelector<HTMLInputElement>('input[id$="-undecided-default"]')!.click()
    card.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-undecided-save')!.click()
    await until(() => held.mock.calls.some(([, i]) => i?.method === 'PUT'), 'the undecided save to go out')
    // While it is out, the other Save says it is busy and sends nothing.
    const outputSave = button(card, '.publisher-nodeprofile-notice-output', 'Save output page setting')
    expect(outputSave.getAttribute('aria-disabled')).toBe('true')
    card.querySelector<HTMLInputElement>('input[id$="-output"]')!.click()
    outputSave.click()
    release()
    await until(() => status(card).textContent !== '', 'the undecided save')
    expect(server.sent.filter(s => s.method === 'PUT').map(s => s.body)).toEqual([
      { dataNotices: { undecided: 'default', output: 'allow' } },
    ])
    // Free again once it lands, and the admin's unsaved pick still waits.
    const again = button(card, '.publisher-nodeprofile-notice-output', 'Save output page setting')
    expect(again.hasAttribute('aria-disabled')).toBe(false)
    expect(card.querySelector<HTMLInputElement>('input[id$="-output"]')!.checked).toBe(false)
  })

  it("names the undecided choice when it is what blocks the output switch's save", async () => {
    const server = fakeServer({
      notices: [noticeEntry()],
      options: { undecided: 'default', output: 'allow' },
      answer: sent =>
        sent.method === 'PUT' && sent.url === '/api/v1/publish/node-settings'
          ? new Response(JSON.stringify({ error: 'no_default_notice', message: 'x' }), {
              status: 409,
              headers: { 'Content-Type': 'application/json' },
            })
          : undefined,
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    card.querySelector<HTMLInputElement>('input[id$="-output"]')!.click()
    button(card, '.publisher-nodeprofile-notice-output', 'Save output page setting').click()
    await until(() => status(card).textContent !== '', 'the refused save')
    expect(status(card).textContent).toBe(
      "The output page setting wasn't saved, because Undecided datasets is set to show the default notice and there is no default. Mark a notice as the default, or choose Show no notice, then save again.",
    )
    expect(status(card).classList.contains('publisher-nodeprofile-status-error')).toBe(true)
    expect(document.activeElement).toBe(card.querySelector('[id$="-output-save"]'))
  })

  it('keeps an unsaved output-page pick through another save, which sends the stored one', async () => {
    const server = fakeServer({ notices: [noticeEntry()], options: { undecided: 'none', output: 'allow' } })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    card.querySelector<HTMLInputElement>('input[id$="-output"]')!.click()
    card.querySelector<HTMLInputElement>('input[id$="-undecided-default"]')!.click()
    card.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-undecided-save')!.click()
    await until(() => status(card).textContent !== '', 'the undecided save')
    expect(server.sent.find(s => s.method === 'PUT')!.body).toEqual({ dataNotices: { undecided: 'default', output: 'allow' } })
    // Still the admin's pick on screen, waiting for its own Save.
    expect(card.querySelector<HTMLInputElement>('input[id$="-output"]')!.checked).toBe(false)
  })

  it('saves no output-page choice when the stored options could not be read', async () => {
    const server = fakeServer({ notices: [noticeEntry()] })
    const library = { ...libraryOf(server), optionsRead: false }
    const card = mount(buildDataNoticeCard({ library, canEdit: true, fetchFn: server.fetchFn }))
    card.querySelector<HTMLInputElement>('input[id$="-output"]')!.click()
    button(card, '.publisher-nodeprofile-notice-output', 'Save output page setting').click()
    expect(status(card).textContent).toBe(
      "This node's current setting couldn't be read, so nothing was saved. Reload the page and try again.",
    )
    expect(server.sent.filter(s => s.method === 'PUT')).toHaveLength(0)
    // And the box says its state is unknown rather than letting the
    // default it shows pass for the node's.
    const box = card.querySelector<HTMLInputElement>('input[id$="-output"]')!
    const described = box.getAttribute('aria-describedby')!.split(' ').map(d => document.getElementById(d)?.textContent)
    expect(described).toContain("The output page setting couldn't be read. Reload the page to try again.")
  })

  it('tells a non-admin the setting could not be read, rather than a state', () => {
    const server = fakeServer({ notices: [noticeEntry()], options: { output: 'refuse' } })
    const library = { ...libraryOf(server), optionsRead: false }
    const card = mount(buildDataNoticeCard({ library, canEdit: false, fetchFn: server.fetchFn }))
    expect(card.querySelector('.publisher-nodeprofile-notice-output')!.textContent).toBe(
      "The output page setting couldn't be read. Reload the page to try again.",
    )
  })

  it('says the output-page setting in words to a non-admin, and has no switch without a notice', () => {
    const server = fakeServer({ notices: [noticeEntry()], options: { output: 'refuse' } })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: false, fetchFn: server.fetchFn }))
    expect(card.querySelector('.publisher-nodeprofile-notice-output')!.textContent).toBe(
      "Datasets with a notice are kept off the output page, which shows the Earth with today's clouds instead.",
    )
    const allowed = fakeServer({ notices: [noticeEntry()], options: { output: 'allow' } })
    const shown = mount(buildDataNoticeCard({ library: libraryOf(allowed), canEdit: false, fetchFn: allowed.fetchFn }))
    expect(shown.querySelector('.publisher-nodeprofile-notice-output')!.textContent).toBe(
      'Datasets with a notice are shown on the output page, with their notice.',
    )
    expect(card.querySelector('input[id$="-output"]')).toBeNull()
    const empty = fakeServer({ notices: [] })
    const bare = mount(buildDataNoticeCard({ library: libraryOf(empty), canEdit: true, fetchFn: empty.fetchFn }))
    expect(bare.querySelector('.publisher-nodeprofile-notice-empty, .publisher-nodeprofile-hint')).not.toBeNull()
    expect(bare.querySelector('.publisher-nodeprofile-notice-output')).toBeNull()
  })

  it('cannot turn on the default for undecided datasets when there is no default entry', () => {
    const server = fakeServer({ notices: [OTHER] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    const radio = card.querySelector<HTMLInputElement>('input[id$="-undecided-default"]')!
    expect(radio.disabled).toBe(true)
    const why = radio.getAttribute('aria-describedby')!.split(' ').map(d => document.getElementById(d)?.textContent)
    expect(why.some(w => w?.includes('first mark a notice as the default'))).toBe(true)
  })

  it('assigns a notice to the datasets picked in the drawer, listing only undecided ones at first', async () => {
    const server = fakeServer({
      notices: [noticeEntry()],
      undecidedDatasets: 2,
      datasets: [
        { id: 'DS-A', title: 'Sea surface temperature' },
        { id: 'DS-B', title: 'Hurricane tracks' },
      ],
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    const closed = button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…')
    // Controls nothing until there is a drawer to control.
    expect(closed.hasAttribute('aria-controls')).toBe(false)
    closed.click()
    const drawer = card.querySelector<HTMLElement>('[role="region"]')!
    const open = button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…')
    expect(drawer.id).toBe(open.getAttribute('aria-controls'))
    expect(open.getAttribute('aria-expanded')).toBe('true')
    // Under its own entry, with its heading the first thing heard.
    expect(drawer.closest('[data-notice-id]')!.getAttribute('data-notice-id')).toBe('NOTICE-GSL')
    expect(document.activeElement?.id).toMatch(/-drawer-heading$/)
    await until(() => drawer.querySelectorAll('input[type="checkbox"][id*="-pick-"]').length === 2, 'the dataset list')
    expect(server.sent.find(s => s.url.startsWith('/api/v1/publish/datasets'))!.url).toBe(
      '/api/v1/publish/datasets?notice=undecided&limit=200',
    )
    const assign = drawer.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-assign')!
    expect(assign.getAttribute('aria-disabled')).toBe('true')
    // Why it does nothing yet is said beside it, and read with it.
    const assignHelp = drawer.querySelector<HTMLElement>(`#${assign.getAttribute('aria-describedby')}`)!
    expect(assignHelp.textContent).toBe('Tick one or more datasets to assign.')
    expect(assignHelp.hidden).toBe(false)
    // The search narrows the list by title.
    const search = drawer.querySelector<HTMLInputElement>('input[type="search"]')!
    search.value = 'hurr'
    search.dispatchEvent(new Event('input'))
    const picks = drawer.querySelectorAll<HTMLInputElement>('input[id*="-pick-"]')
    expect(picks).toHaveLength(1)
    picks[0].click()
    expect(assign.textContent).toBe('Assign to 1 dataset')
    expect(assign.hasAttribute('aria-disabled')).toBe(false)
    expect(assign.hasAttribute('aria-describedby')).toBe(false)
    expect(assignHelp.hidden).toBe(true)
    assign.click()
    await until(() => card.querySelector('[role="region"]') === null, 'the drawer to close')
    expect(server.sent.find(s => s.url.endsWith('/assign'))!.body).toEqual({ datasetIds: ['DS-B'], noticeId: 'NOTICE-GSL' })
    expect(status(card).textContent).toBe(`Assigned to 1 dataset. ${TIMING}`)
    expect(document.activeElement).toBe(button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…'))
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
    expect(server.sent.find(s => s.url.startsWith('/api/v1/publish/datasets'))!.url).toBe('/api/v1/publish/datasets?limit=200')
    const choice = drawer.querySelector<HTMLSelectElement>('select')!
    choice.value = 'none'
    choice.dispatchEvent(new Event('change'))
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

describe('buildDataNoticeCard: state, focus and late answers', () => {
  it('keeps one status line near the top, outside what a repaint replaces', async () => {
    const server = fakeServer({ notices: [noticeEntry(), OTHER] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    const line = status(card)
    expect(line.previousElementSibling?.previousElementSibling?.id).toMatch(/-heading$/)
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Edit').click()
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    await until(() => line.textContent !== '', 'the save')
    expect(status(card)).toBe(line)
    expect(line.textContent).toBe(`Saved. ${TIMING}`)
    // Focus goes back to the button that opened the editor.
    expect(document.activeElement).toBe(button(card, '[data-notice-id="NOTICE-EXP"]', 'Edit'))
  })

  it('puts focus back on the Edit button a cancelled editor came from', () => {
    const server = fakeServer({ notices: [noticeEntry(), OTHER] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Edit').click()
    button(card, '.publisher-nodeprofile-notice-editor', 'Cancel').click()
    expect(document.activeElement).toBe(button(card, '[data-notice-id="NOTICE-EXP"]', 'Edit'))
  })

  it('closes the drawer back onto its Assign button', () => {
    const server = fakeServer({ notices: [noticeEntry()] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').click()
    button(card, '[role="region"]', 'Close').click()
    expect(card.querySelector('[role="region"]')).toBeNull()
    expect(document.activeElement).toBe(button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…'))
  })

  it('keeps the drawer as it was through a repaint for another save', async () => {
    const server = fakeServer({
      notices: [noticeEntry()],
      undecidedDatasets: 2,
      datasets: [
        { id: 'DS-A', title: 'Sea surface temperature' },
        { id: 'DS-B', title: 'Hurricane tracks' },
      ],
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').click()
    await until(() => card.querySelectorAll('input[id*="-pick-"]').length === 2, 'the dataset list')
    card.querySelector<HTMLInputElement>('input[id$="-pick-DS-A"]')!.click()
    const search = card.querySelector<HTMLInputElement>('input[type="search"]')!
    search.value = 'sea'
    search.dispatchEvent(new Event('input'))
    const results = card.querySelector('[id$="-drawer-results-status"]')
    // A save elsewhere on the card repaints it.
    card.querySelector<HTMLInputElement>('input[id$="-undecided-default"]')!.click()
    card.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-undecided-save')!.click()
    await until(() => status(card).textContent !== '', 'the undecided save')
    expect(card.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe('sea')
    expect(card.querySelector<HTMLInputElement>('input[id$="-pick-DS-A"]')!.checked).toBe(true)
    expect(card.querySelector('.publisher-nodeprofile-notice-assign')!.textContent).toBe('Assign to 1 dataset')
    // Read once: the repaint drew the list it already had.
    expect(server.sent.filter(s => s.url.startsWith('/api/v1/publish/datasets'))).toHaveLength(1)
    // The same live region, not a new one with the count to say again.
    expect(card.querySelector('[id$="-drawer-results-status"]')).toBe(results)
  })

  it('leaves another editor open, and focus in it, when a save answers late', async () => {
    let answer!: (r: Response) => void
    const server = fakeServer({
      notices: [noticeEntry(), OTHER],
      answer: s => (s.method === 'PUT' ? undefined : undefined),
    })
    const held = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'PUT') return new Promise<Response>(r => { answer = r })
      return (server.fetchFn as unknown as typeof fetch)(input, init)
    }) as unknown as typeof fetch
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: held }))
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Edit').click()
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    await until(() => answer !== undefined, 'the held save')
    // Meanwhile the admin opens the other entry and starts typing.
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Edit').click()
    const label = card.querySelector<HTMLInputElement>('input[id$="-label"]')!
    label.value = 'RESEARCH ONLY'
    label.dispatchEvent(new Event('input'))
    answer(json(200, { notice: OTHER }))
    await until(() => status(card).textContent !== '', 'the late answer')
    const editor = card.querySelector('.publisher-nodeprofile-notice-editor')!
    expect(editor).not.toBeNull()
    expect(card.querySelector<HTMLInputElement>('input[id$="-label"]')!.value).toBe('RESEARCH ONLY')
    expect(editor.contains(document.activeElement)).toBe(true)
  })

  it('keeps a save flagged until the read after it lands, and leaves an editor opened meanwhile', async () => {
    const server = fakeServer({ notices: [noticeEntry(), OTHER] })
    let release: (() => void) | undefined
    let saved = false
    const held = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'PUT') saved = true
      // The library read after the save waits until the test says.
      if (saved && method === 'GET' && String(input).startsWith('/api/v1/publish/data-notices')) {
        return new Promise<Response>(r => {
          release = () => r((server.fetchFn as unknown as typeof fetch)(input, init) as unknown as Response)
        })
      }
      return (server.fetchFn as unknown as typeof fetch)(input, init)
    }) as unknown as typeof fetch
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: held }))
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Edit').click()
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    await until(() => release !== undefined, 'the read after the save')
    // The old editor is still drawn while the read is out: its Save
    // must not send again.
    const stillDrawn = button(card, '.publisher-nodeprofile-notice-editor', 'Save notice')
    expect(stillDrawn.getAttribute('aria-disabled')).toBe('true')
    stillDrawn.click()
    expect(server.sent.filter(s => s.method === 'PUT')).toHaveLength(1)
    // And an editor the admin opens in that window is theirs.
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Edit').click()
    const label = card.querySelector<HTMLInputElement>('input[id$="-label"]')!
    label.value = 'RESEARCH ONLY'
    label.dispatchEvent(new Event('input'))
    release!()
    await until(() => status(card).textContent !== '', 'the save to finish')
    const editor = card.querySelector('.publisher-nodeprofile-notice-editor')!
    expect(editor).not.toBeNull()
    expect(card.querySelector<HTMLInputElement>('input[id$="-label"]')!.value).toBe('RESEARCH ONLY')
    expect(editor.contains(document.activeElement)).toBe(true)
  })

  it('keeps the editor open, editing the new entry, when the admin typed on while it saved', async () => {
    const server = fakeServer({ notices: [] })
    let answer: (() => void) | undefined
    const held = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Promise<Response>(r => {
          answer = () => r((server.fetchFn as unknown as typeof fetch)(input, init) as unknown as Response)
        })
      }
      return (server.fetchFn as unknown as typeof fetch)(input, init)
    }) as unknown as typeof fetch
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: held }))
    button(card, '', 'Add a notice').click()
    const type = (selector: string, value: string): void => {
      const field = card.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
      field.value = value
      field.dispatchEvent(new Event('input'))
    }
    type('input[id$="-label"]', 'PROVISIONAL')
    type('textarea[id$="-text"]', 'Provisional data.')
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    await until(() => answer !== undefined, 'the held save')
    const label = card.querySelector<HTMLInputElement>('input[id$="-label"]')!
    label.focus()
    type('input[id$="-label"]', 'PROVISIONAL DATA')
    answer!()
    await until(() => status(card).textContent !== '', 'the save to land')
    expect(status(card).textContent).toBe('Saved what the notice said when you pressed Save. Your changes since then are not saved yet.')
    expect(card.querySelector<HTMLInputElement>('input[id$="-label"]')!.value).toBe('PROVISIONAL DATA')
    expect(document.activeElement).toBe(card.querySelector('input[id$="-label"]'))
    // Its next save updates the entry it made, rather than adding one.
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    await until(() => server.sent.some(s => s.method === 'PUT'), 'the second save')
    const put = server.sent.find(s => s.method === 'PUT')!
    expect(put.url).toBe('/api/v1/publish/data-notices/NOTICE-NEW')
    expect((put.body as { label: string }).label).toBe('PROVISIONAL DATA')
  })

  it('takes the library read after a save as the server\'s word over the save\'s answer', async () => {
    // Another admin deletes the entry between this save and its read.
    const server = fakeServer({
      notices: [noticeEntry(), OTHER],
      answer: s => {
        if (s.method !== 'PUT') return undefined
        server.state.notices = server.state.notices.filter(n => n.id !== OTHER.id)
        return json(200, { notice: OTHER })
      },
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Edit').click()
    button(card, '.publisher-nodeprofile-notice-editor', 'Save notice').click()
    await until(() => status(card).textContent !== '', 'the save to land')
    expect(card.querySelector('[data-notice-id="NOTICE-EXP"]')).toBeNull()
    expect(card.querySelector('[data-notice-id="NOTICE-GSL"]')).not.toBeNull()
  })

  it('keeps the picks when the server says the assignment names too many', async () => {
    const server = fakeServer({
      notices: [noticeEntry()],
      undecidedDatasets: 1,
      datasets: [{ id: 'DS-A', title: 'Sea ice' }],
      answer: s =>
        s.url.endsWith('/assign')
          ? json(400, { errors: [{ field: 'datasetIds', code: 'too_many', message: 'Assign at most 500 datasets at a time.' }] })
          : undefined,
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').click()
    await until(() => card.querySelector('input[id*="-pick-"]') !== null, 'the dataset list')
    card.querySelector<HTMLInputElement>('input[id*="-pick-"]')!.click()
    card.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-assign')!.click()
    await until(() => status(card).textContent !== '', 'the refusal')
    expect(status(card).textContent).toBe('You can assign up to 500 datasets at a time. Assign these, then pick the rest.')
    expect(card.querySelector<HTMLInputElement>('input[id$="-pick-DS-A"]')!.checked).toBe(true)
    expect(card.querySelector('.publisher-nodeprofile-notice-assign')!.textContent).toBe('Assign to 1 dataset')
    // Not read again: nothing went away.
    expect(server.sent.filter(s => s.url.startsWith('/api/v1/publish/datasets'))).toHaveLength(1)
  })

  it('refuses a tick past the assignment cap in the picker, and says so', async () => {
    vi.resetModules()
    vi.doMock('../../../types/data-notice', async importOriginal => ({
      ...(await importOriginal<typeof import('../../../types/data-notice')>()),
      DATA_NOTICE_ASSIGN_MAX: 1,
    }))
    try {
      const { buildDataNoticeCard: build } = await import('./data-notice-card')
      const server = fakeServer({
        notices: [noticeEntry()],
        undecidedDatasets: 2,
        datasets: [
          { id: 'DS-A', title: 'Sea ice' },
          { id: 'DS-B', title: 'Sea level' },
        ],
      })
      const card = mount(build({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
      button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').click()
      await until(() => card.querySelectorAll('input[id*="-pick-"]').length === 2, 'the dataset list')
      card.querySelector<HTMLInputElement>('input[id$="-pick-DS-A"]')!.click()
      const second = card.querySelector<HTMLInputElement>('input[id$="-pick-DS-B"]')!
      second.click()
      expect(second.checked).toBe(false)
      expect(card.querySelector('.publisher-nodeprofile-notice-assign')!.textContent).toBe('Assign to 1 dataset')
      expect(card.querySelector('[id$="-drawer-results-status"]')!.textContent).toBe(
        'You can assign up to 1 datasets at a time. Assign these, then pick the rest.',
      )
    } finally {
      vi.doUnmock('../../../types/data-notice')
      vi.resetModules()
    }
  })

  it('leaves focus where it is when the admin has moved out of the card', async () => {
    let answer!: (r: Response) => void
    const server = fakeServer({ notices: [noticeEntry(), OTHER] })
    const held = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Promise<Response>(r => { answer = r })
      return (server.fetchFn as unknown as typeof fetch)(input, init)
    }) as unknown as typeof fetch
    const card = mount(
      buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: held, confirm: () => true }),
    )
    const outside = document.createElement('input')
    document.body.append(outside)
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Delete').click()
    await until(() => answer !== undefined, 'the held delete')
    outside.focus()
    answer(json(200, { deleted: true }))
    await until(() => status(card).textContent !== '', 'the delete')
    expect(card.querySelector('[data-notice-id="NOTICE-EXP"]')).toBeNull()
    expect(document.activeElement).toBe(outside)
  })

  it('lands on the card heading when a delete closes the drawer focus was in', async () => {
    const server = fakeServer({ notices: [noticeEntry(), OTHER] })
    const card = mount(
      buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn, confirm: () => true }),
    )
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Assign to datasets…').click()
    expect(document.activeElement?.id).toMatch(/-drawer-heading$/)
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Delete').click()
    await until(() => status(card).textContent !== '', 'the delete')
    expect(card.querySelector('[role="region"]')).toBeNull()
    expect(document.activeElement).toBe(card.querySelector('h2'))
  })

  it('says a refused delete of the default, and lands on the entry', async () => {
    const server = fakeServer({
      notices: [noticeEntry({ usage: 0 }), OTHER],
      answer: s =>
        s.method === 'DELETE' ? json(409, { error: 'default_in_use', message: 'Undecided datasets show it.' }) : undefined,
    })
    const card = mount(
      buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn, confirm: () => true }),
    )
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Delete').click()
    await until(() => status(card).textContent !== '', 'the refusal')
    expect(status(card).textContent).toContain("so it wasn't deleted")
    expect(status(card).textContent).toContain('Show no notice')
    expect(document.activeElement?.id).toMatch(/-entry-NOTICE-GSL$/)
  })

  it('takes a deleted entry off even when the read after it fails', async () => {
    const server = fakeServer({
      notices: [noticeEntry(), OTHER],
      answer: s => (s.method === 'GET' && s.url.startsWith('/api/v1/publish/data-notices') ? json(500, {}) : undefined),
    })
    const card = mount(
      buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn, confirm: () => true }),
    )
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Delete').click()
    await until(() => status(card).textContent !== '', 'the delete')
    expect(card.querySelector('[data-notice-id="NOTICE-EXP"]')).toBeNull()
  })

  it('sends a delete once, however often it is clicked while out', async () => {
    let answer!: (r: Response) => void
    const fetchFn = vi.fn(() => new Promise<Response>(r => { answer = r })) as unknown as typeof fetch
    const card = mount(
      buildDataNoticeCard({
        library: { notices: [noticeEntry(), OTHER], undecidedDatasets: 0, options: { undecided: 'none', output: 'allow' } },
        canEdit: true,
        fetchFn,
        confirm: () => true,
      }),
    )
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Delete').click()
    button(card, '[data-notice-id="NOTICE-EXP"]', 'Delete').click()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    answer(json(200, { deleted: true }))
  })

  it('will not save the undecided option over a setting it could not read', () => {
    const server = fakeServer({ notices: [noticeEntry()] })
    const card = mount(
      buildDataNoticeCard({ library: { ...libraryOf(server), optionsRead: false }, canEdit: true, fetchFn: server.fetchFn }),
    )
    card.querySelector<HTMLInputElement>('input[id$="-undecided-default"]')!.click()
    card.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-undecided-save')!.click()
    expect(server.sent).toHaveLength(0)
    expect(status(card).textContent).toContain("couldn't be read")
  })

  it('offers no list with a hole in it, and says when the list is not all of them', async () => {
    const broken = fakeServer({
      notices: [noticeEntry()],
      answer: s => (s.url.startsWith('/api/v1/publish/datasets') ? json(500, {}) : undefined),
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(broken), canEdit: true, fetchFn: broken.fetchFn }))
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').click()
    await until(() => card.querySelector('[id$="-drawer-results-status"]')!.textContent!.includes("Couldn't load"), 'the failure')
    expect(card.querySelectorAll('input[id*="-pick-"]')).toHaveLength(0)

    // Six full pages with a cursor still left: the walk's cap.
    let page = 0
    const many = fakeServer({
      notices: [noticeEntry()],
      answer: s =>
        s.url.startsWith('/api/v1/publish/datasets')
          ? json(200, { datasets: [{ id: `DS-${++page}`, title: `Dataset ${page}`, slug: `ds-${page}` }], next_cursor: `C${page}` })
          : undefined,
    })
    const card2 = mount(buildDataNoticeCard({ library: libraryOf(many), canEdit: true, fetchFn: many.fetchFn }))
    button(card2, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').click()
    await until(() => card2.querySelectorAll('input[id*="-pick-"]').length === 6, 'the capped list')
    expect(card2.querySelector<HTMLElement>('[id$="-drawer-truncated"]')!.hidden).toBe(false)
  })

  it('drops a slow read that answers after a newer one', async () => {
    const answers: Array<(r: Response) => void> = []
    const server = fakeServer({ notices: [noticeEntry()], undecidedDatasets: 1 })
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/v1/publish/datasets')) return new Promise<Response>(r => answers.push(r))
      return (server.fetchFn as unknown as typeof fetch)(input, init)
    }) as unknown as typeof fetch
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn }))
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').click()
    await until(() => answers.length === 1, 'the first read')
    card.querySelector<HTMLInputElement>('input[id$="-drawer-undecided"]')!.click()
    await until(() => answers.length === 2, 'the second read')
    answers[1](json(200, { datasets: [{ id: 'DS-ALL', title: 'Every dataset', slug: 'all' }], next_cursor: null }))
    await until(() => card.querySelector('input[id$="-pick-DS-ALL"]') !== null, 'the newer list')
    // The anchor: the stale answer's body was read, so its chain is
    // down to microtasks, which the one turn below settles.
    const stale = json(200, { datasets: [{ id: 'DS-OLD', title: 'Stale', slug: 'old' }], next_cursor: null })
    let staleRead = false
    const readBody = stale.json.bind(stale)
    stale.json = () => readBody().finally(() => (staleRead = true))
    answers[0](stale)
    await until(() => staleRead, 'the stale answer read')
    await new Promise(r => setTimeout(r, 0))
    expect(card.querySelector('input[id$="-pick-DS-OLD"]')).toBeNull()
    expect(card.querySelector('input[id$="-pick-DS-ALL"]')).not.toBeNull()
  })

  it('starts the drawer over after a refused assignment', async () => {
    const server = fakeServer({
      notices: [noticeEntry()],
      undecidedDatasets: 1,
      datasets: [{ id: 'DS-A', title: 'Sea ice' }],
      answer: s =>
        s.url.endsWith('/assign') ? json(400, { errors: [{ field: 'datasetIds', code: 'unknown', message: 'x' }] }) : undefined,
    })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    button(card, '[data-notice-id="NOTICE-GSL"]', 'Assign to datasets…').click()
    await until(() => card.querySelector('input[id*="-pick-"]') !== null, 'the dataset list')
    card.querySelector<HTMLInputElement>('input[id*="-pick-"]')!.click()
    card.querySelector<HTMLButtonElement>('.publisher-nodeprofile-notice-assign')!.click()
    await until(() => status(card).textContent !== '', 'the refusal')
    expect(status(card).textContent).toContain('Nothing was assigned')
    await until(
      () => server.sent.filter(s => s.url.startsWith('/api/v1/publish/datasets')).length === 2,
      'the list read again',
    )
    await until(() => card.querySelector('input[id*="-pick-"]') !== null, 'the fresh list')
    expect(card.querySelector<HTMLInputElement>('input[id*="-pick-"]')!.checked).toBe(false)
    expect(card.querySelector('.publisher-nodeprofile-notice-assign')!.getAttribute('aria-disabled')).toBe('true')
  })

  it('keeps an unreadable entry\'s Assign button focusable, described by why', () => {
    const broken = noticeEntry({ id: 'NOTICE-BROKEN', label: 'Broken', isDefault: false, problem: 'unreadable' })
    const server = fakeServer({ notices: [noticeEntry(), broken] })
    const card = mount(buildDataNoticeCard({ library: libraryOf(server), canEdit: true, fetchFn: server.fetchFn }))
    const assign = button(card, '[data-notice-id="NOTICE-BROKEN"]', 'Assign to datasets…')
    expect(assign.disabled).toBe(false)
    expect(assign.getAttribute('aria-disabled')).toBe('true')
    const why = assign.getAttribute('aria-describedby')!.split(' ').map(d => document.getElementById(d)?.textContent)
    expect(why.some(w => w?.includes("can't be shown"))).toBe(true)
    assign.click()
    expect(card.querySelector('[role="region"]')).toBeNull()
  })
})

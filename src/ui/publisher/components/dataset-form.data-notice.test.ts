// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderDatasetForm } from './dataset-form'
import type { PublisherDatasetDetail } from '../types'
import { until } from '../../../test-utils'
import { noticeEntry, primeDataNotices, primeFeatures } from '../test-helpers'

/**
 * The dataset form's *Data notice* field (`docs/DATA_DISCLAIMER_PLAN.md`
 * §Publisher portal, Phase 1c, and the follow-ups 1a leaves for 1c).
 * The library arrives after the first paint, so each test waits for the
 * select before it looks at anything.
 */

beforeEach(() => primeFeatures())
afterEach(() => {
  document.body.replaceChildren()
})

const GSL = noticeEntry()
const PROVISIONAL = noticeEntry({
  id: 'NOTICE-PROV',
  label: 'Provisional',
  text: 'Provisional data, subject to revision.',
  icon: 'info',
  isDefault: false,
})

function row(overrides: Partial<PublisherDatasetDetail> = {}): PublisherDatasetDetail {
  return {
    id: 'DS1', slug: 'smoke', title: 'HRRR Smoke', abstract: 'About.',
    organization: null, format: 'video/mp4', visibility: 'public',
    created_at: '2026-04-01T00:00:00Z', updated_at: '2026-04-02T00:00:00Z',
    published_at: null, retracted_at: null, publisher_id: 'PUB001',
    legacy_id: null, data_ref: 'vimeo:123', thumbnail_ref: null,
    legend_ref: null, caption_ref: null, website_link: null,
    start_time: null, end_time: null, period: null, run_tour_on_load: null,
    license_spdx: 'CC0-1.0', license_url: null, license_statement: null,
    attribution_text: null, rights_holder: null, doi: null, citation_text: null,
    data_notice_id: null, data_notice_decided_at: null, data_notice_decided_by: null,
    ...overrides,
  } as PublisherDatasetDetail
}

function okResponse(): Response {
  return new Response(JSON.stringify({ dataset: { id: 'DS1' } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function mount(opts: {
  mode: 'create' | 'edit'
  initial?: PublisherDatasetDetail
  fetchFn?: ReturnType<typeof vi.fn>
  noticeFetchFn?: typeof fetch
}) {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const fetchFn = opts.fetchFn ?? vi.fn(async () => okResponse())
  const routerNavigate = vi.fn()
  renderDatasetForm(root, {
    mode: opts.mode,
    initial: opts.initial,
    navigate: vi.fn(),
    routerNavigate,
    fetchFn: fetchFn as unknown as typeof fetch,
    noticeFetchFn: opts.noticeFetchFn,
  })
  return { root, fetchFn, routerNavigate }
}

/** A library read held until `release()`, for what happens while the
 *  form waits for it. */
function heldLibrary(notices: ReturnType<typeof noticeEntry>[]) {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const fetchFn = (async (input: RequestInfo | URL) => {
    await gate
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/publish/me')) return json({ role: 'admin' })
    if (url.includes('/node-settings')) return json({ features: {}, dataNotices: { undecided: 'none', output: 'allow' } })
    return json({ notices, undecidedDatasets: 0 })
  }) as typeof fetch
  return { fetchFn, release }
}

const select = (root: HTMLElement) => root.querySelector<HTMLSelectElement>('#dataset-data-notice')
const optionValues = (root: HTMLElement) => Array.from(select(root)!.options).map(o => o.value)

async function mountReady(opts: Parameters<typeof mount>[0]) {
  const mounted = mount(opts)
  await until(() => select(mounted.root) !== null, 'the data notice select')
  return mounted
}

function choose(root: HTMLElement, value: string): void {
  const el = select(root)!
  el.value = value
  el.dispatchEvent(new Event('change'))
}

function save(root: HTMLElement): void {
  const button = Array.from(root.querySelectorAll<HTMLButtonElement>('.publisher-dataset-form-header-actions button'))
    .find(b => b.classList.contains('publisher-button-primary'))
  if (!button) throw new Error('save button not found')
  button.click()
}

function sentBody(fetchFn: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const call = fetchFn.mock.calls.at(-1) as [string, RequestInit]
  return JSON.parse(String(call[1].body)) as Record<string, unknown>
}

function readinessLabels(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll('.publisher-form-readiness-item')).map(li => li.textContent ?? '')
}

function noticeReadiness(root: HTMLElement): Element | undefined {
  return Array.from(root.querySelectorAll('.publisher-form-readiness-item')).find(li =>
    li.textContent?.includes('Data notice'),
  )
}

describe('on a node with no library', () => {
  it('adds no field, no readiness item and no data_notice_id', async () => {
    const library = primeDataNotices({ notices: [] })
    const { root, fetchFn } = mount({ mode: 'create' })
    await until(() => library.calls() >= 3, 'the library read')
    // Settle the read's own continuation, then look.
    await new Promise(r => setTimeout(r, 0))
    expect(select(root)).toBeNull()
    expect(readinessLabels(root).some(l => l.includes('Data notice'))).toBe(false)
    root.querySelector<HTMLInputElement>('#dataset-title')!.value = 'A title'
    root.querySelector<HTMLInputElement>('#dataset-title')!.dispatchEvent(new Event('change'))
    save(root)
    await until(() => fetchFn.mock.calls.length > 0, 'the save')
    expect(sentBody(fetchFn)).not.toHaveProperty('data_notice_id')
  })

  it('adds nothing on a node without 0062', async () => {
    const library = primeDataNotices(null)
    const { root } = mount({ mode: 'create' })
    await until(() => library.calls() >= 3, 'the library read')
    await new Promise(r => setTimeout(r, 0))
    expect(select(root)).toBeNull()
  })
})

describe('a new dataset', () => {
  it('starts on the default entry, previews it, and sends it', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL] })
    const { root, fetchFn } = await mountReady({ mode: 'create' })
    expect(select(root)!.value).toBe(GSL.id)
    expect(optionValues(root)).toEqual(['undecided', 'none', GSL.id, PROVISIONAL.id])
    // The preview is the public app's strip, carrying the wording.
    const strip = root.querySelector('.publisher-notice-preview .data-notice')
    expect(strip?.textContent).toContain('RESEARCH PURPOSES ONLY')
    expect(root.querySelector('.publisher-notice-preview .data-notice-text')?.textContent).toContain(
      'safety of life and property',
    )
    root.querySelector<HTMLInputElement>('#dataset-title')!.value = 'A title'
    root.querySelector<HTMLInputElement>('#dataset-title')!.dispatchEvent(new Event('change'))
    save(root)
    await until(() => fetchFn.mock.calls.length > 0, 'the save')
    expect(sentBody(fetchFn).data_notice_id).toBe(GSL.id)
  })

  it('stays undecided without a default, and sends no choice', async () => {
    primeDataNotices({ notices: [PROVISIONAL] })
    const { root, fetchFn } = await mountReady({ mode: 'create' })
    expect(select(root)!.value).toBe('undecided')
    expect(root.querySelector('.publisher-form-notice-preview-none')?.textContent).toContain('no notice')
    expect(noticeReadiness(root)?.classList.contains('is-pending')).toBe(true)
    root.querySelector<HTMLInputElement>('#dataset-title')!.value = 'A title'
    root.querySelector<HTMLInputElement>('#dataset-title')!.dispatchEvent(new Event('change'))
    save(root)
    await until(() => fetchFn.mock.calls.length > 0, 'the save')
    expect(sentBody(fetchFn)).not.toHaveProperty('data_notice_id')
  })

  it('counts undecided as ready while the node shows its default', async () => {
    primeDataNotices({ notices: [{ ...GSL }], options: { undecided: 'default' } })
    const { root } = await mountReady({ mode: 'create' })
    choose(root, 'undecided')
    expect(select(root)!.options[0].textContent).toBe('Not decided (showing the default)')
    expect(noticeReadiness(root)?.classList.contains('is-ready')).toBe(true)
  })
})

describe('an existing dataset', () => {
  it('sends data_notice_id only when the select changed (an undecided read is not sent back)', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL] })
    const { root, fetchFn } = await mountReady({ mode: 'edit', initial: row() })
    expect(select(root)!.value).toBe('undecided')
    save(root)
    await until(() => fetchFn.mock.calls.length === 1, 'the save')
    expect(sentBody(fetchFn)).not.toHaveProperty('data_notice_id')
  })

  it('does not send an assigned notice back unchanged (it would undo another admin\'s change)', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL] })
    const { root, fetchFn } = await mountReady({
      mode: 'edit',
      initial: row({ data_notice_id: GSL.id, data_notice_decided_at: '2026-12-01T00:00:00Z' }),
    })
    save(root)
    await until(() => fetchFn.mock.calls.length === 1, 'the save')
    expect(sentBody(fetchFn)).not.toHaveProperty('data_notice_id')
  })

  it('sends a changed choice', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL] })
    const { root, fetchFn } = await mountReady({ mode: 'edit', initial: row() })
    choose(root, PROVISIONAL.id)
    save(root)
    await until(() => fetchFn.mock.calls.length === 1, 'the save')
    expect(sentBody(fetchFn).data_notice_id).toBe(PROVISIONAL.id)
  })

  it('sends none for No notice, never null', async () => {
    primeDataNotices({ notices: [GSL] })
    const { root, fetchFn } = await mountReady({
      mode: 'edit',
      initial: row({ data_notice_id: GSL.id, data_notice_decided_at: '2026-12-01T00:00:00Z' }),
    })
    expect(optionValues(root)).toEqual(['none', GSL.id])
    choose(root, 'none')
    expect(root.querySelector('.publisher-form-notice-preview-none')).not.toBeNull()
    save(root)
    await until(() => fetchFn.mock.calls.length > 0, 'the save')
    expect(sentBody(fetchFn).data_notice_id).toBe('none')
  })

  it('reads a dataset marked No notice as none', async () => {
    primeDataNotices({ notices: [GSL] })
    const { root } = await mountReady({
      mode: 'edit',
      initial: row({ data_notice_decided_at: '2026-12-01T00:00:00Z' }),
    })
    expect(select(root)!.value).toBe('none')
  })

  /** Each option's value and whether it can be chosen. */
  function offered(root: HTMLElement): Record<string, boolean> {
    return Object.fromEntries(Array.from(select(root)!.options).map(o => [o.value, !o.disabled]))
  }

  it('disables No notice and every other notice for an author over an assigned notice, and says why', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL], role: 'author' })
    const { root } = await mountReady({
      mode: 'edit',
      initial: row({ data_notice_id: GSL.id, data_notice_decided_at: '2026-12-01T00:00:00Z' }),
    })
    // Replacing a notice needs an editor, as taking it off does
    // (question 18); keeping the one it shows changes nothing.
    expect(offered(root)).toEqual({ none: false, [GSL.id]: true, [PROVISIONAL.id]: false })
    const why = root.querySelector('#dataset-data-notice-why')
    expect(why?.textContent).toContain('Only an editor or admin')
    expect(why?.textContent).toContain('No notice or another notice')
    // Why the choices are closed comes before the general help.
    expect(select(root)!.getAttribute('aria-describedby')).toBe('dataset-data-notice-why dataset-data-notice-help')
  })

  it('leaves every choice open to an editor over an assigned notice', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL], role: 'editor' })
    const { root } = await mountReady({
      mode: 'edit',
      initial: row({ data_notice_id: GSL.id, data_notice_decided_at: '2026-12-01T00:00:00Z' }),
    })
    expect(offered(root)).toEqual({ none: true, [GSL.id]: true, [PROVISIONAL.id]: true })
    expect(root.querySelector('#dataset-data-notice-why')).toBeNull()
  })

  it('leaves every choice open to an author while nothing shows', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL], role: 'author' })
    const { root } = await mountReady({ mode: 'edit', initial: row() })
    expect(offered(root)).toMatchObject({ none: true, [GSL.id]: true, [PROVISIONAL.id]: true })
    expect(root.querySelector('#dataset-data-notice-why')).toBeNull()
  })

  it('leaves an author only the default while it shows on the undecided dataset, new ones included', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL], role: 'author', options: { undecided: 'default' } })
    const { root } = await mountReady({ mode: 'edit', initial: row() })
    expect(offered(root)).toEqual({ undecided: true, none: false, [GSL.id]: true, [PROVISIONAL.id]: false })
    expect(root.querySelector('#dataset-data-notice-why')?.textContent).toContain('Only an editor or admin')
    document.body.replaceChildren()

    // A new dataset is undecided until it lands, so the default shows on it.
    const created = await mountReady({ mode: 'create' })
    expect(select(created.root)!.value).toBe(GSL.id)
    expect(offered(created.root)).toEqual({ undecided: true, none: false, [GSL.id]: true, [PROVISIONAL.id]: false })
    expect(created.root.querySelector('#dataset-data-notice-why')).not.toBeNull()
  })

  it('never offers an unreadable entry, unless the dataset holds it', async () => {
    const broken = noticeEntry({ id: 'NOTICE-BROKEN', label: 'Broken', isDefault: false, problem: 'unreadable' })
    primeDataNotices({ notices: [GSL, broken] })
    const { root } = await mountReady({ mode: 'edit', initial: row() })
    const option = Array.from(select(root)!.options).find(o => o.value === broken.id)!
    expect(option.disabled).toBe(true)
    document.body.replaceChildren()

    const held = await mountReady({
      mode: 'edit',
      initial: row({ data_notice_id: broken.id, data_notice_decided_at: '2026-12-01T00:00:00Z' }),
    })
    expect(Array.from(select(held.root)!.options).find(o => o.value === broken.id)!.disabled).toBe(false)
    expect(held.root.querySelector('.publisher-form-notice-preview-none')?.textContent).toContain("can't be shown")
  })
})

describe('the notice refusals', () => {
  function refusing(status: number, code: string) {
    return vi.fn(async () =>
      new Response(JSON.stringify({ errors: [{ field: 'data_notice_id', code, message: 'Refused.' }] }), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
  }

  it('shows a 403 forbidden beside the select, in the licensing step', async () => {
    primeDataNotices({ notices: [GSL] })
    const fetchFn = refusing(403, 'forbidden')
    const { root } = await mountReady({
      mode: 'edit',
      initial: row({ data_notice_id: GSL.id, data_notice_decided_at: '2026-12-01T00:00:00Z' }),
      fetchFn,
    })
    choose(root, 'none')
    save(root)
    await until(() => root.querySelector('#dataset-data-notice-err') !== null, 'the field error')
    expect(root.querySelector('#dataset-data-notice-err')?.textContent).toContain('only an editor or admin can change the notice')
    expect(select(root)!.getAttribute('aria-invalid')).toBe('true')
    // Described by the sentence, not by the box holding a button too.
    const describedBy = select(root)!.getAttribute('aria-describedby')!.split(' ')
    // The refusal first, since a description's end can go unheard.
    expect(describedBy[0]).toBe('dataset-data-notice-err-message')
    expect(root.querySelector('#dataset-data-notice-err-message')?.textContent).toContain('Nothing was saved')
    const licensing = root.querySelector<HTMLElement>('#ds-section-licensing')!
    expect(licensing.style.display).not.toBe('none')
    expect(root.querySelector('.publisher-form-notice-save-again')).toBeNull()
  })

  it('offers to save again on a 409 concurrent_update, keeping the edit', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL] })
    const fetchFn = refusing(409, 'concurrent_update')
    const { root } = await mountReady({ mode: 'edit', initial: row(), fetchFn })
    choose(root, PROVISIONAL.id)
    save(root)
    await until(() => root.querySelector('.publisher-form-notice-save-again') !== null, 'the save-again offer')
    expect(root.querySelector('#dataset-data-notice-err')?.textContent).toContain('save again')
    expect(select(root)!.value).toBe(PROVISIONAL.id)

    let answer!: (r: Response) => void
    fetchFn.mockImplementation(() => new Promise<Response>(r => { answer = r }))
    const again = root.querySelector<HTMLButtonElement>('.publisher-form-notice-save-again')!
    again.focus()
    again.click()
    await until(() => fetchFn.mock.calls.length === 2, 'the second save')
    expect(sentBody(fetchFn).data_notice_id).toBe(PROVISIONAL.id)
    // The save clears the refusal, taking Save again with it: focus
    // goes to the field's select rather than to the page.
    expect(root.querySelector('.publisher-form-notice-save-again')).toBeNull()
    expect(document.activeElement).toBe(select(root))
    answer(okResponse())
  })

  it('takes a refusal away when the choice changes, painting only the field', async () => {
    primeDataNotices({ notices: [GSL] })
    const fetchFn = refusing(403, 'forbidden')
    const { root } = await mountReady({
      mode: 'edit',
      initial: row({ data_notice_id: GSL.id, data_notice_decided_at: '2026-12-01T00:00:00Z' }),
      fetchFn,
    })
    choose(root, 'none')
    save(root)
    await until(() => root.querySelector('#dataset-data-notice-err') !== null, 'the field error')
    const summary = root.querySelector('.publisher-form-error-summary')
    expect(summary).not.toBeNull()
    select(root)!.focus()
    choose(root, GSL.id)
    expect(root.querySelector('#dataset-data-notice-err')).toBeNull()
    expect(select(root)!.hasAttribute('aria-invalid')).toBe(false)
    expect(document.activeElement).toBe(select(root))
    // The summary's alert is not inserted again on the change.
    expect(root.querySelector('.publisher-form-error-summary')).toBe(summary)
  })
})

describe('focus, timing and readiness', () => {
  it('paints the field in place when the library lands, leaving a field being typed in alone', async () => {
    const held = heldLibrary([GSL])
    const { root } = mount({ mode: 'create', noticeFetchFn: held.fetchFn })
    const abstract = root.querySelector<HTMLTextAreaElement>('#dataset-abstract')!
    abstract.focus()
    // Typed, not yet changed: the value is only in the element.
    abstract.value = 'Half a sentence'
    held.release()
    await until(() => select(root) !== null, 'the data notice select')
    expect(root.querySelector('#dataset-abstract')).toBe(abstract)
    expect(abstract.value).toBe('Half a sentence')
    expect(document.activeElement).toBe(abstract)
    expect(noticeReadiness(root)).toBeDefined()
    expect(select(root)!.value).toBe(GSL.id)
  })

  it('keeps focus on the select when a choice repaints the field', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL] })
    const { root } = await mountReady({ mode: 'edit', initial: row() })
    const before = select(root)!
    const title = root.querySelector('#dataset-title')
    before.focus()
    choose(root, PROVISIONAL.id)
    expect(select(root)).not.toBe(before)
    expect(document.activeElement).toBe(select(root))
    // The field alone, not the whole form.
    expect(root.querySelector('#dataset-title')).toBe(title)
  })

  it('records the choice it sent, not one picked while the save was out', async () => {
    primeDataNotices({ notices: [GSL, PROVISIONAL] })
    let answer!: (r: Response) => void
    const fetchFn = vi.fn(() => new Promise<Response>(r => { answer = r }))
    const { root, routerNavigate } = await mountReady({ mode: 'edit', initial: row(), fetchFn })
    choose(root, PROVISIONAL.id)
    save(root)
    await until(() => fetchFn.mock.calls.length === 1, 'the first save')
    expect(sentBody(fetchFn).data_notice_id).toBe(PROVISIONAL.id)
    choose(root, GSL.id)
    answer(okResponse())
    await until(() => routerNavigate.mock.calls.length === 1, 'the save to settle')
    // Repaint out of the saving state (the router is a stub), then
    // save. The section nav repaints the whole form; the select only
    // paints its own field.
    root.querySelector<HTMLButtonElement>('.publisher-form-nav-link[data-section="ds-section-licensing"]')!.click()
    fetchFn.mockImplementation(async () => okResponse())
    save(root)
    await until(() => fetchFn.mock.calls.length === 2, 'the second save')
    expect(sentBody(fetchFn).data_notice_id).toBe(GSL.id)
  })

  it('marks the readiness item pending on an entry visitors cannot be shown', async () => {
    const broken = noticeEntry({ id: 'NOTICE-BROKEN', label: 'Broken', isDefault: false, problem: 'unreadable' })
    primeDataNotices({ notices: [GSL, broken] })
    const { root } = await mountReady({
      mode: 'edit',
      initial: row({ data_notice_id: broken.id, data_notice_decided_at: '2026-12-01T00:00:00Z' }),
    })
    expect(noticeReadiness(root)?.classList.contains('is-pending')).toBe(true)
    choose(root, 'none')
    expect(noticeReadiness(root)?.classList.contains('is-ready')).toBe(true)
    choose(root, GSL.id)
    expect(noticeReadiness(root)?.classList.contains('is-ready')).toBe(true)
  })

  it('names the preview by its heading, and marks a bare label with its language', async () => {
    const french = noticeEntry({ id: 'NOTICE-FR', label: 'Provisoire', lang: 'fr', isDefault: false })
    primeDataNotices({ notices: [GSL, french] })
    const { root } = await mountReady({ mode: 'create' })
    const group = root.querySelector('.publisher-form-notice-preview[role="group"]')!
    const heading = root.querySelector(`#${group.getAttribute('aria-labelledby')}`)
    expect(heading?.textContent).toBe('What visitors see')
    expect(Array.from(select(root)!.options).find(o => o.value === french.id)?.lang).toBe('fr')
  })
})

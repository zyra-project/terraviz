// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the /publish/node-profile page — form rendering from the
 * stored profile, the privileged gate, and the PUT body the Save
 * button composes (incl. link rows and the splash tagline). The Embedding card's own
 * behaviour is in `components/embedding-card.test.ts`; here, only
 * who sees it and how.
 */

import { beforeEach, describe, it, expect, vi } from 'vitest'
import { FEATURE_KEYS } from '../../../types/node-features'
import { renderNodeProfilePage } from './node-profile'
import { until } from '../../../test-utils'
import { noticeEntry, primeDataNotices } from '../test-helpers'

interface RouteMap {
  [pathPrefix: string]: unknown
}

function mockFetch(routes: RouteMap, capture?: { puts: Array<{ url: string; body: unknown }> }) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
    const method = init?.method ?? 'GET'
    if (method === 'PUT') {
      capture?.puts.push({ url, body: JSON.parse(String(init?.body)) })
      const body = { profile: JSON.parse(String(init?.body)) }
      return { ok: true, status: 200, type: 'basic', json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response
    }
    const match = Object.keys(routes).find(k => url.includes(k))
    const body = match ? routes[match] : {}
    return { ok: true, status: 200, type: 'basic', json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response
  })
}

const ADMIN_ME = { role: 'admin', is_admin: true }
const PROFILE = {
  profile: {
    orgName: 'Coastal Science Center',
    mission: 'Connect visitors with live ocean data.',
    aboutMd: '## About',
    regionFocus: 'Gulf coast',
    defaultTone: 'educational',
    links: [{ label: 'Website', url: 'https://coastal.example.org' }],
    logoUrl: null,
    tagline: 'Gulf Coast Science',
    browseSubtitle: 'Browse ocean datasets from the Coastal Science Center',
  },
}

const flush = () => new Promise<void>(r => setTimeout(r, 0))

describe('renderNodeProfilePage', () => {
  // The data-notice library is read on its own seam. A node without
  // 0062 by default, so the card stays out of the tests about the rest.
  beforeEach(() => {
    primeDataNotices(null)
  })

  it('renders the form pre-filled from the stored profile', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': PROFILE }),
    })
    expect((mount.querySelector('#nodeprofile-org') as HTMLInputElement).value).toBe('Coastal Science Center')
    expect((mount.querySelector('#nodeprofile-mission') as HTMLTextAreaElement).value).toBe('Connect visitors with live ocean data.')
    expect((mount.querySelector('#nodeprofile-tagline') as HTMLInputElement).value).toBe('Gulf Coast Science')
    expect((mount.querySelector('#nodeprofile-browse-subtitle') as HTMLInputElement).value).toBe(
      'Browse ocean datasets from the Coastal Science Center',
    )
    expect(mount.querySelectorAll('.publisher-nodeprofile-link-row')).toHaveLength(1)
  })

  it('labels the tagline field and names the default it falls back to', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      // An older deploy's profile carries no `tagline` at all.
      fetchFn: mockFetch({
        '/publish/me': ADMIN_ME,
        '/publish/node-profile': { profile: { ...PROFILE.profile, tagline: undefined } },
      }),
    })
    const input = mount.querySelector('#nodeprofile-tagline') as HTMLInputElement
    expect(input.value).toBe('')
    expect(input.maxLength).toBe(80)
    // Named by its label alone; the hint describes it rather than
    // lengthening its name.
    const label = mount.querySelector('label[for="nodeprofile-tagline"]')!
    expect(label.textContent).toBe('Loading screen tagline (optional)')
    expect(input.closest('label')).toBeNull()
    const hint = mount.querySelector(`#${input.getAttribute('aria-describedby')}`)!
    expect(hint.textContent).toContain('up to 80 characters')
    expect(hint.textContent).toContain('“Science On a Sphere”')
  })

  it('labels the browse subtitle field and names the default it falls back to', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({
        '/publish/me': ADMIN_ME,
        '/publish/node-profile': { profile: { ...PROFILE.profile, browseSubtitle: undefined } },
      }),
    })
    const input = mount.querySelector('#nodeprofile-browse-subtitle') as HTMLInputElement
    expect(input.value).toBe('')
    expect(input.maxLength).toBe(120)
    expect(mount.querySelector('label[for="nodeprofile-browse-subtitle"]')!.textContent).toBe(
      'Dataset browser subtitle (optional)',
    )
    const hint = mount.querySelector(`#${input.getAttribute('aria-describedby')}`)!
    expect(hint.textContent).toContain('up to 120 characters')
    expect(hint.textContent).toContain('“Browse environmental datasets from NOAA Science On a Sphere”')
  })

  it('cleans a pasted tab or invisible character out of the tagline before saving', async () => {
    const capture = { puts: [] as Array<{ url: string; body: unknown }> }
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': { profile: null } }, capture),
    })
    ;(mount.querySelector('#nodeprofile-org') as HTMLInputElement).value = 'GSL'
    ;(mount.querySelector('#nodeprofile-tagline') as HTMLInputElement).value = 'Global\tSystems\u200B Laboratory'
    Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'Save profile')!.click()
    await until(() => capture.puts.length === 1, 'the profile PUT')
    expect((capture.puts[0].body as { tagline: string }).tagline).toBe('Global Systems Laboratory')
    // The field shows what was saved.
    expect((mount.querySelector('#nodeprofile-tagline') as HTMLInputElement).value).toBe('Global Systems Laboratory')
  })

  it('shows every refusal a save returns, not only the first', async () => {
    // A node missing both display-line migrations refuses both lines
    // in one 409; the operator should hear about both at once.
    const refusal = {
      errors: [
        { field: 'tagline', code: 'migration_missing', message: 'This node cannot store a tagline until catalog migration 0060 is applied.' },
        { field: 'browseSubtitle', code: 'migration_missing', message: 'This node cannot store a dataset browser subtitle until catalog migration 0061 is applied.' },
      ],
    }
    const routes = mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': PROFILE })
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return { ok: false, status: 409, type: 'basic', json: async () => refusal, text: async () => JSON.stringify(refusal) } as unknown as Response
      }
      return routes(input, init)
    })
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, { fetchFn })
    Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'Save profile')!.click()
    const status = mount.querySelector('.publisher-nodeprofile-status')!
    await until(() => status.classList.contains('publisher-nodeprofile-status-error'), 'the refused save')
    expect(status.textContent).toContain('migration 0060')
    expect(status.textContent).toContain('migration 0061')
  })

  it('mounts the markdown toolbar on About and Preview renders sanitized markdown', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': PROFILE }),
    })
    // The shared GitHub-issue-style toolbar sits above the textarea.
    expect(mount.querySelector('.publisher-markdown-toolbar')).toBeTruthy()
    // Toggling Preview renders the markdown (## About → <h2>) and
    // hides the editing surfaces; toggling back restores them.
    const toggle = mount.querySelector('.publisher-form-toggle') as HTMLButtonElement
    toggle.click()
    const preview = mount.querySelector('.publisher-form-markdown-preview') as HTMLElement
    expect(preview.hidden).toBe(false)
    expect(preview.querySelector('h2')?.textContent).toBe('About')
    expect((mount.querySelector('#nodeprofile-about') as HTMLElement).hidden).toBe(true)
    toggle.click()
    expect(preview.hidden).toBe(true)
    expect((mount.querySelector('#nodeprofile-about') as HTMLElement).hidden).toBe(false)
  })

  it('shows the restricted card for a non-privileged caller', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({ '/publish/me': { role: 'publisher', is_admin: false }, '/publish/node-profile': { profile: null } }),
    })
    expect(mount.querySelector('.publisher-nodeprofile-restricted')).toBeTruthy()
    expect(mount.querySelector('#nodeprofile-org')).toBeNull()
  })

  it('renders the Features card for an admin, checked from the stored map', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({
        '/publish/me': ADMIN_ME,
        '/publish/node-profile': PROFILE,
        '/publish/node-settings': { features: { blog: false, events: false } },
      }),
    })
    const toggles = mount.querySelectorAll<HTMLInputElement>('.publisher-nodeprofile-feature-toggle')
    expect(toggles).toHaveLength(FEATURE_KEYS.length)
    const byName = new Map(
      Array.from(mount.querySelectorAll('.publisher-nodeprofile-feature-row')).map(row => [
        row.querySelector('.publisher-nodeprofile-feature-name')?.textContent,
        row.querySelector<HTMLInputElement>('.publisher-nodeprofile-feature-toggle')!,
      ]),
    )
    expect(byName.get('Blog')?.checked).toBe(false)
    expect(byName.get('Events')?.checked).toBe(false)
    expect(byName.get('Datasets')?.checked).toBe(true)
  })

  it('hides the Features card for a service caller (profile form still renders)', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({
        '/publish/me': { role: 'service', is_admin: false },
        '/publish/node-profile': PROFILE,
        '/publish/node-settings': { features: {} },
      }),
    })
    expect(mount.querySelector('#nodeprofile-org')).toBeTruthy()
    expect(mount.querySelector('.publisher-nodeprofile-feature-toggle')).toBeNull()
  })

  it('renders the Embedding card for an admin, editable, from the stored policy', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({
        '/publish/me': ADMIN_ME,
        '/publish/node-profile': PROFILE,
        '/publish/node-settings': {
          features: {},
          embedding: { mode: 'list', origins: ['https://www.example.org'] },
        },
      }),
    })
    const card = mount.querySelector('.publisher-nodeprofile-embedding')
    expect(card).toBeTruthy()
    expect(card!.querySelector<HTMLInputElement>('input[value="list"]')?.checked).toBe(true)
    expect(card!.querySelector<HTMLInputElement>('.publisher-nodeprofile-embed-input')?.value).toBe(
      'https://www.example.org',
    )
    const buttons = Array.from(card!.querySelectorAll('button')).map(b => b.textContent)
    expect(buttons).toContain('Save embedding')
  })

  it('shows the Embedding card read-only to a service caller', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({
        '/publish/me': { role: 'service', is_admin: false },
        '/publish/node-profile': PROFILE,
        '/publish/node-settings': { features: {}, embedding: { mode: 'self', origins: [] } },
      }),
    })
    const card = mount.querySelector('.publisher-nodeprofile-embedding')
    expect(card).toBeTruthy()
    expect(card!.querySelectorAll('input[type="radio"]')).toHaveLength(0)
    expect(card!.querySelector('.publisher-nodeprofile-embed-modes .publisher-nodeprofile-feature-name')?.textContent).toBe(
      'No other site',
    )
    expect(Array.from(card!.querySelectorAll('button')).map(b => b.textContent)).not.toContain('Save embedding')
  })

  it('hides the Embedding card when the settings response carries no policy (an older deploy)', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({
        '/publish/me': ADMIN_ME,
        '/publish/node-profile': PROFILE,
        '/publish/node-settings': { features: {} },
      }),
    })
    expect(mount.querySelector('.publisher-nodeprofile-feature-toggle')).toBeTruthy()
    expect(mount.querySelector('.publisher-nodeprofile-embedding')).toBeNull()
  })

  it('renders the Data notices card for an admin, editable, once the library is there', async () => {
    const seam = primeDataNotices({ notices: [noticeEntry({ usage: 2 })], undecidedDatasets: 3 })
    const mount = document.createElement('div')
    const fetchFn = mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': PROFILE })
    await renderNodeProfilePage(mount, { fetchFn })
    const card = mount.querySelector('.publisher-nodeprofile-notices')!
    expect(card.querySelector('[data-notice-id="NOTICE-GSL"] h3')!.textContent).toBe('RESEARCH PURPOSES ONLY')
    expect(Array.from(card.querySelectorAll('button')).map(b => b.textContent)).toContain('Add a notice')
    // Read on its own seam, never through the profile's fetch.
    expect(seam.calls()).toBeGreaterThan(0)
    expect(fetchFn.mock.calls.some(c => String(c[0]).includes('/data-notices'))).toBe(false)
  })

  it('shows the Data notices card read-only to a service caller', async () => {
    primeDataNotices({ notices: [noticeEntry()] })
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({
        '/publish/me': { role: 'service', is_admin: false },
        '/publish/node-profile': PROFILE,
        '/publish/node-settings': { features: {} },
      }),
    })
    const card = mount.querySelector('.publisher-nodeprofile-notices')!
    expect(card.textContent).toContain('Only an admin can change data notices.')
    expect(Array.from(card.querySelectorAll('button')).map(b => b.textContent)).not.toContain('Add a notice')
  })

  it('hides the Data notices card on a node without the notice tables', async () => {
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, { fetchFn: mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': PROFILE }) })
    expect(mount.querySelector('#nodeprofile-org')).toBeTruthy()
    expect(mount.querySelector('.publisher-nodeprofile-notices')).toBeNull()
  })

  it('Save features PUTs the full toggle map and fires the change event', async () => {
    const mount = document.createElement('div')
    const capture = { puts: [] as Array<{ url: string; body: unknown }> }
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch(
        {
          '/publish/me': ADMIN_ME,
          '/publish/node-profile': PROFILE,
          '/publish/node-settings': { features: {} },
        },
        capture,
      ),
    })
    const fired = vi.fn()
    window.addEventListener('publisher:featureschange', fired, { once: true })

    const byName = new Map(
      Array.from(mount.querySelectorAll('.publisher-nodeprofile-feature-row')).map(row => [
        row.querySelector('.publisher-nodeprofile-feature-name')?.textContent,
        row.querySelector<HTMLInputElement>('.publisher-nodeprofile-feature-toggle')!,
      ]),
    )
    byName.get('Blog')!.checked = false
    byName.get('Tours')!.checked = false

    const saveButtons = Array.from(mount.querySelectorAll<HTMLButtonElement>('.publisher-button-primary'))
    const featuresSave = saveButtons.find(b => b.textContent === 'Save features')!
    featuresSave.click()
    await flush()

    const put = capture.puts.find(p => p.url.includes('/publish/node-settings'))
    expect(put).toBeTruthy()
    const body = put!.body as { features: Record<string, boolean> }
    expect(body.features.blog).toBe(false)
    expect(body.features.tours).toBe(false)
    expect(body.features.datasets).toBe(true)
    expect(Object.keys(body.features)).toHaveLength(FEATURE_KEYS.length)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('Save PUTs the composed body including added links', async () => {
    const capture = { puts: [] as Array<{ url: string; body: unknown }> }
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': { profile: null } }, capture),
    })

    ;(mount.querySelector('#nodeprofile-org') as HTMLInputElement).value = 'New Node'
    ;(mount.querySelector('#nodeprofile-mission') as HTMLTextAreaElement).value = 'A mission.'
    ;(mount.querySelector('#nodeprofile-tagline') as HTMLInputElement).value = '  Global Systems Laboratory '
    // Add one link row and fill it.
    const buttons = Array.from(mount.querySelectorAll('button'))
    const addLink = buttons.find(b => b.textContent === 'Add link')!
    addLink.click()
    ;(mount.querySelector('.publisher-nodeprofile-link-label') as HTMLInputElement).value = 'Docs'
    ;(mount.querySelector('.publisher-nodeprofile-link-url') as HTMLInputElement).value = 'https://docs.example.org'

    const save = buttons.find(b => b.textContent === 'Save profile')!
    save.click()
    await flush()

    expect(capture.puts).toHaveLength(1)
    expect(capture.puts[0].url).toContain('/api/v1/publish/node-profile')
    expect(capture.puts[0].body).toEqual({
      orgName: 'New Node',
      tagline: 'Global Systems Laboratory',
      browseSubtitle: null,
      mission: 'A mission.',
      aboutMd: null,
      regionFocus: null,
      defaultTone: null,
      links: [{ label: 'Docs', url: 'https://docs.example.org' }],
    })
    expect(mount.querySelector('.publisher-nodeprofile-status')!.textContent).toBe('Profile saved.')
  })

  it('renders the logo card with a preview when a logo is set, and Remove clears it', async () => {
    const mount = document.createElement('div')
    const withLogo = {
      profile: { ...PROFILE.profile, logoUrl: 'https://assets.example.org/logo.png' },
    }
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      const method = init?.method ?? 'GET'
      let body: unknown = {}
      if (method === 'DELETE') body = { logoUrl: null }
      else if (url.includes('/publish/me')) body = ADMIN_ME
      else if (url.includes('/publish/node-profile')) body = withLogo
      return { ok: true, status: 200, type: 'basic', json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response
    })
    await renderNodeProfilePage(mount, { fetchFn })

    const img = mount.querySelector('.publisher-nodeprofile-logo-img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('https://assets.example.org/logo.png')

    const remove = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'Remove logo')!
    expect(remove.hidden).toBe(false)
    remove.click()
    await flush()
    expect(fetchFn.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true)
    expect(mount.querySelector('.publisher-nodeprofile-logo-img')).toBeNull()
    expect(mount.querySelector('.publisher-nodeprofile-logo-none')).toBeTruthy()
  })

  it('uploads a picked file as base64 JSON and updates the preview', async () => {
    const mount = document.createElement('div')
    const posts: Array<{ url: string; body: { contentType: string; dataBase64: string } }> = []
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      const method = init?.method ?? 'GET'
      let body: unknown = {}
      if (method === 'POST') {
        posts.push({ url, body: JSON.parse(String(init?.body)) })
        body = { logoUrl: 'https://assets.example.org/new-logo.png' }
      } else if (url.includes('/publish/me')) body = ADMIN_ME
      else if (url.includes('/publish/node-profile')) body = PROFILE
      return { ok: true, status: 200, type: 'basic', json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response
    })
    await renderNodeProfilePage(mount, { fetchFn })

    const fileInput = mount.querySelector('#nodeprofile-logo-file') as HTMLInputElement
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])], 'logo.png', { type: 'image/png' })
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
    fileInput.dispatchEvent(new Event('change'))
    await flush()
    await flush() // arrayBuffer → send → render

    expect(posts).toHaveLength(1)
    expect(posts[0].url).toContain('/api/v1/publish/node-profile/logo')
    expect(posts[0].body.contentType).toBe('image/png')
    expect(posts[0].body.dataBase64.length).toBeGreaterThan(0)
    const img = mount.querySelector('.publisher-nodeprofile-logo-img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('https://assets.example.org/new-logo.png')
  })

  it('treats a non-http(s) logoUrl as no logo — placeholder shown, Remove hidden', async () => {
    const mount = document.createElement('div')
    const weird = { profile: { ...PROFILE.profile, logoUrl: 'javascript:alert(1)' } } // eslint-disable-line no-script-url
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': weird }),
    })
    expect(mount.querySelector('.publisher-nodeprofile-logo-img')).toBeNull()
    expect(mount.querySelector('.publisher-nodeprofile-logo-none')).toBeTruthy()
    const remove = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'Remove logo')!
    expect(remove.hidden).toBe(true)
  })

  it('blocks an oversized file client-side', async () => {
    const mount = document.createElement('div')
    const fetchFn = mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': PROFILE })
    await renderNodeProfilePage(mount, { fetchFn })

    const fileInput = mount.querySelector('#nodeprofile-logo-file') as HTMLInputElement
    const big = new File([new Uint8Array(512 * 1024 + 1)], 'big.png', { type: 'image/png' })
    Object.defineProperty(fileInput, 'files', { value: [big], configurable: true })
    fileInput.dispatchEvent(new Event('change'))
    await flush()

    // No POST fired — only the two initial GETs.
    expect(fetchFn.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true)
    const logoStatus = mount.querySelector('.publisher-nodeprofile-logo-status')!
    expect(logoStatus.classList.contains('publisher-nodeprofile-status-error')).toBe(true)
  })

  it('blocks Save client-side when orgName is empty', async () => {
    const capture = { puts: [] as Array<{ url: string; body: unknown }> }
    const mount = document.createElement('div')
    await renderNodeProfilePage(mount, {
      fetchFn: mockFetch({ '/publish/me': ADMIN_ME, '/publish/node-profile': { profile: null } }, capture),
    })
    const save = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'Save profile')!
    save.click()
    await flush()
    expect(capture.puts).toHaveLength(0)
    const status = mount.querySelector('.publisher-nodeprofile-status')!
    expect(status.classList.contains('publisher-nodeprofile-status-error')).toBe(true)
  })
})

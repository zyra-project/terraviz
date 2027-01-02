// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { displayDatasetInfo, openLegendModal, pickDirectFile } from './datasetLoader'
import type { Dataset } from '../types'
import { until } from '../test-utils'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeDataset(overrides: Partial<Dataset> = {}): Dataset {
  return {
    id: 'test-1',
    title: 'Sea Surface Temperature',
    format: 'video/mp4',
    dataLink: 'https://example.com/data.mp4',
    ...overrides,
  }
}

function setupInfoDOM(): void {
  document.body.innerHTML = `
    <div id="info-panel" class="hidden">
      <div id="info-header" tabindex="0" aria-expanded="false">
        <span id="info-title"></span>
      </div>
      <div id="info-body"></div>
    </div>
  `
}

// ---------------------------------------------------------------------------
// displayDatasetInfo — HTML rendering and event wiring
// ---------------------------------------------------------------------------
describe('displayDatasetInfo', () => {
  beforeEach(() => {
    setupInfoDOM()
    // `displayDatasetInfo` fires an async semantic-related fetch
    // (Phase 3b progressive enhancement). Stub it to a degraded
    // response so the enhancement no-ops on the lexical list these
    // tests assert on — and so no real socket is opened in CI.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ datasets: [], degraded: 'unconfigured' }) }) as unknown as Response),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    // The legend overlay's Escape listener lives on `document` and
    // outlives the body reset in `setupInfoDOM`. It ignores a hidden
    // overlay, so hiding it here stops one test's modal answering the
    // next test's Escape.
    document.getElementById('legend-modal-overlay')?.classList.add('hidden')
  })

  it('shows the info panel and sets the title', () => {
    const dataset = makeDataset({ title: 'Ocean Currents' })
    displayDatasetInfo(dataset, [], vi.fn())

    const panel = document.getElementById('info-panel')!
    expect(panel.classList.contains('hidden')).toBe(false)
    expect(document.getElementById('info-title')!.textContent).toBe('Ocean Currents')
  })

  it('displays source from enriched metadata', () => {
    const dataset = makeDataset({
      enriched: {
        datasetDeveloper: { name: 'NOAA PMEL' },
      },
    })
    displayDatasetInfo(dataset, [], vi.fn())

    const body = document.getElementById('info-body')!
    expect(body.innerHTML).toContain('NOAA PMEL')
  })

  it('falls back to organization when no enriched developer', () => {
    const dataset = makeDataset({ organization: 'NASA JPL' })
    displayDatasetInfo(dataset, [], vi.fn())

    const body = document.getElementById('info-body')!
    expect(body.innerHTML).toContain('NASA JPL')
  })

  it('truncates long descriptions', () => {
    const longDesc = 'A'.repeat(700)
    const dataset = makeDataset({
      enriched: { description: longDesc },
    })
    displayDatasetInfo(dataset, [], vi.fn())

    const body = document.getElementById('info-body')!
    const desc = body.querySelector('.info-description')!
    expect(desc.textContent!.length).toBeLessThan(700)
    expect(desc.textContent).toContain('…')
  })

  it('renders legend image with accessible attributes', () => {
    const dataset = makeDataset({
      legendLink: 'https://example.com/legend.png',
    })
    displayDatasetInfo(dataset, [], vi.fn())

    const thumb = document.querySelector('.info-legend-thumb') as HTMLImageElement
    expect(thumb).not.toBeNull()
    expect(thumb.src).toContain('legend.png')
    expect(thumb.getAttribute('role')).toBe('button')
    expect(thumb.getAttribute('aria-label')).toBe('Enlarge Sea Surface Temperature legend')
  })

  it('keeps a legend link that carries markup inside its src attribute', () => {
    const payload = 'https://example.com/x.png" onerror="window.__pwned=1" data-x="<b>'
    displayDatasetInfo(makeDataset({ legendLink: payload }), [], vi.fn())

    const imgs = document.querySelectorAll('#info-body img')
    expect(imgs).toHaveLength(1)
    const thumb = imgs[0] as HTMLImageElement
    expect(thumb.hasAttribute('onerror')).toBe(false)
    expect(thumb.hasAttribute('data-x')).toBe(false)
    expect(thumb.getAttribute('src')).toMatch(/^https:\/\/example\.com\/x\.png/)
    expect(document.querySelector('#info-body b')).toBeNull()
  })

  it('does not let an entity-spelled scheme through as a relative link', () => {
    for (const payload of ['&#x6a;avascript:alert(1)', 'javascript&colon;alert(1)', 'javascript&#58;alert(1)']) {
      displayDatasetInfo(makeDataset({ legendLink: payload, thumbnailLink: payload }), [], vi.fn())
      for (const el of document.querySelectorAll<HTMLElement>('#info-body [href], #info-body [src]')) {
        const url = el.getAttribute('href') ?? el.getAttribute('src')!
        expect(url, payload).toMatch(/^https?:\/\//)
      }
    }
  })

  it('drops a legend or thumbnail link that is not http(s)', () => {
    displayDatasetInfo(makeDataset({
      legendLink: 'javascript:alert(1)',
      thumbnailLink: 'JavaScript:alert(2)',
    }), [], vi.fn())

    expect(document.querySelector('.info-legend-thumb')).toBeNull()
    expect(document.querySelector('.info-thumbnail-download')).toBeNull()
    expect(document.querySelector('#info-body [href^="javascript" i]')).toBeNull()
  })

  it('still renders a relative legend link', () => {
    displayDatasetInfo(makeDataset({ legendLink: '/assets/legend.png' }), [], vi.fn())
    expect(document.querySelector('.info-legend-thumb')).not.toBeNull()
  })

  it('renders categories from enriched metadata', () => {
    const dataset = makeDataset({
      enriched: {
        categories: { 'Atmosphere': ['Temperature', 'Pressure'] },
      },
    })
    displayDatasetInfo(dataset, [], vi.fn())

    const cats = document.querySelector('.info-categories')!
    expect(cats.textContent).toContain('Atmosphere')
    expect(cats.textContent).toContain('Temperature')
  })

  it('renders keyword chips', () => {
    const dataset = makeDataset({
      enriched: {
        keywords: ['SST', 'ocean', 'climate'],
      },
    })
    displayDatasetInfo(dataset, [], vi.fn())

    const keywords = document.querySelectorAll('.info-keyword')
    expect(keywords.length).toBe(3)
    expect(keywords[0].textContent).toBe('SST')
  })

  it('renders related datasets as clickable links', () => {
    const allDatasets = [
      makeDataset({ id: 'related-1', title: 'Ocean Currents' }),
    ]
    const dataset = makeDataset({
      enriched: {
        relatedDatasets: [{ title: 'Ocean Currents', url: '' }],
      },
    })

    displayDatasetInfo(dataset, allDatasets, vi.fn())

    const link = document.querySelector('a[data-dataset-id="related-1"]') as HTMLAnchorElement
    expect(link).not.toBeNull()
    expect(link.textContent).toBe('Ocean Currents')
  })

  it('calls onLoadDataset when a related dataset link is clicked', () => {
    const onLoad = vi.fn()
    const allDatasets = [
      makeDataset({ id: 'related-1', title: 'Wind Patterns' }),
    ]
    const dataset = makeDataset({
      enriched: {
        relatedDatasets: [{ title: 'Wind Patterns', url: '' }],
      },
    })

    displayDatasetInfo(dataset, allDatasets, onLoad)

    const link = document.querySelector('a[data-dataset-id="related-1"]') as HTMLAnchorElement
    link.click()

    expect(onLoad).toHaveBeenCalledWith('related-1')
  })

  it('swaps in the semantic ordering and re-wires the new links when the endpoint returns matches', async () => {
    // Non-degraded semantic response, deliberately reversed vs. the
    // lexical (alphabetical) order so the assertion proves the SEMANTIC
    // ordering won, not just that some list rendered.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ datasets: [{ id: 'sem-B' }, { id: 'sem-A' }] }),
      }) as unknown as Response),
    )

    const onLoad = vi.fn()
    const target = makeDataset({ id: 'target', enriched: { categories: { Ocean: ['Temperature'] } } })
    const catalog = [
      target,
      makeDataset({ id: 'sem-A', title: 'Aaa Semantic', enriched: { categories: { Ocean: ['Temperature'] } } }),
      makeDataset({ id: 'sem-B', title: 'Bbb Semantic', enriched: { categories: { Ocean: ['Temperature'] } } }),
    ]

    displayDatasetInfo(target, catalog, onLoad)
    // The lexical list renders synchronously in catalog order (A, B).
    // The semantic enhancement replaces those nodes, so waiting for the
    // first one to be detached is the re-render signal — deliberately
    // weaker than the ordering assertion below, which still does the work.
    const lexicalFirst = document.querySelector('.info-related a[data-dataset-id]')!
    await until(
      () => !document.contains(lexicalFirst),
      'the semantic re-render to replace the lexical list',
    )

    const ids = Array.from(document.querySelectorAll('.info-related a[data-dataset-id]')).map(
      l => l.getAttribute('data-dataset-id'),
    )
    expect(ids).toEqual(['sem-B', 'sem-A']) // semantic ordering, replacing the lexical A,B

    // The freshly-rendered links are wired to onLoadDataset.
    const first = document.querySelector('.info-related a[data-dataset-id="sem-B"]') as HTMLAnchorElement
    first.click()
    expect(onLoad).toHaveBeenCalledWith('sem-B')
  })

  it('renders catalog link when available', () => {
    const dataset = makeDataset({
      enriched: { catalogUrl: 'https://sos.noaa.gov/catalog/datasets/sst/' },
    })
    displayDatasetInfo(dataset, [], vi.fn())

    const link = document.querySelector('.info-catalog-link') as HTMLAnchorElement
    expect(link).not.toBeNull()
    expect(link.href).toContain('sos.noaa.gov')
    expect(link.textContent).toContain('View in SOS catalog')
  })

  // ---------------------------------------------------------------
  // Phase 2 §4 — info panel completeness
  // ---------------------------------------------------------------

  it('renders the source organisation as its own row', () => {
    const dataset = makeDataset({ organization: 'NASA JPL' })
    displayDatasetInfo(dataset, [], vi.fn())
    const source = document.querySelector('.info-source')
    expect(source).not.toBeNull()
    expect(source!.textContent).toBe('NASA JPL')
  })

  it('renders Developed by + Visualization by + Added in the credits section', () => {
    const dataset = makeDataset({
      enriched: {
        datasetDeveloper: { name: 'NOAA PMEL', affiliationUrl: 'https://pmel.noaa.gov' },
        visDeveloper: { name: 'CIRES' },
        dateAdded: '2024-06-15',
      },
    })
    displayDatasetInfo(dataset, [], vi.fn())

    const labels = Array.from(document.querySelectorAll('.info-credit-label')).map((el) => el.textContent)
    expect(labels).toEqual(['Developed by', 'Visualization by', 'Added'])

    const values = Array.from(document.querySelectorAll('.info-credit-value')).map((el) => el.textContent)
    expect(values).toEqual(['NOAA PMEL', 'CIRES', '2024-06-15'])

    // Affiliation URL renders as a clickable link when present.
    const link = document.querySelector('.info-credit-value a') as HTMLAnchorElement
    expect(link.href).toBe('https://pmel.noaa.gov/')
    expect(link.textContent).toBe('NOAA PMEL')
  })

  it('omits the credits section entirely when no credit fields are populated', () => {
    displayDatasetInfo(makeDataset(), [], vi.fn())
    expect(document.querySelector('.info-credits')).toBeNull()
    // The label is still allowed elsewhere (e.g. "Links" section);
    // assert specifically against the Credits heading.
    const labels = Array.from(document.querySelectorAll('.info-section-label')).map((el) => el.textContent)
    expect(labels).not.toContain('Credits')
  })

  it('renders a "Show more" toggle and swaps to the full description on click', () => {
    const longDesc = 'A'.repeat(900)
    const dataset = makeDataset({ enriched: { description: longDesc } })
    displayDatasetInfo(dataset, [], vi.fn())

    const desc = document.querySelector('.info-description') as HTMLElement
    const toggle = document.querySelector('.info-description-toggle') as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.textContent).toBe('Show more')
    expect(desc.textContent!.endsWith('…')).toBe(true)

    toggle.click()
    expect(toggle.textContent).toBe('Show less')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(desc.textContent).toBe(longDesc)

    toggle.click()
    expect(toggle.textContent).toBe('Show more')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(desc.textContent!.endsWith('…')).toBe(true)
  })

  it('does not render a toggle for short descriptions', () => {
    const dataset = makeDataset({ enriched: { description: 'Brief description.' } })
    displayDatasetInfo(dataset, [], vi.fn())
    expect(document.querySelector('.info-description-toggle')).toBeNull()
  })

  it('renders the thumbnail with a download link', () => {
    const dataset = makeDataset({
      title: 'Sea Ice',
      thumbnailLink: 'https://example.com/thumb.jpg',
    })
    displayDatasetInfo(dataset, [], vi.fn())

    const wrapper = document.querySelector('.info-thumbnail-download') as HTMLAnchorElement
    expect(wrapper).not.toBeNull()
    expect(wrapper.href).toContain('thumb.jpg')
    expect(wrapper.hasAttribute('download')).toBe(true)
    expect(wrapper.getAttribute('aria-label')).toBe('Download thumbnail')

    const img = wrapper.querySelector('img.info-thumbnail') as HTMLImageElement
    expect(img.src).toContain('thumb.jpg')
    expect(img.alt).toBe('Sea Ice thumbnail')
  })

  it('augments related datasets with algorithmic recommendations', () => {
    const target = makeDataset({
      id: 'target',
      title: 'Sea Surface Temperature',
      enriched: {
        categories: { Ocean: ['Temperature'] },
        keywords: ['sst', 'climate'],
      },
    })
    const manualMatch = makeDataset({
      id: 'manual',
      title: 'Manually Curated',
      enriched: { categories: { Ocean: ['Temperature'] } },
    })
    const algorithmicMatch = makeDataset({
      id: 'algorithmic',
      title: 'Ocean Currents',
      enriched: { categories: { Ocean: ['Temperature'] }, keywords: ['climate'] },
    })

    const targetWithManual = {
      ...target,
      enriched: {
        ...target.enriched!,
        relatedDatasets: [{ title: 'Manually Curated', url: '' }],
      },
    } as Dataset

    displayDatasetInfo(targetWithManual, [targetWithManual, manualMatch, algorithmicMatch], vi.fn())

    const links = Array.from(document.querySelectorAll('.info-related a[data-dataset-id]'))
    const ids = links.map((l) => (l as HTMLElement).dataset.datasetId)
    // Manual entry renders first, algorithmic recommendation second.
    expect(ids).toEqual(['manual', 'algorithmic'])
  })

  it('renders a "Captions available" badge when closedCaptionLink is set', () => {
    const dataset = makeDataset({ closedCaptionLink: 'https://example.com/captions.srt' })
    displayDatasetInfo(dataset, [], vi.fn())
    const badge = document.querySelector('.info-captions-badge')
    expect(badge).not.toBeNull()
    expect(badge!.textContent).toContain('Captions available')
  })

  it('omits the captions badge when closedCaptionLink is empty', () => {
    displayDatasetInfo(makeDataset(), [], vi.fn())
    expect(document.querySelector('.info-captions-badge')).toBeNull()
  })

  it('preserves ?catalog=true when a related-dataset link is clicked', () => {
    const onLoad = vi.fn()
    const target = makeDataset({
      id: 'target',
      enriched: { relatedDatasets: [{ title: 'Wind', url: '' }] },
    })
    const related = makeDataset({ id: 'related-1', title: 'Wind' })

    window.history.replaceState({}, '', '/?catalog=true&dataset=target')
    displayDatasetInfo(target, [related], onLoad)

    const link = document.querySelector('a[data-dataset-id="related-1"]') as HTMLAnchorElement
    link.click()

    expect(onLoad).toHaveBeenCalledWith('related-1')
    expect(window.location.pathname).toBe('/dataset/related-1')
    const params = new URLSearchParams(window.location.search)
    expect(params.get('catalog')).toBe('true')
  })

  // A host's #telemetry=0 must outlive a click to a related dataset,
  // or a reload after it reports again (src/analytics/pageOptOut.ts).
  it('keeps telemetry= and the part after # when a related-dataset link is clicked', () => {
    const onLoad = vi.fn()
    const target = makeDataset({
      id: 'target',
      enriched: { relatedDatasets: [{ title: 'Wind', url: '' }] },
    })
    const related = makeDataset({ id: 'related-1', title: 'Wind' })

    window.history.replaceState({}, '', '/?embed=1&telemetry=0&dataset=target#telemetry=0')
    displayDatasetInfo(target, [related], onLoad)

    const link = document.querySelector('a[data-dataset-id="related-1"]') as HTMLAnchorElement
    link.click()

    expect(onLoad).toHaveBeenCalledWith('related-1')
    expect(window.location.pathname).toBe('/dataset/related-1')
    const params = new URLSearchParams(window.location.search)
    expect(params.get('telemetry')).toBe('0')
    expect(params.get('embed')).toBe('1')
    expect(window.location.hash).toBe('#telemetry=0')
  })

  // A middle click or "Open link in new tab" goes to the href and never
  // reaches the click handler, so the href itself must carry the opt-out.
  it("puts telemetry= and the part after # in every related link's href, manual and algorithmic", () => {
    const target = makeDataset({
      id: 'target',
      title: 'Sea Surface Temperature',
      enriched: {
        categories: { Ocean: ['Temperature'] },
        keywords: ['sst', 'climate'],
        relatedDatasets: [{ title: 'Manually Curated', url: '' }],
      },
    })
    const manualMatch = makeDataset({
      id: 'manual',
      slug: 'manually-curated',
      title: 'Manually Curated',
      enriched: { categories: { Ocean: ['Temperature'] } },
    })
    const algorithmicMatch = makeDataset({
      id: 'algorithmic',
      title: 'Ocean Currents',
      enriched: { categories: { Ocean: ['Temperature'] }, keywords: ['climate'] },
    })

    window.history.replaceState({}, '', '/?embed=1&telemetry=0&preview=tok&dataset=target#telemetry=0')
    displayDatasetInfo(target, [target, manualMatch, algorithmicMatch], vi.fn())

    const hrefs = Array.from(document.querySelectorAll('.info-related a[data-dataset-id]')).map((l) =>
      l.getAttribute('href'),
    )
    expect(hrefs).toEqual([
      '/dataset/manually-curated?embed=1&telemetry=0#telemetry=0',
      '/dataset/algorithmic?embed=1&telemetry=0#telemetry=0',
    ])
  })

  function renderRelated(onLoad = vi.fn()): HTMLAnchorElement {
    const target = makeDataset({
      id: 'target',
      enriched: { relatedDatasets: [{ title: 'Wind', url: '' }] },
    })
    displayDatasetInfo(target, [makeDataset({ id: 'related-1', title: 'Wind' })], onLoad)
    return document.querySelector('a[data-dataset-id="related-1"]') as HTMLAnchorElement
  }

  // The catalog tabs, the browse filters and the tour dock rewrite the
  // address without re-rendering the panel, so a click built from the
  // render-time address would undo them.
  it('builds the click from the address at the moment of the click, not at render', () => {
    window.history.replaceState({}, '', '/?catalog=true&tourEdit=new&dataset=target')
    const link = renderRelated()
    // The visitor switches to the Sphere tab and the dock saves a draft.
    window.history.replaceState({}, '', '/?tourEdit=01ABC&dataset=target')
    link.click()
    expect(window.location.pathname).toBe('/dataset/related-1')
    const params = new URLSearchParams(window.location.search)
    expect(params.get('catalog')).toBeNull()
    expect(params.get('tourEdit')).toBe('01ABC')
  })

  it('refreshes the href as the visitor reaches for the link, without tourEdit', () => {
    window.history.replaceState({}, '', '/?catalog=true&tourEdit=new&dataset=target')
    const link = renderRelated()
    expect(link.getAttribute('href')).toBe('/dataset/related-1?catalog=true')
    window.history.replaceState({}, '', '/?telemetry=0&tourEdit=01ABC&tour=poster-1&dataset=target#telemetry=0')
    link.dispatchEvent(new Event('pointerdown'))
    // A new tab must not open a second authoring dock on this tab's
    // draft, nor replay a poster tour over the dataset.
    expect(link.getAttribute('href')).toBe('/dataset/related-1?telemetry=0#telemetry=0')
  })

  it('escapes & in the href, so a key such as not-x is not read as an entity', () => {
    window.history.replaceState({}, '', '/?embed=1&not-x=1&times_x=2&dataset=target')
    const link = renderRelated()
    expect(link.getAttribute('href')).toBe('/dataset/related-1?embed=1&not-x=1&times_x=2')
  })

  it('leaves a modified click to the browser, with a fresh href', () => {
    window.history.replaceState({}, '', '/?dataset=target')
    const onLoad = vi.fn()
    const link = renderRelated(onLoad)
    window.history.replaceState({}, '', '/?telemetry=0&dataset=target')
    let prevented: boolean | null = null
    document.addEventListener(
      'click',
      (ev) => {
        prevented = ev.defaultPrevented
        ev.preventDefault() // keep the test page from navigating
      },
      { once: true },
    )
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
    expect(prevented).toBe(false)
    expect(onLoad).not.toHaveBeenCalled()
    expect(link.getAttribute('href')).toBe('/dataset/related-1?telemetry=0')
  })

  it('drops a curated related entry that names the dataset itself', () => {
    const target = makeDataset({
      id: 'target',
      title: 'Wind',
      enriched: { relatedDatasets: [{ title: 'Wind', url: '' }, { title: 'Ocean', url: '' }] },
    })
    displayDatasetInfo(target, [target, makeDataset({ id: 'ocean', title: 'Ocean' })], vi.fn())
    const ids = Array.from(document.querySelectorAll('.info-related a[data-dataset-id]')).map((l) =>
      l.getAttribute('data-dataset-id'),
    )
    expect(ids).toEqual(['ocean'])
    expect(document.querySelector('.info-related-offcatalog')).toBeNull()
  })

  it('pushes no history entry when the address would not change', () => {
    window.history.replaceState({}, '', '/dataset/related-1?embed=1')
    const onLoad = vi.fn()
    const link = renderRelated(onLoad)
    const push = vi.spyOn(window.history, 'pushState')
    try {
      link.click()
      expect(onLoad).toHaveBeenCalledWith('related-1')
      expect(push).not.toHaveBeenCalled()
    } finally {
      push.mockRestore()
    }
  })

  it('toggles expand/collapse when header is clicked', () => {
    displayDatasetInfo(makeDataset(), [], vi.fn())

    const panel = document.getElementById('info-panel')!
    const header = document.getElementById('info-header')!

    expect(panel.classList.contains('expanded')).toBe(false)

    header.click()
    expect(panel.classList.contains('expanded')).toBe(true)
    expect(header.getAttribute('aria-expanded')).toBe('true')

    header.click()
    expect(panel.classList.contains('expanded')).toBe(false)
    expect(header.getAttribute('aria-expanded')).toBe('false')
  })

  it('toggles once per Enter / Space keypress after the panel has rendered more than once', () => {
    // `#info-header` is a persistent element and `displayDatasetInfo`
    // runs on every info-panel render. A keydown handler added per
    // render stacks: after two renders one Enter opened and shut the
    // panel in the same keystroke.
    displayDatasetInfo(makeDataset({ id: 'first' }), [], vi.fn())
    displayDatasetInfo(makeDataset({ id: 'second' }), [], vi.fn())

    const header = document.getElementById('info-header')!
    // Count the aria-expanded writes as well as reading the final value.
    // With two renders the final value alone catches the bug, but with an
    // odd number of stacked handlers it lands where one handler would, so
    // the count is what pins "exactly one". Records are taken
    // synchronously, because the keydown dispatch is synchronous and
    // there is nothing to wait for.
    const observer = new MutationObserver(() => {})
    observer.observe(header, { attributes: true, attributeFilter: ['aria-expanded'] })
    try {
      header.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      expect(observer.takeRecords()).toHaveLength(1)
      expect(header.getAttribute('aria-expanded')).toBe('true')

      const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
      header.dispatchEvent(space)
      expect(observer.takeRecords()).toHaveLength(1)
      expect(header.getAttribute('aria-expanded')).toBe('false')
      // Space would otherwise scroll the page (the real header in
      // index.html is a role="button" div, not a native button).
      expect(space.defaultPrevented).toBe(true)
    } finally {
      observer.disconnect()
    }
  })

  it('toggles once per press when a held key auto-repeats, and still stops a held Space from scrolling', () => {
    // Holding Enter toggled the panel on every auto-repeat, and every
    // collapse committed a Tier B dwell.
    displayDatasetInfo(makeDataset(), [], vi.fn())
    const header = document.getElementById('info-header')!
    const key = (init: KeyboardEventInit) => {
      const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
      header.dispatchEvent(ev)
      return ev
    }

    const observer = new MutationObserver(() => {})
    observer.observe(header, { attributes: true, attributeFilter: ['aria-expanded'] })
    try {
      key({ key: 'Enter' })
      expect(observer.takeRecords()).toHaveLength(1)
      expect(header.getAttribute('aria-expanded')).toBe('true')

      key({ key: 'Enter', repeat: true })
      const heldSpace = key({ key: ' ', repeat: true })
      expect(observer.takeRecords()).toHaveLength(0)
      expect(header.getAttribute('aria-expanded')).toBe('true')
      expect(heldSpace.defaultPrevented).toBe(true)

      // The handler is still live: the next real press toggles again,
      // which is what gives the zero above its meaning.
      key({ key: 'Enter' })
      expect(observer.takeRecords()).toHaveLength(1)
      expect(header.getAttribute('aria-expanded')).toBe('false')
    } finally {
      observer.disconnect()
    }
  })

  it('returns focus to the legend thumbnail a re-render rebuilt, not the one it replaced', () => {
    // `#legend-modal-overlay` is created once and kept on <body>, but the
    // thumbnail is rebuilt on every render. The overlay's close handlers
    // used to focus the thumbnail of the render that created them, which
    // is detached by the next render, so focus fell to <body>.
    displayDatasetInfo(makeDataset({ id: 'first', legendLink: '/assets/first.png' }), [], vi.fn())
    const firstThumb = document.querySelector('.info-legend-thumb') as HTMLElement
    firstThumb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    const overlay = document.getElementById('legend-modal-overlay')!
    const closeBtn = overlay.querySelector('.legend-modal-close') as HTMLElement
    expect(document.activeElement).toBe(closeBtn)
    closeBtn.click()
    expect(overlay.classList.contains('hidden')).toBe(true)
    expect(document.activeElement).toBe(firstThumb)

    displayDatasetInfo(makeDataset({ id: 'second', legendLink: '/assets/second.png' }), [], vi.fn())
    const secondThumb = document.querySelector('.info-legend-thumb') as HTMLElement
    expect(secondThumb).not.toBe(firstThumb)
    secondThumb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(document.getElementById('legend-modal-overlay')).toBe(overlay)
    expect(overlay.classList.contains('hidden')).toBe(false)
    expect(document.activeElement).toBe(closeBtn)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(overlay.classList.contains('hidden')).toBe(true)
    expect(document.activeElement).toBe(secondThumb)
  })

  it('shows the publisher’s words under the enlarged legend, when there are some', () => {
    displayDatasetInfo(makeDataset({ legendLink: '/assets/a.png', legendDescription: 'Red: 5.' }), [], vi.fn())
    const open = (): string | null => {
      ;(document.querySelector('.info-legend-thumb') as HTMLElement).click()
      const words = document.querySelector<HTMLElement>('.legend-modal-text')!
      words.click()
      expect(document.getElementById('legend-modal-overlay')!.classList.contains('hidden')).toBe(false)
      return words.hidden ? null : words.textContent
    }
    expect(open()).toBe('Red: 5.')
    displayDatasetInfo(makeDataset({ legendLink: '/assets/a.png' }), [], vi.fn())
    expect(open()).toBeNull()
  })

  it('shares one legend modal with the floating legends, each returning focus to its own opener', () => {
    // The floating panel legends (main.ts) open the same overlay. When
    // each module carried its own copy, whichever created the overlay
    // first owned its close handlers for the rest of the session.
    const floatingLegend = document.createElement('button')
    document.body.appendChild(floatingLegend)
    openLegendModal('/assets/floating.png', 'Floating', floatingLegend)
    const overlay = document.getElementById('legend-modal-overlay')!
    expect(overlay.classList.contains('hidden')).toBe(false)
    expect(overlay.getAttribute('aria-label')).toBe('Floating legend')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(overlay.classList.contains('hidden')).toBe(true)
    expect(document.activeElement).toBe(floatingLegend)

    displayDatasetInfo(makeDataset({ legendLink: '/assets/panel.png' }), [], vi.fn())
    const thumb = document.querySelector('.info-legend-thumb') as HTMLElement
    thumb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(document.getElementById('legend-modal-overlay')).toBe(overlay)
    expect(overlay.classList.contains('hidden')).toBe(false)
    ;(overlay.querySelector('.legend-modal-close') as HTMLElement).click()
    expect(document.activeElement).toBe(thumb)
  })

  it('keeps the legend modal open while Enter or Space is held', () => {
    // Opening moves focus to the close button, so a held key's repeats
    // land on it. A native button clicks on each repeated Enter, which
    // closed the modal, returned focus to the opener, and let the next
    // repeat open it again: a full-screen overlay flashing ~15 times a
    // second. happy-dom does not turn Enter into a click, so this checks
    // the repeat is cancelled, which is what stops the browser doing so.
    displayDatasetInfo(makeDataset({ legendLink: '/assets/legend.png' }), [], vi.fn())
    const thumb = document.querySelector('.info-legend-thumb') as HTMLElement
    const heldOnThumb = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    thumb.dispatchEvent(heldOnThumb)
    expect(heldOnThumb.defaultPrevented).toBe(true)
    expect(document.getElementById('legend-modal-overlay')).toBeNull()

    thumb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    const overlay = document.getElementById('legend-modal-overlay')!
    const closeBtn = overlay.querySelector('.legend-modal-close') as HTMLElement
    expect(document.activeElement).toBe(closeBtn)
    for (const key of ['Enter', ' ']) {
      const held = new KeyboardEvent('keydown', { key, repeat: true, bubbles: true, cancelable: true })
      closeBtn.dispatchEvent(held)
      expect(held.defaultPrevented).toBe(true)
    }
    // A fresh press is left alone, so the close button still works.
    const press = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    closeBtn.dispatchEvent(press)
    expect(press.defaultPrevented).toBe(false)
    expect(overlay.classList.contains('hidden')).toBe(false)
    closeBtn.click()
  })

  it('does nothing when DOM elements are missing', () => {
    document.body.innerHTML = ''
    expect(() => displayDatasetInfo(makeDataset(), [], vi.fn())).not.toThrow()
  })
})

describe('displayDatasetInfo — "In the news"', () => {
  // `displayDatasetInfo` renders the "In the news" slot synchronously and
  // empty; `renderInTheNews` then either fills it (events) or removes it
  // (none). Either outcome ends the wait, which keeps this weaker than
  // every assertion below — including the removed-placeholder one.
  const newsSettled = async (): Promise<void> =>
    until(() => {
      const slot = document.querySelector('.info-in-the-news-section')
      return slot === null || slot.innerHTML !== ''
    }, 'the In the news slot to be filled or removed')
  const NEWS_EVENT = {
    id: 'E1',
    title: 'Marine heatwave off the coast',
    source: { name: 'NOAA', url: 'https://example.gov/heatwave', publishedAt: '2026-06-25T00:00:00Z' },
    occurredStart: '2026-06-25T12:00:00Z',
    geometry: {},
    datasetIds: ['ds-news'],
  }

  /** Route the per-dataset events endpoint to `events`; everything else
   *  (the semantic-related enhancement) degrades. */
  function stubFetchWithEvents(events: unknown[]): void {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const body = url.includes('/events') ? { events } : { datasets: [], degraded: 'unconfigured' }
      return { ok: true, status: 200, json: async () => body } as unknown as Response
    }))
  }

  beforeEach(() => { setupInfoDOM() })
  afterEach(async () => { vi.unstubAllGlobals(); await import('./eventsService').then(m => m.resetDatasetEventsCacheForTests()) })

  it('renders an "In the news" section when the dataset has approved events', async () => {
    stubFetchWithEvents([NEWS_EVENT])
    displayDatasetInfo(makeDataset({ id: 'ds-news' }), [], vi.fn())
    await newsSettled()
    const body = document.getElementById('info-body')!
    const section = body.querySelector('.info-in-the-news-section')
    expect(section).not.toBeNull()
    expect(section!.querySelector('.info-news-title')!.textContent).toBe('Marine heatwave off the coast')
    const link = section!.querySelector('.info-news-source') as HTMLAnchorElement
    expect(link.href).toContain('example.gov/heatwave')
  })

  it('writes the news source link with `&` escaped, so an entity in it stays literal', async () => {
    // Written with `escapeAttr`, which leaves `&`, the parser decoded
    // `&amp;` inside the attribute and the link changed.
    const url = 'https://example.gov/heatwave?a=1&amp;b=2'
    stubFetchWithEvents([{ ...NEWS_EVENT, source: { ...NEWS_EVENT.source, url } }])
    displayDatasetInfo(makeDataset({ id: 'ds-news' }), [], vi.fn())
    await newsSettled()
    const link = document.querySelector('#info-body .info-news-source') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe(url)
  })

  it('removes the placeholder when the dataset has no events (graceful absence)', async () => {
    stubFetchWithEvents([])
    displayDatasetInfo(makeDataset({ id: 'ds-quiet' }), [], vi.fn())
    await newsSettled()
    expect(document.getElementById('info-body')!.querySelector('.info-in-the-news-section')).toBeNull()
  })

  it('renders a "View on globe" button when the event has a place/time', async () => {
    stubFetchWithEvents([NEWS_EVENT])
    displayDatasetInfo(makeDataset({ id: 'ds-news' }), [], vi.fn(), vi.fn())
    await newsSettled()
    const body = document.getElementById('info-body')!
    expect(body.querySelector('.info-news-locate')).not.toBeNull()
    // The out-of-range note ships hidden until a click reports it.
    expect((body.querySelector('.info-news-note') as HTMLElement).hidden).toBe(true)
  })

  it('omits the button for an event with neither geometry nor time', async () => {
    stubFetchWithEvents([{ ...NEWS_EVENT, occurredStart: undefined, geometry: {} }])
    displayDatasetInfo(makeDataset({ id: 'ds-news' }), [], vi.fn(), vi.fn())
    await newsSettled()
    expect(document.getElementById('info-body')!.querySelector('.info-news-locate')).toBeNull()
  })

  it('invokes onNavigateToEvent with the event when the button is clicked', async () => {
    stubFetchWithEvents([NEWS_EVENT])
    const onNav = vi.fn(() => ({ navigated: true, time: 'seeked' as const }))
    displayDatasetInfo(makeDataset({ id: 'ds-news' }), [], vi.fn(), onNav)
    await newsSettled()
    ;(document.querySelector('.info-news-locate') as HTMLButtonElement).click()
    expect(onNav).toHaveBeenCalledTimes(1)
    expect(onNav).toHaveBeenCalledWith(expect.objectContaining({ id: 'E1' }))
  })

  it('reveals the note only when the seek reports out-of-range', async () => {
    stubFetchWithEvents([NEWS_EVENT])
    const onNav = vi.fn(() => ({ navigated: true, time: 'out-of-range' as const }))
    displayDatasetInfo(makeDataset({ id: 'ds-news' }), [], vi.fn(), onNav)
    await newsSettled()
    const btn = document.querySelector('.info-news-locate') as HTMLButtonElement
    const note = btn.parentElement!.querySelector('.info-news-note') as HTMLElement
    expect(note.hidden).toBe(true)
    btn.click()
    expect(note.hidden).toBe(false)
  })

  it('keeps the note hidden when the seek succeeds', async () => {
    stubFetchWithEvents([NEWS_EVENT])
    const onNav = vi.fn(() => ({ navigated: true, time: 'seeked' as const }))
    displayDatasetInfo(makeDataset({ id: 'ds-news' }), [], vi.fn(), onNav)
    await newsSettled()
    const btn = document.querySelector('.info-news-locate') as HTMLButtonElement
    btn.click()
    const note = btn.parentElement!.querySelector('.info-news-note') as HTMLElement
    expect(note.hidden).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// pickDirectFile — the single-file manifest seam
// ---------------------------------------------------------------------------

describe('pickDirectFile', () => {
  it('finds the single entry a direct-MP4 manifest emits', () => {
    // Exactly what `externalVideoManifest` in
    // `functions/api/v1/datasets/[id]/manifest.ts` produces for a
    // `url:<href>` or non-`.m3u8` `r2:<key>` reference: no `width`, and
    // a `quality` that is neither of the Vimeo rungs. The previous
    // selector required `f.width && f.link`, so this matched nothing
    // and the load threw "No playable video source found" while
    // holding a working URL.
    const file = pickDirectFile([
      { quality: 'source', size: 0, type: 'video/mp4', link: 'https://cdn.example/a.mp4' },
    ])
    expect(file?.link).toBe('https://cdn.example/a.mp4')
  })

  it('still prefers the 1080p rung when a Vimeo-shaped ladder is present', () => {
    const file = pickDirectFile([
      { quality: '360p', width: 640, size: 1, type: 'video/mp4', link: 'lo.mp4' },
      { quality: '1080p', width: 1920, size: 3, type: 'video/mp4', link: 'hi.mp4' },
      { quality: '720p', width: 1280, size: 2, type: 'video/mp4', link: 'mid.mp4' },
    ])
    expect(file?.link).toBe('hi.mp4')
  })

  it('falls to 720p when there is no 1080p', () => {
    const file = pickDirectFile([
      { quality: '360p', width: 640, size: 1, type: 'video/mp4', link: 'lo.mp4' },
      { quality: '720p', width: 1280, size: 2, type: 'video/mp4', link: 'mid.mp4' },
    ])
    expect(file?.link).toBe('mid.mp4')
  })

  it('skips an entry with no link rather than returning it', () => {
    // A linkless entry would reach `video.src = undefined` and fail as
    // a media error, which reads as a device problem rather than a
    // manifest one.
    const file = pickDirectFile([
      { quality: '1080p', width: 1920, size: 3, type: 'video/mp4', link: '' },
      { quality: 'source', size: 0, type: 'video/mp4', link: 'only-real.mp4' },
    ])
    expect(file?.link).toBe('only-real.mp4')
  })

  it('returns undefined for an empty list so the caller can name the failure', () => {
    expect(pickDirectFile([])).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// loadVideoDataset — failure cleanup
// ---------------------------------------------------------------------------

/**
 * `hlsService` is handed to the caller only on success, so every throw
 * before the return leaves it unreachable. Since the pipeline nudge, an
 * unreachable one is also *playing*: it holds a decoder slot and a
 * network fetch for the life of the window, after the operator has been
 * shown a load failure.
 */
describe('loadVideoDataset — failure cleanup', () => {
  afterEach(() => {
    vi.resetModules()
    vi.doUnmock('./hlsService')
    vi.doUnmock('./downloadService')
  })

  async function loadAndCatch(): Promise<{ destroyed: number; err: unknown }> {
    let destroyed = 0
    // Before the mocks, not after: the static import at the top of this
    // file already put the real module in the registry, so a dynamic
    // import would hand back that copy with its real dependencies.
    vi.resetModules()
    vi.doMock('./hlsService', () => ({
      HLSService: class {
        hasAudio = false
        createVideo() {
          return document.createElement('video')
        }
        destroy() {
          destroyed++
        }
      },
    }))
    // The earliest awaited call in the function, so the throw lands
    // before any source exists — the case with the least to clean up
    // and therefore the one most likely to be left uncleaned.
    vi.doMock('./downloadService', () => ({
      getDownload: () => Promise.reject(new Error('index unreadable')),
      getDownloadPath: () => Promise.resolve(null),
      isZipDownloadable: () => false,
    }))
    const { loadVideoDataset } = await import('./datasetLoader')
    let err: unknown
    try {
      await loadVideoDataset(
        makeDataset(),
        {} as never,
        {} as never,
        false,
        {} as never,
        {} as never,
      )
    } catch (e) {
      err = e
    }
    return { destroyed, err }
  }

  it('destroys the service it created when the load throws', async () => {
    const { destroyed } = await loadAndCatch()
    expect(destroyed).toBe(1)
  })

  it('still reports the failure to the caller', async () => {
    const { err } = await loadAndCatch()
    expect((err as Error).message).toBe('index unreadable')
  })
})

// ---------------------------------------------------------------------------
// loadVideoDataset — a video that never shows a frame
// ---------------------------------------------------------------------------

/**
 * The 2026-12-22 iPhone report: the app loaded, the video sat out its 20
 * seconds, the visitor was told to check a connection that was fine, and
 * nothing recorded why.
 */
describe('loadVideoDataset — a video that never shows a frame', () => {
  afterEach(() => {
    vi.resetModules()
    vi.doUnmock('./hlsService')
    vi.doUnmock('./downloadService')
    vi.doUnmock('./catalogSource')
    vi.doUnmock('../analytics')
    vi.doUnmock('../utils/mediaReadiness')
  })

  type Outcome = 'frame' | 'slow' | 'stuck' | 'refused'

  /** Load with each attempt's wait ending as given, and log what happened. */
  async function load(
    outcomes: Outcome[],
    options: { isWanted?: () => boolean; takePlayer?: () => unknown } = {},
    player: 'mse' | 'native' = 'mse',
    /** Runs as each attempt's wait begins. */
    onWait: (attempt: number) => void = () => {},
  ) {
    let painted = 0
    const log: string[] = []
    const reports: Array<{ category: string; message: string; code: unknown }> = []
    const waits: Array<Record<string, unknown>> = []
    let made = 0
    vi.resetModules()
    vi.doMock('./hlsService', () => ({
      HLSService: class {
        hasAudio = false
        mediaOpened = Promise.resolve()
        mediaArrived = Promise.resolve()
        id = ++made
        constructor() { log.push(`new ${this.id}`) }
        createVideo() {
          const video = document.createElement('video')
          video.play = () => Promise.reject(new Error('not in this test'))
          Object.defineProperty(video, 'buffered', { value: { length: 0 } })
          return video
        }
        loadStream(url: string) { log.push(`load ${this.id} ${url}`); return Promise.resolve() }
        getLastStreamError() { return 'bufferAppendError' }
        getPlayerPath() { return player }
        getStreamStage() { return player === 'mse' ? 'arrived' : null }
        destroy() { log.push(`destroy ${this.id}`) }
      },
    }))
    vi.doMock('./downloadService', () => ({
      getDownload: () => Promise.resolve(null),
      getDownloadPath: () => Promise.resolve(null),
      isZipDownloadable: () => false,
    }))
    vi.doMock('./catalogSource', async (original) => ({
      ...(await original<object>()),
      isManifestUrl: () => true,
      apiFetch: () => {
        log.push('manifest')
        return Promise.resolve(new Response(JSON.stringify({ kind: 'video', hls: 'm.m3u8', files: [], duration: 3 })))
      },
    }))
    vi.doMock('../analytics', async (original) => ({
      ...(await original<object>()),
      reportError: (category: string, e: Error & { code?: unknown }) =>
        reports.push({ category, message: e.message, code: e.code }),
    }))
    vi.doMock('../utils/mediaReadiness', async (original) => {
      const real = await original<typeof import('../utils/mediaReadiness')>()
      return {
        ...real,
        waitForDecodableFrame: (_v: unknown, o: Record<string, unknown>) => {
          waits.push(o)
          onWait(waits.length)
          const outcome = outcomes[waits.length - 1]
          return outcome === 'frame'
            ? Promise.resolve()
            : Promise.reject(new real.VideoWaitError(outcome, 'NotAllowedError', true))
        },
      }
    })
    const { loadVideoDataset } = await import('./datasetLoader')
    const result = await loadVideoDataset(
      makeDataset(),
      { setVideoTexture: () => { painted++; return { needsUpdate: false } } } as never,
      {} as never,
      false,
      {} as never,
      {} as never,
      { isPrimary: false, ...options } as never,
    ).then(r => ({ ok: true as const, service: r.hlsService as unknown as { id: number } }),
      (error: unknown) => ({ ok: false as const, error }))
    return { log, reports, waits, painted, result }
  }

  it('tries a stuck video once more, with a fresh player, and shows it', async () => {
    const { log, reports, waits, result } = await load(['stuck', 'frame'])
    // One manifest, and the first player gone before the second is made.
    expect(log).toEqual(['new 1', 'manifest', 'load 1 m.m3u8', 'destroy 1', 'new 2', 'load 2 m.m3u8'])
    expect(result).toMatchObject({ ok: true, service: { id: 2 } })
    expect(reports).toEqual([{
      category: 'hls',
      message: 'stuck mse arrived try1 ready0 buf0 hidden bufferAppendError NotAllowedError',
      code: 'no_frame',
    }])
    // The second player is given longer, for a device that is only slow.
    expect(waits[1].stuckAfterMs).toBeGreaterThan(waits[0].stuckAfterMs as number)
  })

  it('gives up after the second try, reports both, and leaves no player', async () => {
    const { log, reports, result } = await load(['stuck', 'stuck'])
    expect(result).toMatchObject({ ok: false, error: { name: 'VideoWaitError', kind: 'stuck' } })
    expect(reports.map(r => r.message.match(/^\w+|try\d/g)?.join(' '))).toEqual(['stuck try1', 'stuck try2'])
    expect(log.filter(l => l.startsWith('destroy'))).toEqual(['destroy 1', 'destroy 2'])
  })

  it('does not start a slow download over', async () => {
    const { log, reports, result } = await load(['slow'])
    expect(result).toMatchObject({ ok: false, error: { kind: 'slow' } })
    expect(reports).toHaveLength(1)
    expect(log).toEqual(['new 1', 'manifest', 'load 1 m.m3u8', 'destroy 1'])
  })

  it('does not start over a video the browser wants a tap for', async () => {
    const { log, reports, result } = await load(['refused'])
    expect(result).toMatchObject({ ok: false, error: { kind: 'refused' } })
    expect(reports.map(r => r.message)).toEqual([
      'refused mse arrived try1 ready0 buf0 hidden bufferAppendError NotAllowedError',
    ])
    expect(log).toEqual(['new 1', 'manifest', 'load 1 m.m3u8', 'destroy 1'])
  })

  // The first player was allowed (a tap made it) and stuck; the second,
  // made since, was not.
  it('says the player stuck when only the second try was refused', async () => {
    const { reports, result } = await load(['stuck', 'refused'])
    expect(result).toMatchObject({ ok: false, error: { kind: 'stuck' } })
    expect(reports.map(r => r.message.match(/^\w+|try\d/g)?.join(' '))).toEqual(['stuck try1', 'refused try2'])
  })

  it('tells the wait only of arrivals the player can report', async () => {
    expect((await load(['frame'])).waits[0].mediaArrived).toBeInstanceOf(Promise)
    expect((await load(['frame'], {}, 'native')).waits[0].mediaArrived).toBeUndefined()
  })

  it('plays the video in the player a tap has allowed, and ends that one if it fails', async () => {
    const calls: string[] = []
    const video = document.createElement('video')
    const tapped = {
      mediaOpened: Promise.resolve(),
      mediaArrived: Promise.resolve(),
      createVideo: () => video,
      loadStream: (url: string) => { calls.push(`load ${url}`); return Promise.resolve() },
      getLastStreamError: () => null,
      getPlayerPath: () => 'mse',
      getStreamStage: () => 'asked',
      destroy: () => { calls.push('destroy') },
    }
    const { log, result } = await load(['slow'], { takePlayer: () => tapped })
    expect(result).toMatchObject({ ok: false, error: { kind: 'slow' } })
    expect(calls).toEqual(['load m.m3u8', 'destroy'])
    expect(log).toEqual(['manifest'])
  })

  it('does not start the browser\'s own player over', async () => {
    // Its wait already ran the whole 20 s.
    const { log, reports } = await load(['stuck'], {}, 'native')
    expect(log).toEqual(['new 1', 'manifest', 'load 1 m.m3u8', 'destroy 1'])
    expect(reports[0].message).toMatch(/^stuck native try1 /)
  })

  it('neither tries again nor reports a load nobody wants any more', async () => {
    const { log, reports, result } = await load(['stuck'], { isWanted: () => false })
    expect(result).toMatchObject({ ok: false, error: { name: 'LoadSupersededError' } })
    expect(log).toEqual(['new 1', 'manifest', 'load 1 m.m3u8', 'destroy 1'])
    expect(reports).toEqual([])
  })

  it('does not report a second try that was left during its wait', async () => {
    let wanted = true
    const { reports } = await load(['stuck', 'stuck'], { isWanted: () => wanted }, 'mse', attempt => {
      if (attempt === 2) wanted = false
    })
    expect(reports.map(r => r.message.match(/try\d/)?.[0])).toEqual(['try1'])
  })

  // The visitor picked another dataset, and this one's video came late.
  it('does not cover the globe with a video nobody wants any more', async () => {
    let wanted = true
    const { log, painted, result } = await load(['frame'], { isWanted: () => wanted }, 'mse', () => { wanted = false })
    expect(result).toMatchObject({ ok: false, error: { name: 'LoadSupersededError' } })
    expect(painted).toBe(0)
    expect(log.at(-1)).toBe('destroy 1')
  })

  it('fits the real sanitizer with hls.js\'s long error names', async () => {
    const { sanitizeMessage } = await import('../analytics/errorCapture')
    const message = 'stuck mse arrived try1 ready0 buf0 hidden bufferAppendError NotAllowedError'
    expect(sanitizeMessage(message)).toBe(message)
    // The longest name a stream without DRM can give: the words that say
    // what happened survive the cut.
    expect(sanitizeMessage('stuck mse arrived try2 ready0 buf0 hidden bufferIncompatibleCodecsError NotAllowedError'))
      .toMatch(/^stuck mse arrived try2 ready0 buf0 hidden bufferIncompatibleCodecsError/)
  })
})

describe('loadImageDataset', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  /** Load an image that decodes once `whileLoading` has run. */
  async function load(options: Record<string, unknown>, whileLoading: () => void) {
    vi.stubGlobal('Image', class {
      onload = (): void => {}
      set src(_url: string) { queueMicrotask(() => { whileLoading(); this.onload() }) }
    })
    const updateTexture = vi.fn()
    const showPlaybackControls = vi.fn()
    const { loadImageDataset } = await import('./datasetLoader')
    const error = await loadImageDataset(
      makeDataset({ format: 'image/png', dataLink: 'https://example.com/a.png' }),
      { updateTexture } as never,
      {} as never,
      false,
      { showPlaybackControls, showTimeLabel: () => {} },
      options,
    ).then(() => null, (e: Error) => e)
    return { error, updateTexture, showPlaybackControls }
  }

  // The visitor went home, or picked something else, while it loaded.
  it('does not cover the globe with a picture nobody wants any more', async () => {
    let wanted = true
    const { error, updateTexture, showPlaybackControls } =
      await load({ isWanted: () => wanted }, () => { wanted = false })
    expect(error).toMatchObject({ name: 'LoadSupersededError' })
    expect(updateTexture).not.toHaveBeenCalled()
    expect(showPlaybackControls).not.toHaveBeenCalled()
  })

  it('leaves the transport to a globe that became the active one meanwhile', async () => {
    let primary = true
    const { error, updateTexture, showPlaybackControls } =
      await load({ isPrimary: () => primary }, () => { primary = false })
    expect(error).toBeNull()
    expect(updateTexture).toHaveBeenCalledTimes(1)
    expect(showPlaybackControls).not.toHaveBeenCalled()
  })
})

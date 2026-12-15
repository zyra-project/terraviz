// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  hideCatalogTabs,
  initCatalogTabs,
  setActiveCatalogTab,
  showCatalogTabs,
  TABS_BOTTOM_VAR,
} from './catalogTabsUI'

/** The observer's writes wait for the next animation frame. */
const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()))

function setupDom(): void {
  document.body.innerHTML = `
    <div id="container">
      <div id="ui"></div>
    </div>
  `
}

describe('catalogTabsUI', () => {
  beforeEach(() => {
    setupDom()
  })

  it('mounts a tab control under #ui with both tabs', () => {
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
    const host = document.getElementById('catalog-tabs')
    expect(host).not.toBeNull()
    expect(host!.parentElement?.id).toBe('ui')
    expect(host!.querySelector('#catalog-tab-catalog')).not.toBeNull()
    expect(host!.querySelector('#catalog-tab-sphere')).not.toBeNull()
  })

  it('starts hidden — caller decides when to reveal', () => {
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
    expect(document.getElementById('catalog-tabs')?.classList.contains('hidden')).toBe(true)
  })

  it('showCatalogTabs reveals the control; hideCatalogTabs hides it', () => {
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
    showCatalogTabs()
    expect(document.getElementById('catalog-tabs')?.classList.contains('hidden')).toBe(false)
    hideCatalogTabs()
    expect(document.getElementById('catalog-tabs')?.classList.contains('hidden')).toBe(true)
  })

  it('uses role="group" + aria-pressed (segmented toggle, not tablist)', () => {
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
    const host = document.getElementById('catalog-tabs')!
    expect(host.getAttribute('role')).toBe('group')
    // Buttons should not advertise tab semantics — no role="tab",
    // no aria-controls (no matching tabpanels exist).
    const catalogBtn = document.getElementById('catalog-tab-catalog')!
    expect(catalogBtn.getAttribute('role')).toBeNull()
    expect(catalogBtn.getAttribute('aria-controls')).toBeNull()
  })

  it('setActiveCatalogTab marks the chosen tab active and sets aria-pressed', () => {
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
    setActiveCatalogTab('catalog')
    const catalogBtn = document.getElementById('catalog-tab-catalog')!
    const sphereBtn = document.getElementById('catalog-tab-sphere')!
    expect(catalogBtn.classList.contains('active')).toBe(true)
    expect(catalogBtn.getAttribute('aria-pressed')).toBe('true')
    expect(sphereBtn.classList.contains('active')).toBe(false)
    expect(sphereBtn.getAttribute('aria-pressed')).toBe('false')

    setActiveCatalogTab('sphere')
    expect(catalogBtn.classList.contains('active')).toBe(false)
    expect(catalogBtn.getAttribute('aria-pressed')).toBe('false')
    expect(sphereBtn.classList.contains('active')).toBe(true)
    expect(sphereBtn.getAttribute('aria-pressed')).toBe('true')
  })

  it('renders tab labels via escapeHtml (markup-injection safe)', () => {
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
    const catalogBtn = document.getElementById('catalog-tab-catalog')!
    // Sanity check: visible text is the plain locale string, no
    // child elements (would indicate the label rendered as raw HTML).
    expect(catalogBtn.children.length).toBe(0)
    expect(catalogBtn.textContent?.trim()).toBe('Catalog')
  })

  it('clicking Catalog calls onSelectCatalog', () => {
    const onCatalog = vi.fn()
    const onSphere = vi.fn()
    initCatalogTabs({ onSelectCatalog: onCatalog, onSelectSphere: onSphere })
    document.getElementById('catalog-tab-catalog')!.click()
    expect(onCatalog).toHaveBeenCalledTimes(1)
    expect(onSphere).not.toHaveBeenCalled()
  })

  it('clicking Sphere calls onSelectSphere', () => {
    const onCatalog = vi.fn()
    const onSphere = vi.fn()
    initCatalogTabs({ onSelectCatalog: onCatalog, onSelectSphere: onSphere })
    document.getElementById('catalog-tab-sphere')!.click()
    expect(onSphere).toHaveBeenCalledTimes(1)
    expect(onCatalog).not.toHaveBeenCalled()
  })

  it('is idempotent — re-calling initCatalogTabs does not double-mount', () => {
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
    expect(document.querySelectorAll('#catalog-tabs').length).toBe(1)
  })
})

describe('catalogTabsUI — publishes its bottom edge for the privacy banner (#133)', () => {
  /** The control's box, as layout would report it. jsdom does no
   *  layout, so the test sets it; a zero height is "no box". */
  let box = { bottom: 62.3, height: 46 }
  /** The callback of the one ResizeObserver the control creates. */
  let resize: (() => void) | null = null
  let observed: Element[] = []
  let disconnects = 0

  beforeEach(() => {
    setupDom()
    box = { bottom: 62.3, height: 46 }
    resize = null
    observed = []
    disconnects = 0
    const real = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.id !== 'catalog-tabs') return real.call(this)
      return { top: box.bottom - box.height, bottom: box.bottom, height: box.height, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resize = cb }
      observe(target: Element): void { observed.push(target) }
      disconnect(): void { disconnects += 1 }
    })
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
  })

  afterEach(() => {
    hideCatalogTabs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const edge = (): string => document.documentElement.style.getPropertyValue(TABS_BOTTOM_VAR)

  it('publishes nothing while hidden', () => {
    expect(edge()).toBe('')
  })

  it('publishes the measured bottom edge, rounded up, once shown', () => {
    showCatalogTabs()
    expect(edge()).toBe('63px')
  })

  it('follows a resize of the control', async () => {
    showCatalogTabs()
    // A larger browser font size makes the tabs taller.
    box = { bottom: 80.1, height: 64 }
    resize!()
    await nextFrame()
    expect(edge()).toBe('81px')
  })

  it('follows a window resize that moves the control without resizing it', () => {
    showCatalogTabs()
    // Phone portrait pins the control at 0.5rem rather than 1rem.
    box = { bottom: 54, height: 46 }
    window.dispatchEvent(new Event('resize'))
    expect(edge()).toBe('54px')
  })

  it('clears the edge, and stops watching, when hidden', () => {
    showCatalogTabs()
    hideCatalogTabs()
    expect(edge()).toBe('')
    expect(disconnects).toBe(1)
    box = { bottom: 90, height: 46 }
    window.dispatchEvent(new Event('resize'))
    expect(edge()).toBe('')
  })

  it('publishes nothing when a stylesheet gives the shown control no box', () => {
    // embed.css hides the control outside catalog mode with display: none.
    box = { bottom: 0, height: 0 }
    showCatalogTabs()
    expect(edge()).toBe('')
  })

  it('clears the edge when the control is rebuilt', () => {
    showCatalogTabs()
    initCatalogTabs({ onSelectCatalog: vi.fn(), onSelectSphere: vi.fn() })
    expect(edge()).toBe('')
    expect(disconnects).toBe(1)
  })

  it('measures once where ResizeObserver is unavailable', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    showCatalogTabs()
    expect(edge()).toBe('63px')
  })

  it('observes the control itself', () => {
    showCatalogTabs()
    expect(observed).toEqual([document.getElementById('catalog-tabs')])
  })

  it('publishes the edge once a control shown without a box gets one', async () => {
    box = { bottom: 0, height: 0 }
    showCatalogTabs()
    expect(edge()).toBe('')
    box = { bottom: 62.3, height: 46 }
    resize!()
    await nextFrame()
    expect(edge()).toBe('63px')
  })

  it('keeps one watcher when shown twice', () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    showCatalogTabs()
    showCatalogTabs()
    expect(disconnects).toBe(1)
    hideCatalogTabs()
    expect(disconnects).toBe(2)
    const resizes = (spy: typeof add) => spy.mock.calls.filter(([type]) => type === 'resize').length
    expect(resizes(add)).toBe(2)
    expect(resizes(remove)).toBe(2)
    expect(edge()).toBe('')
  })
})

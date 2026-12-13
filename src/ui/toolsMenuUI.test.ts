// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

/**
 * Tests for the Tools menu UI — the gear-icon button + collapsible
 * popover that hosts view toggles, the layout picker, the Clear
 * action, and the Orbit settings entry point.
 *
 * No MapLibre dependency here, so we stub just the small slice of
 * ViewportManager that the menu talks to (getAll, getPrimary).
 */

import {
  initToolsMenu,
  syncToolsMenuState,
  isToolsMenuOpen,
  pulseBrowseButton,
  seedPanelTerrain,
  syncTerrainToPrimary,
  syncTerrainButton,
  resetTerrain,
} from './toolsMenuUI'
import { createFullscreenController } from '../services/windowChrome'
import { until } from '../test-utils'

// ---------------------------------------------------------------------------
// Minimal ViewportManager stand-in
// ---------------------------------------------------------------------------

interface FakeRenderer {
  toggleLabels: ReturnType<typeof vi.fn>
  toggleBoundaries: ReturnType<typeof vi.fn>
  toggleTerrain: ReturnType<typeof vi.fn>
  hasLostGraphics: ReturnType<typeof vi.fn>
  toggleAutoRotate: ReturnType<typeof vi.fn>
  clearMarkers: ReturnType<typeof vi.fn>
  clearHighlights: ReturnType<typeof vi.fn>
}

function makeRenderer(): FakeRenderer {
  return {
    toggleLabels: vi.fn(),
    toggleBoundaries: vi.fn(),
    // Applies what it is asked, as a renderer whose style has parsed
    // does; the refusal tests override it.
    toggleTerrain: vi.fn((v: boolean) => v),
    hasLostGraphics: vi.fn(() => false),
    toggleAutoRotate: vi.fn().mockReturnValue(true),
    clearMarkers: vi.fn(),
    clearHighlights: vi.fn(),
  }
}

function makeViewports(count: number): {
  getAll: ReturnType<typeof vi.fn>
  getPrimary: ReturnType<typeof vi.fn>
  getLayout: ReturnType<typeof vi.fn>
  renderers: FakeRenderer[]
} {
  const renderers = Array.from({ length: count }, () => makeRenderer())
  return {
    getAll: vi.fn(() => renderers),
    getPrimary: vi.fn(() => renderers[0]),
    getLayout: vi.fn(() => '1'),
    renderers,
  }
}

// ---------------------------------------------------------------------------
// DOM scaffolding
// ---------------------------------------------------------------------------

function setupDom(): void {
  document.body.innerHTML = `<div id="map-controls" class="hidden"></div>`
}

// Reset URL so the layout picker (gated behind ?setview=) stays off
// unless a test explicitly opts in.
function setUrl(search = ''): void {
  const url = new URL(`http://localhost/${search}`)
  Object.defineProperty(window, 'location', {
    value: url,
    writable: true,
  })
}

beforeEach(() => {
  setupDom()
  setUrl('')
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Init + DOM structure
// ---------------------------------------------------------------------------

describe('initToolsMenu', () => {
  it('renders the Browse + Tools buttons inside #map-controls', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const host = document.getElementById('map-controls')!
    expect(host.classList.contains('hidden')).toBe(false)
    expect(document.getElementById('tools-menu-browse')).toBeTruthy()
    expect(document.getElementById('tools-menu-toggle')).toBeTruthy()
  })

  it('renders the popover hidden initially', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const popover = document.getElementById('tools-menu-popover')!
    expect(popover.classList.contains('hidden')).toBe(true)
    expect(isToolsMenuOpen()).toBe(false)
  })

  it('renders the fullscreen button alongside Browse and Tools', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const fullscreenBtn = document.getElementById('tools-menu-fullscreen')!
    expect(fullscreenBtn).toBeTruthy()
    // Initial state: not pressed (we're not in fullscreen at boot).
    expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('false')
    // The title and aria-label both surface "Enter fullscreen" so
    // tooltip and screen-reader name agree.
    expect(fullscreenBtn.getAttribute('title')).toBe('Enter fullscreen')
    expect(fullscreenBtn.getAttribute('aria-label')).toBe('Enter fullscreen')
  })

  it('toggles through the window-chrome controller when one is wired', async () => {
    const calls: string[] = []
    const fullscreen = createFullscreenController({
      host: {
        setFullscreen: async next => {
          calls.push(`fullscreen:${next}`)
        },
        setDecorations: async shown => {
          calls.push(`decorations:${shown}`)
        },
        isFullscreen: () => null,
      },
      target: null,
    })
    const requestFullscreen = vi.fn(async () => {})
    document.documentElement.requestFullscreen = requestFullscreen

    initToolsMenu(makeViewports(1) as any, { fullscreen, getCurrentDataset: () => null })
    document.getElementById('tools-menu-fullscreen')!.click()

    await until(() => calls.length === 2, 'the chrome change')
    // The controller pairs fullscreen with the decorations; the raw DOM
    // path leaves a native title bar in the captured signal.
    expect(calls).toEqual(['fullscreen:true', 'decorations:false'])
    expect(requestFullscreen).not.toHaveBeenCalled()
  })

  it('reads the button label off the controller, not the document', async () => {
    const fullscreen = createFullscreenController({
      host: {
        setFullscreen: async () => {},
        setDecorations: async () => {},
        isFullscreen: () => null,
      },
      target: null,
    })
    initToolsMenu(makeViewports(1) as any, { fullscreen, getCurrentDataset: () => null })

    await fullscreen.set(true)

    // The case that matters on desktop: a *native* fullscreen window
    // leaves `document.fullscreenElement` null, so a button reading the
    // DOM would still offer "Enter fullscreen" over a window already in
    // it — and F11 changes the state without `fullscreenchange` firing
    // at all.
    const btn = document.getElementById('tools-menu-fullscreen')!
    expect(btn.getAttribute('aria-pressed')).toBe('true')
    expect(btn.getAttribute('title')).toBe('Exit fullscreen')
  })

  it('keeps the plain Fullscreen API path when no controller is wired', async () => {
    const requestFullscreen = vi.fn(async () => {})
    document.documentElement.requestFullscreen = requestFullscreen

    initToolsMenu(makeViewports(1) as any)
    document.getElementById('tools-menu-fullscreen')!.click()

    // The web build has no Tauri window to decorate, and this is the
    // path it keeps.
    await until(() => requestFullscreen.mock.calls.length === 1, 'the fullscreen request')
  })

  it('updates the fullscreen button label on fullscreenchange', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    // Simulate the document going fullscreen by spoofing
    // `fullscreenElement` and dispatching the event the button
    // listens for. happy-dom doesn't implement the Fullscreen API
    // natively, so this lets us exercise the sync function
    // without driving an actual fullscreen transition.
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => document.documentElement,
    })
    document.dispatchEvent(new Event('fullscreenchange'))

    const btn = document.getElementById('tools-menu-fullscreen')!
    expect(btn.getAttribute('aria-pressed')).toBe('true')
    expect(btn.getAttribute('title')).toBe('Exit fullscreen')
    expect(btn.getAttribute('aria-label')).toBe('Exit fullscreen')

    // And back again.
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => null,
    })
    document.dispatchEvent(new Event('fullscreenchange'))
    expect(btn.getAttribute('aria-pressed')).toBe('false')
    expect(btn.getAttribute('title')).toBe('Enter fullscreen')
  })

  it('renders View section with labels/borders/terrain/auto-rotate', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    expect(document.getElementById('tools-menu-labels')).toBeTruthy()
    expect(document.getElementById('tools-menu-borders')).toBeTruthy()
    expect(document.getElementById('tools-menu-terrain')).toBeTruthy()
    expect(document.getElementById('tools-menu-autorotate')).toBeTruthy()
  })

  it('renders Clear + Orbit settings buttons', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    expect(document.getElementById('tools-menu-clear')).toBeTruthy()
    expect(document.getElementById('tools-menu-orbit-settings')).toBeTruthy()
  })

  it('always renders the layout picker', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    expect(document.getElementById('tools-menu-layout-1')).toBeTruthy()
    expect(document.getElementById('tools-menu-layout-2h')).toBeTruthy()
    expect(document.getElementById('tools-menu-layout-2v')).toBeTruthy()
    expect(document.getElementById('tools-menu-layout-4')).toBeTruthy()
  })
})

// ---------------------------------------------------------------------------
// Meet Orbit link — web-only per integration-plan open question #1.
// Gated off in Tauri builds (desktop story is VR-embedded Orbit, not a
// separate viewer page).
// ---------------------------------------------------------------------------

describe('Meet Orbit link', () => {
  afterEach(() => {
    // Always clear the sentinel so one test leaking into the next
    // can't flip the gate unpredictably.
    delete (window as unknown as { __TAURI__?: unknown }).__TAURI__
  })

  it('renders the Meet Orbit link when not running in Tauri', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const link = document.getElementById('tools-menu-meet-orbit') as HTMLAnchorElement | null
    expect(link).toBeTruthy()
    expect(link!.getAttribute('href')).toBe('/orbit')
    expect(link!.getAttribute('target')).toBe('_blank')
    expect(link!.getAttribute('rel')).toBe('noopener')
  })

  it('omits the Meet Orbit link in Tauri builds', () => {
    ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = {}
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    expect(document.getElementById('tools-menu-meet-orbit')).toBeNull()
    // Sibling Orbit-section entry still renders so the section
    // doesn't collapse to an empty box.
    expect(document.getElementById('tools-menu-orbit-settings')).toBeTruthy()
  })

  it('closes the popover and announces when clicked', () => {
    const announce = vi.fn()
    const vm = makeViewports(1)
    initToolsMenu(vm as any, { getCurrentDataset: () => null, announce })

    // Open the popover so we can observe the close.
    ;(document.getElementById('tools-menu-toggle') as HTMLButtonElement).click()
    expect(isToolsMenuOpen()).toBe(true)

    const link = document.getElementById('tools-menu-meet-orbit') as HTMLAnchorElement
    // happy-dom opens the `target="_blank"` page but loads nothing —
    // vitest.config.ts turns off child-page navigation, which would
    // otherwise GET /orbit for real. The handler still runs.
    link.click()

    expect(isToolsMenuOpen()).toBe(false)
    expect(announce).toHaveBeenCalledWith('Opening Orbit character page in new tab')
  })
})

// ---------------------------------------------------------------------------
// Share
// ---------------------------------------------------------------------------

describe('Tools menu Share', () => {
  afterEach(() => {
    Object.defineProperty(navigator, 'share', { value: undefined, writable: true, configurable: true })
  })

  it('shares a noticed dataset with its notice label in the message', async () => {
    const share = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'share', { value: share, writable: true, configurable: true })
    const announce = vi.fn()
    initToolsMenu(makeViewports(1) as any, {
      announce,
      getCurrentDataset: () => ({
        id: 'DS01', slug: 'hrrr-smoke', title: 'HRRR-Smoke', format: 'video/mp4', dataLink: '',
        dataNotice: { label: 'RESEARCH PURPOSES ONLY', text: 'Not for decisions.', lang: 'en', icon: 'research' },
      }) as any,
    })
    ;(document.getElementById('tools-menu-share') as HTMLButtonElement).click()
    await until(() => announce.mock.calls.length > 0, 'the share to finish')
    expect(share).toHaveBeenCalledWith(expect.objectContaining({
      title: 'HRRR-Smoke',
      text: 'Check out "HRRR-Smoke" on Terraviz. Notice: RESEARCH PURPOSES ONLY',
    }))
  })
})

// ---------------------------------------------------------------------------
// Open / close
// ---------------------------------------------------------------------------

describe('Tools menu open/close', () => {
  it('opens the popover when the Tools button is clicked', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const toggle = document.getElementById('tools-menu-toggle') as HTMLButtonElement
    toggle.click()

    expect(isToolsMenuOpen()).toBe(true)
    expect(document.getElementById('tools-menu-popover')!.classList.contains('hidden')).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
  })

  it('closes the popover when the Tools button is clicked a second time', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    const toggle = document.getElementById('tools-menu-toggle') as HTMLButtonElement
    toggle.click() // open
    toggle.click() // close

    expect(isToolsMenuOpen()).toBe(false)
    expect(document.getElementById('tools-menu-popover')!.classList.contains('hidden')).toBe(true)
  })

  it('closes the popover when the ✕ close button is clicked', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    ;(document.getElementById('tools-menu-toggle') as HTMLButtonElement).click()
    expect(isToolsMenuOpen()).toBe(true)

    ;(document.getElementById('tools-menu-close') as HTMLButtonElement).click()
    expect(isToolsMenuOpen()).toBe(false)
  })

  it('closes the popover on outside click', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    ;(document.getElementById('tools-menu-toggle') as HTMLButtonElement).click()
    expect(isToolsMenuOpen()).toBe(true)

    // Outside click — dispatch on body, outside #map-controls
    document.body.click()
    expect(isToolsMenuOpen()).toBe(false)
  })

  it('stays open on clicks inside the popover', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    ;(document.getElementById('tools-menu-toggle') as HTMLButtonElement).click()

    // Click inside the View section — not a toggle, just the header
    const section = document.querySelector('.tools-menu-section-title') as HTMLElement
    section.click()

    expect(isToolsMenuOpen()).toBe(true)
  })

  it('closes on Escape key', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    ;(document.getElementById('tools-menu-toggle') as HTMLButtonElement).click()
    expect(isToolsMenuOpen()).toBe(true)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(isToolsMenuOpen()).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Toggle fan-out across viewports
// ---------------------------------------------------------------------------

describe('Tools menu fan-out', () => {
  it('toggles labels on every viewport', () => {
    const vm = makeViewports(4)
    initToolsMenu(vm as any)

    ;(document.getElementById('tools-menu-labels') as HTMLButtonElement).click()

    for (const r of vm.renderers) {
      expect(r.toggleLabels).toHaveBeenCalledWith(true)
    }
  })

  it('toggles borders on every viewport', () => {
    const vm = makeViewports(4)
    initToolsMenu(vm as any)

    ;(document.getElementById('tools-menu-borders') as HTMLButtonElement).click()

    for (const r of vm.renderers) {
      expect(r.toggleBoundaries).toHaveBeenCalledWith(true)
    }
  })

  it('toggles terrain on every viewport', () => {
    const vm = makeViewports(2)
    initToolsMenu(vm as any)

    ;(document.getElementById('tools-menu-terrain') as HTMLButtonElement).click()

    for (const r of vm.renderers) {
      expect(r.toggleTerrain).toHaveBeenCalledWith(true)
    }
  })

  it('clears markers and highlights on every viewport', () => {
    const vm = makeViewports(4)
    initToolsMenu(vm as any)

    ;(document.getElementById('tools-menu-clear') as HTMLButtonElement).click()

    for (const r of vm.renderers) {
      expect(r.clearMarkers).toHaveBeenCalled()
      expect(r.clearHighlights).toHaveBeenCalled()
    }
  })

  it('auto-rotate calls the primary renderer only', () => {
    const vm = makeViewports(4)
    initToolsMenu(vm as any)

    ;(document.getElementById('tools-menu-autorotate') as HTMLButtonElement).click()

    expect(vm.renderers[0].toggleAutoRotate).toHaveBeenCalled()
    for (let i = 1; i < vm.renderers.length; i++) {
      expect(vm.renderers[i].toggleAutoRotate).not.toHaveBeenCalled()
    }
  })

  it('flips the labels button to active after a click', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const btn = document.getElementById('tools-menu-labels') as HTMLButtonElement
    expect(btn.classList.contains('active')).toBe(false)

    btn.click()
    expect(btn.classList.contains('active')).toBe(true)
    expect(btn.getAttribute('aria-pressed')).toBe('true')
  })

  it('toggles labels off on second click', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const btn = document.getElementById('tools-menu-labels') as HTMLButtonElement
    btn.click() // on
    btn.click() // off

    expect(btn.classList.contains('active')).toBe(false)
    // Second call passes false
    const calls = vm.renderers[0].toggleLabels.mock.calls
    expect(calls[0]).toEqual([true])
    expect(calls[1]).toEqual([false])
  })
})

// ---------------------------------------------------------------------------
// Dataset info + Legend toggles
// ---------------------------------------------------------------------------

describe('Tools menu dataset info / legend toggles', () => {
  it('renders Dataset info and Legend items in the View section', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    expect(document.getElementById('tools-menu-info')).toBeTruthy()
    expect(document.getElementById('tools-menu-legend')).toBeTruthy()
  })

  it('calls onToggleDatasetInfo with the new state when clicked', () => {
    const vm = makeViewports(1)
    const onToggleDatasetInfo = vi.fn()
    initToolsMenu(vm as any, { onToggleDatasetInfo, getCurrentDataset: () => null })

    // Starts active (on), first click turns it off
    const btn = document.getElementById('tools-menu-info') as HTMLButtonElement
    btn.click()
    expect(onToggleDatasetInfo).toHaveBeenCalledWith(false)

    btn.click()
    expect(onToggleDatasetInfo).toHaveBeenLastCalledWith(true)
  })

  it('calls onToggleLegend with the new state when clicked', () => {
    const vm = makeViewports(1)
    const onToggleLegend = vi.fn()
    initToolsMenu(vm as any, { onToggleLegend, getCurrentDataset: () => null })

    // Starts active (on), first click turns it off
    const btn = document.getElementById('tools-menu-legend') as HTMLButtonElement
    btn.click()
    expect(onToggleLegend).toHaveBeenCalledWith(false)
  })

  it('syncToolsMenuState applies datasetInfo and legend flags', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    syncToolsMenuState({ datasetInfo: true, legend: false })

    const infoBtn = document.getElementById('tools-menu-info')!
    const legendBtn = document.getElementById('tools-menu-legend')!
    expect(infoBtn.classList.contains('active')).toBe(true)
    expect(legendBtn.classList.contains('active')).toBe(false)
  })

  it('announces the new state for screen readers', () => {
    const vm = makeViewports(1)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    // Both start active (on), so first click turns them off
    ;(document.getElementById('tools-menu-info') as HTMLButtonElement).click()
    expect(announce).toHaveBeenCalledWith('Dataset info hidden')

    ;(document.getElementById('tools-menu-legend') as HTMLButtonElement).click()
    expect(announce).toHaveBeenCalledWith('Legend hidden')
  })
})

// ---------------------------------------------------------------------------
// Callbacks
// ---------------------------------------------------------------------------

describe('Tools menu callbacks', () => {
  it('calls onOpenBrowse when Browse button is clicked', () => {
    const vm = makeViewports(1)
    const onOpenBrowse = vi.fn()
    initToolsMenu(vm as any, { onOpenBrowse, getCurrentDataset: () => null })

    ;(document.getElementById('tools-menu-browse') as HTMLButtonElement).click()
    expect(onOpenBrowse).toHaveBeenCalledTimes(1)
  })

  it('calls onOpenOrbitSettings when Orbit settings button is clicked', () => {
    const vm = makeViewports(1)
    const onOpenOrbitSettings = vi.fn()
    initToolsMenu(vm as any, { onOpenOrbitSettings, getCurrentDataset: () => null })

    ;(document.getElementById('tools-menu-toggle') as HTMLButtonElement).click()
    ;(document.getElementById('tools-menu-orbit-settings') as HTMLButtonElement).click()

    expect(onOpenOrbitSettings).toHaveBeenCalledTimes(1)
    // Popover closes after opening settings
    expect(isToolsMenuOpen()).toBe(false)
  })

  it('calls onSetLayout and updates active layout button when picker is used', () => {
    const vm = makeViewports(1)
    const onSetLayout = vi.fn()
    initToolsMenu(vm as any, { onSetLayout, getCurrentDataset: () => null })

    ;(document.getElementById('tools-menu-layout-4') as HTMLButtonElement).click()

    expect(onSetLayout).toHaveBeenCalledWith('4')
    const layout4 = document.getElementById('tools-menu-layout-4')!
    const layout1 = document.getElementById('tools-menu-layout-1')!
    expect(layout4.classList.contains('active')).toBe(true)
    expect(layout1.classList.contains('active')).toBe(false)
  })

  it('calls announce on toggles and actions', () => {
    const vm = makeViewports(1)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    ;(document.getElementById('tools-menu-labels') as HTMLButtonElement).click()
    expect(announce).toHaveBeenCalledWith('Labels on')

    ;(document.getElementById('tools-menu-clear') as HTMLButtonElement).click()
    expect(announce).toHaveBeenCalledWith('Markers and highlights cleared')
  })

  it('does not render the Credits button when onOpenCredits is not provided', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any, { getCurrentDataset: () => null })

    expect(document.getElementById('tools-menu-credits')).toBeNull()
    // Privacy still appears in the About section.
    expect(document.getElementById('tools-menu-privacy')).not.toBeNull()
  })

  it('renders the Credits button and invokes onOpenCredits with the Tools toggle as trigger', () => {
    const vm = makeViewports(1)
    const onOpenCredits = vi.fn()
    initToolsMenu(vm as any, { onOpenCredits, getCurrentDataset: () => null })

    const creditsBtn = document.getElementById('tools-menu-credits') as HTMLButtonElement | null
    expect(creditsBtn).not.toBeNull()

    ;(document.getElementById('tools-menu-toggle') as HTMLButtonElement).click()
    creditsBtn!.click()

    expect(onOpenCredits).toHaveBeenCalledTimes(1)
    expect(onOpenCredits.mock.calls[0][0]).toBe(document.getElementById('tools-menu-toggle'))
    expect(isToolsMenuOpen()).toBe(false)
  })

  it('renders no Outputs section without onOpenOutputs — the web build sees nothing', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any, { getCurrentDataset: () => null })

    // The callback's presence *is* the desktop gate, so its absence has
    // to take the whole section with it, not just leave a dead item.
    expect(document.getElementById('tools-menu-outputs')).toBeNull()
    expect(document.body.textContent).not.toContain('Outputs')
  })

  it('renders the Outputs button and invokes onOpenOutputs with the Tools toggle as trigger', () => {
    const vm = makeViewports(1)
    const onOpenOutputs = vi.fn()
    initToolsMenu(vm as any, { onOpenOutputs, getCurrentDataset: () => null })

    const outputsBtn = document.getElementById('tools-menu-outputs') as HTMLButtonElement | null
    expect(outputsBtn).not.toBeNull()

    ;(document.getElementById('tools-menu-toggle') as HTMLButtonElement).click()
    outputsBtn!.click()

    expect(onOpenOutputs).toHaveBeenCalledTimes(1)
    // The toggle, not the menu item: closePopover has already hidden the
    // item, so it cannot receive focus back when the panel closes.
    expect(onOpenOutputs.mock.calls[0][0]).toBe(document.getElementById('tools-menu-toggle'))
    expect(isToolsMenuOpen()).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// pulseBrowseButton
// ---------------------------------------------------------------------------

describe('pulseBrowseButton', () => {
  beforeEach(() => {
    // Ensure matchMedia is stubbed so prefers-reduced-motion returns false
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia
  })

  it('adds the pulse-attention class to the Browse button', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    pulseBrowseButton()
    const btn = document.getElementById('tools-menu-browse')!
    expect(btn.classList.contains('pulse-attention')).toBe(true)
  })

  it('removes the pulse class after the animation duration elapses', () => {
    vi.useFakeTimers()
    try {
      const vm = makeViewports(1)
      initToolsMenu(vm as any)
      pulseBrowseButton()

      const btn = document.getElementById('tools-menu-browse')!
      expect(btn.classList.contains('pulse-attention')).toBe(true)

      vi.advanceTimersByTime(3000)
      expect(btn.classList.contains('pulse-attention')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels the pulse immediately when the user clicks the button', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    pulseBrowseButton()

    const btn = document.getElementById('tools-menu-browse') as HTMLButtonElement
    expect(btn.classList.contains('pulse-attention')).toBe(true)

    btn.click()
    expect(btn.classList.contains('pulse-attention')).toBe(false)
  })

  it('skips the animation when prefers-reduced-motion is set', () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia

    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    pulseBrowseButton()

    const btn = document.getElementById('tools-menu-browse')!
    expect(btn.classList.contains('pulse-attention')).toBe(false)
  })

  it('is a no-op when the Browse button is not rendered', () => {
    // Don't call initToolsMenu — button doesn't exist yet
    expect(() => pulseBrowseButton()).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// syncToolsMenuState
// ---------------------------------------------------------------------------

describe('syncToolsMenuState', () => {
  it('updates the labels button state', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    syncToolsMenuState({ labels: true })
    const btn = document.getElementById('tools-menu-labels')!
    expect(btn.classList.contains('active')).toBe(true)
    expect(btn.getAttribute('aria-pressed')).toBe('true')

    syncToolsMenuState({ labels: false })
    expect(btn.classList.contains('active')).toBe(false)
  })

  it('updates multiple buttons at once', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    syncToolsMenuState({ labels: true, borders: true, autoRotate: true })

    expect(document.getElementById('tools-menu-labels')!.classList.contains('active')).toBe(true)
    expect(document.getElementById('tools-menu-borders')!.classList.contains('active')).toBe(true)
    expect(document.getElementById('tools-menu-autorotate')!.classList.contains('active')).toBe(true)
    // Terrain is not settable this way: its button reports the globe.
    expect(document.getElementById('tools-menu-terrain')!.classList.contains('active')).toBe(false)
  })

  it('only updates explicitly-provided fields', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    syncToolsMenuState({ labels: true })

    // Now update only borders — labels should remain on
    syncToolsMenuState({ borders: true })
    expect(document.getElementById('tools-menu-labels')!.classList.contains('active')).toBe(true)
    expect(document.getElementById('tools-menu-borders')!.classList.contains('active')).toBe(true)
  })
})

describe('toolsMenuUI — terrain reports what is drawn', () => {
  // `MapRenderer.toggleTerrain` returns whether terrain is drawn after
  // the call, which is the unchanged state when MapLibre refused (the
  // style had not parsed). The button, its announcement and the setting
  // must follow that, not the press.
  const terrainBtn = () => document.getElementById('tools-menu-terrain') as HTMLButtonElement

  it('turns on, and off again, when the primary applies it', () => {
    const vm = makeViewports(1)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    terrainBtn().click()
    expect(terrainBtn().getAttribute('aria-pressed')).toBe('true')
    expect(terrainBtn().classList.contains('active')).toBe(true)
    expect(announce).toHaveBeenLastCalledWith('3D terrain on')

    terrainBtn().click()
    expect(vm.renderers[0].toggleTerrain).toHaveBeenLastCalledWith(false)
    expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')
    expect(announce).toHaveBeenLastCalledWith('3D terrain off')
  })

  it('stays off, and says so, when the primary refuses', () => {
    const vm = makeViewports(2)
    // Refused: terrain is still not drawn.
    vm.renderers[0].toggleTerrain.mockImplementation(() => false)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    terrainBtn().click()

    expect(vm.renderers[0].toggleTerrain).toHaveBeenCalledWith(true)
    expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')
    expect(terrainBtn().classList.contains('active')).toBe(false)
    expect(announce).toHaveBeenCalledWith('3D terrain is not ready yet. Try again in a moment.')
    expect(announce).not.toHaveBeenCalledWith('3D terrain on')
    // The sibling is left in step with the primary, flat.
    expect(vm.renderers[1].toggleTerrain).not.toHaveBeenCalled()
  })

  it('names the reset graphics, not "try again", when the primary lost its context', () => {
    const vm = makeViewports(1)
    vm.renderers[0].toggleTerrain.mockImplementation(() => false)
    vm.renderers[0].hasLostGraphics.mockReturnValue(true)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    terrainBtn().click()

    expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')
    expect(announce).toHaveBeenCalledWith('Graphics reset. Reload to restore.')
    expect(announce).not.toHaveBeenCalledWith('3D terrain is not ready yet. Try again in a moment.')
  })

  it('names the panel whose graphics were reset when there are several', () => {
    const vm = makeViewports(2)
    vm.getPrimary.mockReturnValue(vm.renderers[1])
    vm.renderers[1].toggleTerrain.mockImplementation(() => false)
    vm.renderers[1].hasLostGraphics.mockReturnValue(true)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    terrainBtn().click()

    expect(announce).toHaveBeenCalledWith('Panel 2: Graphics reset. Reload to restore.')
  })

  it('stays on when the primary refuses to turn it off', () => {
    const vm = makeViewports(1)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })
    terrainBtn().click()
    expect(terrainBtn().getAttribute('aria-pressed')).toBe('true')

    vm.renderers[0].toggleTerrain.mockImplementation(() => true)
    terrainBtn().click()

    expect(vm.renderers[0].toggleTerrain).toHaveBeenLastCalledWith(false)
    expect(terrainBtn().getAttribute('aria-pressed')).toBe('true')
    expect(announce).toHaveBeenLastCalledWith('3D terrain is not ready yet. Try again in a moment.')
    expect(announce).not.toHaveBeenCalledWith('3D terrain off')
  })

  it('follows the primary when a sibling refuses', () => {
    // A panel still being built refuses until its style parses; it
    // catches up from this button when its map loads (main.ts).
    const vm = makeViewports(2)
    vm.renderers[1].toggleTerrain.mockImplementation(() => false)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    terrainBtn().click()

    expect(vm.renderers[1].toggleTerrain).toHaveBeenCalledWith(true)
    expect(terrainBtn().getAttribute('aria-pressed')).toBe('true')
    expect(announce).toHaveBeenCalledWith('3D terrain on')
  })

  it('takes the primary as the truth when it is not the first panel', () => {
    const vm = makeViewports(2)
    vm.getPrimary.mockReturnValue(vm.renderers[1])
    vm.renderers[1].toggleTerrain.mockImplementation(() => false)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    terrainBtn().click()

    expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')
    expect(announce).toHaveBeenCalledWith('3D terrain is not ready yet. Try again in a moment.')
    expect(vm.renderers[0].toggleTerrain).not.toHaveBeenCalled()
  })

  it('emits settings_changed only for a change that was applied', async () => {
    const emitterMod = await import('../analytics/emitter')
    const { setTier } = await import('../analytics/config')
    localStorage.clear()
    emitterMod.resetForTests()
    setTier('essential')

    const vm = makeViewports(1)
    vm.renderers[0].toggleTerrain.mockImplementation(() => false)
    initToolsMenu(vm as any)

    const terrainEvents = () => emitterMod.__peek().filter(
      (e) => e.event_type === 'settings_changed' && e.key === 'terrain',
    )

    terrainBtn().click() // refused
    expect(terrainEvents()).toHaveLength(0)

    vm.renderers[0].toggleTerrain.mockImplementation((v: boolean) => v)
    terrainBtn().click() // applied, which also shows the emit path is live
    expect(terrainEvents()).toHaveLength(1)
    const [only] = terrainEvents()
    if (only.event_type !== 'settings_changed') throw new Error('unreachable')
    expect(only.value_class).toBe('on')

    // A refused turn-off sends nothing either.
    vm.renderers[0].toggleTerrain.mockImplementation(() => true)
    terrainBtn().click()
    expect(terrainEvents()).toHaveLength(1)
  })
})

describe('toolsMenuUI — terrain outside the click', () => {
  /** A panel that draws terrain once its style has parsed, as
   *  `MapRenderer.toggleTerrain` does, with a `style.load` to fire. */
  function panel(parsed = true) {
    const listeners: Array<() => void> = []
    const state = { parsed, drawn: false }
    return {
      state,
      toggleTerrain: vi.fn((v: boolean) => {
        if (state.parsed) state.drawn = v
        return state.drawn
      }),
      isTerrainEnabled: vi.fn(() => state.drawn),
      // Records only `style.load`: seeding on `load` instead, which
      // never comes when the basemap host hangs, must fail these tests.
      getMap: () => ({ once: (type: string, fn: () => void) => { if (type === 'style.load') listeners.push(fn) } }),
      parse() {
        state.parsed = true
        for (const fn of listeners.splice(0)) fn()
      },
      listeners,
    }
  }
  type Panel = ReturnType<typeof panel>
  const terrainBtn = () => document.getElementById('tools-menu-terrain') as HTMLButtonElement
  /** The viewports a helper sees: these panels, the first the primary
   *  unless another is named. */
  const viewportsOf = (panels: Panel[], primary: Panel = panels[0]) =>
    ({ getAll: () => panels, getPrimary: () => primary }) as any

  /** Set the visitor's choice the only way it is set: a press the
   *  primary applies (here, the menu's own fake primary). */
  function choose(on: boolean): void {
    if (terrainBtn().classList.contains('active') !== on) terrainBtn().click()
    expect(terrainBtn().getAttribute('aria-pressed')).toBe(String(on))
  }

  beforeEach(() => {
    initToolsMenu(makeViewports(1) as any)
  })

  describe('seedPanelTerrain', () => {
    it('waits for the style to parse, then applies the choice', () => {
      choose(true)
      const p = panel(false)
      seedPanelTerrain(p as any, viewportsOf([panel()]))
      expect(p.toggleTerrain).not.toHaveBeenCalled()
      expect(p.listeners).toHaveLength(1)

      p.parse()
      expect(p.state.drawn).toBe(true)
    })

    it('honours a press off made while the style was parsing', () => {
      choose(true)
      const p = panel(false)
      seedPanelTerrain(p as any, viewportsOf([panel()]))
      choose(false)
      p.parse()
      expect(p.toggleTerrain).toHaveBeenLastCalledWith(false)
      expect(p.state.drawn).toBe(false)
    })

    it('honours a press on made while the style was parsing, with terrain off at seed time', () => {
      // The press reaches the primary; this panel, unparsed, refused it.
      const p = panel(false)
      seedPanelTerrain(p as any, viewportsOf([panel()]))
      choose(true)
      p.parse()
      expect(p.state.drawn).toBe(true)
    })

    it('follows the choice, not the button, when the two differ', () => {
      // A promoted panel that could not draw terrain turned the button
      // off; the visitor still wants terrain on the panels that can.
      choose(true)
      syncTerrainToPrimary(viewportsOf([panel(false)]))
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')

      const p = panel(false)
      seedPanelTerrain(p as any, viewportsOf([panel()]))
      p.parse()
      expect(p.state.drawn).toBe(true)
    })

    it('sets the button from what it drew when its panel became the primary meanwhile', () => {
      choose(true)
      const p = panel(false)
      // Promoted before parsing: it refused, and the button went off.
      syncTerrainToPrimary(viewportsOf([p]))
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')
      seedPanelTerrain(p as any, viewportsOf([p]))

      p.parse()
      expect(p.state.drawn).toBe(true)
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('true')
    })

    it('leaves the button alone for a panel that is not the primary', () => {
      choose(true)
      const primary = panel()
      const p = panel(false)
      // This sibling ends up flat, which the button must not report:
      // the button reports the primary.
      p.toggleTerrain.mockImplementation(() => false)
      seedPanelTerrain(p as any, viewportsOf([primary, p]))
      p.parse()
      expect(p.toggleTerrain).toHaveBeenCalledWith(true)
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('true')
    })
  })

  describe('syncTerrainToPrimary', () => {
    it('makes a promoted panel draw the choice', () => {
      choose(true)
      const p = panel()
      syncTerrainToPrimary(viewportsOf([p]))
      expect(p.state.drawn).toBe(true)
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('true')
    })

    it('turns the button off when the promoted panel cannot draw it', () => {
      choose(true)
      syncTerrainToPrimary(viewportsOf([panel(false)]))
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')
      expect(terrainBtn().classList.contains('active')).toBe(false)
    })

    it('keeps the choice through a panel that cannot draw it', () => {
      // A refusing panel must not take its "off" to the others: promoting
      // a healthy one afterwards gives it terrain and the button back.
      choose(true)
      syncTerrainToPrimary(viewportsOf([panel(false)]))
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')

      const healthy = panel()
      syncTerrainToPrimary(viewportsOf([healthy]))
      expect(healthy.state.drawn).toBe(true)
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('true')
    })
  })

  describe('syncTerrainButton', () => {
    it('turns the button off when the primary stops drawing terrain, and keeps the choice', () => {
      // The primary lost its graphics: it reports terrain off, though
      // nobody pressed anything.
      choose(true)
      const lost = panel()
      syncTerrainButton(viewportsOf([lost]))
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')

      // A healthy panel promoted afterwards still gets the choice.
      const p = panel(false)
      seedPanelTerrain(p as any, viewportsOf([panel()]))
      p.parse()
      expect(p.state.drawn).toBe(true)
    })
  })

  describe('resetTerrain', () => {
    it('turns terrain off on every panel and the button with it', () => {
      choose(true)
      const panels = [panel(), panel()]
      for (const p of panels) p.state.drawn = true
      resetTerrain(viewportsOf(panels))

      for (const p of panels) expect(p.state.drawn).toBe(false)
      expect(terrainBtn().getAttribute('aria-pressed')).toBe('false')
    })

    it('clears the choice, so a panel built after Home stays flat', () => {
      choose(true)
      resetTerrain(viewportsOf([panel()]))

      const p = panel(false)
      seedPanelTerrain(p as any, viewportsOf([panel()]))
      p.parse()
      expect(p.state.drawn).toBe(false)
    })

    it('leaves the button on when the primary could not turn terrain off', () => {
      const p = panel()
      p.state.drawn = true
      p.state.parsed = false
      resetTerrain(viewportsOf([p]))

      expect(terrainBtn().getAttribute('aria-pressed')).toBe('true')
    })
  })

  it('a rebuilt menu starts with no choice, even with no host to build into', () => {
    choose(true)
    document.body.innerHTML = ''
    initToolsMenu(makeViewports(1) as any)

    const p = panel(false)
    seedPanelTerrain(p as any, viewportsOf([panel()]))
    p.parse()
    expect(p.state.drawn).toBe(false)
  })
})

describe('toolsMenuUI — settings_changed telemetry', () => {
  it('emits settings_changed with key=labels on toggle', async () => {
    const emitterMod = await import('../analytics/emitter')
    const { setTier } = await import('../analytics/config')
    localStorage.clear()
    emitterMod.resetForTests()
    setTier('essential')

    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const labelsBtn = document.getElementById('tools-menu-labels') as HTMLButtonElement
    labelsBtn.click()

    const events = emitterMod.__peek()
    const settings = events.filter((e) => e.event_type === 'settings_changed')
    expect(settings.length).toBeGreaterThan(0)
    const last = settings[settings.length - 1]
    if (last.event_type !== 'settings_changed') throw new Error('unreachable')
    expect(last.key).toBe('labels')
    expect(last.value_class).toBe('on')
  })

  it('emits a different value_class when a toggle is switched off', async () => {
    const emitterMod = await import('../analytics/emitter')
    const { setTier } = await import('../analytics/config')
    localStorage.clear()
    emitterMod.resetForTests()
    setTier('essential')

    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const bordersBtn = document.getElementById('tools-menu-borders') as HTMLButtonElement
    bordersBtn.click()
    bordersBtn.click()

    const events = emitterMod.__peek()
    const settings = events.filter(
      (e) => e.event_type === 'settings_changed',
    )
    const bordersEvents = settings.filter(
      (e) => e.event_type === 'settings_changed' && e.key === 'borders',
    )
    expect(bordersEvents.length).toBe(2)
    const [first, second] = bordersEvents
    if (first.event_type !== 'settings_changed' || second.event_type !== 'settings_changed') throw new Error('unreachable')
    expect(first.value_class).toBe('on')
    expect(second.value_class).toBe('off')
  })
})

// ---------------------------------------------------------------------------
// UI-size preset radio (§7.1)
//
// Three buttons (Compact / Default / Comfortable) wired to
// uiScaleService. The service mutates `:root` + localStorage; the UI
// only mirrors active state across the three buttons.
// ---------------------------------------------------------------------------

describe('Tools menu UI-size radio', () => {
  beforeEach(() => {
    localStorage.clear()
    document.documentElement.style.removeProperty('--ui-scale')
  })

  it('renders the three preset buttons inside a radiogroup', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const compact = document.getElementById('tools-menu-uiscale-compact')!
    const def = document.getElementById('tools-menu-uiscale-default')!
    const comfy = document.getElementById('tools-menu-uiscale-comfortable')!
    expect(compact).toBeTruthy()
    expect(def).toBeTruthy()
    expect(comfy).toBeTruthy()
    // Default is the persisted-empty fall-through, so it's active.
    expect(def.classList.contains('active')).toBe(true)
    expect(compact.classList.contains('active')).toBe(false)
    expect(comfy.classList.contains('active')).toBe(false)
    // aria-pressed mirrors the active class — same pattern as the
    // sibling layout-picker.
    expect(def.getAttribute('aria-pressed')).toBe('true')
    expect(compact.getAttribute('aria-pressed')).toBe('false')
  })

  it('writes localStorage + :root + flips active when a preset is clicked', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const comfy = document.getElementById('tools-menu-uiscale-comfortable') as HTMLButtonElement
    comfy.click()

    expect(comfy.classList.contains('active')).toBe(true)
    expect(comfy.getAttribute('aria-pressed')).toBe('true')
    const def = document.getElementById('tools-menu-uiscale-default')!
    expect(def.classList.contains('active')).toBe(false)
    expect(def.getAttribute('aria-pressed')).toBe('false')
    expect(localStorage.getItem('sos-ui-scale.v1')).toBe('1.5')
    expect(document.documentElement.style.getPropertyValue('--ui-scale')).toBe('1.5')
  })

  it('reflects a persisted compact preset at boot', () => {
    localStorage.setItem('sos-ui-scale.v1', '0.85')
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const compact = document.getElementById('tools-menu-uiscale-compact')!
    expect(compact.classList.contains('active')).toBe(true)
    expect(document.getElementById('tools-menu-uiscale-default')!.classList.contains('active')).toBe(false)
  })

  it('falls back to the nearest preset for non-preset persisted values', () => {
    // A forker shipping VITE_DEFAULT_UI_SCALE=0.9, or a localStorage
    // entry hand-edited mid-session, sits between Compact and
    // Default. The radiogroup must never paint with zero
    // selections — nearestPreset() picks Compact (0.9 is closer
    // to 0.85 than to 1.0).
    localStorage.setItem('sos-ui-scale.v1', '0.9')
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const compact = document.getElementById('tools-menu-uiscale-compact')!
    const def = document.getElementById('tools-menu-uiscale-default')!
    const comfy = document.getElementById('tools-menu-uiscale-comfortable')!
    expect(compact.classList.contains('active')).toBe(true)
    expect(def.classList.contains('active')).toBe(false)
    expect(comfy.classList.contains('active')).toBe(false)
  })

  it('announces and emits settings_changed when a preset is picked', async () => {
    const emitterMod = await import('../analytics/emitter')
    const { setTier } = await import('../analytics/config')
    emitterMod.resetForTests()
    setTier('essential')

    const announce = vi.fn()
    const vm = makeViewports(1)
    initToolsMenu(vm as any, { getCurrentDataset: () => null, announce })

    const compact = document.getElementById('tools-menu-uiscale-compact') as HTMLButtonElement
    compact.click()

    expect(announce).toHaveBeenCalledWith('UI size: Compact')

    const events = emitterMod.__peek()
    const settings = events.filter((e) => e.event_type === 'settings_changed' && e.key === 'ui_scale')
    expect(settings.length).toBe(1)
    const last = settings[0]
    if (last.event_type !== 'settings_changed') throw new Error('unreachable')
    expect(last.value_class).toBe('compact')
  })
})

// ---------------------------------------------------------------------------
// Specular preset radio (§7.2)
//
// Three buttons (None / Default / Comfortable) wired to
// shaderSettingsService. The service mutates the live shader-settings
// snapshot + localStorage and fires a change event; the UI only
// mirrors active state across the three buttons.
// ---------------------------------------------------------------------------

describe('Tools menu specular preset radio', () => {
  beforeEach(async () => {
    localStorage.clear()
    const { resetShaderSettingsForTests } = await import('../services/shaderSettingsService')
    resetShaderSettingsForTests()
  })

  afterEach(async () => {
    localStorage.clear()
    const { resetShaderSettingsForTests } = await import('../services/shaderSettingsService')
    resetShaderSettingsForTests()
  })

  it('renders the three specular preset buttons', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const none = document.getElementById('tools-menu-specular-none')!
    const def = document.getElementById('tools-menu-specular-default')!
    const comfy = document.getElementById('tools-menu-specular-comfortable')!
    expect(none).toBeTruthy()
    expect(def).toBeTruthy()
    expect(comfy).toBeTruthy()
    // Default is the shipped SHADER_DEFAULTS value, so it's active
    // on a fresh boot.
    expect(def.classList.contains('active')).toBe(true)
    expect(def.getAttribute('aria-pressed')).toBe('true')
    expect(none.classList.contains('active')).toBe(false)
    expect(comfy.classList.contains('active')).toBe(false)
  })

  it('writes the service value + localStorage + flips active when a preset is clicked', async () => {
    const { getShaderSettings, SHADER_SPECULAR_STORAGE_KEY, SPECULAR_PRESETS } = await import('../services/shaderSettingsService')
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const none = document.getElementById('tools-menu-specular-none') as HTMLButtonElement
    none.click()

    expect(none.classList.contains('active')).toBe(true)
    expect(none.getAttribute('aria-pressed')).toBe('true')
    const def = document.getElementById('tools-menu-specular-default')!
    expect(def.classList.contains('active')).toBe(false)
    expect(def.getAttribute('aria-pressed')).toBe('false')
    expect(getShaderSettings().specularStrength).toBe(SPECULAR_PRESETS.none)
    expect(localStorage.getItem(SHADER_SPECULAR_STORAGE_KEY)).toBe('none')
  })

  it('reflects a persisted comfortable preset at boot', async () => {
    const { SHADER_SPECULAR_STORAGE_KEY } = await import('../services/shaderSettingsService')
    localStorage.setItem(SHADER_SPECULAR_STORAGE_KEY, 'comfortable')
    // Re-init the service so the persisted value lands in the live
    // snapshot before the Tools menu reads it.
    const { initShaderSettings } = await import('../services/shaderSettingsService')
    initShaderSettings()

    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const comfy = document.getElementById('tools-menu-specular-comfortable')!
    expect(comfy.classList.contains('active')).toBe(true)
    expect(comfy.getAttribute('aria-pressed')).toBe('true')
    expect(document.getElementById('tools-menu-specular-default')!.classList.contains('active')).toBe(false)
  })

  it('falls back to default for non-preset live values (post-tuner)', async () => {
    const { setTunerValue } = await import('../services/shaderSettingsService')
    // The ?tune=shader page can write any value; matchSpecularPreset
    // returns null for those. The Tools menu must still highlight a
    // button (UX: an unselected radiogroup is confusing), and we
    // chose 'default' as the fallback in the render path.
    setTunerValue('specularStrength', 0.42)

    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    const def = document.getElementById('tools-menu-specular-default')!
    expect(def.classList.contains('active')).toBe(true)
    expect(document.getElementById('tools-menu-specular-none')!.classList.contains('active')).toBe(false)
    expect(document.getElementById('tools-menu-specular-comfortable')!.classList.contains('active')).toBe(false)
  })

  it('announces and emits settings_changed when a preset is picked', async () => {
    const emitterMod = await import('../analytics/emitter')
    const { setTier } = await import('../analytics/config')
    emitterMod.resetForTests()
    setTier('essential')

    const announce = vi.fn()
    const vm = makeViewports(1)
    initToolsMenu(vm as any, { getCurrentDataset: () => null, announce })

    const comfy = document.getElementById('tools-menu-specular-comfortable') as HTMLButtonElement
    comfy.click()

    expect(announce).toHaveBeenCalledWith('Sun glint: Comfortable')

    const events = emitterMod.__peek()
    const settings = events.filter((e) => e.event_type === 'settings_changed' && e.key === 'specular')
    expect(settings.length).toBe(1)
    const last = settings[0]
    if (last.event_type !== 'settings_changed') throw new Error('unreachable')
    expect(last.value_class).toBe('comfortable')
  })
})

// ---------------------------------------------------------------------------
// The four-globe button on a phone (terraviz#230)
//
// The pure cap in `deviceCapability` is tested there. What these cover
// is the wiring: that the picker actually asks for the budget, and that
// the resulting control is both unavailable *and* still reachable. Every
// other test in this file runs at the default desktop size, where the
// gate is invisible — so without these, disconnecting it would leave the
// suite green while the crash path reopened.
// ---------------------------------------------------------------------------

describe('tools menu four-globe gate', () => {
  const spies: Array<{ mockRestore(): void }> = []

  function stubViewport(width: number, height: number): void {
    spies.push(vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width))
    spies.push(vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height))
  }

  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore()
  })

  it('marks the button unavailable on a portrait phone', () => {
    stubViewport(393, 852)
    const vm = makeViewports(1)
    initToolsMenu(vm as any, { getCurrentDataset: () => null })

    const btn = document.getElementById('tools-menu-layout-4')!
    expect(btn.getAttribute('aria-disabled')).toBe('true')
  })

  it('marks it unavailable on that phone rotated', () => {
    // Landscape is the case a width-only gate missed: 852px reads as a
    // desktop, and the button would offer the layout that crashes it.
    stubViewport(852, 393)
    const vm = makeViewports(1)
    initToolsMenu(vm as any, { getCurrentDataset: () => null })

    expect(document.getElementById('tools-menu-layout-4')!.getAttribute('aria-disabled')).toBe('true')
  })

  it('keeps the unavailable button focusable and labelled with the reason', () => {
    // `aria-disabled` rather than `disabled` precisely so this holds: a
    // native disabled button leaves the tab order, taking the only
    // explanation of why four globes are missing with it.
    stubViewport(393, 852)
    const vm = makeViewports(1)
    initToolsMenu(vm as any, { getCurrentDataset: () => null })

    const btn = document.getElementById('tools-menu-layout-4') as HTMLButtonElement
    expect(btn.hasAttribute('disabled')).toBe(false)
    const label = btn.getAttribute('aria-label')
    expect(label).toBeTruthy()
    expect(label).not.toBe(document.getElementById('tools-menu-layout-1')!.getAttribute('title'))
  })

  it('refuses the click instead of requesting four panels', () => {
    stubViewport(393, 852)
    const vm = makeViewports(1)
    const onSetLayout = vi.fn()
    initToolsMenu(vm as any, { onSetLayout, getCurrentDataset: () => null })

    const btn = document.getElementById('tools-menu-layout-4') as HTMLButtonElement
    btn.click()

    expect(onSetLayout).not.toHaveBeenCalled()
    expect(btn.classList.contains('active')).toBe(false)
  })

  it('leaves the button available on a desktop', () => {
    stubViewport(1440, 900)
    const vm = makeViewports(1)
    const onSetLayout = vi.fn()
    initToolsMenu(vm as any, { onSetLayout, getCurrentDataset: () => null })

    const btn = document.getElementById('tools-menu-layout-4') as HTMLButtonElement
    expect(btn.hasAttribute('aria-disabled')).toBe(false)
    btn.click()
    expect(onSetLayout).toHaveBeenCalledWith('4')
  })
})

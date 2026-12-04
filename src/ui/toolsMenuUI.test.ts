// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'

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
  seedPanelViewToggles,
  syncViewTogglesToPrimary,
  resetViewToggles,
  setViewToggle,
  syncAutoRotateButton,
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
  toggleAutoRotate: Mock<(enabled?: boolean) => boolean>
  isAutoRotating: Mock<() => boolean>
  getRotationRate: Mock<() => number>
  setRotationRate: Mock<(rate: number) => void>
  clearMarkers: ReturnType<typeof vi.fn>
  clearHighlights: ReturnType<typeof vi.fn>
}

function makeRenderer(): FakeRenderer {
  let rotating = false
  return {
    // Each applies what it is asked, as a renderer whose style has
    // parsed does; the refusal tests override them.
    toggleLabels: vi.fn((v: boolean) => v),
    toggleBoundaries: vi.fn((v: boolean) => v),
    toggleTerrain: vi.fn((v: boolean) => v),
    hasLostGraphics: vi.fn(() => false),
    toggleAutoRotate: vi.fn((v?: boolean) => (rotating = v ?? !rotating)),
    isAutoRotating: vi.fn(() => rotating),
    getRotationRate: vi.fn(() => 1),
    setRotationRate: vi.fn((rate: number) => { rotating = rate > 0 }),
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
    // jsdom doesn't navigate on anchor click; the handler still runs.
    link.click()

    expect(isToolsMenuOpen()).toBe(false)
    expect(announce).toHaveBeenCalledWith('Opening Orbit character page in new tab')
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
  it('updates the auto-rotate button state', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    syncToolsMenuState({ autoRotate: true })
    const btn = document.getElementById('tools-menu-autorotate')!
    expect(btn.classList.contains('active')).toBe(true)
    expect(btn.getAttribute('aria-pressed')).toBe('true')

    syncToolsMenuState({ autoRotate: false })
    expect(btn.classList.contains('active')).toBe(false)
  })

  it('updates multiple buttons at once', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    syncToolsMenuState({ autoRotate: true, datasetInfo: true, legend: true })

    expect(document.getElementById('tools-menu-autorotate')!.classList.contains('active')).toBe(true)
    expect(document.getElementById('tools-menu-info')!.classList.contains('active')).toBe(true)
    expect(document.getElementById('tools-menu-legend')!.classList.contains('active')).toBe(true)
  })

  it('only updates explicitly-provided fields', () => {
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    syncToolsMenuState({ datasetInfo: true })

    // Now update only the legend: the info button should remain on
    syncToolsMenuState({ legend: true })
    expect(document.getElementById('tools-menu-info')!.classList.contains('active')).toBe(true)
    expect(document.getElementById('tools-menu-legend')!.classList.contains('active')).toBe(true)
  })

  it('cannot set the labels, borders or terrain button', () => {
    // Those report the primary globe, so the only way to set them is
    // through what a renderer drew (`setViewToggle`, a press, promotion,
    // seeding, Home). A value that set the button alone would be the
    // button saying "on" over a globe without the layers.
    const vm = makeViewports(1)
    initToolsMenu(vm as any)
    // @ts-expect-error -- not part of the state this sets
    syncToolsMenuState({ labels: true, borders: true, terrain: true })
    for (const id of ['tools-menu-labels', 'tools-menu-borders', 'tools-menu-terrain']) {
      expect(document.getElementById(id)!.getAttribute('aria-pressed')).toBe('false')
    }
  })
})

// The labels, borders and terrain buttons report what the primary globe
// draws. Each renderer toggle returns whether its layers are drawn after
// the call, which is the unchanged state when MapLibre refused (the
// style had not parsed). The button, its announcement and the setting
// must follow that, not the press.
const VIEW_TOGGLE_CASES = [
  {
    key: 'labels',
    buttonId: 'tools-menu-labels',
    method: 'toggleLabels',
    on: 'Labels on',
    off: 'Labels off',
    notReady: 'Labels are not ready yet. Try again in a moment.',
  },
  {
    key: 'borders',
    buttonId: 'tools-menu-borders',
    method: 'toggleBoundaries',
    on: 'Borders on',
    off: 'Borders off',
    notReady: 'Borders are not ready yet. Try again in a moment.',
  },
  {
    key: 'terrain',
    buttonId: 'tools-menu-terrain',
    method: 'toggleTerrain',
    on: '3D terrain on',
    off: '3D terrain off',
    notReady: '3D terrain is not ready yet. Try again in a moment.',
  },
] as const

for (const c of VIEW_TOGGLE_CASES) {
  describe(`toolsMenuUI — ${c.key} reports what is drawn`, () => {
    const btn = () => document.getElementById(c.buttonId) as HTMLButtonElement
    const toggle = (r: FakeRenderer) => r[c.method]

    it('turns on, and off again, when the primary applies it', () => {
      const vm = makeViewports(1)
      const announce = vi.fn()
      initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

      btn().click()
      expect(toggle(vm.renderers[0])).toHaveBeenLastCalledWith(true)
      expect(btn().getAttribute('aria-pressed')).toBe('true')
      expect(btn().classList.contains('active')).toBe(true)
      expect(announce).toHaveBeenLastCalledWith(c.on)

      btn().click()
      expect(toggle(vm.renderers[0])).toHaveBeenLastCalledWith(false)
      expect(btn().getAttribute('aria-pressed')).toBe('false')
      expect(announce).toHaveBeenLastCalledWith(c.off)
    })

    it('stays off, and says so, when the primary refuses', () => {
      const vm = makeViewports(2)
      // Refused: still not drawn.
      toggle(vm.renderers[0]).mockImplementation(() => false)
      const announce = vi.fn()
      initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

      btn().click()

      expect(toggle(vm.renderers[0])).toHaveBeenCalledWith(true)
      expect(btn().getAttribute('aria-pressed')).toBe('false')
      expect(btn().classList.contains('active')).toBe(false)
      expect(announce).toHaveBeenCalledWith(c.notReady)
      expect(announce).not.toHaveBeenCalledWith(c.on)
      // The sibling is left in step with the primary.
      expect(toggle(vm.renderers[1])).not.toHaveBeenCalled()
    })

    it('names the reset graphics, not "try again", when the primary lost its context', () => {
      const vm = makeViewports(1)
      toggle(vm.renderers[0]).mockImplementation(() => false)
      vm.renderers[0].hasLostGraphics.mockReturnValue(true)
      const announce = vi.fn()
      initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

      btn().click()

      expect(btn().getAttribute('aria-pressed')).toBe('false')
      expect(announce).toHaveBeenCalledWith('Graphics reset. Reload to restore.')
      expect(announce).not.toHaveBeenCalledWith(c.notReady)
    })

    it('names the panel whose graphics were reset when there are several', () => {
      const vm = makeViewports(2)
      vm.getPrimary.mockReturnValue(vm.renderers[1])
      toggle(vm.renderers[1]).mockImplementation(() => false)
      vm.renderers[1].hasLostGraphics.mockReturnValue(true)
      const announce = vi.fn()
      initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

      btn().click()

      expect(announce).toHaveBeenCalledWith('Panel 2: Graphics reset. Reload to restore.')
    })

    it('stays on when the primary refuses to turn it off', () => {
      const vm = makeViewports(1)
      const announce = vi.fn()
      initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })
      btn().click()
      expect(btn().getAttribute('aria-pressed')).toBe('true')

      toggle(vm.renderers[0]).mockImplementation(() => true)
      btn().click()

      expect(toggle(vm.renderers[0])).toHaveBeenLastCalledWith(false)
      expect(btn().getAttribute('aria-pressed')).toBe('true')
      expect(announce).toHaveBeenLastCalledWith(c.notReady)
      expect(announce).not.toHaveBeenCalledWith(c.off)
    })

    it('follows the primary when a sibling refuses', () => {
      // A panel still being built refuses until its style parses; it
      // catches up when it does (`seedPanelViewToggles`).
      const vm = makeViewports(2)
      toggle(vm.renderers[1]).mockImplementation(() => false)
      const announce = vi.fn()
      initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

      btn().click()

      expect(toggle(vm.renderers[1])).toHaveBeenCalledWith(true)
      expect(btn().getAttribute('aria-pressed')).toBe('true')
      expect(announce).toHaveBeenCalledWith(c.on)
    })

    it('takes the primary as the truth when it is not the first panel', () => {
      const vm = makeViewports(2)
      vm.getPrimary.mockReturnValue(vm.renderers[1])
      toggle(vm.renderers[1]).mockImplementation(() => false)
      const announce = vi.fn()
      initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

      btn().click()

      expect(btn().getAttribute('aria-pressed')).toBe('false')
      expect(announce).toHaveBeenCalledWith(c.notReady)
      expect(toggle(vm.renderers[0])).not.toHaveBeenCalled()
    })

    it('emits settings_changed only for a change that was applied', async () => {
      const emitterMod = await import('../analytics/emitter')
      const { setTier } = await import('../analytics/config')
      localStorage.clear()
      emitterMod.resetForTests()
      setTier('essential')

      const vm = makeViewports(1)
      toggle(vm.renderers[0]).mockImplementation(() => false)
      initToolsMenu(vm as any)

      const events = () => emitterMod.__peek().filter(
        (e) => e.event_type === 'settings_changed' && e.key === c.key,
      )

      btn().click() // refused
      expect(events()).toHaveLength(0)

      toggle(vm.renderers[0]).mockImplementation((v: boolean) => v)
      btn().click() // applied, which also shows the emit path is live
      expect(events()).toHaveLength(1)
      const [only] = events()
      if (only.event_type !== 'settings_changed') throw new Error('unreachable')
      expect(only.value_class).toBe('on')

      // A refused turn-off sends nothing either.
      toggle(vm.renderers[0]).mockImplementation(() => true)
      btn().click()
      expect(events()).toHaveLength(1)
    })
  })
}

describe('toolsMenuUI — the borders flag VR reads follows what is drawn', () => {
  const bordersBtn = () => document.getElementById('tools-menu-borders') as HTMLButtonElement

  beforeEach(async () => {
    const { setBordersVisible } = await import('../utils/viewPreferences')
    setBordersVisible(false)
  })

  it('is set when the primary draws borders, and cleared when it stops', async () => {
    const { getBordersVisible } = await import('../utils/viewPreferences')
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    bordersBtn().click()
    expect(getBordersVisible()).toBe(true)
    bordersBtn().click()
    expect(getBordersVisible()).toBe(false)
  })

  it('is left alone when the primary refuses', async () => {
    const { getBordersVisible } = await import('../utils/viewPreferences')
    const vm = makeViewports(1)
    vm.renderers[0].toggleBoundaries.mockImplementation(() => false)
    initToolsMenu(vm as any)

    bordersBtn().click()
    expect(getBordersVisible()).toBe(false)
  })
})

describe('toolsMenuUI — auto-rotate reports whether the primary spins', () => {
  const autoBtn = () => document.getElementById('tools-menu-autorotate') as HTMLButtonElement

  it('asks the primary for the state the button offers, and reports it', () => {
    const vm = makeViewports(1)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    autoBtn().click()
    expect(vm.renderers[0].toggleAutoRotate).toHaveBeenLastCalledWith(true)
    expect(autoBtn().getAttribute('aria-pressed')).toBe('true')
    expect(announce).toHaveBeenLastCalledWith('Auto-rotation enabled')

    autoBtn().click()
    expect(vm.renderers[0].toggleAutoRotate).toHaveBeenLastCalledWith(false)
    expect(autoBtn().getAttribute('aria-pressed')).toBe('false')
    expect(announce).toHaveBeenLastCalledWith('Auto-rotation disabled')
  })

  it('turns it on, not off, when the globe already spun under a button saying off', async () => {
    // A flip of the primary's own state stopped the spin and announced
    // "disabled" for a press on a button offering to start it.
    const emitterMod = await import('../analytics/emitter')
    const { setTier } = await import('../analytics/config')
    localStorage.clear()
    emitterMod.resetForTests()
    setTier('essential')
    const vm = makeViewports(1)
    vm.renderers[0].toggleAutoRotate(true)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    autoBtn().click()
    expect(vm.renderers[0].toggleAutoRotate).toHaveBeenLastCalledWith(true)
    expect(autoBtn().getAttribute('aria-pressed')).toBe('true')
    expect(announce).toHaveBeenLastCalledWith('Auto-rotation enabled')
    // The globe did not change, so no setting is reported as changed.
    const events = () => emitterMod.__peek().filter(
      (e) => e.event_type === 'settings_changed' && e.key === 'auto_rotate',
    )
    expect(events()).toHaveLength(0)
    // The next press does change it, and is reported.
    autoBtn().click()
    expect(events()).toHaveLength(1)
  })

  it('emits settings_changed with key=auto_rotate and the state the globe took', async () => {
    const emitterMod = await import('../analytics/emitter')
    const { setTier } = await import('../analytics/config')
    localStorage.clear()
    emitterMod.resetForTests()
    setTier('essential')
    const vm = makeViewports(1)
    initToolsMenu(vm as any)

    autoBtn().click()
    autoBtn().click()

    const values = emitterMod.__peek().flatMap((e) =>
      e.event_type === 'settings_changed' && e.key === 'auto_rotate' ? [e.value_class] : [],
    )
    expect(values).toEqual(['on', 'off'])
  })

  it('names the reset graphics when the primary refuses to spin, and sends nothing', async () => {
    const emitterMod = await import('../analytics/emitter')
    const { setTier } = await import('../analytics/config')
    localStorage.clear()
    emitterMod.resetForTests()
    setTier('essential')
    const vm = makeViewports(2)
    vm.renderers[0].toggleAutoRotate.mockImplementation(() => false)
    vm.renderers[0].hasLostGraphics.mockReturnValue(true)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    autoBtn().click()
    expect(autoBtn().getAttribute('aria-pressed')).toBe('false')
    expect(announce).toHaveBeenCalledWith('Panel 1: Graphics reset. Reload to restore.')
    expect(announce).not.toHaveBeenCalledWith('Auto-rotation enabled')
    expect(announce).not.toHaveBeenCalledWith('Auto-rotation disabled')
    expect(emitterMod.__peek().filter((e) => e.event_type === 'settings_changed')).toHaveLength(0)
  })

  it('says what the globe does when it refuses for any other reason', () => {
    // The reset notice tells a person to reload; it is for a reset only.
    const vm = makeViewports(1)
    vm.renderers[0].toggleAutoRotate.mockImplementation(() => false)
    const announce = vi.fn()
    initToolsMenu(vm as any, { announce, getCurrentDataset: () => null })

    autoBtn().click()
    expect(autoBtn().getAttribute('aria-pressed')).toBe('false')
    expect(announce).toHaveBeenCalledWith('Auto-rotation disabled')
    expect(announce).not.toHaveBeenCalledWith(expect.stringContaining('Graphics reset'))
  })

  it('follows a change a tour made (syncAutoRotateButton)', () => {
    initToolsMenu(makeViewports(1) as any)
    syncAutoRotateButton(true)
    expect(autoBtn().getAttribute('aria-pressed')).toBe('true')
    syncAutoRotateButton(false)
    expect(autoBtn().getAttribute('aria-pressed')).toBe('false')
  })
})

describe('toolsMenuUI — view toggles outside the click', () => {
  /** A panel that draws labels, borders and terrain once its style has
   *  parsed, as `MapRenderer` does, with a `style.load` to fire, and
   *  that can auto-rotate. */
  function panel(parsed = true) {
    const listeners: Array<() => void> = []
    const state = {
      parsed,
      labels: false,
      borders: false,
      terrain: false,
      rotating: false,
      rate: 1,
      lost: false,
    }
    const set = (key: 'labels' | 'borders' | 'terrain') => vi.fn((v: boolean) => {
      if (state.parsed) state[key] = v
      return state[key]
    })
    return {
      state,
      toggleLabels: set('labels'),
      toggleBoundaries: set('borders'),
      toggleTerrain: set('terrain'),
      // A lost panel refuses to start spinning, as `MapRenderer` does.
      hasLostGraphics: vi.fn(() => state.lost),
      toggleAutoRotate: vi.fn((v: boolean) => {
        if (!(v && state.lost)) state.rotating = v
        return state.rotating
      }),
      isAutoRotating: vi.fn(() => state.rotating),
      getRotationRate: vi.fn(() => state.rate),
      setRotationRate: vi.fn((rate: number) => {
        state.rate = rate
        if (rate === 0) state.rotating = false
        else if (!state.lost) state.rotating = true
      }),
      // `MapRenderer` waits for `style.load` here (its own test holds
      // it to that, rather than `load`, which never comes when the
      // basemap host hangs).
      onceStyleParsed: vi.fn((fn: () => void) => { listeners.push(fn) }),
      parse() {
        state.parsed = true
        for (const fn of listeners.splice(0)) fn()
      },
      listeners,
    }
  }
  type Panel = ReturnType<typeof panel>
  const panels = (all: Panel[], primary: Panel = all[0]) => ({ getAll: () => all, getPrimary: () => primary }) as any
  const pressed = (id: string) => document.getElementById(id)!.getAttribute('aria-pressed')
  /** Make `on` the choice for each toggle, as a tour does, through a
   *  primary that draws it. */
  const choose = (on: boolean, keys: ReadonlyArray<'labels' | 'borders' | 'terrain'> = ['labels', 'borders', 'terrain']) => {
    for (const key of keys) setViewToggle(key, on, panels([panel()]))
  }

  beforeEach(async () => {
    initToolsMenu(makeViewports(1) as any)
    const { setBordersVisible } = await import('../utils/viewPreferences')
    setBordersVisible(false)
  })

  describe('seedPanelViewToggles', () => {
    it('waits for the style to parse, then applies every choice', () => {
      choose(true)
      const p = panel(false)
      seedPanelViewToggles(p as any)
      expect(p.toggleLabels).not.toHaveBeenCalled()
      expect(p.listeners).toHaveLength(1)

      p.parse()
      expect(p.state).toMatchObject({ labels: true, borders: true, terrain: true })
    })

    it('honours a change made while the style was parsing', () => {
      choose(true, ['labels', 'terrain'])
      const p = panel(false)
      seedPanelViewToggles(p as any)
      choose(false, ['labels', 'terrain'])
      p.parse()
      expect(p.toggleLabels).toHaveBeenLastCalledWith(false)
      expect(p.state).toMatchObject({ labels: false, terrain: false })
    })

    for (const c of VIEW_TOGGLE_CASES) {
      it(`honours a ${c.key} press made while the style was parsing, with the button off at seed time`, () => {
        // The press reaches the primary; this panel, unparsed, refused it.
        const vm = makeViewports(1)
        initToolsMenu(vm as any)
        const p = panel(false)
        seedPanelViewToggles(p as any)

        ;(document.getElementById(c.buttonId) as HTMLButtonElement).click()
        expect(pressed(c.buttonId)).toBe('true')

        p.parse()
        expect(p.state[c.key]).toBe(true)
      })
    }
  })

  describe('setViewToggle', () => {
    it('sets every panel and the button from what the primary draws', () => {
      const all = [panel(), panel()]
      expect(setViewToggle('borders', true, panels(all))).toBe(true)
      for (const p of all) expect(p.state.borders).toBe(true)
      expect(pressed('tools-menu-borders')).toBe('true')
    })

    it('leaves the button off when the primary refuses, and keeps the request as the choice', () => {
      const primary = panel(false)
      const sibling = panel()
      expect(setViewToggle('labels', true, panels([primary, sibling]))).toBe(false)
      expect(pressed('tools-menu-labels')).toBe('false')
      expect(sibling.state.labels).toBe(true)

      // A panel built afterwards follows the request, not the refusal.
      const later = panel(false)
      seedPanelViewToggles(later as any)
      later.parse()
      expect(later.state.labels).toBe(true)
    })

    it('gives a primary that refused before its style parsed the choice when it parses', async () => {
      const { getBordersVisible } = await import('../utils/viewPreferences')
      const primary = panel(false)
      for (const c of VIEW_TOGGLE_CASES) {
        expect(setViewToggle(c.key, true, panels([primary]))).toBe(false)
        expect(pressed(c.buttonId)).toBe('false')
      }
      primary.parse()
      expect(primary.state).toMatchObject({ labels: true, borders: true, terrain: true })
      for (const c of VIEW_TOGGLE_CASES) expect(pressed(c.buttonId)).toBe('true')
      expect(getBordersVisible()).toBe(true)
    })

    it('applies the latest choice when the style parses, not the one that was refused', () => {
      const primary = panel(false)
      setViewToggle('labels', true, panels([primary]))
      // Off is what an unparsed style shows, so this one is not refused.
      setViewToggle('labels', false, panels([primary]))
      primary.parse()
      expect(primary.state.labels).toBe(false)
      expect(pressed('tools-menu-labels')).toBe('false')
    })

    it('leaves the button alone when the panel that refused is no longer the primary', () => {
      // Both are still being built; the second, promoted, draws nothing yet.
      const first = panel(false)
      const second = panel(false)
      const view = { primary: first }
      const vm = { getAll: () => [first, second], getPrimary: () => view.primary } as any
      setViewToggle('labels', true, vm)
      view.primary = second
      first.parse()
      // It still gets the choice, as every panel does; the button
      // reports the primary, which has not drawn it yet.
      expect(first.state.labels).toBe(true)
      expect(pressed('tools-menu-labels')).toBe('false')
      second.parse()
      expect(second.state.labels).toBe(true)
      expect(pressed('tools-menu-labels')).toBe('true')
    })

    it('gives a sibling that refused the choice when its style parses', () => {
      // The panels `ViewportManager.init` builds are seeded by nothing
      // else: no layout change happens for them.
      const primary = panel()
      const sibling = panel(false)
      setViewToggle('borders', true, panels([primary, sibling]))
      expect(sibling.state.borders).toBe(false)
      sibling.parse()
      expect(sibling.state.borders).toBe(true)
      expect(pressed('tools-menu-borders')).toBe('true')
    })

    it('gives nothing to a panel that lost its graphics before its style parsed', () => {
      // A restore re-parses the style, and the panel still needs a reload.
      const primary = panel(false)
      setViewToggle('labels', true, panels([primary]))
      primary.state.lost = true
      primary.parse()
      expect(primary.state.labels).toBe(false)
      expect(pressed('tools-menu-labels')).toBe('false')
    })

    it('does not wait on a primary whose graphics were reset', () => {
      const primary = panel()
      primary.state.lost = true
      primary.state.parsed = false
      setViewToggle('labels', true, panels([primary]))
      expect(primary.onceStyleParsed).not.toHaveBeenCalled()
    })

    it('sets the borders flag VR reads from what the primary draws', async () => {
      const { getBordersVisible } = await import('../utils/viewPreferences')
      setViewToggle('borders', true, panels([panel(false)]))
      expect(getBordersVisible()).toBe(false)
      setViewToggle('borders', true, panels([panel()]))
      expect(getBordersVisible()).toBe(true)
    })

    it('reports nothing drawn for a renderer without the toggle', () => {
      // A tour's renderer is a `GlobeRenderer`, whose toggles are optional.
      const bare = {}
      expect(setViewToggle('borders', true, panels([bare as any], bare as any))).toBe(false)
      expect(pressed('tools-menu-borders')).toBe('false')
    })
  })

  describe('a press', () => {
    it('gives a sibling that refused the choice when its style parses', () => {
      const primary = panel()
      const sibling = panel(false)
      const vm = makeViewports(2)
      vm.getAll.mockReturnValue([primary, sibling])
      vm.getPrimary.mockReturnValue(primary)
      initToolsMenu(vm as any)
      ;(document.getElementById('tools-menu-terrain') as HTMLButtonElement).click()
      expect(primary.state.terrain).toBe(true)
      expect(sibling.state.terrain).toBe(false)
      sibling.parse()
      expect(sibling.state.terrain).toBe(true)
    })
  })

  describe('syncViewTogglesToPrimary', () => {
    it('makes a promoted panel draw what the buttons show', () => {
      choose(true)
      const p = panel()
      syncViewTogglesToPrimary(panels([p]))
      expect(p.state).toMatchObject({ labels: true, borders: true, terrain: true })
      for (const c of VIEW_TOGGLE_CASES) expect(pressed(c.buttonId)).toBe('true')
    })

    it('turns the buttons off when the promoted panel cannot draw them', () => {
      choose(true)
      const p = panel(false)
      syncViewTogglesToPrimary(panels([p]))
      for (const c of VIEW_TOGGLE_CASES) {
        expect(pressed(c.buttonId)).toBe('false')
        expect(document.getElementById(c.buttonId)!.classList.contains('active')).toBe(false)
      }
    })

    it('keeps the choices through a panel that cannot draw them', () => {
      // A refusing panel must not take its "off" to the others: promoting
      // a healthy one afterwards gives it the toggles and the buttons back.
      choose(true)
      const dead = panel(false)
      syncViewTogglesToPrimary(panels([dead]))
      expect(pressed('tools-menu-terrain')).toBe('false')

      const healthy = panel()
      syncViewTogglesToPrimary(panels([healthy]))
      expect(healthy.state).toMatchObject({ labels: true, borders: true, terrain: true })
      for (const c of VIEW_TOGGLE_CASES) expect(pressed(c.buttonId)).toBe('true')
    })

    it('moves auto-rotation to the new primary at the rate it ran at', () => {
      // Left on the demoted panel, it spun every globe through the camera
      // lockstep while the button reported the new primary, still.
      const demoted = panel()
      const promoted = panel()
      demoted.state.rotating = true
      demoted.state.rate = 0.5
      syncViewTogglesToPrimary(panels([demoted, promoted], promoted))

      expect(demoted.toggleAutoRotate).toHaveBeenCalledWith(false)
      expect(demoted.state.rotating).toBe(false)
      expect(promoted.setRotationRate).toHaveBeenCalledWith(0.5)
      expect(promoted.state.rotating).toBe(true)
      expect(pressed('tools-menu-autorotate')).toBe('true')
    })

    it('stops the spin, and says off, when the promoted panel lost its graphics', () => {
      // Handed to a panel that cannot draw, the spin froze every globe
      // while the button said on.
      const demoted = panel()
      const promoted = panel(false)
      promoted.state.lost = true
      demoted.state.rotating = true
      syncViewTogglesToPrimary(panels([demoted, promoted], promoted))

      expect(demoted.state.rotating).toBe(false)
      expect(promoted.state.rotating).toBe(false)
      expect(pressed('tools-menu-autorotate')).toBe('false')
    })

    it('leaves the borders flag VR reads alone when the promoted panel lost its graphics', async () => {
      // It draws nothing until a reload, which says nothing about the
      // visitor's preference.
      const { getBordersVisible } = await import('../utils/viewPreferences')
      setViewToggle('borders', true, panels([panel()]))
      expect(getBordersVisible()).toBe(true)

      const dead = panel(false)
      dead.state.lost = true
      syncViewTogglesToPrimary(panels([dead]))
      expect(pressed('tools-menu-borders')).toBe('false')
      expect(getBordersVisible()).toBe(true)
    })

    it('leaves auto-rotate off when nothing spins', () => {
      syncToolsMenuState({ autoRotate: true })
      const all = [panel(), panel()]
      syncViewTogglesToPrimary(panels(all, all[1]))
      expect(all[1].setRotationRate).not.toHaveBeenCalled()
      expect(pressed('tools-menu-autorotate')).toBe('false')
    })
  })

  describe('resetViewToggles', () => {
    it('turns everything off on every panel and the buttons with it', async () => {
      const { getBordersVisible } = await import('../utils/viewPreferences')
      choose(true)
      syncToolsMenuState({ autoRotate: true })
      const all = [panel(), panel()]
      for (const p of all) Object.assign(p.state, { labels: true, borders: true, terrain: true })
      all[0].state.rotating = true
      setViewToggle('borders', true, panels(all))
      expect(getBordersVisible()).toBe(true)

      resetViewToggles(panels(all))

      for (const p of all) {
        expect(p.state).toMatchObject({ labels: false, borders: false, terrain: false, rotating: false })
      }
      for (const c of VIEW_TOGGLE_CASES) expect(pressed(c.buttonId)).toBe('false')
      // Home stops the spin it says is off.
      expect(all[0].toggleAutoRotate).toHaveBeenCalledWith(false)
      expect(pressed('tools-menu-autorotate')).toBe('false')
      expect(getBordersVisible()).toBe(false)
    })

    it('leaves a button on when the primary could not turn it off', () => {
      const p = panel()
      Object.assign(p.state, { labels: true, borders: true, terrain: true, parsed: false })
      resetViewToggles(panels([p]))
      for (const c of VIEW_TOGGLE_CASES) expect(pressed(c.buttonId)).toBe('true')
    })
  })
})

describe('toolsMenuUI — changes made outside a press send no settings_changed', () => {
  // `settings_changed` reports the visitor's own changes. A tour, Orbit,
  // Home, a new panel and a promoted one change the toggles silently;
  // putting `emitSetting` where the buttons are set would turn each of
  // them into a visitor's row without failing any other test.
  it('sends nothing for setViewToggle, seeding, promotion and Home, then one row for a press', async () => {
    const emitterMod = await import('../analytics/emitter')
    const { setTier } = await import('../analytics/config')
    localStorage.clear()
    emitterMod.resetForTests()
    setTier('essential')

    const vm = makeViewports(2)
    initToolsMenu(vm as any)
    const listeners: Array<() => void> = []
    const seeded = {
      ...makeRenderer(),
      onceStyleParsed: (fn: () => void) => { listeners.push(fn) },
    }
    const settings = () => emitterMod.__peek().filter((e) => e.event_type === 'settings_changed')

    setViewToggle('labels', true, vm as any)
    setViewToggle('borders', true, vm as any)
    setViewToggle('terrain', true, vm as any)
    seedPanelViewToggles(seeded as any)
    for (const fn of listeners.splice(0)) fn()
    vm.renderers[1].toggleAutoRotate(true)
    vm.getPrimary.mockReturnValue(vm.renderers[0])
    syncViewTogglesToPrimary(vm as any)
    resetViewToggles(vm as any)
    syncAutoRotateButton(true)

    // Each path did its work, so the silence is not a no-op's.
    expect(seeded.toggleLabels).toHaveBeenCalledWith(true)
    expect(vm.renderers[0].toggleAutoRotate).toHaveBeenCalledWith(false)
    expect(settings()).toHaveLength(0)

    // The positive anchor: a press on the same emitter is one row.
    ;(document.getElementById('tools-menu-labels') as HTMLButtonElement).click()
    expect(settings()).toHaveLength(1)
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

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

/**
 * Tests for ViewportManager.
 *
 * MapRenderer pulls in MapLibre which requires WebGL — not available
 * in happy-dom. We mock it with a minimal fake whose `getMap()` returns
 * an EventEmitter-ish stub we can drive directly. That gives us enough
 * to verify layout transitions, camera mirroring, and the re-entrancy
 * guard without booting a real map.
 *
 * Everything the mock factory needs is declared inside `vi.hoisted()`
 * so it's available at the time vitest hoists the `vi.mock()` call
 * above ordinary module-level declarations.
 */

// ---------------------------------------------------------------------------
// Hoisted fakes (shared between the vi.mock factory and the tests)
// ---------------------------------------------------------------------------

const { FakeMapRenderer, mockState } = vi.hoisted(() => {
  class FakeMap {
    camera = {
      center: { lng: 0, lat: 0 },
      zoom: 2.3,
      bearing: 0,
      pitch: 0,
    }
    moveListeners: Array<(e?: unknown) => void> = []
    /** Every other listener, by event, so a test can fire a person's
     *  press or move the way MapLibre would. */
    listeners = new Map<string, Array<(e: unknown) => void>>()
    /** The `eventData` of each `jumpTo`, in order. */
    jumpEventData: unknown[] = []

    on(event: string, cb: (e?: unknown) => void): FakeMap {
      if (event === 'move') this.moveListeners.push(cb)
      else this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb])
      return this
    }
    off(event: string, cb: (e?: unknown) => void): FakeMap {
      if (event === 'move') {
        this.moveListeners = this.moveListeners.filter((l) => l !== cb)
      } else {
        this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l !== cb))
      }
      return this
    }
    fire(event: string, e: unknown = {}): void {
      for (const cb of this.listeners.get(event) ?? []) cb(e)
      const once = this.onceListeners.get(event) ?? []
      this.onceListeners.delete(event)
      for (const cb of once) cb()
    }
    /** `once` listeners, by event, run and dropped by the next `fire`. */
    onceListeners = new Map<string, Array<() => void>>()
    once(event: string, cb: () => void): FakeMap {
      this.onceListeners.set(event, [...(this.onceListeners.get(event) ?? []), cb])
      return this
    }
    getCenter() { return this.camera.center }
    getZoom() { return this.camera.zoom }
    getBearing() { return this.camera.bearing }
    getPitch() { return this.camera.pitch }
    jumpTo(state: {
      center?: { lng: number; lat: number }
      zoom?: number
      bearing?: number
      pitch?: number
    }, eventData?: unknown) {
      this.jumpEventData.push(eventData)
      if (state.center) this.camera.center = state.center
      if (typeof state.zoom === 'number') this.camera.zoom = state.zoom
      if (typeof state.bearing === 'number') this.camera.bearing = state.bearing
      if (typeof state.pitch === 'number') this.camera.pitch = state.pitch
      // jumpTo fires 'move' — real-world behaviour that
      // ViewportManager's syncLock must guard against.
      for (const cb of this.moveListeners) cb(eventData)
    }
    resize() {}
    remove() {}
  }

  class FakeMapRenderer {
    _map = new FakeMap()
    /** The context-loss callback the manager wired in, captured so a
     *  test can fire it the way MapLibre would. Ignoring `options` here
     *  is what let the whole `onContextLost` bridge go uncovered:
     *  deleting the manager's wiring left the suite green. */
    onContextLost: (() => void) | null = null
    /** The auto-rotate callback the manager wired in, likewise. */
    onAutoRotateStopped: (() => void) | null = null
    /** Calls the manager made to stop this globe's rotation. */
    interrupts = 0
    interruptAutoRotate() { this.interrupts++ }
    /** The canvas name the manager last set. */
    description = ''
    setCanvasDescription(text: string) { this.description = text }
    onTerrainChange: (() => void) | null = null
    init(_container: HTMLElement, options?: { canvasId?: string; onContextLost?: () => void; onAutoRotateStopped?: () => void; onTerrainChange?: () => void }) {
      this.onContextLost = options?.onContextLost ?? null
      this.onAutoRotateStopped = options?.onAutoRotateStopped ?? null
      this.onTerrainChange = options?.onTerrainChange ?? null
    }
    getMap(): FakeMap { return this._map }
    dispose() {}
  }

  const mockState = { activeRenderer: null as FakeMapRenderer | null }
  return { FakeMapRenderer, mockState }
})

// Type alias for FakeMapRenderer instances — the class binding from
// `vi.hoisted()` is a value, not a type, so use `InstanceType` for casts.
type FakeMapRendererInstance = InstanceType<typeof FakeMapRenderer>

// ---------------------------------------------------------------------------
// Mock mapRenderer module
// ---------------------------------------------------------------------------

// Announcements are asserted as calls, synchronously: what the shared
// live region does with them (one frame, gathered) is its own test's.
const { announcePolite } = vi.hoisted(() => ({ announcePolite: vi.fn() }))
vi.mock('../ui/domUtils', () => ({ announcePolite }))

vi.mock('./mapRenderer', () => ({
  CAMERA_SYNC_EVENT: { terravizCameraSync: true },
  // As the real one: the spin mark carried on beside the sync mark.
  cameraSyncEventFor: (source?: Record<string, unknown>) => source?.terravizAutoRotate === true
    ? { terravizCameraSync: true, terravizAutoRotate: true }
    : { terravizCameraSync: true },
  MapRenderer: FakeMapRenderer,
  setActiveMapRenderer: vi.fn((r: FakeMapRendererInstance | null) => {
    mockState.activeRenderer = r
  }),
  getActiveMapRenderer: vi.fn(() => mockState.activeRenderer),
}))

// ---------------------------------------------------------------------------
// Imports after mocks
// ---------------------------------------------------------------------------

import { ViewportManager, activePanelAnnouncement, clampLayoutToPanelBudget, globeLabel, markIndicatorNotice } from './viewportManager'
import { setActiveMapRenderer } from './mapRenderer'

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeGrid(): HTMLDivElement {
  const grid = document.createElement('div')
  grid.id = 'map-grid'
  document.body.appendChild(grid)
  return grid
}

beforeEach(() => {
  document.body.innerHTML = ''
  announcePolite.mockClear()
  mockState.activeRenderer = null
  ;(setActiveMapRenderer as unknown as ReturnType<typeof vi.fn>).mockClear()
})

afterEach(() => {
  document.body.innerHTML = ''
})

// ---------------------------------------------------------------------------
// init & layout
// ---------------------------------------------------------------------------

describe('ViewportManager.init', () => {
  it('creates one viewport for layout "1"', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')

    expect(vm.getLayout()).toBe('1')
    expect(vm.getAll()).toHaveLength(1)
    expect(grid.querySelectorAll('.map-viewport')).toHaveLength(1)
    vm.dispose()
  })

  it('creates two viewports for layout "2h"', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    expect(vm.getAll()).toHaveLength(2)
    expect(grid.querySelectorAll('.map-viewport')).toHaveLength(2)
    expect(grid.style.gridTemplate).toContain('1fr 1fr')
    vm.dispose()
  })

  it('creates four viewports for layout "4"', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')

    expect(vm.getAll()).toHaveLength(4)
    expect(grid.querySelectorAll('.map-viewport')).toHaveLength(4)
    vm.dispose()
  })

  it('sets data-layout on the grid element', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2v')

    expect(grid.getAttribute('data-layout')).toBe('2v')
    vm.dispose()
  })

  it('registers the primary renderer via setActiveMapRenderer', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')

    expect(setActiveMapRenderer).toHaveBeenCalled()
    expect(vm.getPrimary()).not.toBeNull()
    vm.dispose()
  })
})

describe('ViewportManager.setLayout', () => {
  it('adds viewports when growing from 1 to 4', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')
    expect(vm.getAll()).toHaveLength(1)

    vm.setLayout('4')
    expect(vm.getAll()).toHaveLength(4)
    expect(grid.querySelectorAll('.map-viewport')).toHaveLength(4)
    expect(vm.getLayout()).toBe('4')
    vm.dispose()
  })

  it('removes viewports when shrinking from 4 to 1', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')
    expect(vm.getAll()).toHaveLength(4)

    vm.setLayout('1')
    expect(vm.getAll()).toHaveLength(1)
    expect(grid.querySelectorAll('.map-viewport')).toHaveLength(1)
    vm.dispose()
  })

  it('is a no-op when the layout is already current', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')
    const rendererBefore = vm.getPrimary()

    vm.setLayout('2h')
    expect(vm.getPrimary()).toBe(rendererBefore)
    vm.dispose()
  })

  it('clamps primaryIndex when shrinking past the current primary', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')
    vm.promoteToPrimary(3)
    expect(vm.getPrimaryIndex()).toBe(3)

    vm.setLayout('1')
    expect(vm.getPrimaryIndex()).toBe(0)
    vm.dispose()
  })
})

// ---------------------------------------------------------------------------
// Camera sync
// ---------------------------------------------------------------------------

describe('ViewportManager camera sync', () => {
  it('mirrors camera state from source to all siblings', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')

    const all = vm.getAll()
    const source = (all[0] as unknown as FakeMapRendererInstance).getMap()

    // Move the source — jumpTo fires 'move' on itself, ViewportManager
    // mirrors to siblings.
    source.jumpTo({ center: { lng: 42, lat: -17 }, zoom: 5.5, bearing: 30, pitch: 45 })

    for (let i = 1; i < all.length; i++) {
      const sib = (all[i] as unknown as FakeMapRendererInstance).getMap()
      expect(sib.getCenter()).toEqual({ lng: 42, lat: -17 })
      expect(sib.getZoom()).toBe(5.5)
      expect(sib.getBearing()).toBe(30)
      expect(sib.getPitch()).toBe(45)
    }
    vm.dispose()
  })

  it('does not recurse on sibling jumpTo events (syncLock re-entrancy guard)', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    const all = vm.getAll()
    const sourceMap = (all[0] as unknown as FakeMapRendererInstance).getMap()
    const siblingMap = (all[1] as unknown as FakeMapRendererInstance).getMap()

    // Count how many times sibling.jumpTo is called during a single
    // source move. Without the syncLock it would recurse and fire
    // many times (or stack-overflow). With the guard it should fire
    // exactly once.
    const origJumpTo = siblingMap.jumpTo.bind(siblingMap)
    const spy = vi.fn((state: Parameters<typeof origJumpTo>[0]) => origJumpTo(state))
    siblingMap.jumpTo = spy

    sourceMap.jumpTo({ center: { lng: 10, lat: 20 }, zoom: 4, bearing: 0, pitch: 0 })

    expect(spy).toHaveBeenCalledTimes(1)
    vm.dispose()
  })

  it('is a no-op in single-viewport mode', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')

    const source = (vm.getAll()[0] as unknown as FakeMapRendererInstance).getMap()
    // Should not throw — no siblings to mirror to
    expect(() => source.jumpTo({ center: { lng: 1, lat: 2 }, zoom: 3, bearing: 0, pitch: 0 }))
      .not.toThrow()
    vm.dispose()
  })
})

// ---------------------------------------------------------------------------
// Primary management
// ---------------------------------------------------------------------------

describe('ViewportManager.promoteToPrimary', () => {
  it('updates primaryIndex and the active renderer slot', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')
    const initialCalls = (setActiveMapRenderer as unknown as ReturnType<typeof vi.fn>).mock.calls.length

    vm.promoteToPrimary(1)
    expect(vm.getPrimaryIndex()).toBe(1)
    expect((setActiveMapRenderer as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(initialCalls)
    vm.dispose()
  })

  it('warns and ignores out-of-range indices', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.promoteToPrimary(99)
    expect(vm.getPrimaryIndex()).toBe(0)
    vm.dispose()
  })

  it('is a no-op when promoting the current primary', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')
    const before = (setActiveMapRenderer as unknown as ReturnType<typeof vi.fn>).mock.calls.length

    vm.promoteToPrimary(0)
    expect((setActiveMapRenderer as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before)
    vm.dispose()
  })
})

// ---------------------------------------------------------------------------
// Callbacks
// ---------------------------------------------------------------------------

describe('ViewportManager auto-rotate and camera sync', () => {
  const renderers = (vm: ViewportManager) =>
    vm.getAll() as unknown as FakeMapRendererInstance[]

  it('marks the moves that keep a panel in step, so the panel does not report them as its own', () => {
    const vm = new ViewportManager()
    vm.init(makeGrid(), '4')
    const [first, ...siblings] = renderers(vm)
    for (const r of siblings) r.getMap().jumpEventData.length = 0
    first.getMap().camera.zoom = 4
    for (const cb of first.getMap().moveListeners) cb()
    for (const r of siblings) {
      expect(r.getMap().jumpEventData).toEqual([{ terravizCameraSync: true }])
    }
    vm.dispose()
  })

  it('carries auto-rotation’s mark on to the panels kept in step, so none counts the spin as a chosen view', () => {
    const vm = new ViewportManager()
    vm.init(makeGrid(), '2h')
    const [first, second] = renderers(vm)
    second.getMap().jumpEventData.length = 0
    first.getMap().camera.center = { lng: -40, lat: 10 }
    for (const cb of first.getMap().moveListeners) cb({ terravizAutoRotate: true })
    expect(second.getMap().jumpEventData).toEqual([{ terravizCameraSync: true, terravizAutoRotate: true }])
    // A person's or a tour's move after it carries the sync mark alone.
    second.getMap().jumpEventData.length = 0
    first.getMap().camera.center = { lng: -50, lat: 10 }
    for (const cb of first.getMap().moveListeners) cb({ originalEvent: {} })
    expect(second.getMap().jumpEventData).toEqual([{ terravizCameraSync: true }])
    vm.dispose()
  })

  it('marks the move that gives a new panel the primary’s camera', () => {
    const vm = new ViewportManager()
    vm.init(makeGrid(), '1')
    const [primary] = renderers(vm)
    primary.getMap().camera = { center: { lng: 30, lat: 40 }, zoom: 4, bearing: 10, pitch: 20 }
    vm.setLayout('2h')
    const added = renderers(vm)[1].getMap()
    added.jumpEventData.length = 0
    added.fire('load')
    expect(added.jumpEventData).toEqual([{ terravizCameraSync: true }])
    expect(added.camera).toEqual({ center: { lng: 30, lat: 40 }, zoom: 4, bearing: 10, pitch: 20 })
    vm.dispose()
  })

  it('stops rotation on every other panel when a person presses or moves one', () => {
    const vm = new ViewportManager()
    vm.init(makeGrid(), '4')
    const all = renderers(vm)
    const moved = all[2]
    const others = () => all.filter((r) => r !== moved).map((r) => r.interrupts)

    moved.getMap().fire('mousedown')
    // Whichever globe rotates, not only the primary.
    expect(others()).toEqual([1, 1, 1])
    // The panel moved handles its own rotation.
    expect(moved.interrupts).toBe(0)

    moved.getMap().fire('touchstart')
    expect(others()).toEqual([2, 2, 2])
    // The wheel, on its own event: its movestart comes a frame late.
    moved.getMap().fire('wheel', { originalEvent: new WheelEvent('wheel') })
    expect(others()).toEqual([3, 3, 3])
    // A key: a move that carries a person's event.
    moved.getMap().fire('movestart', { originalEvent: new KeyboardEvent('keydown') })
    expect(others()).toEqual([4, 4, 4])
    // A move made by sync, a tour or the spin itself carries none.
    moved.getMap().fire('movestart', {})
    expect(others()).toEqual([4, 4, 4])
    expect(moved.interrupts).toBe(0)
    vm.dispose()
  })

  it('stops listening for a person on a panel that goes away', () => {
    const vm = new ViewportManager()
    vm.init(makeGrid(), '2h')
    const [primary, sibling] = renderers(vm)
    const map = sibling.getMap()
    vm.setLayout('1')
    map.fire('mousedown')
    map.fire('wheel')
    map.fire('movestart', { originalEvent: new KeyboardEvent('keydown') })
    expect(primary.interrupts).toBe(0)
    vm.dispose()
  })
})

describe('ViewportManager callbacks', () => {
  it('passes on a stop of auto-rotate from any panel', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    const onAutoRotateStopped = vi.fn()
    vm.init(grid, '2h', { onAutoRotateStopped })
    ;(vm.getRendererAt(1) as unknown as FakeMapRendererInstance).onAutoRotateStopped?.()
    expect(onAutoRotateStopped).toHaveBeenCalledOnce()
    vm.dispose()
  })

  it('passes on a terrain change with the panel it came from', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    const onTerrainChange = vi.fn()
    vm.init(grid, '2h', { onTerrainChange })
    ;(vm.getRendererAt(1) as unknown as FakeMapRendererInstance).onTerrainChange?.()
    expect(onTerrainChange).toHaveBeenCalledWith(1)
    vm.dispose()
  })

  it('fires onLayoutChange when panel count grows', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    const onLayoutChange = vi.fn()
    vm.init(grid, '1', { onLayoutChange })
    expect(onLayoutChange).not.toHaveBeenCalled()

    vm.setLayout('4')
    expect(onLayoutChange).toHaveBeenCalledWith(4, 1)
    vm.dispose()
  })

  it('fires onLayoutChange when panel count shrinks', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    const onLayoutChange = vi.fn()
    vm.init(grid, '4', { onLayoutChange })

    vm.setLayout('2h')
    expect(onLayoutChange).toHaveBeenCalledWith(2, 4)
    vm.dispose()
  })

  it('does not fire onLayoutChange when count stays the same', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    const onLayoutChange = vi.fn()
    vm.init(grid, '2h', { onLayoutChange })

    vm.setLayout('2v')
    expect(onLayoutChange).not.toHaveBeenCalled()
    vm.dispose()
  })

  it('fires onPrimaryChange on promoteToPrimary', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    const onPrimaryChange = vi.fn()
    vm.init(grid, '2h', { onPrimaryChange })
    expect(onPrimaryChange).not.toHaveBeenCalled()

    vm.promoteToPrimary(1)
    expect(onPrimaryChange).toHaveBeenCalledWith(1, 0)
    vm.dispose()
  })

  it('fires onPrimaryChange when setLayout clamps the primary', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    const onPrimaryChange = vi.fn()
    vm.init(grid, '4', { onPrimaryChange })
    vm.promoteToPrimary(3)
    onPrimaryChange.mockClear()

    vm.setLayout('1')
    expect(onPrimaryChange).toHaveBeenCalledWith(0, 3)
    vm.dispose()
  })
})

// ---------------------------------------------------------------------------
// Primary indicator UI
// ---------------------------------------------------------------------------

describe('ViewportManager primary indicator', () => {
  it('creates a numbered indicator button per panel', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')

    const indicators = grid.querySelectorAll('.viewport-indicator')
    expect(indicators).toHaveLength(4)
    expect(indicators[0].textContent).toBe('1')
    expect(indicators[3].textContent).toBe('4')
    expect(indicators[1].getAttribute('aria-label')).toBe('Make panel 2 the active panel')
    expect(indicators[1].getAttribute('title')).toBe('Make panel 2 the active panel')
    // Which one is active is a state, not a pressed command.
    expect(indicators[0].getAttribute('aria-current')).toBe('true')
    expect(indicators[1].hasAttribute('aria-current')).toBe(false)
    expect(indicators[0].hasAttribute('aria-pressed')).toBe(false)
    vm.promoteToPrimary(1)
    expect(indicators[0].hasAttribute('aria-current')).toBe(false)
    expect(indicators[1].getAttribute('aria-current')).toBe('true')
    vm.dispose()
  })

  it('marks only the primary panel with is-primary class', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')

    const primaryPanels = grid.querySelectorAll('.map-viewport.is-primary')
    expect(primaryPanels).toHaveLength(1)
    expect((primaryPanels[0] as HTMLElement).dataset.viewportIndex).toBe('0')
    vm.dispose()
  })

  it('hides indicator buttons in single-viewport mode', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')

    const indicator = grid.querySelector('.viewport-indicator') as HTMLElement
    expect(indicator.style.display).toBe('none')
    vm.dispose()
  })

  it('shows indicator buttons in multi-viewport mode', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    const indicators = grid.querySelectorAll('.viewport-indicator') as NodeListOf<HTMLElement>
    for (const ind of indicators) {
      expect(ind.style.display).not.toBe('none')
    }
    vm.dispose()
  })

  it('promotes to primary when a non-primary indicator is clicked', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')
    expect(vm.getPrimaryIndex()).toBe(0)

    const indicators = grid.querySelectorAll('.viewport-indicator')
    ;(indicators[1] as HTMLButtonElement).click()

    expect(vm.getPrimaryIndex()).toBe(1)
    vm.dispose()
  })

  it('moves the is-primary class after promoteToPrimary', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.promoteToPrimary(1)
    const primaryPanels = grid.querySelectorAll('.map-viewport.is-primary')
    expect(primaryPanels).toHaveLength(1)
    expect((primaryPanels[0] as HTMLElement).dataset.viewportIndex).toBe('1')
    vm.dispose()
  })

  it('toggles indicator is-primary state after layout change clamps primary', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')
    vm.promoteToPrimary(3)

    vm.setLayout('1')
    const indicator = grid.querySelector('.viewport-indicator') as HTMLElement
    expect(indicator.classList.contains('is-primary')).toBe(true)
    // Single-view: hidden anyway
    expect(indicator.style.display).toBe('none')
    vm.dispose()
  })
})

// ---------------------------------------------------------------------------
// Disposal
// ---------------------------------------------------------------------------

describe('ViewportManager.dispose', () => {
  it('removes all viewport DOM nodes and clears the active slot', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')
    expect(grid.querySelectorAll('.map-viewport')).toHaveLength(4)

    vm.dispose()
    expect(grid.querySelectorAll('.map-viewport')).toHaveLength(0)
    expect(setActiveMapRenderer).toHaveBeenLastCalledWith(null)
  })
})

// ---------------------------------------------------------------------------
// clampLayoutToPanelBudget — the phone video-decode cap (terraviz#230)
// ---------------------------------------------------------------------------

describe('clampLayoutToPanelBudget', () => {
  it('passes a layout the budget already covers straight through', () => {
    expect(clampLayoutToPanelBudget('4', 4, false)).toBe('4')
    expect(clampLayoutToPanelBudget('2h', 2, false)).toBe('2h')
    expect(clampLayoutToPanelBudget('1', 2, true)).toBe('1')
  })

  it('reduces four globes to two when the budget is two', () => {
    // The crash case: a tour asks for four without knowing the device.
    expect(clampLayoutToPanelBudget('4', 2, true)).toBe('2v')
    expect(clampLayoutToPanelBudget('4', 2, false)).toBe('2h')
  })

  it('stacks on a portrait phone and splits side-by-side in landscape', () => {
    // Orientation decides whether two panels are usable at all: stacked
    // in portrait gives each globe the full width, where side-by-side
    // would leave it under 200px.
    expect(clampLayoutToPanelBudget('4', 2, true)).toBe('2v')
    expect(clampLayoutToPanelBudget('4', 2, false)).toBe('2h')
  })

  it('falls to a single globe when even two are too many', () => {
    expect(clampLayoutToPanelBudget('4', 1, true)).toBe('1')
    expect(clampLayoutToPanelBudget('2v', 1, false)).toBe('1')
  })

  it('never reduces a two-panel layout under a two-panel budget', () => {
    // Both 2h and 2v cost two decoders, so neither should be rewritten
    // into the other just because the budget is exactly two.
    expect(clampLayoutToPanelBudget('2v', 2, false)).toBe('2v')
    expect(clampLayoutToPanelBudget('2h', 2, true)).toBe('2h')
  })
})

// ---------------------------------------------------------------------------
// setPanelTimeNotice
// ---------------------------------------------------------------------------

describe('ViewportManager.setPanelTimeNotice', () => {
  it('mounts a notice naming the date the panel is actually showing', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelTimeNotice(1, 'Mar 2, 2026')

    const notices = grid.querySelectorAll('.panel-time-notice')
    expect(notices).toHaveLength(1)
    // The date has to survive into the rendered text — the whole point
    // is telling the viewer which moment this panel is on instead.
    expect(notices[0].textContent).toContain('Mar 2, 2026')
    vm.dispose()
  })

  it('reads a notice out through the page\'s live region, named by panel, once per text', () => {
    // A region created with its text already in it is not announced,
    // and the notice is created the moment it is needed, so it is not
    // a live region itself.
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelTimeNotice(1, 'Mar 2, 2026')
    expect(grid.querySelector('.panel-time-notice')!.hasAttribute('role')).toBe(false)
    // Spoken, it says what the ribbon's place beside the label says.
    expect(announcePolite.mock.calls).toEqual([
      ['Panel 2: Showing Mar 2, 2026, not the date on the time label'],
    ])

    // The same notice found again by a later check is not read twice.
    vm.setPanelTimeNotice(1, 'Mar 2, 2026')
    expect(announcePolite).toHaveBeenCalledTimes(1)

    // A new date is news, and so is a different notice.
    vm.setPanelTimeNotice(1, 'Mar 3, 2026')
    vm.setPanelStreamNotice(1, true)
    expect(announcePolite.mock.calls.slice(1)).toEqual([
      ['Panel 2: Showing Mar 3, 2026, not the date on the time label'],
      ['Panel 2: Stopped updating'],
    ])
    vm.dispose()
  })

  it('reads a notice again once it has cleared and come back', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')
    vm.setPanelTimeNotice(1, 'Mar 2, 2026')
    vm.setPanelTimeNotice(1, null)
    vm.setPanelTimeNotice(1, 'Mar 2, 2026')
    expect(announcePolite).toHaveBeenCalledTimes(2)
    vm.dispose()
  })

  it('reads every panel\'s notice raised in one pass, and a lone globe\'s without a number', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')
    vm.setPanelTimeNotice(1, 'Mar 2, 2026')
    vm.setPanelTimeNotice(3, 'Mar 4, 2026')
    expect(announcePolite.mock.calls.map(([m]) => m)).toEqual([
      'Panel 2: Showing Mar 2, 2026, not the date on the time label',
      'Panel 4: Showing Mar 4, 2026, not the date on the time label',
    ])
    vm.dispose()

    announcePolite.mockClear()
    const solo = new ViewportManager()
    solo.init(makeGrid(), '1')
    solo.markPanelDisplayLost(0)
    expect(announcePolite.mock.calls).toEqual([['Graphics reset. Reload to restore.']])
    solo.dispose()
  })

  it('shows a panel out of range in words, without reading it out as it plays', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')
    vm.setOutOfRange(1, true)
    const panel = grid.querySelectorAll('.map-viewport')[1]
    const notice = panel.querySelector('.panel-time-notice')!
    expect(panel.classList.contains('out-of-range')).toBe(true)
    expect(notice.textContent).toBe('No data for current time')
    expect(notice.classList.contains('hidden')).toBe(false)
    expect(announcePolite).not.toHaveBeenCalled()

    // A failure outranks it, and is read.
    vm.setPanelStreamNotice(1, true)
    expect(notice.textContent).toBe('Stopped updating')
    expect(announcePolite).toHaveBeenCalledOnce()

    vm.setPanelStreamNotice(1, false)
    vm.setOutOfRange(1, false)
    expect(panel.classList.contains('out-of-range')).toBe(false)
    expect(notice.classList.contains('hidden')).toBe(true)
    vm.dispose()
  })

  it('says a panel shows a volume\'s 2D companion, read once, below every notice that says the panel is wrong', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')
    vm.setPanelVolumeNotice(1, true)
    const panel = grid.querySelectorAll('.map-viewport')[1]
    const notice = panel.querySelector('.panel-time-notice')!
    expect(notice.textContent).toBe('3D view unavailable. Showing 2D map.')
    expect(notice.classList.contains('hidden')).toBe(false)
    expect(announcePolite.mock.calls).toEqual([
      ["Panel 2: The 3D view could not be shown. Showing the dataset's 2D map instead."],
    ])
    vm.setPanelVolumeNotice(1, true)
    expect(announcePolite).toHaveBeenCalledOnce()

    // A wrong date outranks it, and it comes back once that clears.
    vm.setPanelTimeNotice(1, 'Mar 2, 2026')
    expect(notice.textContent).toContain('Mar 2, 2026')
    vm.setPanelTimeNotice(1, null)
    expect(notice.textContent).toBe('3D view unavailable. Showing 2D map.')

    vm.setPanelVolumeNotice(1, false)
    expect(notice.classList.contains('hidden')).toBe(true)
    vm.dispose()
  })

  it('reads a panel out of range once when playback pauses, and again after it leaves and returns', () => {
    const vm = new ViewportManager()
    vm.init(makeGrid(), '2h')
    // Not out of range: nothing to read, since nothing says so on screen.
    vm.sayOutOfRange(1, '1 Jan 2020')
    expect(announcePolite).not.toHaveBeenCalled()

    vm.setOutOfRange(1, true)
    vm.sayOutOfRange(1, '1 Jan 2020')
    vm.sayOutOfRange(1, '1 Jan 2020')
    expect(announcePolite.mock.calls).toEqual([
      ['Panel 2: No data for the date on the time label. Showing 1 Jan 2020, the nearest date it has.'],
    ])

    // Played back into range and out again, then paused: read again.
    vm.setOutOfRange(1, false)
    vm.setOutOfRange(1, true)
    vm.sayOutOfRange(1, '1 Jan 2020')
    expect(announcePolite).toHaveBeenCalledTimes(2)
    // Paused again on the other boundary: a new date is read.
    vm.sayOutOfRange(1, '31 Dec 2020')
    expect(announcePolite).toHaveBeenCalledTimes(3)

    // A failure outranks it on screen, so it is not what is read.
    announcePolite.mockClear()
    vm.setPanelStreamNotice(1, true)
    announcePolite.mockClear()
    vm.sayOutOfRange(1, '1 Jan 2020')
    expect(announcePolite).not.toHaveBeenCalled()
    vm.dispose()
  })

  it('reuses the element and rewrites the date on a later call', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelTimeNotice(1, 'Mar 2, 2026')
    vm.setPanelTimeNotice(1, 'Mar 3, 2026')

    expect(grid.querySelectorAll('.panel-time-notice')).toHaveLength(1)
    expect(grid.querySelector('.panel-time-notice')!.textContent).toContain('Mar 3, 2026')
    vm.dispose()
  })

  it('hides on null without discarding the element', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelTimeNotice(1, 'Mar 2, 2026')
    vm.setPanelTimeNotice(1, null)

    const notice = grid.querySelector('.panel-time-notice')!
    expect(notice.classList.contains('hidden')).toBe(true)
    vm.dispose()
  })

  it('is inert for a slot that does not exist', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')

    // Teardown clears notices across every slot the previous layout had,
    // so this is reached routinely rather than exceptionally.
    expect(() => vm.setPanelTimeNotice(3, null)).not.toThrow()
    expect(() => vm.setPanelTimeNotice(3, 'Mar 2, 2026')).not.toThrow()
    expect(grid.querySelectorAll('.panel-time-notice')).toHaveLength(0)
    vm.dispose()
  })
})

// ---------------------------------------------------------------------------
// setPanelLegend
// ---------------------------------------------------------------------------

describe('ViewportManager.setPanelLegend', () => {
  it('creates a .panel-legend button on first call with a legendLink', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelLegend(0, 'https://example.com/legend.png', { title: 'Chlorophyll' })

    const legend = grid.querySelectorAll('.panel-legend')
    expect(legend).toHaveLength(1)
    const img = legend[0].querySelector('img') as HTMLImageElement
    expect(img.src).toBe('https://example.com/legend.png')
    expect((legend[0] as HTMLButtonElement).getAttribute('aria-label')).toBe('Enlarge the legend for Chlorophyll')
    // The button carries the name; the picture would only repeat it.
    expect(img.alt).toBe('')
    vm.dispose()
  })

  it('reuses the same element on subsequent calls and updates the src', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelLegend(0, 'https://example.com/first.png')
    vm.setPanelLegend(0, 'https://example.com/second.png')

    const legends = grid.querySelectorAll('.panel-legend')
    expect(legends).toHaveLength(1)
    const img = legends[0].querySelector('img') as HTMLImageElement
    expect(img.src).toBe('https://example.com/second.png')
    vm.dispose()
  })

  it('hides the legend element when called with null', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelLegend(0, 'https://example.com/legend.png')
    const legend = grid.querySelector('.panel-legend') as HTMLElement
    expect(legend.classList.contains('hidden')).toBe(false)

    vm.setPanelLegend(0, null)
    expect(legend.classList.contains('hidden')).toBe(true)
    vm.dispose()
  })

  it('is a no-op when called with null and no legend exists', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    expect(() => vm.setPanelLegend(0, null)).not.toThrow()
    expect(grid.querySelectorAll('.panel-legend')).toHaveLength(0)
    vm.dispose()
  })

  it('invokes the onClick callback when the legend button is clicked', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    const onClick = vi.fn()
    vm.setPanelLegend(0, 'https://example.com/legend.png', { onClick })

    const legend = grid.querySelector('.panel-legend') as HTMLButtonElement
    legend.click()
    expect(onClick).toHaveBeenCalledTimes(1)
    // The button is handed over so the legend modal can return focus to
    // it: a mouse click does not focus a button in Safari.
    expect(onClick).toHaveBeenCalledWith(legend)
    vm.dispose()
  })

  it('cancels a held key\'s repeats, so closing the modal onto it cannot reopen it', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')
    vm.setPanelLegend(0, 'https://example.com/legend.png', { onClick: vi.fn() })

    const legend = grid.querySelector('.panel-legend') as HTMLButtonElement
    const press = (key: string, repeat: boolean) => {
      const ev = new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true })
      legend.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    // A native button clicks on each repeated Enter; cancelling the
    // keydown is what stops it. The first press is left alone.
    expect(press('Enter', true)).toBe(true)
    expect(press(' ', true)).toBe(true)
    expect(press('Enter', false)).toBe(false)
    // A fresh Space keydown is what makes a button active for the click
    // on keyup, so cancelling it would lose the press.
    expect(press(' ', false)).toBe(false)
    expect(press('Tab', true)).toBe(false)
    vm.dispose()
  })

  it('uses the latest onClick handler after a second setPanelLegend call', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    const firstHandler = vi.fn()
    const secondHandler = vi.fn()
    vm.setPanelLegend(0, 'https://example.com/a.png', { onClick: firstHandler })
    vm.setPanelLegend(0, 'https://example.com/b.png', { onClick: secondHandler })

    const legend = grid.querySelector('.panel-legend') as HTMLButtonElement
    legend.click()
    expect(firstHandler).not.toHaveBeenCalled()
    expect(secondHandler).toHaveBeenCalledTimes(1)
    vm.dispose()
  })

  it('is a no-op for out-of-range slot indices', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    expect(() => vm.setPanelLegend(99, 'https://example.com/legend.png')).not.toThrow()
    expect(grid.querySelectorAll('.panel-legend')).toHaveLength(0)
    vm.dispose()
  })

  it('setAllLegendsVisible(false) hides every rendered legend', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')

    vm.setPanelLegend(0, 'https://example.com/a.png')
    vm.setPanelLegend(1, 'https://example.com/b.png')
    vm.setPanelLegend(2, 'https://example.com/c.png')

    vm.setAllLegendsVisible(false)
    for (const el of grid.querySelectorAll('.panel-legend')) {
      expect((el as HTMLElement).classList.contains('hidden')).toBe(true)
    }
    vm.dispose()
  })

  it('setAllLegendsVisible(true) shows only legends with a src', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')

    vm.setPanelLegend(0, 'https://example.com/a.png')
    // Panel 1 has no legend ever set — no element created
    vm.setAllLegendsVisible(true)
    const legend0 = grid.querySelectorAll('[data-viewport-index="0"] .panel-legend')[0] as HTMLElement
    expect(legend0.classList.contains('hidden')).toBe(false)
    vm.dispose()
  })
})

// ---------------------------------------------------------------------------
// The live panel budget (terraviz#230)
//
// `clampLayoutToPanelBudget` above is pure and tested in isolation. These
// cover the part that actually prevents the crash: that the manager
// consults the budget on both entry points a four-globe request can
// arrive through — `init` for a deep link, `setLayout` for a tour. Every
// other test in this file runs at the default desktop size, where the
// clamp is a no-op, so removing either call site would leave the pure
// tests passing and the tab crashing.
// ---------------------------------------------------------------------------

describe('ViewportManager panel budget', () => {
  const spies: Array<{ mockRestore(): void }> = []

  function stubViewport(width: number, height: number): void {
    spies.push(vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width))
    spies.push(vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height))
  }

  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore()
  })

  it('boots a deep-linked four-globe layout as two stacked on a portrait phone', () => {
    stubViewport(393, 852)
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')

    expect(vm.getLayout()).toBe('2v')
    expect(vm.getAll()).toHaveLength(2)
    expect(grid.querySelectorAll('.map-viewport')).toHaveLength(2)
    vm.dispose()
  })

  it('boots it as two side-by-side on the same phone rotated', () => {
    stubViewport(852, 393)
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')

    expect(vm.getLayout()).toBe('2h')
    expect(vm.getAll()).toHaveLength(2)
    vm.dispose()
  })

  it('reduces a tour four-globe request to two', () => {
    // The reported crash path: the tour asks for four without knowing
    // what it is running on.
    stubViewport(393, 852)
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')
    vm.setLayout('4', 'tour')

    expect(vm.getLayout()).toBe('2v')
    expect(vm.getAll()).toHaveLength(2)
    expect(grid.querySelectorAll('.map-viewport')).toHaveLength(2)
    vm.dispose()
  })

  it('honours four globes on a desktop through both paths', () => {
    stubViewport(1440, 900)
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '4')
    expect(vm.getAll()).toHaveLength(4)
    vm.dispose()

    const grid2 = makeGrid()
    const vm2 = new ViewportManager()
    vm2.init(grid2, '1')
    vm2.setLayout('4', 'tour')
    expect(vm2.getLayout()).toBe('4')
    expect(vm2.getAll()).toHaveLength(4)
    vm2.dispose()
  })
})

// ---------------------------------------------------------------------------
// Panel notices — a failed stream outranks a time mismatch
// ---------------------------------------------------------------------------

describe('ViewportManager panel notices', () => {
  it('shows the stream notice in place of a time mismatch', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelTimeNotice(1, 'Aug 5, 2026')
    const notice = grid.querySelectorAll('.map-viewport')[1].querySelector('.panel-time-notice')!
    expect(notice.textContent).toContain('Aug 5, 2026')

    // The failure explains the mismatch; showing the symptom over the
    // cause would be a downgrade.
    vm.setPanelStreamNotice(1, true)
    expect(notice.textContent).not.toContain('Aug 5, 2026')
    expect(notice.classList.contains('hidden')).toBe(false)
    vm.dispose()
  })

  it('keeps the stream notice when the time notice is cleared', () => {
    // A dead stream does not come back to life because the transport moved.
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelStreamNotice(1, true)
    vm.setPanelTimeNotice(1, null)

    const notice = grid.querySelectorAll('.map-viewport')[1].querySelector('.panel-time-notice')!
    expect(notice.classList.contains('hidden')).toBe(false)
    vm.dispose()
  })

  it('falls back to the time mismatch once the stream notice clears', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelTimeNotice(1, 'Aug 5, 2026')
    vm.setPanelStreamNotice(1, true)
    vm.setPanelStreamNotice(1, false)

    const notice = grid.querySelectorAll('.map-viewport')[1].querySelector('.panel-time-notice')!
    expect(notice.textContent).toContain('Aug 5, 2026')
    vm.dispose()
  })

  it('hides the notice when neither cause is active', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelStreamNotice(1, true)
    vm.setPanelStreamNotice(1, false)

    const notice = grid.querySelectorAll('.map-viewport')[1].querySelector('.panel-time-notice')!
    expect(notice.classList.contains('hidden')).toBe(true)
    vm.dispose()
  })

  it('is inert for a slot that does not exist', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')
    expect(() => vm.setPanelStreamNotice(3, true)).not.toThrow()
    vm.dispose()
  })
})

// ---------------------------------------------------------------------------
// WebGL context loss
//
// The notice is DOM rather than WebGL, so it still draws over a canvas
// whose context is gone — which is the only reason a device with no
// console can report this at all.
// ---------------------------------------------------------------------------

describe('ViewportManager display notices', () => {
  it('shows the display notice', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.markPanelDisplayLost(1)
    const notice = grid.querySelectorAll('.map-viewport')[1].querySelector('.panel-time-notice')!
    expect(notice.classList.contains('hidden')).toBe(false)
    expect(notice.textContent).toBeTruthy()
    vm.dispose()
  })

  it('outranks a failed stream', () => {
    // A dead context takes the whole globe; a dead stream takes one
    // layer of it. The larger explanation wins.
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelStreamNotice(1, true)
    const notice = grid.querySelectorAll('.map-viewport')[1].querySelector('.panel-time-notice')!
    const streamText = notice.textContent

    vm.markPanelDisplayLost(1)
    expect(notice.textContent).not.toBe(streamText)
    vm.dispose()
  })

  it('keeps the notice after the context returns, because restore is not repair', () => {
    // The replaced behaviour cleared here, and it was wrong twice over:
    // the panel is still broken (nothing rebuilds `earthTileLayer`'s
    // textures), and the notice the user was reading says "reload to
    // restore" — withdrawing it without a reload contradicts its own
    // instruction. There is no API to clear it any more; this asserts
    // that the restore path has no way back in.
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')
    const renderer = vm.getAll()[1] as unknown as { onContextLost: (() => void) | null }

    renderer.onContextLost?.()
    const notice = grid.querySelectorAll('.map-viewport')[1].querySelector('.panel-time-notice')!
    const lostText = notice.textContent

    // Everything a restore can still do: log, and re-render the notice
    // for some other reason. Neither may take the diagnosis away.
    vm.setPanelStreamNotice(1, true)
    expect(notice.textContent).toBe(lostText)
    expect(notice.classList.contains('hidden')).toBe(false)
    vm.dispose()
  })

  it('is wired to the renderer, not just callable', () => {
    // The gap the review caught: every other case here drives the
    // manager's own method, so deleting `onContextLost:` from the
    // `renderer.init` call left the suite green with the real panel
    // notice disconnected. This one goes in through the seam MapLibre
    // actually fires.
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    const renderer = vm.getAll()[1] as unknown as { onContextLost: (() => void) | null }
    expect(renderer.onContextLost).toBeTypeOf('function')

    const notice = () =>
      grid.querySelectorAll('.map-viewport')[1].querySelector('.panel-time-notice')
    expect(notice()?.classList.contains('hidden') ?? true).toBe(true)

    renderer.onContextLost?.()
    expect(notice()?.classList.contains('hidden')).toBe(false)
    vm.dispose()
  })

  it('outranks a time mismatch too', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '2h')

    vm.setPanelTimeNotice(1, 'Aug 5, 2026')
    vm.markPanelDisplayLost(1)

    const notice = grid.querySelectorAll('.map-viewport')[1].querySelector('.panel-time-notice')!
    expect(notice.textContent).not.toContain('Aug 5, 2026')
    vm.dispose()
  })

  it('is inert for a slot that does not exist', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')
    expect(() => vm.markPanelDisplayLost(3)).not.toThrow()
    vm.dispose()
  })
})

// ---------------------------------------------------------------------------
// Globe names
// ---------------------------------------------------------------------------

describe('globeLabel', () => {
  it('names one globe by what it shows', () => {
    expect(globeLabel({ surface: null, volume: null }, 0, 1)).toBe('Earth')
    expect(globeLabel({ surface: 'Sea Surface Temperature', volume: null }, 0, 1))
      .toBe('Sea Surface Temperature')
  })

  it('says a 3D layer is there, over Earth or a dataset', () => {
    expect(globeLabel({ surface: null, volume: 'Smoke' }, 0, 1)).toBe('Earth, with Smoke in 3D')
    expect(globeLabel({ surface: 'Clouds', volume: 'Smoke' }, 0, 1)).toBe('Clouds, with Smoke in 3D')
  })

  it('numbers a globe when there are several', () => {
    expect(globeLabel({ surface: 'Clouds', volume: 'Smoke' }, 1, 4))
      .toBe('Panel 2 of 4: Clouds, with Smoke in 3D')
  })

  it("names the data notice the panel's dataset carries, beside that dataset", () => {
    const notice = { label: 'RESEARCH PURPOSES ONLY', icon: 'research' as const }
    expect(globeLabel({ surface: 'HRRR Smoke', volume: null, notice }, 1, 4))
      .toBe('Panel 2 of 4: HRRR Smoke, notice: RESEARCH PURPOSES ONLY')
    expect(globeLabel({ surface: 'HRRR Smoke', volume: 'Smoke', notice }, 0, 1))
      .toBe('HRRR Smoke, notice: RESEARCH PURPOSES ONLY, with Smoke in 3D')
  })
})

describe('markIndicatorNotice', () => {
  it("puts the notice's icon on the indicator, swaps it, and takes it off", () => {
    const indicator = document.createElement('button')
    indicator.textContent = '2'
    markIndicatorNotice(indicator, { icon: 'research' })
    const first = indicator.querySelector('svg')!
    expect(first.classList.contains('data-notice-icon--research')).toBe(true)
    expect(first.getAttribute('aria-hidden')).toBe('true')
    expect(indicator.classList.contains('viewport-indicator--noticed')).toBe(true)
    expect(indicator.textContent).toBe('2')

    markIndicatorNotice(indicator, { icon: 'research' })
    expect(indicator.querySelector('svg')).toBe(first)

    markIndicatorNotice(indicator, { icon: 'info' })
    expect(indicator.querySelectorAll('svg')).toHaveLength(1)
    expect(indicator.querySelector('svg')!.classList.contains('data-notice-icon--info')).toBe(true)

    markIndicatorNotice(indicator, null)
    expect(indicator.querySelector('svg')).toBeNull()
    expect(indicator.classList.contains('viewport-indicator--noticed')).toBe(false)
  })
})

describe('ViewportManager globe names', () => {
  it('names every globe, and numbers them again when the count changes', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')
    const first = vm.getRendererAt(0) as unknown as FakeMapRendererInstance
    expect(first.description).toBe('Earth')

    vm.setPanelSubject(0, { surface: 'Clouds', volume: null })
    expect(first.description).toBe('Clouds')

    vm.setLayout('2h')
    const second = vm.getRendererAt(1) as unknown as FakeMapRendererInstance
    expect(first.description).toBe('Panel 1 of 2: Clouds')
    expect(second.description).toBe('Panel 2 of 2: Earth')

    vm.setLayout('1')
    expect(first.description).toBe('Clouds')
    vm.dispose()
  })

  it('is inert for a slot that does not exist', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')
    expect(() => vm.setPanelSubject(3, { surface: 'Clouds', volume: null })).not.toThrow()
    vm.dispose()
  })
})

describe('ViewportManager loading overlay', () => {
  it('says it is loading in the page\'s language, naming the dataset when it can', () => {
    const grid = makeGrid()
    const vm = new ViewportManager()
    vm.init(grid, '1')
    vm.setPanelLoading(0, true)
    const label = grid.querySelector('.panel-loading-label')!
    expect(label.textContent).toBe('Loading\u2026')
    vm.setPanelLoading(0, true, 'Clouds')
    expect(label.textContent).toBe('Loading Clouds\u2026')
    vm.dispose()
  })
})

describe('activePanelAnnouncement', () => {
  it('says which panel is now active, and what it shows', () => {
    expect(activePanelAnnouncement(1, 'Clouds')).toBe('Panel 2 is now active, showing Clouds')
    expect(activePanelAnnouncement(0, null)).toBe('Panel 1 is now active')
  })
})

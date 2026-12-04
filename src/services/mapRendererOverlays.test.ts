// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The labels, borders and 3D terrain toggles, and a panel added to a
 * layout taking the primary's set of them (`setOverlays`).
 *
 * The bug these pin: each toggle refused unless `isStyleLoaded()`, and
 * turning labels on makes that false (MapLibre marks the vector source
 * for reload), so the borders and terrain asked for after them in the
 * same tick were refused. A new panel with labels on came up with no
 * borders and no terrain. And the seed waited on `map.once('load')`,
 * which never fires while a request for the vector tiles' TileJSON hangs.
 *
 * The rule now: before a globe's layers are built a toggle is only kept
 * (so an overlay's tiles cannot hold up `load`), and after, it applies
 * whenever the style is parsed.
 *
 * The renderer runs its real `init` against `FakeMap`, which follows
 * MapLibre 6.9.1's source on every rule this depends on, each cited
 * where it is modelled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StyleSpecification } from 'maplibre-gl'

const { FakeMap, maps, earthLayers } = vi.hoisted(() => {
  type Listener = (e?: unknown) => void
  interface FakeLayer { id: string; source?: string; layout: Record<string, unknown> }

  const maps: FakeMap[] = []
  const earthLayers: Array<{ setTerrainExaggeration: ReturnType<typeof vi.fn> }> = []

  class FakeMap {
    private readonly styleSpec: StyleSpecification
    /** `Style._loaded`: set when the style is parsed, a frame after the
     *  constructor for a style object (`Style.loadJSON`). */
    parsed = false
    private layers = new Map<string, FakeLayer>()
    private sourceTypes = new Map<string, string>()
    /** `Style._updatedSources`: emptied by the next frame's `Style.update`. */
    readonly updatedSources = new Set<string>()
    /** Sources whose TileJSON request is still out. `TileManager.loaded()`
     *  is false for them whether or not anything uses them. */
    readonly pendingTileJson = new Set<string>()
    /** Sources with tiles in flight, which hold `load` only while the
     *  source is in use (`TileManager.loaded`, `used` / `usedForTerrain`). */
    readonly tilesInFlight = new Set<string>()
    terrain: unknown = null
    /** What MapLibre would fire as an `ErrorEvent` (and, with no `error`
     *  listener, print with `console.error`). */
    readonly errors: string[] = []
    private listeners = new Map<string, Listener[]>()
    private onceListeners = new Map<string, Listener[]>()
    private readonly canvas = document.createElement('canvas')
    readonly doubleClickZoom = { disable: vi.fn() }

    constructor(options: { style: StyleSpecification }) {
      this.styleSpec = options.style
      maps.push(this)
    }

    /** The frame `Style.loadJSON` waits for, then `Style._load`: the flag,
     *  the sources, the layers, the style's own terrain (none), `data`,
     *  then `style.load` (forwarded to the map, `Style.setEventedParent`).
     *  `loadJSON` runs it in a promise and drops whatever it throws
     *  (`.catch(() => {})`), a listener's error included. */
    parse(): void {
      try {
        this.parsed = true
        for (const [id, spec] of Object.entries(this.styleSpec.sources)) this.sourceTypes.set(id, spec.type)
        for (const spec of this.styleSpec.layers) {
          this.layers.set(spec.id, {
            id: spec.id,
            source: 'source' in spec ? spec.source as string : undefined,
            layout: { ...('layout' in spec ? spec.layout : {}) },
          })
        }
        this.setTerrain(this.styleSpec.terrain ?? null)
        this.fire('data')
        this.fire('style.load')
      } catch {
        // Dropped, as MapLibre drops it.
      }
    }

    /** `Map._contextLost`: the style is destroyed and dropped, so
     *  `getLayer` finds nothing (`this.style?.getLayer`). MapLibre parses
     *  the saved one again on restore, a frame after `setStyle`. */
    loseContext(): void {
      this.parsed = false
      this.layers.clear()
      this.sourceTypes.clear()
    }

    /** Make `addLayer` throw for this id, as MapLibre does for, say, a
     *  duplicate id. */
    failLayer: string | null = null

    /** A frame's `Style.update`: queued reloads go out (the reloaded
     *  source's tiles are then in flight until `tilesIn`). */
    frame(): void {
      for (const id of this.updatedSources) this.tilesInFlight.add(id)
      this.updatedSources.clear()
    }

    tilesIn(source: string): void {
      this.tilesInFlight.delete(source)
    }

    /** A raster source is drawn by this style's visible base layers, a
     *  vector one while any of its layers is visible, a DEM while terrain
     *  uses it. */
    private inUse(source: string): boolean {
      const type = this.sourceTypes.get(source)
      if (type === 'raster') return true
      if (type === 'raster-dem') return (this.terrain as { source?: string } | null)?.source === source
      return [...this.layers.values()].some((l) => l.source === source && l.layout.visibility === 'visible')
    }

    /** `Style._checkLoaded`. */
    private checkLoaded(): void {
      if (!this.parsed) throw new Error('Style is not done loading.')
    }

    /** `Style.loaded()`. */
    isStyleLoaded(): boolean {
      return this.parsed && this.updatedSources.size === 0 && this.pendingTileJson.size === 0 &&
        ![...this.tilesInFlight].some((id) => this.inUse(id))
    }

    getLayer(id: string): FakeLayer | undefined {
      return this.layers.get(id)
    }

    getSource(id: string): { type: string } | undefined {
      const type = this.sourceTypes.get(id)
      return type ? { type } : undefined
    }

    getLayoutProperty(id: string, name: string): unknown {
      const layer = this.layers.get(id)
      if (!layer) {
        this.errors.push(`Cannot get style of non-existing layer "${id}".`)
        return undefined
      }
      return layer.layout[name]
    }

    /** `Style.setLayoutProperty` → `Style._updateLayer`. */
    setLayoutProperty(id: string, name: string, value: unknown): this {
      this.checkLoaded()
      const layer = this.layers.get(id)
      if (!layer) {
        this.errors.push(`Cannot style non-existing layer "${id}".`)
        return this
      }
      if (layer.layout[name] === value) return this
      layer.layout[name] = value
      if (layer.source && this.sourceTypes.get(layer.source) !== 'raster') this.updatedSources.add(layer.source)
      return this
    }

    /** `Map.setTerrain`: the style parsed, and the source there. */
    setTerrain(spec: { source: string } | null): this {
      this.checkLoaded()
      if (spec && !this.sourceTypes.has(spec.source)) {
        throw new Error(`cannot load terrain, because there exists no source with ID: ${spec.source}`)
      }
      // Terrain added: the DEM source reloads (`tileManager.reload()`).
      if (spec && this.terrain === null) this.tilesInFlight.add(spec.source)
      this.terrain = spec
      return this
    }

    getTerrain(): unknown {
      return this.terrain
    }

    addLayer(layer: { id: string }, _before?: string): this {
      this.checkLoaded()
      if (layer.id === this.failLayer) throw new Error(`Layer "${layer.id}" already exists on this map.`)
      return this
    }

    moveLayer(_id: string): this {
      return this
    }

    setSky(_sky: unknown): this {
      this.checkLoaded()
      return this
    }

    on(type: string, fn: Listener): this {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
      return this
    }

    once(type: string, fn: Listener): this {
      this.onceListeners.set(type, [...(this.onceListeners.get(type) ?? []), fn])
      return this
    }

    /** `Evented.off` removes the listener whether `on` or `once` added it. */
    off(type: string, fn: Listener): this {
      this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== fn))
      this.onceListeners.set(type, (this.onceListeners.get(type) ?? []).filter((l) => l !== fn))
      return this
    }

    /** `Evented.fire`: `on` listeners, then `once` ones. */
    fire(type: string): void {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn()
      const once = this.onceListeners.get(type) ?? []
      this.onceListeners.delete(type)
      for (const fn of once) fn()
    }

    /** `Map._render`: `load` fires on the first frame `loaded()` holds. */
    private loadFired = false
    render(): void {
      this.frame()
      if (!this.loadFired && this.isStyleLoaded()) {
        this.loadFired = true
        this.fire('load')
      }
    }

    getCanvas(): HTMLCanvasElement { return this.canvas }
    getCenter() { return { lng: 0, lat: 0 } }
    getZoom() { return 2 }
    getBearing() { return 0 }
    getPitch() { return 0 }
    stop(): this { return this }
    remove(): void {}
  }

  return { FakeMap, maps, earthLayers }
})

vi.mock('../utils/maplibre', () => ({ Map: FakeMap }))
vi.mock('./tilePreloader', () => ({ preloadLowZoomTiles: vi.fn() }))
vi.mock('./earthTileLayer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./earthTileLayer')>()),
  createEarthTileLayer: () => {
    const layer = {
      captureLayer: { id: 'capture' },
      layer: { id: 'earth' },
      skyboxLayer: { id: 'skybox' },
      volumeLayer: { id: 'volume' },
      setTerrainExaggeration: vi.fn(),
      setColorScaleDisplay: vi.fn(),
    }
    earthLayers.push(layer)
    return layer
  },
}))

import { MapRenderer } from './mapRenderer'

type FakeMapT = InstanceType<typeof FakeMap>

const LABELS = ['country-labels', 'city-labels', 'ocean-labels']
const BORDERS = ['coastline-halo', 'coastline', 'boundaries-halo', 'boundaries']

function visible(map: FakeMapT, ids: string[]): boolean[] {
  return ids.map((id) => map.getLayoutProperty(id, 'visibility') === 'visible')
}

/** What a panel shows, read off the map and the earth layer. */
function shown(map: FakeMapT) {
  const earth = earthLayers.at(-1)
  return {
    labels: visible(map, LABELS).every(Boolean),
    labelsHidden: visible(map, LABELS).every((v) => !v),
    borders: visible(map, BORDERS).every(Boolean),
    bordersHidden: visible(map, BORDERS).every((v) => !v),
    terrain: map.getTerrain() !== null,
    /** The effects sphere's last exaggeration: 0 until it is handed one. */
    sphere: earth?.setTerrainExaggeration.mock.calls.at(-1)?.[0] ?? 0,
  }
}

/** A renderer built the way `ViewportManager` builds a panel. */
function newPanel(): { r: MapRenderer; map: FakeMapT } {
  const r = new MapRenderer()
  r.init(document.createElement('div'), { canvasId: `globe-${maps.length}`, slotIndex: maps.length })
  return { r, map: maps.at(-1)! }
}

const COMBINATIONS = [false, true].flatMap((labels) =>
  [false, true].flatMap((borders) =>
    [false, true].map((terrain) => ({ labels, borders, terrain })),
  ),
)

beforeEach(() => {
  maps.length = 0
  earthLayers.length = 0
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the overlay toggles, once the globe layers are built', () => {
  it('each apply whatever the one before changed in the same tick', () => {
    const { r, map } = newPanel()
    map.parse()
    map.render()
    expect(earthLayers).toHaveLength(1)

    expect(r.toggleLabels(true)).toBe(true)
    // The trap is real in the fake: labels marked their source for reload.
    expect(map.isStyleLoaded()).toBe(false)
    expect(r.toggleBoundaries(true)).toBe(true)
    expect(r.toggleTerrain(true)).toBe(true)
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true, sphere: 5 })
  })

  it('apply while a TileJSON request hangs and `load` never comes', () => {
    const { r, map } = newPanel()
    map.parse()
    map.pendingTileJson.add('openmaptiles')
    vi.advanceTimersByTime(8_000)
    expect(earthLayers).toHaveLength(1)

    expect(r.toggleBoundaries(true)).toBe(true)
    expect(r.toggleLabels(true)).toBe(true)
    expect(r.toggleTerrain(true)).toBe(true)
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true, sphere: 5 })
  })

  it('refuse, without throwing, while a lost context\'s style is restored', () => {
    const { r, map } = newPanel()
    map.parse()
    map.render()
    map.loseContext()

    expect(r.toggleLabels(true)).toBe(false)
    expect(r.toggleBoundaries(true)).toBe(false)
    expect(r.toggleTerrain(true)).toBe(false)
    expect(earthLayers[0].setTerrainExaggeration).not.toHaveBeenCalled()
  })
})

describe('the overlay toggles, before the globe layers are built', () => {
  it('are kept, not applied, even before the style parses, and MapLibre is not asked', () => {
    const { r, map } = newPanel()
    const setLayout = vi.spyOn(map, 'setLayoutProperty')
    const setTerrain = vi.spyOn(map, 'setTerrain')

    expect(r.toggleLabels(true)).toBe(true)
    expect(r.toggleBoundaries(true)).toBe(true)
    expect(r.toggleTerrain(true)).toBe(true)
    map.parse()
    expect(setLayout).not.toHaveBeenCalled()
    // Only `Style._load`'s own, for a style that declares no terrain.
    expect(setTerrain.mock.calls).toEqual([[null]])
    expect(map.errors).toEqual([])

    map.render()
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true, sphere: 5 })
  })

  it('never hold up `load`, and with it the globe layers, for their own tiles', () => {
    // Applied at once, labels would put the vector source in use and
    // terrain the DEM, and `load` would wait for their tiles.
    const { r, map } = newPanel()
    map.parse()
    map.tilesInFlight.add('blue-marble')
    r.setOverlays({ labels: true, borders: true, terrain: true })
    map.render()

    map.tilesIn('blue-marble')
    map.render()
    expect(earthLayers).toHaveLength(1)
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true, sphere: 5 })
  })

  it('keep the last word for each overlay, a flip included', () => {
    const { r, map } = newPanel()
    expect(r.toggleLabels()).toBe(true)
    expect(r.toggleLabels()).toBe(false)
    expect(r.toggleTerrain()).toBe(true)
    r.toggleBoundaries(true)
    r.toggleBoundaries(false)
    map.parse()
    map.render()
    expect(shown(map)).toMatchObject({ labelsHidden: true, bordersHidden: true, terrain: true, sphere: 5 })
  })
})

describe('setOverlays: a panel added to a layout', () => {
  it.each(COMBINATIONS)('shows exactly %o when MapLibre loads', (want) => {
    const { r, map } = newPanel()
    r.setOverlays(want)
    map.parse()
    map.render()

    const s = shown(map)
    expect(s.labels).toBe(want.labels)
    expect(s.labelsHidden).toBe(!want.labels)
    expect(s.borders).toBe(want.borders)
    expect(s.bordersHidden).toBe(!want.borders)
    expect(s.terrain).toBe(want.terrain)
    expect(s.sphere).toBe(want.terrain ? 5 : 0)
    expect(map.errors).toEqual([])
  })

  it.each(COMBINATIONS)('shows exactly %o when the vector tiles\' TileJSON request hangs', (want) => {
    const { r, map } = newPanel()
    r.setOverlays(want)
    map.parse()
    map.pendingTileJson.add('openmaptiles')
    map.render()
    map.render()
    expect(earthLayers).toHaveLength(0)

    vi.advanceTimersByTime(8_000)
    const s = shown(map)
    expect(s.labels).toBe(want.labels)
    expect(s.borders).toBe(want.borders)
    expect(s.terrain).toBe(want.terrain)
    expect(s.sphere).toBe(want.terrain ? 5 : 0)
  })

  it.each(COMBINATIONS)('shows exactly %o when the deadline comes before the style parses', (want) => {
    // MapLibre parses a style object on an animation frame; a hidden tab
    // gets none while its timers run, so the deadline can come first.
    // Built then, the first `addLayer` threw and used up the one build,
    // with every toggle refused against the unparsed style.
    const { r, map } = newPanel()
    r.setOverlays(want)
    map.pendingTileJson.add('openmaptiles')

    expect(() => vi.advanceTimersByTime(8_000)).not.toThrow()
    expect(earthLayers).toHaveLength(0)

    map.parse()
    expect(earthLayers).toHaveLength(1)
    const s = shown(map)
    expect(s.labels).toBe(want.labels)
    expect(s.borders).toBe(want.borders)
    expect(s.terrain).toBe(want.terrain)
    expect(s.sphere).toBe(want.terrain ? 5 : 0)
  })

  it('takes a toggle made while the panel loads over what it was given', () => {
    // A Tools press, an Orbit action or a tour task reaching every panel.
    const { r, map } = newPanel()
    r.setOverlays({ labels: true, borders: true, terrain: true })
    map.parse()
    r.toggleLabels(false)
    r.toggleTerrain(false)

    map.render()
    expect(shown(map)).toMatchObject({ labelsHidden: true, borders: true, terrain: false, sphere: 0 })
  })

  it('is applied when building the globe layers throws, and the error still escapes', () => {
    const { r, map } = newPanel()
    r.setOverlays({ labels: true, borders: true, terrain: true })
    map.parse()
    map.failLayer = 'skybox'

    expect(() => map.render()).toThrow(/already exists/)
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true, sphere: 5 })
  })

  it('is applied, and the error reported, when the build after the deadline waited for the parse throws', () => {
    // MapLibre drops what a `style.load` listener throws, so the
    // renderer throws it again from a timer, where `window.onerror` and
    // the error telemetry see it.
    const { r, map } = newPanel()
    r.setOverlays({ labels: true, borders: true, terrain: true })
    map.pendingTileJson.add('openmaptiles')
    vi.advanceTimersByTime(8_000)
    map.failLayer = 'skybox'

    map.parse()
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true, sphere: 5 })
    expect(() => vi.advanceTimersByTime(0)).toThrow(/already exists/)
  })

  it('is applied at once on a globe whose layers are built', () => {
    const { r, map } = newPanel()
    map.parse()
    map.render()

    r.setOverlays({ labels: true, borders: true, terrain: true })
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true, sphere: 5 })
  })

  it('is applied once, though the deadline comes after `load`', () => {
    const { r, map } = newPanel()
    r.setOverlays({ labels: true, borders: false, terrain: true })
    map.parse()
    map.render()
    const setTerrain = vi.spyOn(map, 'setTerrain')
    vi.advanceTimersByTime(20_000)
    expect(setTerrain).not.toHaveBeenCalled()
  })

  it('is not applied to a panel disposed while the deadline waits for the parse', () => {
    // MapLibre aborts the parse on `remove()`; parsing anyway is stricter.
    const { r, map } = newPanel()
    r.setOverlays({ labels: true, borders: true, terrain: true })
    vi.advanceTimersByTime(8_000)
    r.dispose()
    const setLayout = vi.spyOn(map, 'setLayoutProperty')
    map.parse()
    expect(setLayout).not.toHaveBeenCalled()
    expect(earthLayers).toHaveLength(0)
  })

  it('is not applied to a panel disposed before its layers were built', () => {
    // A 4→1 layout change can remove a panel while it loads.
    const { r, map } = newPanel()
    r.setOverlays({ labels: true, borders: true, terrain: true })
    map.parse()
    const setLayout = vi.spyOn(map, 'setLayoutProperty')
    r.dispose()
    vi.advanceTimersByTime(20_000)
    expect(setLayout).not.toHaveBeenCalled()
    expect(earthLayers).toHaveLength(0)
  })
})

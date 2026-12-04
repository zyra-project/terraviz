// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The labels, borders and 3D terrain toggles, and the seed that gives a
 * panel added to a layout the primary's set of them (`seedOverlays`).
 *
 * The bug these pin: each toggle refused unless `isStyleLoaded()`, and
 * turning labels on makes that false (MapLibre marks the vector source
 * for reload), so the borders and terrain asked for after them in the
 * same tick were refused. A new panel with labels on came up with no
 * borders and no terrain. And the seed waited on `map.once('load')`,
 * which never fires when the vector tile host is unreachable.
 *
 * The renderer runs its real `init` against `FakeMap`, which follows
 * MapLibre 6.9.1's source on every rule the bug depends on, each cited
 * where it is modelled. Notably it fires `on` listeners before `once`
 * ones, as `Evented.fire` does, so the seed runs after the renderer's
 * own `load` handler, as it does in the app.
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
    /** Sources whose tiles (or TileJSON) are not in: `TileManager.loaded()`. */
    readonly loadingSources = new Set<string>()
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

    /** `Style._load`: the flag, then the sources, then the layers, then
     *  `style.load` (forwarded to the map, `Style.setEventedParent`). */
    parse(): void {
      this.parsed = true
      for (const [id, spec] of Object.entries(this.styleSpec.sources)) this.sourceTypes.set(id, spec.type)
      for (const spec of this.styleSpec.layers) {
        this.layers.set(spec.id, {
          id: spec.id,
          source: 'source' in spec ? spec.source as string : undefined,
          layout: { ...('layout' in spec ? spec.layout : {}) },
        })
      }
      this.fire('style.load')
    }

    /** Make `addLayer` throw for this id, as MapLibre does for, say, a
     *  duplicate id. */
    failLayer: string | null = null

    /** A frame's `Style.update`: queued reloads go out (the reloaded
     *  source's tiles are then in flight until `tilesIn`). */
    frame(): void {
      for (const id of this.updatedSources) this.loadingSources.add(id)
      this.updatedSources.clear()
    }

    tilesIn(source: string): void {
      this.loadingSources.delete(source)
    }

    /** `Style._checkLoaded`. */
    private checkLoaded(): void {
      if (!this.parsed) throw new Error('Style is not done loading.')
    }

    /** `Style.loaded()`. */
    isStyleLoaded(): boolean {
      return this.parsed && this.updatedSources.size === 0 && this.loadingSources.size === 0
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

    off(type: string, fn: Listener): this {
      this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== fn))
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

describe('the overlay toggles', () => {
  it('each apply whatever the one before changed in the same tick', () => {
    const { r, map } = newPanel()
    map.parse()
    map.render()

    expect(r.toggleLabels(true)).toBe(true)
    // The trap is real in the fake: labels marked their source for reload.
    expect(map.isStyleLoaded()).toBe(false)
    expect(r.toggleBoundaries(true)).toBe(true)
    expect(r.toggleTerrain(true)).toBe(true)

    const s = shown(map)
    expect(s.labels).toBe(true)
    expect(s.borders).toBe(true)
    expect(s.terrain).toBe(true)
    expect(s.sphere).toBe(5)
  })

  it('apply while a source never loads, as with the vector tile host unreachable', () => {
    const { r, map } = newPanel()
    map.parse()
    map.loadingSources.add('openmaptiles')

    expect(r.toggleBoundaries(true)).toBe(true)
    expect(r.toggleLabels(true)).toBe(true)
    expect(r.toggleTerrain(true)).toBe(true)
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true })
  })

  it('refuse before the style parses, touching nothing and raising no MapLibre errors', () => {
    const { r, map } = newPanel()
    const setLayout = vi.spyOn(map, 'setLayoutProperty')
    const setTerrain = vi.spyOn(map, 'setTerrain')

    expect(r.toggleLabels(true)).toBe(false)
    expect(r.toggleBoundaries(true)).toBe(false)
    expect(r.toggleLabels()).toBe(false)
    expect(r.toggleTerrain(true)).toBe(false)
    expect(setLayout).not.toHaveBeenCalled()
    expect(setTerrain).not.toHaveBeenCalled()
    expect(map.errors).toEqual([])

    // Refused, not remembered: terrain is still off once the style parses.
    map.parse()
    expect(r.toggleTerrain()).toBe(true)
  })
})

describe('terrain turned on before the globe layers exist', () => {
  it('reaches the earth layer when the layers are built', () => {
    // `toggleTerrain` applies from the parse, a frame after construction,
    // while the earth layer waits for `load`.
    const { r, map } = newPanel()
    map.parse()
    map.loadingSources.add('blue-marble')
    expect(r.toggleTerrain(true)).toBe(true)
    expect(earthLayers).toHaveLength(0)

    map.tilesIn('blue-marble')
    map.render()
    expect(earthLayers).toHaveLength(1)
    expect(shown(map).sphere).toBe(5)
  })
})

describe('seedOverlays: a panel added to a layout', () => {
  it.each(COMBINATIONS)('shows exactly %o when MapLibre loads', (want) => {
    const { r, map } = newPanel()
    r.seedOverlays(() => want)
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

  it.each(COMBINATIONS)('shows exactly %o when the vector tile host is unreachable', (want) => {
    const { r, map } = newPanel()
    const read = vi.fn(() => want)
    r.seedOverlays(read)
    map.parse()
    // The TileJSON never arrives, so `load` never fires.
    map.loadingSources.add('openmaptiles')
    map.render()
    map.render()
    expect(read).not.toHaveBeenCalled()
    expect(shown(map)).toMatchObject({ labels: false, borders: false, terrain: false })

    vi.advanceTimersByTime(8_000)
    expect(read).toHaveBeenCalledOnce()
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
    // and the seed ran against a style its toggles all refused.
    const { r, map } = newPanel()
    const read = vi.fn(() => want)
    r.seedOverlays(read)
    map.loadingSources.add('openmaptiles')

    expect(() => vi.advanceTimersByTime(8_000)).not.toThrow()
    expect(read).not.toHaveBeenCalled()
    expect(earthLayers).toHaveLength(0)

    map.parse()
    expect(earthLayers).toHaveLength(1)
    expect(read).toHaveBeenCalledOnce()
    const s = shown(map)
    expect(s.labels).toBe(want.labels)
    expect(s.borders).toBe(want.borders)
    expect(s.terrain).toBe(want.terrain)
    expect(s.sphere).toBe(want.terrain ? 5 : 0)
  })

  it('still runs when building the globe layers throws, and lets the error through', () => {
    const { r, map } = newPanel()
    r.seedOverlays(() => ({ labels: true, borders: true, terrain: true }))
    map.parse()
    map.failLayer = 'skybox'

    expect(() => map.render()).toThrow(/already exists/)
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true, sphere: 5 })
  })

  it('reads the toolbar when it runs, so a press while the panel loads is not undone', () => {
    const { r, map } = newPanel()
    const toolbar = { labels: true, borders: true, terrain: true }
    r.seedOverlays(() => ({ ...toolbar }))
    map.parse()
    map.loadingSources.add('blue-marble')

    // A Tools press turning labels off reaches the parsed panel...
    toolbar.labels = false
    r.toggleLabels(false)

    // ...and the seed, at `load`, does not turn them back on.
    map.tilesIn('blue-marble')
    map.render()
    expect(shown(map)).toMatchObject({ labelsHidden: true, borders: true, terrain: true })
  })

  it('runs after the globe layers are built, as a `load` listener of its own would', () => {
    const { r, map } = newPanel()
    let layersAtSeed = -1
    r.seedOverlays(() => {
      layersAtSeed = earthLayers.length
      return { labels: false, borders: false, terrain: true }
    })
    map.parse()
    map.render()
    expect(layersAtSeed).toBe(1)
  })

  it('runs at once on a globe whose layers are built', () => {
    const { r, map } = newPanel()
    map.parse()
    map.render()

    r.seedOverlays(() => ({ labels: true, borders: true, terrain: true }))
    expect(shown(map)).toMatchObject({ labels: true, borders: true, terrain: true, sphere: 5 })
  })

  it('runs once, though the deadline comes after `load`', () => {
    const { r, map } = newPanel()
    const read = vi.fn(() => ({ labels: true, borders: false, terrain: false }))
    r.seedOverlays(read)
    map.parse()
    map.render()
    vi.advanceTimersByTime(20_000)
    expect(read).toHaveBeenCalledOnce()
  })

  it('keeps one seed that throws from stopping the next, or from escaping `load`', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { r, map } = newPanel()
    r.seedOverlays(() => { throw new Error('toolbar gone') })
    r.seedOverlays(() => ({ labels: true, borders: true, terrain: false }))
    map.parse()

    expect(() => map.render()).not.toThrow()
    expect(shown(map)).toMatchObject({ labels: true, borders: true })
    expect(error).toHaveBeenCalled()
  })

  it('drops a waiting seed when the panel is disposed', () => {
    // A 4→1 layout change can remove a panel before its layers exist.
    const { r, map } = newPanel()
    const read = vi.fn(() => ({ labels: true, borders: true, terrain: true }))
    r.seedOverlays(read)
    map.parse()
    r.dispose()
    vi.advanceTimersByTime(20_000)
    expect(read).not.toHaveBeenCalled()
  })
})

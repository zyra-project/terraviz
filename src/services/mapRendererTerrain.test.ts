// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * `MapRenderer.toggleTerrain` against a fake map: it reports whether
 * terrain is drawn after the call, applies whenever MapLibre's own
 * precondition holds, and keeps MapLibre's terrain mesh and the earth
 * layer's effects sphere (and with it a volume's floor) in step,
 * including for a layer built after terrain was turned on, and tells
 * the panel's listener only when what is drawn changed.
 *
 * The Tools menu's button reads that report, so a wrong one here is a
 * button saying "on" over a flat globe.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const earthLayer = vi.hoisted(() => ({
  captureLayer: { id: 'capture' },
  layer: { id: 'earth' },
  skyboxLayer: { id: 'skybox' },
  volumeLayer: { id: 'volume' },
  setTerrainExaggeration: vi.fn(),
  setColorScaleDisplay: vi.fn(),
  onVolumeState: vi.fn(),
  onVolumeReadsLanded: vi.fn(),
}))

vi.mock('./earthTileLayer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./earthTileLayer')>()),
  createEarthTileLayer: () => earthLayer,
}))
vi.mock('./tilePreloader', () => ({ preloadLowZoomTiles: vi.fn() }))

import { MapRenderer } from './mapRenderer'

const NOT_PARSED = new Error('Style is not done loading.')

/** A map whose `setTerrain` and `getTerrain` behave as MapLibre's do:
 *  it throws until the style has parsed, does not care whether tiles are
 *  loading, and a spec that fails validation changes nothing without
 *  throwing. */
function fakeMap(opts: { parsed?: boolean; tilesLoading?: boolean } = {}) {
  const state = { parsed: opts.parsed ?? true, invalid: false, terrain: null as unknown }
  return {
    state,
    // What the old guard read: false while any tile is still arriving.
    isStyleLoaded: vi.fn(() => !(opts.tilesLoading ?? false)),
    setTerrain: vi.fn((spec: unknown) => {
      if (!state.parsed) throw NOT_PARSED
      if (state.invalid) return
      state.terrain = spec
    }),
    getTerrain: vi.fn(() => state.terrain),
    addLayer: vi.fn(),
    moveLayer: vi.fn(),
    setSky: vi.fn(),
    once: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    stop: vi.fn(),
    remove: vi.fn(),
  }
}

type FakeMap = ReturnType<typeof fakeMap>

type Internals = {
  map: unknown
  earthLayer: unknown
  onTerrainChange: (() => void) | null
  projection: string
  buildGlobeLayers(container: HTMLElement, trigger: 'load' | 'deadline'): void
}

function rendererWith(map: FakeMap | null, withLayer = true): MapRenderer {
  const r = new MapRenderer()
  const inner = r as unknown as Internals
  inner.map = map
  inner.projection = 'globe'
  if (withLayer) inner.earthLayer = earthLayer
  return r
}

beforeEach(() => {
  earthLayer.setTerrainExaggeration.mockClear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('toggleTerrain', () => {
  it('turns terrain on in MapLibre and the earth layer together, and says so', () => {
    const map = fakeMap()
    const r = rendererWith(map)

    expect(r.toggleTerrain(true)).toBe(true)
    expect(r.isTerrainEnabled()).toBe(true)
    expect(map.setTerrain).toHaveBeenCalledWith({ source: 'terrain-dem', exaggeration: 5 })
    expect(earthLayer.setTerrainExaggeration).toHaveBeenLastCalledWith(5)

    expect(r.toggleTerrain(false)).toBe(false)
    expect(r.isTerrainEnabled()).toBe(false)
    expect(map.setTerrain).toHaveBeenLastCalledWith(null)
    expect(earthLayer.setTerrainExaggeration).toHaveBeenLastCalledWith(0)
  })

  it('applies while tiles are still loading', () => {
    // The original bug: the guard was `isStyleLoaded()`, false whenever
    // any tile is in flight (most of the time while the globe
    // auto-rotates), though `setTerrain` needs only the style parsed.
    const map = fakeMap({ tilesLoading: true })
    const r = rendererWith(map)

    expect(r.toggleTerrain(true)).toBe(true)
    expect(map.setTerrain).toHaveBeenCalledOnce()
    expect(earthLayer.setTerrainExaggeration).toHaveBeenLastCalledWith(5)
  })

  it('reports terrain still off when the style has not parsed, and leaves the sphere alone', () => {
    const map = fakeMap({ parsed: false })
    const r = rendererWith(map)

    expect(r.toggleTerrain(true)).toBe(false)
    expect(r.isTerrainEnabled()).toBe(false)
    // Not even 0 again: the layer already holds it, and each hand-off
    // repaints (and re-warns over a volume with no surface tile).
    expect(earthLayer.setTerrainExaggeration).not.toHaveBeenCalled()
  })

  it('reports what MapLibre has when a change applies without throwing', () => {
    // MapLibre reports a spec that fails validation as an error event and
    // returns, so "did not throw" is not "applied".
    const map = fakeMap()
    map.state.invalid = true
    const r = rendererWith(map)

    expect(r.toggleTerrain(true)).toBe(false)
    expect(r.isTerrainEnabled()).toBe(false)
    expect(earthLayer.setTerrainExaggeration).not.toHaveBeenCalledWith(5)
  })

  it('reports terrain still on when turning it off is refused', () => {
    // Refusing used to return `false` whatever was asked, which read as
    // "off" when it was refusing to turn terrain off.
    const map = fakeMap()
    const r = rendererWith(map)
    r.toggleTerrain(true)
    map.state.parsed = false

    earthLayer.setTerrainExaggeration.mockClear()

    expect(r.toggleTerrain(false)).toBe(true)
    expect(r.isTerrainEnabled()).toBe(true)
    expect(earthLayer.setTerrainExaggeration).not.toHaveBeenCalled()
  })

  it('applies once the style has parsed', () => {
    const map = fakeMap({ parsed: false })
    const r = rendererWith(map)
    expect(r.toggleTerrain(true)).toBe(false)

    map.state.parsed = true
    expect(r.toggleTerrain(true)).toBe(true)
  })

  it('does not rebuild terrain that is already in the asked-for state', () => {
    // A panel seeded at load after a click already reached it asks
    // again; MapLibre would destroy and rebuild its terrain mesh.
    const map = fakeMap()
    const r = rendererWith(map)
    r.toggleTerrain(true)
    r.toggleTerrain(true)
    expect(map.setTerrain).toHaveBeenCalledOnce()

    // And turning off terrain that was never on asks MapLibre nothing,
    // so Home costs a fresh panel nothing.
    const fresh = fakeMap()
    expect(rendererWith(fresh).toggleTerrain(false)).toBe(false)
    expect(fresh.setTerrain).not.toHaveBeenCalled()
  })

  it('flips with no argument', () => {
    const r = rendererWith(fakeMap())
    expect(r.toggleTerrain()).toBe(true)
    expect(r.toggleTerrain()).toBe(false)
  })

  it('reports off without a map', () => {
    expect(rendererWith(null).toggleTerrain(true)).toBe(false)
  })
})

describe('buildGlobeLayers and terrain', () => {
  const build = (r: MapRenderer, trigger: 'load' | 'deadline') =>
    (r as unknown as Internals).buildGlobeLayers(document.createElement('div'), trigger)

  // `deadline` is the path taken when `load` never fires (the basemap
  // host hangs); terrain turned on in that wait must still reach it.
  it.each(['load', 'deadline'] as const)('inflates a layer built on %s after terrain was turned on', (trigger) => {
    // The style parses a frame after construction; the layer waits for
    // `load` (or the deadline). Terrain turned on in between drew
    // MapLibre's mesh with the effects sphere at ground level.
    const map = fakeMap()
    const r = rendererWith(map, false)
    expect(r.toggleTerrain(true)).toBe(true)
    expect(earthLayer.setTerrainExaggeration).not.toHaveBeenCalled()

    build(r, trigger)

    expect(earthLayer.setTerrainExaggeration).toHaveBeenCalledWith(5)
  })

  it('leaves a layer flat when terrain is off', () => {
    const r = rendererWith(fakeMap(), false)
    build(r, 'load')
    expect(earthLayer.setTerrainExaggeration).not.toHaveBeenCalled()
  })

  it('leaves a layer flat when terrain was turned on and off again before it was built', () => {
    const r = rendererWith(fakeMap(), false)
    r.toggleTerrain(true)
    r.toggleTerrain(false)
    build(r, 'load')
    expect(earthLayer.setTerrainExaggeration).not.toHaveBeenCalled()
  })
})

describe('the terrain change listener', () => {
  const listen = (r: MapRenderer, fn: () => void) => {
    (r as unknown as Internals).onTerrainChange = fn
  }

  it('hears each change after it is drawn, and the factor already changed', () => {
    // What the listener reads is what a volume's chip shows, so it must
    // be the new value, not the one before the change.
    const r = rendererWith(fakeMap())
    const seen: number[] = []
    listen(r, () => seen.push(r.terrainExaggeration()))
    expect(r.terrainExaggeration()).toBe(0)

    r.toggleTerrain(true)
    r.toggleTerrain(true)
    r.toggleTerrain(false)

    expect(seen).toEqual([5, 0])
  })

  it('hears nothing when the change is refused', () => {
    const map = fakeMap({ parsed: false })
    const r = rendererWith(map)
    const heard = vi.fn()
    listen(r, heard)

    expect(r.toggleTerrain(true)).toBe(false)
    expect(heard).not.toHaveBeenCalled()
    expect(r.terrainExaggeration()).toBe(0)
  })

  it('turns terrain on whatever its listener does', () => {
    const map = fakeMap()
    const r = rendererWith(map)
    listen(r, () => { throw new Error('the legend failed') })

    expect(r.toggleTerrain(true)).toBe(true)
    expect(map.setTerrain).toHaveBeenCalledOnce()
    expect(earthLayer.setTerrainExaggeration).toHaveBeenLastCalledWith(5)
  })
})

describe('a globe that lost its graphics', () => {
  const lose = (r: MapRenderer) =>
    (r as unknown as { markGraphicsLost(): void }).markGraphicsLost()

  it('reports terrain off though MapLibre still holds its options, and its listener hears so', () => {
    // MapLibre's getTerrain() returns the options it was given, not
    // whether it can draw, so a lost globe would otherwise read "on".
    const map = fakeMap()
    const r = rendererWith(map)
    r.toggleTerrain(true)
    const heard = vi.fn(() => r.isTerrainEnabled())
    ;(r as unknown as Internals).onTerrainChange = heard

    lose(r)

    expect(map.getTerrain()).not.toBeNull()
    expect(r.isTerrainEnabled()).toBe(false)
    expect(r.terrainExaggeration()).toBe(0)
    expect(heard).toHaveBeenCalledOnce()
    expect(heard).toHaveLastReturnedWith(false)
  })

  it('tells its listener nothing when terrain was off', () => {
    const r = rendererWith(fakeMap())
    const heard = vi.fn()
    ;(r as unknown as Internals).onTerrainChange = heard

    lose(r)

    expect(heard).not.toHaveBeenCalled()
  })

  it('refuses every terrain change and leaves MapLibre alone', () => {
    const map = fakeMap()
    const r = rendererWith(map)
    r.toggleTerrain(true)
    lose(r)
    map.setTerrain.mockClear()

    expect(r.toggleTerrain(false)).toBe(false)
    expect(r.toggleTerrain(true)).toBe(false)
    expect(map.setTerrain).not.toHaveBeenCalled()
  })
})

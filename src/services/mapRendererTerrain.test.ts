// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The terrain's exaggeration reaching the earth layer, which lifts its
 * effects sphere and a volume's floor by it: the same number MapLibre
 * draws with, whether terrain was turned on before the layer existed or
 * after. MapLibre itself is a fake answering the calls these paths make.
 */
import { describe, expect, it, vi } from 'vitest'

const handed = vi.hoisted(() => ({ terrain: [] as number[] }))

vi.mock('./tilePreloader', () => ({ preloadLowZoomTiles: vi.fn() }))
vi.mock('./earthTileLayer', async (importOriginal) => {
  const real = await importOriginal<typeof import('./earthTileLayer')>()
  return {
    ...real,
    createEarthTileLayer: () => {
      const layer = real.createEarthTileLayer()
      const set = layer.setTerrainExaggeration.bind(layer)
      layer.setTerrainExaggeration = (x: number) => {
        handed.terrain.push(x)
        set(x)
      }
      return layer
    },
  }
})

import { MapRenderer } from './mapRenderer'

type Internals = {
  map: unknown
  projection: string
  terrainEnabled: boolean
  buildGlobeLayers(container: HTMLElement, trigger: 'load' | 'deadline'): void
}

function renderer() {
  const map = {
    addLayer: vi.fn(),
    moveLayer: vi.fn(),
    setSky: vi.fn(),
    setTerrain: vi.fn(),
    isStyleLoaded: () => true,
    once: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    triggerRepaint: vi.fn(),
  }
  const r = new MapRenderer()
  const inner = r as unknown as Internals
  inner.map = map
  inner.projection = 'globe'
  return { r, inner, map, container: document.createElement('div') }
}

describe('the terrain handed to the earth layer', () => {
  it('reaches a layer built after terrain was turned on', () => {
    handed.terrain.length = 0
    const { r, inner, map, container } = renderer()
    // Between `isStyleLoaded()` turning true and `load`.
    expect(r.toggleTerrain(true)).toBe(true)
    expect(map.setTerrain).toHaveBeenCalledWith({ source: 'terrain-dem', exaggeration: 5 })
    inner.buildGlobeLayers(container, 'load')
    expect(handed.terrain).toEqual([5])
  })

  it('reaches the layer with the number MapLibre is given, and 0 when terrain goes', () => {
    handed.terrain.length = 0
    const { r, inner, map, container } = renderer()
    inner.buildGlobeLayers(container, 'load')
    expect(handed.terrain).toEqual([])
    r.toggleTerrain(true)
    r.toggleTerrain(false)
    expect(map.setTerrain.mock.calls[0][0]).toEqual({ source: 'terrain-dem', exaggeration: 5 })
    expect(map.setTerrain.mock.calls[1][0]).toBeNull()
    expect(handed.terrain).toEqual([5, 0])
  })

  it('says what it draws terrain at, and when that changes, already changed', () => {
    const { r, inner } = renderer()
    // What the listener reads is what the chip shows, so it must be the
    // new value, not the one before the change.
    const seen: number[] = []
    ;(inner as unknown as { onTerrainChange: () => void }).onTerrainChange = () => seen.push(r.terrainExaggeration())
    expect(r.terrainExaggeration()).toBe(0)
    r.toggleTerrain(true)
    r.toggleTerrain(true)
    r.toggleTerrain(false)
    expect(seen).toEqual([5, 0])
  })

  it('turns terrain on whatever its listener does', () => {
    const { r, inner, map } = renderer()
    ;(inner as unknown as { onTerrainChange: () => void }).onTerrainChange = () => { throw new Error('the legend failed') }
    expect(r.toggleTerrain(true)).toBe(true)
    expect(map.setTerrain).toHaveBeenCalledOnce()
  })
})

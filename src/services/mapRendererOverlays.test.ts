// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * `MapRenderer.toggleLabels` / `toggleBoundaries` against a fake map:
 * each reports whether its layers are drawn after the call, applies
 * whenever MapLibre's own precondition holds (the style parsed, not
 * every tile loaded), and changes its whole group or none of it.
 *
 * The Tools menu's buttons read that report, so a wrong one here is a
 * button saying "on" over a globe with no labels, which is what the
 * old `isStyleLoaded()` guard produced while the globe auto-rotated.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./tilePreloader', () => ({ preloadLowZoomTiles: vi.fn() }))

import { MapRenderer } from './mapRenderer'

const LABELS = ['country-labels', 'city-labels', 'ocean-labels']
const BORDERS = ['coastline-halo', 'coastline', 'boundaries-halo', 'boundaries']

/** A map whose layer calls behave as MapLibre 6.9.1's do: before the
 *  style has parsed no layer exists and `setLayoutProperty` throws
 *  (`Style._checkLoaded`); afterwards it applies whether or not tiles
 *  are still loading. Every overlay starts hidden, as the style has it. */
function fakeMap(opts: { parsed?: boolean; tilesLoading?: boolean } = {}) {
  const state = {
    parsed: opts.parsed ?? true,
    visibility: new Map<string, string>([...LABELS, ...BORDERS].map((id) => [id, 'none'])),
  }
  return {
    state,
    // What the old guard read: false while any tile is still arriving.
    isStyleLoaded: vi.fn(() => !(opts.tilesLoading ?? false)),
    getLayer: vi.fn((id: string) => (state.parsed && state.visibility.has(id) ? { id } : undefined)),
    getLayoutProperty: vi.fn((id: string, name: string) => {
      if (name !== 'visibility') return undefined
      // MapLibre fires an `error` event here for a missing layer; the
      // renderer must not ask before `getLayer` says it exists.
      if (!state.parsed) throw new Error('asked for a layer before the style parsed')
      return state.visibility.get(id)
    }),
    setLayoutProperty: vi.fn((id: string, name: string, value: string) => {
      if (!state.parsed) throw new Error('Style is not done loading.')
      if (name === 'visibility') state.visibility.set(id, value)
    }),
  }
}

type FakeMap = ReturnType<typeof fakeMap>

function rendererWith(map: FakeMap | null): MapRenderer {
  const r = new MapRenderer()
  ;(r as unknown as { map: unknown }).map = map
  return r
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {}).mockClear()
})

for (const [name, ids, toggle, read] of [
  ['toggleLabels', LABELS, (r: MapRenderer, v?: boolean) => r.toggleLabels(v), (r: MapRenderer) => r.areLabelsVisible()],
  ['toggleBoundaries', BORDERS, (r: MapRenderer, v?: boolean) => r.toggleBoundaries(v), (r: MapRenderer) => r.areBoundariesVisible()],
] as const) {
  describe(name, () => {
    const shown = (map: FakeMap) => ids.map((id) => map.state.visibility.get(id))

    it('shows and hides the whole group, and says so', () => {
      const map = fakeMap()
      const r = rendererWith(map)

      expect(toggle(r, true)).toBe(true)
      expect(read(r)).toBe(true)
      expect(shown(map)).toEqual(ids.map(() => 'visible'))

      expect(toggle(r, false)).toBe(false)
      expect(read(r)).toBe(false)
      expect(shown(map)).toEqual(ids.map(() => 'none'))
    })

    it('applies while tiles are still loading', () => {
      // The original bug: the guard was `isStyleLoaded()`, false whenever
      // any tile is in flight, though `setLayoutProperty` needs only the
      // style parsed.
      const map = fakeMap({ tilesLoading: true })
      const r = rendererWith(map)

      expect(toggle(r, true)).toBe(true)
      expect(shown(map)).toEqual(ids.map(() => 'visible'))
    })

    it('reports the layers still hidden when the style has not parsed', () => {
      const map = fakeMap({ parsed: false })
      const r = rendererWith(map)

      expect(toggle(r, true)).toBe(false)
      expect(read(r)).toBe(false)
      expect(console.warn).toHaveBeenCalled()
      // Never asked a missing layer for its visibility, which MapLibre
      // answers with an `error` event.
      expect(map.getLayoutProperty).not.toHaveBeenCalled()
    })

    it('applies once the style has parsed', () => {
      const map = fakeMap({ parsed: false })
      const r = rendererWith(map)
      expect(toggle(r, true)).toBe(false)

      map.state.parsed = true
      expect(toggle(r, true)).toBe(true)
      expect(shown(map)).toEqual(ids.map(() => 'visible'))
    })

    it('flips what is drawn when asked for nothing in particular', () => {
      const map = fakeMap()
      const r = rendererWith(map)
      expect(toggle(r)).toBe(true)
      expect(toggle(r)).toBe(false)
    })

    it('reads MapLibre, not what it was last asked for', () => {
      const map = fakeMap()
      const r = rendererWith(map)
      for (const id of ids) map.state.visibility.set(id, 'visible')
      expect(read(r)).toBe(true)
      expect(toggle(r)).toBe(false)
    })

    it('does nothing when asked for the state already drawn', () => {
      const map = fakeMap({ parsed: false })
      const r = rendererWith(map)

      // Off is what an unparsed style shows, so Home's reset of a panel
      // still being built does not throw and warn.
      expect(toggle(r, false)).toBe(false)
      expect(map.setLayoutProperty).not.toHaveBeenCalled()
      expect(console.warn).not.toHaveBeenCalled()
    })

    it('reports nothing drawn without a map', () => {
      const r = rendererWith(null)
      expect(toggle(r, true)).toBe(false)
      expect(read(r)).toBe(false)
    })
  })
}

describe('onceStyleParsed', () => {
  // The moment the overlays can first apply is `style.load`, not
  // `load`: `load` waits for tiles, and never comes when the basemap
  // host hangs (`buildGlobeLayers`' deadline).
  it('waits for style.load, once', () => {
    const once = vi.fn()
    const r = rendererWith({ ...fakeMap(), once } as unknown as FakeMap)
    const fn = () => {}
    r.onceStyleParsed(fn)
    expect(once).toHaveBeenCalledWith('style.load', fn)
  })

  it('does nothing without a map', () => {
    expect(() => rendererWith(null).onceStyleParsed(() => {})).not.toThrow()
  })
})

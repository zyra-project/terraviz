// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The basemap must not be able to hold the globe's own layers hostage.
 *
 * MapLibre fires `load` only once *every source in the style* reports
 * loaded, and the style declares `openmaptiles` by TileJSON `url` — a
 * fetch to a third-party host that exists for the labels and boundaries
 * overlays, which are off by default behind a Tools toggle. When that
 * host is slow or unreachable, `load` never arrives: no earth tile
 * layer, so a dataset already fetched and decoded sits in
 * `pendingTexture` indefinitely, and the visitor gets bare raster tiles
 * with no day/night, no atmosphere, and — for a data-encoded row — no
 * probe source, so no value readout and no Analyze panel.
 *
 * Reproduced in the visual-report harness, where OpenFreeMap is
 * unreachable: `load` never fired and a data-encoded scene reported "no
 * dataset carrying values" against a globe that had one.
 *
 * The deadline must not outrun the style either. MapLibre 6 parses a
 * style object on an animation frame (`Style.loadJSON` →
 * `browser.frameAsync`), and a tab opened in the background runs none
 * while its timers run, so the deadline can find the style unparsed;
 * `addLayer` then throws `Style is not done loading`. The globe-path
 * tests below use a fake map that does the same until `style.load`.
 * `addSource` checks the same flag, so the dataset credit, which a
 * deep link sets before any frame has run, waits for it too.
 *
 * These drive `buildGlobeLayers` directly rather than through MapLibre,
 * following `mapRendererLatLng.test.ts` — the point is the trigger
 * logic, not the layer construction.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { MapRenderer } from './mapRenderer'

// The layers themselves are not under test, and building real ones
// would reach for GL; preloading would reach for the network.
const earthLayerStub = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }))
vi.mock('./earthTileLayer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./earthTileLayer')>()),
  createEarthTileLayer: () => {
    const stub = {
      captureLayer: { id: 'capture-layer' },
      layer: { id: 'earth-tile-layer' },
      skyboxLayer: { id: 'skybox-layer' },
      volumeLayer: { id: 'volume-layer' },
      setColorScaleDisplay: vi.fn(),
      setDatasetTexture: vi.fn(),
      setDatasetVideo: vi.fn(),
      setVolume: vi.fn(),
      setVolumeView: vi.fn(),
      addVolumeFrame: vi.fn(),
    }
    earthLayerStub.current = stub
    return stub
  },
}))
vi.mock('./tilePreloader', () => ({ preloadLowZoomTiles: vi.fn() }))

type Internals = {
  map: unknown
  globeLayersBuilt: boolean
  styleDeadline: ReturnType<typeof setTimeout> | null
  projection: string
  earthLayer: unknown
  pendingTexture: unknown
  buildGlobeLayers(container: HTMLElement, trigger: 'load' | 'deadline'): void
}

/** A renderer with just enough map for the mercator early-return path,
 *  which exercises the trigger logic without building GL layers. The
 *  style has parsed, as it has by the time `load` fires. */
function renderer(): { r: MapRenderer; inner: Internals; container: HTMLElement } {
  const r = new MapRenderer()
  const inner = r as unknown as Internals
  inner.map = {
    style: { _loaded: true },
    once: vi.fn(), on: vi.fn(), off: vi.fn(), stop: vi.fn(), remove: vi.fn(),
  }
  inner.projection = 'mercator'
  return { r, inner, container: document.createElement('div') }
}

/**
 * A map that parses its style the way MapLibre 6 does a style object:
 * not at construction but when `style.load` is fired, standing in for
 * the animation frame a background tab never runs. Until then
 * `addLayer` throws what `Style._checkLoaded` throws. A listener's throw
 * is swallowed, as `loadJSON`'s `.catch(() => {})` swallows it, and
 * leaves the listeners after it registered and unrun, as `Evented.fire`
 * removes each `once` listener only as it calls it.
 */
function unparsedStyleMap() {
  const onceHandlers = new Map<string, Array<() => void>>()
  const style = { _loaded: false }
  const checkLoaded = () => {
    if (!style._loaded) throw new Error('Style is not done loading.')
  }
  const sources = new Map<string, { attribution: string }>()
  const map = {
    style: style as typeof style | null,
    addLayer: vi.fn((_layer: { id: string }, _before?: string) => checkLoaded()),
    getSource: vi.fn((id: string) => sources.get(id)),
    addSource: vi.fn((id: string, source: { attribution: string }) => {
      checkLoaded()
      sources.set(id, source)
    }),
    removeSource: vi.fn((id: string) => {
      checkLoaded()
      sources.delete(id)
    }),
    sources,
    moveLayer: vi.fn(),
    setSky: vi.fn(),
    setLayoutProperty: vi.fn(),
    getLayer: vi.fn(() => undefined),
    once: vi.fn((type: string, fn: () => void) => {
      if (!onceHandlers.has(type)) onceHandlers.set(type, [])
      onceHandlers.get(type)!.push(fn)
    }),
    on: vi.fn(), off: vi.fn(), stop: vi.fn(), remove: vi.fn(),
    /** The frame `Style.loadJSON` waited for: parse, then `style.load`. */
    parseStyle() {
      style._loaded = true
      const fns = onceHandlers.get('style.load') ?? []
      try {
        for (const fn of [...fns]) {
          fns.splice(fns.indexOf(fn), 1)
          fn()
        }
      } catch { /* MapLibre's style-parse promise swallows it */ }
    },
    listeners: (type: string) => onceHandlers.get(type)?.length ?? 0,
  }
  return map
}

function globeRenderer() {
  const r = new MapRenderer()
  const inner = r as unknown as Internals
  const map = unparsedStyleMap()
  inner.map = map
  inner.projection = 'globe'
  return { r, inner, map, container: document.createElement('div') }
}

const addedIds = (map: ReturnType<typeof unparsedStyleMap>) =>
  map.addLayer.mock.calls.map(([layer]) => layer.id)

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('buildGlobeLayers', () => {
  it('builds once, whichever trigger arrives first', () => {
    const { inner, container } = renderer()
    inner.buildGlobeLayers(container, 'load')
    expect(inner.globeLayersBuilt).toBe(true)

    // A late deadline after a normal load must not rebuild the layers:
    // addLayer with an id that already exists throws.
    const build = vi.spyOn(inner, 'buildGlobeLayers')
    inner.buildGlobeLayers(container, 'deadline')
    expect(build).toHaveBeenCalledOnce()
    expect(inner.globeLayersBuilt).toBe(true)
  })

  it('clears the pending deadline once the layers exist', () => {
    const { inner, container } = renderer()
    inner.styleDeadline = setTimeout(() => { throw new Error('deadline should be cleared') }, 8_000)
    inner.buildGlobeLayers(container, 'load')
    expect(inner.styleDeadline).toBeNull()
    expect(() => vi.advanceTimersByTime(20_000)).not.toThrow()
  })

  it('says so in the log when it takes the deadline path', () => {
    // The whole point of the fallback is that it fires when something
    // is wrong; a silent recovery would hide a broken basemap host for
    // as long as nobody looked at the labels toggle.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { inner, container } = renderer()
    inner.buildGlobeLayers(container, 'deadline')
    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0]?.join(' '))).toMatch(/did not fire/i)
    warn.mockRestore()
  })

  it('does nothing without a map', () => {
    const { inner, container } = renderer()
    inner.map = null
    expect(() => inner.buildGlobeLayers(container, 'deadline')).not.toThrow()
    expect(inner.globeLayersBuilt).toBe(false)
  })

  it('drops a pending deadline on dispose, so a torn-down panel cannot build', () => {
    // A 4→1 layout change can remove a panel before its style ever
    // settles; the timer would then run against a removed map.
    const { r, inner } = renderer()
    inner.styleDeadline = setTimeout(() => { throw new Error('should not fire') }, 8_000)
    r.dispose()
    expect(inner.styleDeadline).toBeNull()
    expect(() => vi.advanceTimersByTime(20_000)).not.toThrow()
  })
})

describe('buildGlobeLayers before the style has parsed', () => {
  // The failure this pins: a tab opened in the background reached the
  // deadline with the style unparsed, `addLayer` threw, and the flag
  // already set made the later `load` return early, so the earth layer,
  // skybox, volume layer and any buffered dataset never arrived.

  it('a deadline that finds the style unparsed builds nothing and throws nothing', () => {
    const { inner, map, container } = globeRenderer()
    expect(() => inner.buildGlobeLayers(container, 'deadline')).not.toThrow()
    expect(map.addLayer).not.toHaveBeenCalled()
    expect(inner.globeLayersBuilt).toBe(false)
    expect(inner.earthLayer ?? null).toBeNull()
    expect(map.listeners('style.load')).toBe(1)
  })

  it('builds every layer once the style parses', () => {
    const { inner, map, container } = globeRenderer()
    inner.buildGlobeLayers(container, 'deadline')
    map.parseStyle()
    expect(inner.globeLayersBuilt).toBe(true)
    expect(addedIds(map)).toEqual(['capture-layer', 'earth-tile-layer', 'skybox-layer', 'volume-layer'])
    expect(inner.earthLayer).toBe(earthLayerStub.current)
  })

  it('hands the layer a dataset texture buffered while it waited', () => {
    const { inner, map, container } = globeRenderer()
    const texture = { width: 2, height: 1 }
    inner.pendingTexture = texture
    inner.buildGlobeLayers(container, 'deadline')
    expect(inner.pendingTexture).toBe(texture)
    map.parseStyle()
    expect(earthLayerStub.current?.setDatasetTexture).toHaveBeenCalledWith(texture, undefined)
    expect(inner.pendingTexture).toBeNull()
  })

  it('does not build twice when `load` follows', () => {
    const { inner, map, container } = globeRenderer()
    inner.buildGlobeLayers(container, 'deadline')
    map.parseStyle()
    inner.buildGlobeLayers(container, 'load')
    expect(map.addLayer).toHaveBeenCalledTimes(4)
  })

  it('builds at once when the style parsed before the deadline', () => {
    const { inner, map, container } = globeRenderer()
    map.parseStyle()
    inner.buildGlobeLayers(container, 'deadline')
    expect(map.addLayer).toHaveBeenCalledTimes(4)
    expect(map.listeners('style.load')).toBe(0)
  })

  it('does not blame the basemap: a tab with no frames is not a fault', () => {
    // The warning says a style source is pending, which is a statement
    // about the basemap host; with no frames run, no source has had the
    // chance to load, so it would be a false one.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { inner, map, container } = globeRenderer()
    inner.buildGlobeLayers(container, 'deadline')
    map.parseStyle()
    expect(inner.globeLayersBuilt).toBe(true)
    expect(warn).not.toHaveBeenCalled()
    expect(log.mock.calls.map(c => c.join(' ')).join('\n')).toMatch(/background/i)
    warn.mockRestore()
    log.mockRestore()
  })

  it('raises a failure in the deferred build as an uncaught error', () => {
    // MapLibre swallows what a `style.load` listener throws, so a layer
    // whose `onAdd` failed there would otherwise leave a bare globe and
    // no trace in any log. `addLayer` runs a custom layer's `onAdd`; on a
    // lost context `createShader` returns null and the next call throws.
    const failure = new TypeError(
      "Failed to execute 'shaderSource' on 'WebGL2RenderingContext': parameter 1 is not of type 'WebGLShader'.",
    )
    const { inner, map, container } = globeRenderer()
    map.addLayer.mockImplementation((layer: { id: string }) => {
      if (layer.id === 'earth-tile-layer') throw failure
    })
    inner.buildGlobeLayers(container, 'deadline')
    map.parseStyle()
    expect(() => vi.advanceTimersByTime(0)).toThrow(failure)
  })

  it('waits rather than throwing when the style is gone', () => {
    // MapLibre nulls `map.style` on context loss; read without the
    // optional chain, the deadline would throw a TypeError in its timer.
    const { inner, map, container } = globeRenderer()
    map.style = null
    expect(() => inner.buildGlobeLayers(container, 'deadline')).not.toThrow()
    expect(inner.globeLayersBuilt).toBe(false)
    expect(map.addLayer).not.toHaveBeenCalled()
  })

  it('builds nothing for a panel disposed while it waited', () => {
    const { r, inner, map, container } = globeRenderer()
    inner.buildGlobeLayers(container, 'deadline')
    r.dispose()
    map.parseStyle()
    expect(map.addLayer).not.toHaveBeenCalled()
  })
})

describe('setDatasetCredits before the style has parsed', () => {
  // A `/dataset/<id>` link opened in a background tab reached this before
  // any frame had run, and the throw failed the whole dataset load.
  const dataset = (id: string, title: string) =>
    ({ id, title, format: 'image/png', dataLink: '' }) as unknown as Parameters<MapRenderer['setDatasetCredits']>[0]

  it('throws nothing, and sets the credit once the style parses', () => {
    const { r, map } = globeRenderer()
    expect(() => r.setDatasetCredits(dataset('a', 'Argo Buoys'))).not.toThrow()
    expect(map.addSource).not.toHaveBeenCalled()
    map.parseStyle()
    expect(map.addSource).toHaveBeenCalledOnce()
    expect(map.sources.size).toBe(1)
  })

  it('applies only the last credit asked for while it waited', () => {
    const { r, map } = globeRenderer()
    r.setDatasetCredits(dataset('a', 'First'))
    r.setDatasetCredits(dataset('b', 'Second'))
    expect(map.listeners('style.load')).toBe(1)
    map.parseStyle()
    expect(map.addSource).toHaveBeenCalledOnce()
    const [, source] = map.addSource.mock.calls[0]!
    expect(source.attribution).toContain('Second')
    expect(source.attribution).not.toContain('First')
  })

  it('a clear asked for while it waited leaves no credit', () => {
    const { r, map } = globeRenderer()
    r.setDatasetCredits(dataset('a', 'Argo Buoys'))
    r.setDatasetCredits(null)
    map.parseStyle()
    expect(map.addSource).not.toHaveBeenCalled()
    expect(map.sources.size).toBe(0)
  })

  it('sets the credit at once once the style has parsed', () => {
    const { r, map } = globeRenderer()
    map.parseStyle()
    r.setDatasetCredits(dataset('a', 'Argo Buoys'))
    expect(map.addSource).toHaveBeenCalledOnce()
    expect(map.listeners('style.load')).toBe(0)
  })

  it('sets nothing for a panel disposed while it waited', () => {
    const { r, map } = globeRenderer()
    r.setDatasetCredits(dataset('a', 'Argo Buoys'))
    r.dispose()
    map.parseStyle()
    expect(map.addSource).not.toHaveBeenCalled()
  })

  it('a credit that fails does not cost the globe its layers', () => {
    // On a background-tab deep link the credit waits from boot and the
    // build only from the deadline, so the credit's listener runs first;
    // had its throw escaped, MapLibre would have left the build unrun.
    const { r, inner, map, container } = globeRenderer()
    r.setDatasetCredits(dataset('a', 'Argo Buoys'))
    inner.buildGlobeLayers(container, 'deadline')
    map.addSource.mockImplementation(() => { throw new Error('bad credit') })
    map.parseStyle()
    expect(map.addLayer).toHaveBeenCalledTimes(4)
    expect(inner.globeLayersBuilt).toBe(true)
    expect(() => vi.advanceTimersByTime(0)).toThrow('bad credit')
  })
})

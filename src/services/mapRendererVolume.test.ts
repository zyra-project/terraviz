// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MapRenderer, cameraSyncEventFor } from './mapRenderer'
import { DEFAULT_VOLUME_VIEW } from './volumeView'
import type { VolumeSpec } from './volumePass'
import type { VolumeState } from './earthTileLayer'

/**
 * The volume's camera and sky on `MapRenderer`, against a fake map: the
 * framing rules (`frameVolume`), the tilt toggle, the hold on
 * auto-rotation while either eases, the atmosphere glow, the ground
 * under a published volume (`showVolumeGround`), and what `dispose`
 * lets go of. MapLibre's own behaviour is not under test; the
 * fake answers the few calls these paths make.
 */

interface FakeMapOptions {
  pitch?: number
  center?: { lng: number; lat: number }
  size?: { w: number; h: number }
  /** What `cameraForBounds` does: a camera, or throw as MapLibre's globe
   *  fit does when padding and size do not fit. */
  fit?: 'ok' | 'throw'
  /** Where the box's middle lands on screen. */
  projected?: { x: number; y: number }
}

function fakeMap(o: FakeMapOptions = {}) {
  const once = new Map<string, Array<() => void>>()
  const on = new Map<string, Set<() => void>>()
  const size = o.size ?? { w: 800, h: 600 }
  const map = {
    pitch: o.pitch ?? 0,
    getPitch: () => map.pitch,
    getBearing: () => 30,
    getCenter: () => o.center ?? { lng: -97, lat: 38 },
    getContainer: () => ({ clientWidth: size.w, clientHeight: size.h }),
    cameraForBounds: vi.fn((_b: unknown, _opts: { padding: number; bearing: number }) => {
      if (o.fit === 'throw') throw new TypeError("Cannot read properties of undefined (reading 'center')")
      return { center: { lng: -100, lat: 40 }, zoom: 3.5 }
    }),
    project: vi.fn(() => o.projected ?? { x: size.w / 2, y: size.h / 2 }),
    easeTo: vi.fn(),
    stop: vi.fn(),
    once: vi.fn((type: string, fn: () => void) => {
      if (!once.has(type)) once.set(type, [])
      once.get(type)!.push(fn)
    }),
    on: vi.fn((type: string, fn: () => void) => {
      if (!on.has(type)) on.set(type, new Set())
      on.get(type)!.add(fn)
    }),
    off: vi.fn((type: string, fn: () => void) => { on.get(type)?.delete(fn) }),
    fire: (type: string) => {
      const fns = once.get(type) ?? []
      once.delete(type)
      for (const fn of fns) fn()
      for (const fn of on.get(type) ?? []) fn()
    },
    setSky: vi.fn(),
    remove: vi.fn(),
  }
  return map
}

type FakeMap = ReturnType<typeof fakeMap>

function rendererWith(map: FakeMap): MapRenderer {
  const r = new MapRenderer()
  ;(r as unknown as { map: unknown }).map = map
  return r
}

const CONUS = { n: 50, s: 24, w: -125, e: -66 }

describe('frameVolume', () => {
  it('eases a flat globe to the box at 50°, fitted at the current bearing and backed off for the tilt', () => {
    const map = fakeMap()
    rendererWith(map).frameVolume(CONUS)
    expect(map.cameraForBounds).toHaveBeenCalledWith([[-125, 24], [-66, 50]], expect.objectContaining({ bearing: 30 }))
    expect(map.easeTo).toHaveBeenCalledOnce()
    const opts = map.easeTo.mock.calls[0][0]
    expect(opts.pitch).toBe(50)
    expect(opts.center).toEqual({ lng: -100, lat: 40 })
    expect(opts.zoom).toBeLessThan(3.5)
  })

  it('carries an antimeridian box east past 180', () => {
    const map = fakeMap()
    rendererWith(map).frameVolume({ n: 60, s: 40, w: 170, e: -170 })
    expect(map.cameraForBounds.mock.calls[0][0]).toEqual([[170, 40], [190, 60]])
  })

  it('leaves a tilted viewer alone while the box is in view', () => {
    const map = fakeMap({ pitch: 35 })
    rendererWith(map).frameVolume(CONUS)
    expect(map.easeTo).not.toHaveBeenCalled()
  })

  it('finds a box off screen for a tilted viewer, keeping their pitch', () => {
    const map = fakeMap({ pitch: 35, center: { lng: 10, lat: 50 } })
    rendererWith(map).frameVolume(CONUS)
    expect(map.easeTo).toHaveBeenCalledOnce()
    expect(map.easeTo.mock.calls[0][0]).toMatchObject({ pitch: 35, center: { lng: -100, lat: 40 } })
  })

  it('treats a box beyond the panel’s edge as off screen', () => {
    const map = fakeMap({ pitch: 35, projected: { x: -20, y: 300 } })
    rendererWith(map).frameVolume(CONUS)
    expect(map.easeTo).toHaveBeenCalledOnce()
  })

  it('only tilts for a box a hemisphere across, rather than zooming into one corner', () => {
    const map = fakeMap()
    rendererWith(map).frameVolume({ n: 90, s: -90, w: -180, e: 180 })
    expect(map.cameraForBounds).not.toHaveBeenCalled()
    expect(map.easeTo.mock.calls[0][0]).toEqual({ pitch: 50, duration: 2500 })
  })

  it('survives a panel too small to fit anything, and still tilts', () => {
    for (const map of [fakeMap({ fit: 'throw' }), fakeMap({ size: { w: 480, h: 20 } })]) {
      expect(() => rendererWith(map).frameVolume(CONUS)).not.toThrow()
      expect(map.easeTo.mock.calls[0][0]).toEqual({ pitch: 50, duration: 2500 })
    }
  })
})

describe('the tilt', () => {
  it('reads 10° and over as tilted, and eases flat or to 50°', () => {
    const map = fakeMap({ pitch: 9.9 })
    const r = rendererWith(map)
    expect(r.isTilted()).toBe(false)
    map.pitch = 10
    expect(r.isTilted()).toBe(true)
    r.setTilted(false)
    expect(map.easeTo).toHaveBeenLastCalledWith({ pitch: 0, duration: 1200 })
    r.setTilted(true)
    expect(map.easeTo).toHaveBeenLastCalledWith({ pitch: 50, duration: 1200 })
  })

  it('tells a listener when the camera settles, until unsubscribed', () => {
    const map = fakeMap()
    const listener = vi.fn()
    const off = rendererWith(map).onTiltChange(listener)
    map.fire('moveend')
    expect(listener).toHaveBeenCalledOnce()
    off()
    map.fire('moveend')
    expect(listener).toHaveBeenCalledOnce()
  })
})

describe('auto-rotation during a volume’s camera move', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('holds the 10 s tick until the move ends, then picks up again', () => {
    const map = fakeMap()
    const r = rendererWith(map)
    r.toggleAutoRotate()
    expect(map.easeTo).toHaveBeenCalledTimes(1)
    const stops = map.stop.mock.calls.length
    r.setTilted(true)
    // The rotation's own ease ends first, so its `moveend` is not ours.
    expect(map.stop).toHaveBeenCalledTimes(stops + 1)
    expect(map.easeTo).toHaveBeenLastCalledWith({ pitch: 50, duration: 1200 })
    // No tick lands on the move.
    vi.advanceTimersByTime(25_000)
    expect(map.easeTo).toHaveBeenCalledTimes(2)
    map.fire('moveend')
    // Rotation resumes at once and on its interval.
    expect(map.easeTo).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(10_000)
    expect(map.easeTo).toHaveBeenCalledTimes(4)
    r.dispose()
  })

  it('does not restart a rotation the viewer stopped during the move', () => {
    const map = fakeMap()
    const r = rendererWith(map)
    r.toggleAutoRotate()
    r.setTilted(true)
    r.toggleAutoRotate()
    map.fire('moveend')
    vi.advanceTimersByTime(30_000)
    expect(map.easeTo).toHaveBeenCalledTimes(2)
  })
})

describe('the volume’s sky and lifetime', () => {
  const spec = { layout: { defaultExaggeration: 40 } } as unknown as VolumeSpec

  it('turns the atmosphere glow off while a volume shows, and back on after', () => {
    const map = fakeMap()
    const r = rendererWith(map)
    r.setVolume(spec)
    expect(map.setSky).toHaveBeenLastCalledWith({ 'atmosphere-blend': 0 })
    r.setVolume(null)
    expect(map.setSky.mock.lastCall?.[0]['atmosphere-blend']).not.toBe(0)
  })

  it('puts the base imagery under a published volume, and none of the Earth’s own effects', () => {
    // As under any dataset: no day and night, city lights or clouds,
    // which show today's sun and live clouds, not the data's hour.
    const map = Object.assign(fakeMap(), { setLayoutProperty: vi.fn() })
    const r = rendererWith(map)
    const earth = {
      clearDatasetTexture: vi.fn(), setVisible: vi.fn(), setSunPosition: vi.fn(),
      setVolume: vi.fn(), setVolumeView: vi.fn(), volumeState: vi.fn(() => 'ready'),
    }
    const inner = r as unknown as { earthLayer: unknown; probeSource: unknown; probeOptions: unknown }
    inner.earthLayer = earth
    inner.probeSource = document.createElement('video')
    inner.probeOptions = {}
    r.setVolume(spec)
    r.showVolumeGround()
    expect(earth.clearDatasetTexture).toHaveBeenCalledOnce()
    expect(earth.setVisible).toHaveBeenLastCalledWith(false)
    expect(earth.setVisible).not.toHaveBeenCalledWith(true)
    expect(earth.setSunPosition).not.toHaveBeenCalled()
    expect(map.setLayoutProperty).toHaveBeenCalledWith('blue-marble-layer', 'visibility', 'visible')
    expect(map.setLayoutProperty).toHaveBeenCalledWith('black-marble-layer', 'visibility', 'visible')
    // The 2D map's probe goes, so the readout reads only what is drawn.
    expect(inner.probeSource).toBeNull()
    expect(inner.probeOptions).toBeNull()
    // And no glow comes back between the volume going and its 2D map
    // returning (`dropDatasetVolume`).
    r.setVolume(null)
    expect(map.setSky).toHaveBeenLastCalledWith({ 'atmosphere-blend': 0 })
  })

  it('holds a frame until the globe’s layer exists, and lets go of both on dispose', () => {
    const map = fakeMap()
    const r = rendererWith(map)
    expect(r.addVolumeFrame({} as never)).toBeNull()
    r.setVolume(spec, { ...DEFAULT_VOLUME_VIEW })
    expect(r.addVolumeFrame({} as never)).toEqual({ kind: 'held' })
    r.dispose()
    const held = r as unknown as { volume: unknown; pendingVolumeFrame: unknown }
    expect(held.volume).toBeNull()
    expect(held.pendingVolumeFrame).toBeNull()
    expect(map.remove).toHaveBeenCalledOnce()
  })
})

describe('the volume’s state, for its owner', () => {
  const spec = { layout: { defaultExaggeration: 40 } } as unknown as VolumeSpec
  const other = { layout: { defaultExaggeration: 20 } } as unknown as VolumeSpec

  /** A globe layer that says what it is told to, wired to the renderer
   *  as its construction wires the real one. */
  function withLayer(r: MapRenderer) {
    let state: VolumeState = 'none'
    let listener: ((s: VolumeState) => void) | null = null
    const layer = {
      failNext: false,
      setVolumeView: vi.fn(),
      setVolume: vi.fn((s: VolumeSpec | null) => layer.set(s ? (layer.failNext ? 'failed' : 'building') : 'none')),
      volumeState: () => state,
      onVolumeState: (fn: typeof listener) => { listener = fn },
      resetVolumeAssembly: vi.fn(),
      set(next: VolumeState) {
        if (next === state) return
        state = next
        listener?.(next)
      },
    }
    const internals = r as unknown as { earthLayer: unknown; tellVolumeState(): void }
    internals.earthLayer = layer
    layer.onVolumeState(() => internals.tellVolumeState())
    return layer
  }

  it('reads building before the globe’s layer exists, and tells only the current volume’s owner', () => {
    const r = rendererWith(fakeMap())
    const first: VolumeState[] = []
    const second: VolumeState[] = []
    r.setVolume(spec, undefined, s => first.push(s))
    expect(r.volumeState()).toBe('building')
    r.setVolume(other, undefined, s => second.push(s))
    r.setVolume(null)
    expect(r.volumeState()).toBe('none')
    expect(first).toEqual(['building'])
    expect(second).toEqual(['building'])
  })

  it('passes the layer’s state on, once for each change', () => {
    const r = rendererWith(fakeMap())
    const layer = withLayer(r)
    const told: VolumeState[] = []
    r.setVolume(spec, undefined, s => told.push(s))
    layer.set('ready')
    layer.set('ready')
    expect(told).toEqual(['building', 'ready'])
    expect(r.volumeState()).toBe('ready')
  })

  it('tells a failure the layer reports inside setVolume to the new owner', () => {
    const r = rendererWith(fakeMap())
    const layer = withLayer(r)
    layer.failNext = true
    const told: VolumeState[] = []
    r.setVolume(spec, undefined, s => told.push(s))
    expect(told).toEqual(['failed'])
  })

  it('reads failed once the context is lost, whatever the layer last said', () => {
    const r = rendererWith(fakeMap())
    const layer = withLayer(r)
    const told: VolumeState[] = []
    r.setVolume(spec, undefined, s => told.push(s))
    layer.set('ready')
    // As the `webglcontextlost` handler does.
    const internals = r as unknown as { graphicsLost: boolean; tellVolumeState(): void }
    internals.graphicsLost = true
    internals.tellVolumeState()
    expect(told).toEqual(['building', 'ready', 'failed'])
  })

  it('builds nothing on a globe whose context was lost, and lets the layer go of the last volume', () => {
    const r = rendererWith(fakeMap())
    const layer = withLayer(r)
    r.setVolume(spec)
    ;(r as unknown as { graphicsLost: boolean }).graphicsLost = true
    const told: VolumeState[] = []
    r.setVolume(other, undefined, s => told.push(s))
    expect(layer.setVolume).toHaveBeenLastCalledWith(null)
    expect(told).toEqual(['failed'])
    expect(r.addVolumeFrame({} as never)).toEqual({ kind: 'skip', reason: 'context-lost' })
    layer.setVolumeView.mockClear()
    r.setVolumeView({ ...DEFAULT_VOLUME_VIEW })
    expect(layer.setVolumeView).not.toHaveBeenCalled()
  })

  it('hands a seek’s reset to the layer', () => {
    const r = rendererWith(fakeMap())
    expect(() => r.resetVolumeAssembly()).not.toThrow()
    const layer = withLayer(r)
    r.resetVolumeAssembly()
    expect(layer.resetVolumeAssembly).toHaveBeenCalledOnce()
  })
})

describe('the camera someone chose', () => {
  function movingMap() {
    const map = fakeMap() as FakeMap & {
      getZoom: () => number
      isMoving: () => boolean
      moving: boolean
      at: { lng: number; lat: number }
    }
    map.at = { lng: -97, lat: 38 }
    map.moving = false
    map.getCenter = () => map.at
    map.getZoom = () => 3
    map.isMoving = () => map.moving
    return map
  }
  const settle = (r: MapRenderer, e?: object) => (r as unknown as { onMoveEnd(e?: object): void }).onMoveEnd(e)
  const move = (r: MapRenderer, e?: object) => (r as unknown as { noteMove(e?: object): void }).noteMove(e)

  it('counts moves that came to rest somewhere new, and not one that changed nothing', () => {
    const map = movingMap()
    const r = rendererWith(map)
    settle(r)
    const before = r.cameraSettles()
    settle(r)
    expect(r.cameraSettles()).toBe(before)
    map.at = { lng: -90, lat: 30 }
    settle(r)
    expect(r.cameraSettles()).toBe(before + 1)
  })

  it('does not count auto-rotation’s spin, nor call it a choice', () => {
    vi.useFakeTimers()
    try {
      const map = movingMap()
      const r = rendererWith(map)
      settle(r)
      const before = r.cameraSettles()
      r.toggleAutoRotate()
      // The rotation's ease carries its mark, which its events repeat.
      const spin = map.easeTo.mock.calls.at(-1)?.[1] as object
      expect(spin).toEqual({ terravizAutoRotate: true })
      map.at = { lng: -80, lat: 38 }
      settle(r, spin)
      expect(r.cameraSettles()).toBe(before)
      // As on a panel kept in step with a spinning one.
      map.at = { lng: -70, lat: 38 }
      settle(r, cameraSyncEventFor(spin))
      expect(r.cameraSettles()).toBe(before)
      map.moving = true
      move(r, spin)
      expect(r.isMovingByChoice()).toBe(false)
      r.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts a tour’s or Orbit’s move while the globe spins, and calls it a choice', () => {
    vi.useFakeTimers()
    try {
      const map = movingMap()
      const r = rendererWith(map)
      settle(r)
      const before = r.cameraSettles()
      r.toggleAutoRotate()
      // A flight that carries no mark: auto-rotation is still on, since
      // only a person's own input stops it.
      map.moving = true
      move(r)
      expect(r.isMovingByChoice()).toBe(true)
      map.at = { lng: 20, lat: 45 }
      settle(r)
      expect(r.cameraSettles()).toBe(before + 1)
      r.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

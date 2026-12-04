// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MapRenderer } from './mapRenderer'
import { DEFAULT_VOLUME_VIEW } from './volumeView'
import type { VolumeSpec } from './volumePass'

/**
 * The volume's camera and sky on `MapRenderer`, against a fake map: the
 * framing rules (`frameVolume`), the tilt toggle, the hold on
 * auto-rotation while either eases, the atmosphere glow, and what
 * `dispose` lets go of. MapLibre's own behaviour is not under test; the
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

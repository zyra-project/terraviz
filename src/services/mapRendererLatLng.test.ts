// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it, vi } from 'vitest'
import { MapRenderer } from './mapRenderer'
import { DEFAULT_VOLUME_VIEW } from './volumeView'

/**
 * The lat/lng callbacks are what the data-encoded value readout hangs
 * off, so "the handler never fires" is a silent failure rather than a
 * loud one: the coordinate strip simply stays empty and looks like a
 * dataset with nothing to report.
 *
 * `Evented.on` takes any string, so a misspelled or invented event
 * name type-checks, registers, and never runs. These tests pin the
 * names against the ones MapLibre documents as firing.
 */

/** Events MapLibre GL JS fires on the map for pointer motion, and the
 *  end of a camera move and the frame painted after it, after which a
 *  volume is read again. */
const REAL_MAP_EVENTS = new Set([
  'click', 'contextmenu', 'dblclick',
  'mousemove', 'mouseup', 'mousedown', 'mouseout', 'mouseover',
  'touchstart', 'touchmove', 'touchend', 'touchcancel',
  'moveend', 'render',
])

interface FakeMap {
  on: ReturnType<typeof vi.fn>
  off: ReturnType<typeof vi.fn>
  project: (lngLat: { lng: number; lat: number }) => { x: number; y: number }
  unproject: (p: [number, number]) => { lng: number; lat: number }
  handlers: Map<string, Set<(e: unknown) => void>>
  fire: (type: string, e: unknown) => void
  container: HTMLElement
  moving: boolean
}

function fakeMap(): FakeMap {
  const handlers = new Map<string, Set<(e: unknown) => void>>()
  const container = document.createElement('div')
  const map = {
    handlers,
    on: vi.fn((type: string, fn: (e: unknown) => void) => {
      if (!handlers.has(type)) handlers.set(type, new Set())
      handlers.get(type)!.add(fn)
    }),
    off: vi.fn((type: string, fn: (e: unknown) => void) => {
      handlers.get(type)?.delete(fn)
    }),
    // Identity round trip: every point is "on the globe" unless the
    // test says otherwise by passing a mismatched screen point.
    project: (lngLat: { lng: number; lat: number }) => ({ x: lngLat.lng, y: lngLat.lat }),
    unproject: ([x, y]: [number, number]) => ({ lng: x, lat: y }),
    fire: (type: string, e: unknown) => {
      for (const fn of handlers.get(type) ?? []) fn(e)
    },
    getCanvas: () => ({ clientWidth: 400, clientHeight: 200 }),
    container,
    getCanvasContainer: () => container,
    getContainer: () => container,
    moving: false,
    isMoving(this: FakeMap) {
      return this.moving
    },
  }
  return map as FakeMap
}

/** Attach a fake map to a renderer without booting MapLibre. */
function rendererWith(map: FakeMap): MapRenderer {
  const renderer = new MapRenderer()
  ;(renderer as unknown as { map: unknown }).map = map
  return renderer
}

const at = (lng: number, lat: number) => ({ lngLat: { lng, lat }, point: { x: lng, y: lat } })

describe('setLatLngCallbacks', () => {
  it('registers only events MapLibre actually fires', () => {
    const map = fakeMap()
    rendererWith(map).setLatLngCallbacks(vi.fn(), vi.fn())

    const registered = map.on.mock.calls.map(([type]) => type as string)
    expect(registered.length).toBeGreaterThan(0)
    for (const type of registered) {
      expect(REAL_MAP_EVENTS, `map.on('${type}') is not a MapLibre map event`).toContain(type)
    }
  })

  it('reports on mouse motion and on a touch drag', () => {
    const map = fakeMap()
    const onUpdate = vi.fn()
    rendererWith(map).setLatLngCallbacks(onUpdate, vi.fn())

    map.fire('mousemove', at(12, 34))
    expect(onUpdate).toHaveBeenCalledWith(34, 12, null, 'pointer')

    // A finger drag has to read out too — it is the only way to probe
    // a value on a phone.
    map.fire('touchmove', at(-5, 40))
    expect(onUpdate).toHaveBeenNthCalledWith(2, 40, -5, null, 'pointer')
  })

  it('clears when the cursor leaves the canvas or the sphere', () => {
    const map = fakeMap()
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    rendererWith(map).setLatLngCallbacks(onUpdate, onClear)

    map.fire('mouseout', {})
    expect(onClear).toHaveBeenCalledTimes(1)

    // Off-globe: the round trip does not land back on the screen point,
    // so empty space beside the sphere reports nothing rather than a
    // coordinate MapLibre unprojected anyway.
    map.fire('mousemove', { lngLat: { lng: 12, lat: 34 }, point: { x: 395, y: 5 } })
    expect(onClear).toHaveBeenCalledTimes(2)
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('replaces the previous handlers instead of stacking them', () => {
    const map = fakeMap()
    const renderer = rendererWith(map)
    const first = vi.fn()
    const second = vi.fn()

    renderer.setLatLngCallbacks(first, vi.fn())
    renderer.setLatLngCallbacks(second, vi.fn())
    map.fire('mousemove', at(1, 2))

    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })
})

describe('the readout over a volume', () => {
  const pick = {
    lat: 38.2,
    lon: -97.5,
    heightM: 2500,
    approximate: false,
    reading: { value: 42, units: 'ug m-3', noData: false, quantisationStep: 100 / 255 },
  }

  /** A renderer showing a volume, its layer's readout a spy. */
  function withVolume(pickVolume: (x: number, y: number) => unknown) {
    const map = fakeMap()
    const renderer = rendererWith(map)
    const inner = renderer as unknown as { volume: unknown; earthLayer: unknown }
    inner.volume = { spec: {}, view: {} }
    inner.earthLayer = { pickVolume: vi.fn(pickVolume) }
    return { map, renderer, pickVolume: (inner.earthLayer as { pickVolume: ReturnType<typeof vi.fn> }).pickVolume }
  }

  it('asks at the pointer’s place on the canvas, y up', () => {
    const { renderer, pickVolume } = withVolume(() => null)
    renderer.probeVolumeAt({ x: 100, y: 50 })
    // A quarter across a 400 × 200 canvas and a quarter down.
    expect(pickVolume).toHaveBeenCalledWith(-0.5, 0.5)
  })

  it('reports the voxel, where it is, in place of the surface under the pointer', () => {
    const { map, renderer } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(12, 34))
    expect(onUpdate).toHaveBeenCalledWith(38.2, -97.5, pick, 'pointer')
  })

  it('reports a voxel off the globe, where a column rises past the limb', () => {
    const { map, renderer } = withVolume(() => pick)
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    // A corner of the canvas, beside the sphere.
    map.fire('mousemove', { lngLat: { lng: 12, lat: 34 }, point: { x: 395, y: 5 } })
    expect(onUpdate).toHaveBeenCalledWith(38.2, -97.5, pick, 'pointer')
    expect(onClear).not.toHaveBeenCalled()
  })

  it('reads nothing of the volume off the canvas', () => {
    // A finger dragged off the globe onto a panel is still reported, by
    // the element the touch started on, at a point outside the canvas.
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    map.fire('touchmove', { type: 'touchmove', lngLat: { lng: 12, lat: 34 }, point: { x: 900, y: 900 } })
    expect(pickVolume).not.toHaveBeenCalled()
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('says a volume could not be read, rather than reading the surface behind it', () => {
    const { map, renderer } = withVolume(() => 'unread')
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(12, 34))
    expect(onUpdate).toHaveBeenCalledTimes(1)
    expect(onUpdate).toHaveBeenCalledWith(NaN, NaN, 'unread', 'pointer')
  })

  /** The end of a camera move, then the frame MapLibre paints after it. */
  const settle = (map: FakeMap) => {
    map.moving = false
    map.fire('moveend', {})
    map.fire('render', {})
  }
  const ndc = (x: number, y: number) => [(2 * x) / 400 - 1, 1 - (2 * y) / 200]

  it('does not read a volume while a finger moves the camera, then reads once where it lifted', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.moving = true
    map.fire('touchmove', { type: 'touchmove', ...at(100, 50) })
    map.fire('touchmove', { type: 'touchmove', ...at(110, 55) })
    expect(pickVolume).not.toHaveBeenCalled()
    settle(map)
    expect(pickVolume).toHaveBeenCalledTimes(1)
    expect(pickVolume).toHaveBeenLastCalledWith(...ndc(110, 55))
    expect(onUpdate).toHaveBeenCalledTimes(1)
    // A finger has no resting place: a later move of this globe (a
    // sibling's lockstep, a rotation) reads nothing at the old point.
    settle(map)
    settle(map)
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  /** A pointer event over the canvas, as the browser sends before a
   *  touch's own events or a mouse's. */
  const pointerOver = (map: FakeMap, type: 'pointerdown' | 'pointermove', pointerType: string) => {
    const e = new Event(type)
    Object.defineProperty(e, 'pointerType', { value: pointerType })
    map.container.dispatchEvent(e)
  }

  it('reads a tap once, its mouse events counted as the finger’s', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    // A tap, then the mouse events a browser sends after one, which no
    // pointer event repeats.
    pointerOver(map, 'pointerdown', 'touch')
    map.fire('mousemove', { type: 'mousemove', ...at(100, 50) })
    map.fire('mouseup', { type: 'mouseup', ...at(100, 50) })
    expect(pickVolume).toHaveBeenCalledTimes(1)
    // The next move of this globe reads there once, then nothing more:
    // a sibling's lockstep moves it every frame.
    settle(map)
    settle(map)
    settle(map)
    expect(pickVolume).toHaveBeenCalledTimes(2)
    // A mouse moved after the tap rests where it is again.
    pointerOver(map, 'pointermove', 'mouse')
    map.fire('mousemove', { type: 'mousemove', ...at(120, 60) })
    settle(map)
    settle(map)
    expect(pickVolume).toHaveBeenCalledTimes(5)
  })

  it('reads a tap at once while the camera eases, and holds a moving finger back', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    map.moving = true
    // A tap moves no camera: an ease in progress is no reason to wait.
    pointerOver(map, 'pointerdown', 'touch')
    map.fire('mousemove', { type: 'mousemove', ...at(100, 50) })
    expect(pickVolume).toHaveBeenCalledTimes(1)
    map.fire('touchmove', { type: 'touchmove', ...at(110, 55) })
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('takes the browser’s word for a mouse event before any pointer event', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    const from = (firesTouchEvents: boolean) => ({ sourceCapabilities: { firesTouchEvents } })
    // A tap's mouse event: the finger's.
    map.fire('mousemove', { type: 'mousemove', originalEvent: from(true), ...at(100, 50) })
    settle(map)
    settle(map)
    expect(pickVolume).toHaveBeenCalledTimes(2)
    // A real mouse: a resting place.
    map.fire('mousemove', { type: 'mousemove', originalEvent: from(false), ...at(120, 60) })
    settle(map)
    settle(map)
    expect(pickVolume).toHaveBeenCalledTimes(5)
  })

  it('stops listening for pointer events with the rest', () => {
    const map = fakeMap()
    const add = vi.spyOn(map.container, 'addEventListener')
    const remove = vi.spyOn(map.container, 'removeEventListener')
    const renderer = rendererWith(map)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    expect(add).toHaveBeenCalledTimes(4)
    expect(remove).toHaveBeenCalledTimes(2)
    for (const [type, fn] of remove.mock.calls) expect(add.mock.calls.some(([t, f]) => t === type && f === fn)).toBe(true)
  })

  it('forgets where a finger lifted though no volume showed then', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const inner = renderer as unknown as { volume: unknown }
    const volume = inner.volume
    inner.volume = null
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    map.fire('touchmove', { type: 'touchmove', ...at(100, 50) })
    settle(map)
    // A volume appears, and the camera moves to frame it.
    inner.volume = volume
    settle(map)
    expect(pickVolume).not.toHaveBeenCalled()
  })

  it('reads a volume where a mouse drag let go, not where it started', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    map.fire('mousemove', { type: 'mousemove', ...at(100, 50) })
    // MapLibre holds mousemove back while the drag pans the map; the
    // button's release still arrives.
    map.moving = true
    map.fire('mouseup', { type: 'mouseup', ...at(150, 80) })
    settle(map)
    expect(pickVolume).toHaveBeenCalledTimes(2)
    expect(pickVolume).toHaveBeenLastCalledWith(...ndc(150, 80))
    // A mouse still rests there: the next move of the camera reads again.
    settle(map)
    expect(pickVolume).toHaveBeenCalledTimes(3)
  })

  it('reads again on the frame painted after the move ends, not before', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    map.fire('mousemove', at(100, 50))
    // A frame painted with no move ending reads nothing new.
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
    // moveend comes before MapLibre paints the camera's last frame.
    map.fire('moveend', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
  })

  it('reads nothing again after the camera stops once the pointer has left', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    map.fire('mousemove', at(100, 50))
    map.fire('mouseout', {})
    settle(map)
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('reads a surface pointer again only over a volume', () => {
    // Without a volume nothing under a still pointer changes its reading
    // when the camera stops, as before.
    const map = fakeMap()
    const onUpdate = vi.fn()
    rendererWith(map).setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(12, 34))
    settle(map)
    expect(onUpdate).toHaveBeenCalledTimes(1)
  })

  it('falls back to the surface where the volume shows nothing', () => {
    const { map, renderer } = withVolume(() => null)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(12, 34))
    expect(onUpdate).toHaveBeenCalledWith(34, 12, null, 'pointer')
  })

  it('reads a readout that throws as unread, and says so once a volume', async () => {
    const { logger } = await import('../utils/logger')
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const { map, renderer } = withVolume(() => {
      throw new RangeError('volume: texel (3, 0, 0) was not read back')
    })
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(12, 34))
    map.fire('mousemove', at(13, 35))
    expect(onUpdate).toHaveBeenNthCalledWith(1, NaN, NaN, 'unread', 'pointer')
    expect(onUpdate).toHaveBeenNthCalledWith(2, NaN, NaN, 'unread', 'pointer')
    const warned = () => warn.mock.calls.filter(c => String(c[0]).includes('volume readout')).length
    expect(warned()).toBe(1)
    // The next volume's failure is its own, and is logged.
    const layer = (renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolume = vi.fn()
    layer.setVolumeView = vi.fn()
    layer.volumeState = () => 'building'
    renderer.setVolume({} as never, DEFAULT_VOLUME_VIEW)
    map.fire('mousemove', at(14, 36))
    expect(warned()).toBe(2)
    warn.mockRestore()
  })

  /** The end of a move the arrow keys made, then the frame after it. */
  const keyMove = (map: FakeMap, key = 'ArrowLeft') => {
    map.moving = false
    map.fire('moveend', { originalEvent: new KeyboardEvent('keydown', { key }) })
  }
  const mark = (map: FakeMap) => map.container.querySelector<HTMLElement>('.volume-centre-mark')

  it('reads the centre of the view once a keyboard move is painted, and says where', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(map)
    expect(pickVolume).not.toHaveBeenCalled()
    map.fire('render', {})
    // The middle of the 400 × 200 canvas.
    expect(pickVolume).toHaveBeenCalledWith(0, 0)
    expect(onUpdate).toHaveBeenCalledWith(38.2, -97.5, pick, 'centre')
    expect(mark(map)?.hidden).toBe(false)
    // Once: later frames of a still camera read nothing more.
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('reads where a held key stops, not at every repeat', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    keyMove(map)
    // The repeat's ease has begun before the frame is painted.
    map.moving = true
    map.fire('render', {})
    map.fire('moveend', { originalEvent: new KeyboardEvent('keydown', { key: 'ArrowLeft' }) })
    map.fire('render', {})
    expect(pickVolume).not.toHaveBeenCalled()
    map.moving = false
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('goes back to the pointer for a move the pointer made, and takes the mark away', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(100, 50))
    keyMove(map)
    map.fire('render', {})
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'centre')
    // A wheel notch: its move carries a wheel event, and the pointer is
    // where the person is looking again.
    map.fire('moveend', { originalEvent: new Event('wheel') })
    expect(mark(map)?.hidden).toBe(true)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenLastCalledWith(...ndc(100, 50))
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'pointer')
  })

  it('takes the mark away when the pointer moves', () => {
    const { map, renderer } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    keyMove(map)
    map.fire('render', {})
    expect(mark(map)?.hidden).toBe(false)
    map.fire('mousemove', at(100, 50))
    expect(mark(map)?.hidden).toBe(true)
  })

  it('says the centre is off the globe when nothing is there', () => {
    // Nothing of the volume at the centre, and the centre beside the
    // sphere: its unprojected point does not project back to it.
    const { map, renderer } = withVolume(() => null)
    map.unproject = () => ({ lng: 999, lat: 999 })
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    keyMove(map)
    map.fire('render', {})
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onClear).toHaveBeenCalledWith('centre')
  })

  it('reads nothing at the centre without a volume', () => {
    const map = fakeMap()
    const onUpdate = vi.fn()
    rendererWith(map).setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(map)
    map.fire('render', {})
    expect(onUpdate).not.toHaveBeenCalled()
    expect(mark(map)).toBeNull()
  })

  it('asks nothing of the layer with no volume shown', () => {
    const { renderer, pickVolume } = withVolume(() => pick)
    ;(renderer as unknown as { volume: unknown }).volume = null
    expect(renderer.probeVolumeAt({ x: 1, y: 1 })).toBeNull()
    expect(pickVolume).not.toHaveBeenCalled()
  })
})

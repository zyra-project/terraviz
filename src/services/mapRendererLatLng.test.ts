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
  'movestart', 'moveend', 'render',
])

interface FakeMap {
  on: ReturnType<typeof vi.fn>
  canvas: HTMLCanvasElement
  off: ReturnType<typeof vi.fn>
  project: (lngLat: { lng: number; lat: number }) => { x: number; y: number }
  unproject: (p: [number, number]) => { lng: number; lat: number }
  handlers: Map<string, Set<(e: unknown) => void>>
  fire: (type: string, e: unknown) => void
  container: HTMLElement
  moving: boolean
  getCenter: () => { lng: number; lat: number }
  triggerRepaint: ReturnType<typeof vi.fn>
}

function fakeMap(): FakeMap {
  const handlers = new Map<string, Set<(e: unknown) => void>>()
  const container = document.createElement('div')
  // A 400 × 200 canvas inside the container, as MapLibre's is: the
  // keyboard's events reach the container from it.
  const canvas = document.createElement('canvas')
  Object.defineProperty(canvas, 'clientWidth', { value: 400 })
  Object.defineProperty(canvas, 'clientHeight', { value: 200 })
  canvas.tabIndex = 0
  container.appendChild(canvas)
  const map = {
    canvas,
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
    getCanvas: () => canvas,
    // The center of the canvas, unprojected as above.
    getCenter: () => ({ lng: 200, lat: 100 }),
    container,
    getCanvasContainer: () => container,
    getContainer: () => container,
    triggerRepaint: vi.fn(),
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
    inner.earthLayer = { pickVolume: vi.fn(pickVolume), volumeState: () => 'ready' }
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

  it('stops listening for pointer and key events with the rest', () => {
    const map = fakeMap()
    const add = vi.spyOn(map.container, 'addEventListener')
    const remove = vi.spyOn(map.container, 'removeEventListener')
    const renderer = rendererWith(map)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    // Pointer down and move, key down and up, focus leaving.
    expect(add).toHaveBeenCalledTimes(5)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    expect(add).toHaveBeenCalledTimes(10)
    expect(remove).toHaveBeenCalledTimes(5)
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

  const key = (type: 'keydown' | 'keyup', k = 'ArrowLeft', init: KeyboardEventInit = {}) =>
    new KeyboardEvent(type, { key: k, code: k, bubbles: true, ...init })
  /** A move the arrow keys made, from its start to its end; the frame
   *  after it is the test's to paint. */
  const keyMove = (map: FakeMap, k = 'ArrowLeft') => {
    const e = key('keydown', k)
    map.moving = true
    map.fire('movestart', { originalEvent: e })
    map.moving = false
    map.fire('moveend', { originalEvent: e })
  }
  /** A move with no event: a tour's flight, auto-rotation, Orbit
   *  framing the volume, a panel kept in step. */
  const otherMove = (map: FakeMap, eventData: object = {}) => {
    map.moving = true
    map.fire('movestart', eventData)
    map.moving = false
    map.fire('moveend', eventData)
  }
  const press = (map: FakeMap, type: 'keydown' | 'keyup', k = 'ArrowLeft', init: KeyboardEventInit = {}) =>
    map.canvas.dispatchEvent(key(type, k, init))
  const mark = (map: FakeMap) => map.container.querySelector<HTMLElement>('.volume-center-mark')

  it('reads the center of the view once a keyboard move is painted, and says where', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(map)
    expect(pickVolume).not.toHaveBeenCalled()
    expect(mark(map)).toBeNull()
    map.fire('render', {})
    // The middle of the 400 × 200 canvas.
    expect(pickVolume).toHaveBeenCalledWith(0, 0)
    expect(onUpdate).toHaveBeenCalledWith(38.2, -97.5, pick, 'center')
    expect(mark(map)?.hidden).toBe(false)
    // Once: later frames of a still camera read nothing more.
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('reads the center where the 3D layer shows nothing there, as the center’s', () => {
    // The center of the view is always on the globe: its place is read
    // with nothing of the volume, and no check of the sphere.
    const { map, renderer } = withVolume(() => null)
    map.unproject = () => ({ lng: 999, lat: 999 })
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    keyMove(map)
    map.fire('render', {})
    // The fake's center, 200° east, folded into −180..180.
    expect(onUpdate).toHaveBeenCalledWith(100, -160, null, 'center')
    expect(onClear).not.toHaveBeenCalled()
    expect(mark(map)?.hidden).toBe(false)
  })

  it('reads where a held key stops, once, on its release', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    press(map, 'keydown')
    keyMove(map)
    // The repeat's ease has begun before the frame is painted.
    map.moving = true
    map.fire('render', {})
    press(map, 'keydown', 'ArrowLeft', { repeat: true })
    map.fire('moveend', { originalEvent: key('keydown') })
    map.fire('movestart', { originalEvent: key('keydown') })
    map.fire('render', {})
    map.moving = false
    map.fire('moveend', { originalEvent: key('keydown') })
    // The last ease ended with the key still down: nothing yet.
    map.fire('render', {})
    expect(pickVolume).not.toHaveBeenCalled()
    // A still map paints no other frame: the release asks for one, and
    // reads by it.
    press(map, 'keyup')
    expect(map.triggerRepaint).toHaveBeenCalled()
    expect(pickVolume).not.toHaveBeenCalled()
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('reads by the frame after the move when the key comes up before it is painted', () => {
    // The readout reads by the frame last drawn: read on the release
    // itself, it would read the frame before the move ended.
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    press(map, 'keydown')
    keyMove(map)
    press(map, 'keyup')
    expect(pickVolume).not.toHaveBeenCalled()
    expect(map.triggerRepaint).toHaveBeenCalled()
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('reads by the next frame on Enter between a move’s end and its frame', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    // A tour's flight has ended; its last frame is not painted yet.
    otherMove(map)
    press(map, 'keydown', 'Enter')
    expect(pickVolume).not.toHaveBeenCalled()
    press(map, 'keyup', 'Enter')
    expect(map.triggerRepaint).toHaveBeenCalled()
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center')
  })

  it('puts the last center reading away when the next keyboard move starts', () => {
    // Left up, it would stand while the view moves on, and the reading
    // still waiting to be said would be said of a place the view left.
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    keyMove(map)
    map.fire('render', {})
    expect(onUpdate).toHaveBeenCalledTimes(1)
    press(map, 'keydown', 'ArrowRight')
    map.moving = true
    map.fire('movestart', { originalEvent: key('keydown', 'ArrowRight') })
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(mark(map)?.hidden).toBe(true)
    map.moving = false
    map.fire('moveend', { originalEvent: key('keydown', 'ArrowRight') })
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
    press(map, 'keyup', 'ArrowRight')
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center')
    expect(mark(map)?.hidden).toBe(false)
  })

  it('folds the center’s longitude into −180..180', () => {
    // MapLibre's camera center keeps counting past ±180 as the globe
    // turns; with no voxel there, the center's own place is read.
    const { map, renderer } = withVolume(() => null)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    for (const [lng, folded] of [[190, -170], [-190, 170], [540, 180], [-540, 180], [-180, 180], [45, 45]]) {
      map.getCenter = () => ({ lng, lat: 10 })
      keyMove(map)
      map.fire('render', {})
      expect(onUpdate).toHaveBeenLastCalledWith(10, folded, null, 'center')
    }
  })

  it('reads once with reduced motion, where each repeat lands at once', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    press(map, 'keydown')
    for (let i = 0; i < 4; i++) {
      if (i) press(map, 'keydown', 'ArrowLeft', { repeat: true })
      keyMove(map)
      map.fire('render', {})
    }
    expect(pickVolume).not.toHaveBeenCalled()
    press(map, 'keyup')
    map.fire('render', {})
    expect(onUpdate).toHaveBeenCalledTimes(1)
    expect(onUpdate).toHaveBeenCalledWith(38.2, -97.5, pick, 'center')
  })

  it('does not wait for a held modifier: Shift with an arrow turns the view', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    press(map, 'keydown', 'Shift')
    press(map, 'keydown', 'ArrowLeft', { shiftKey: true })
    press(map, 'keyup', 'ArrowLeft', { shiftKey: true })
    keyMove(map)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('forgets keys held when focus leaves the canvas', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    // Tab: down on the canvas, up wherever focus went.
    press(map, 'keydown', 'Tab')
    map.canvas.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    keyMove(map)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('reads the center again on Enter, and where a move stops if one is under way', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    press(map, 'keydown', 'Enter')
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center')
    press(map, 'keyup', 'Enter')
    // A held Enter reads once; Enter with a modifier is not this key.
    press(map, 'keydown', 'Enter', { repeat: true })
    press(map, 'keydown', 'Enter', { ctrlKey: true })
    expect(pickVolume).toHaveBeenCalledTimes(1)
    press(map, 'keyup', 'Enter')
    // During a tour's flight: read once it rests.
    map.moving = true
    map.fire('movestart', {})
    press(map, 'keydown', 'Enter')
    press(map, 'keyup', 'Enter')
    expect(pickVolume).toHaveBeenCalledTimes(1)
    map.moving = false
    map.fire('moveend', {})
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center')
  })

  it('reads nothing on Enter from a control beside the canvas', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    const button = document.createElement('button')
    map.container.appendChild(button)
    button.dispatchEvent(key('keydown', 'Enter'))
    expect(pickVolume).not.toHaveBeenCalled()
  })

  it('puts a center reading away when another move takes the center elsewhere', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    keyMove(map)
    map.fire('render', {})
    expect(mark(map)?.hidden).toBe(false)
    // A tour's flight, auto-rotation, Orbit framing the volume: no
    // event of the visitor's, and the center is somewhere else now.
    otherMove(map)
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(mark(map)?.hidden).toBe(true)
    // With no pointer resting on the canvas, nothing is read in its place.
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
    expect(onUpdate).toHaveBeenCalledTimes(1)
  })

  it('leaves a pointer reading to be read again after such a move, as before', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(vi.fn(), onClear)
    map.fire('mousemove', at(100, 50))
    otherMove(map, { terravizCameraSync: true })
    expect(onClear).not.toHaveBeenCalled()
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
  })

  it('goes back to the pointer for a move the pointer made, and takes the mark away', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(100, 50))
    keyMove(map)
    map.fire('render', {})
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center')
    // A wheel notch: its move carries a wheel event, and the pointer is
    // where the person is looking again.
    otherMove(map, { originalEvent: new Event('wheel') })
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

  it('reads the pointer, not the center, when it moves between the key’s end and the paint', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(map)
    map.fire('mousemove', at(100, 50))
    map.fire('render', {})
    expect(onUpdate.mock.calls.map((c) => c[3])).toEqual(['pointer', 'pointer'])
    expect(pickVolume).toHaveBeenLastCalledWith(...ndc(100, 50))
    expect(mark(map)?.hidden ?? true).toBe(true)
  })

  it('keeps the keyboard’s reading through a mousemove that moved nothing', () => {
    const { map, renderer } = withVolume(() => pick)
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(100, 50))
    keyMove(map)
    map.fire('render', {})
    // A browser's mousemove under a resting pointer: same place.
    map.fire('mousemove', at(100, 50))
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center')
    expect(mark(map)?.hidden).toBe(false)

    // Or, with no place seen yet, a mouse event that moved by nothing.
    const fresh = withVolume(() => pick)
    const onFresh = vi.fn()
    fresh.renderer.setLatLngCallbacks(onFresh, vi.fn())
    keyMove(fresh.map)
    fresh.map.fire('render', {})
    fresh.map.fire('mousemove', { ...at(100, 50), originalEvent: new MouseEvent('mousemove') })
    expect(onFresh).toHaveBeenCalledTimes(1)
    fresh.map.fire('mousemove', { ...at(100, 50), originalEvent: new MouseEvent('mousemove', { movementX: 3 }) })
    expect(onFresh).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'pointer')
  })

  it('keeps the keyboard’s reading when the pointer leaves the canvas', () => {
    const { map, renderer } = withVolume(() => pick)
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(vi.fn(), onClear)
    keyMove(map)
    map.fire('render', {})
    map.fire('mouseout', {})
    expect(onClear).not.toHaveBeenCalled()
    expect(mark(map)?.hidden).toBe(false)
  })

  it('reads nothing at the center without a volume, or before it is drawn', () => {
    const map = fakeMap()
    const onUpdate = vi.fn()
    rendererWith(map).setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(map)
    map.fire('render', {})
    press(map, 'keydown', 'Enter')
    expect(onUpdate).not.toHaveBeenCalled()
    expect(mark(map)).toBeNull()

    const shown = withVolume(() => pick)
    ;(shown.renderer as unknown as { earthLayer: { volumeState: () => string } }).earthLayer.volumeState = () => 'building'
    shown.renderer.setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(shown.map)
    shown.map.fire('render', {})
    press(shown.map, 'keydown', 'Enter')
    expect(shown.pickVolume).not.toHaveBeenCalled()
  })

  it('puts away a reading of the volume when it is dropped or replaced, and the mark with it', () => {
    const { map, renderer } = withVolume(() => pick)
    const layer = (renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolume = vi.fn()
    layer.setVolumeView = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(vi.fn(), onClear)
    keyMove(map)
    map.fire('render', {})
    renderer.setVolume(null)
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(mark(map)?.hidden).toBe(true)
    // A reading of the surface says nothing of the volume, and stays.
    map.fire('mousemove', at(100, 50))
    renderer.setVolume({} as never, DEFAULT_VOLUME_VIEW)
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('reads on Enter where the camera rests, through a tour\u2019s next flight, and stops the spin', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const interrupt = vi.spyOn(renderer, 'interruptAutoRotate')
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    map.moving = true
    map.fire('movestart', {})
    press(map, 'keydown', 'Enter')
    press(map, 'keyup', 'Enter')
    expect(interrupt).toHaveBeenCalledTimes(1)
    // The flight ends and the next begins before the frame is painted.
    map.fire('moveend', {})
    map.fire('movestart', {})
    map.fire('render', {})
    expect(pickVolume).not.toHaveBeenCalled()
    map.moving = false
    map.fire('moveend', {})
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('does not count a key pressed with Cmd, Ctrl or Alt as held: macOS sends it no keyup', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    press(map, 'keydown', 'Meta', { metaKey: true })
    press(map, 'keydown', '=', { metaKey: true })
    press(map, 'keyup', 'Meta')
    keyMove(map)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('forgets every held key when Cmd comes up, or the window loses focus', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    press(map, 'keydown', 'a')
    press(map, 'keyup', 'Meta')
    keyMove(map)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
    press(map, 'keydown', 'a')
    window.dispatchEvent(new Event('blur'))
    keyMove(map)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
    renderer.clearLatLngCallbacks()
  })

  it('reads a center reading again, from the next frame, when the volume is drawn differently there', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const layer = (renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolumeView = vi.fn()
    let next: unknown = { kind: 'copy', frame: 0, step: 3, completes: true }
    layer.addVolumeFrame = vi.fn(() => next)
    ;(renderer as unknown as { volume: { view: unknown } }).volume.view = { ...DEFAULT_VOLUME_VIEW }
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    const readAgain = () => onUpdate.mock.calls.filter((c) => c[4] === true).length
    keyMove(map)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)

    // The same view sent again changes nothing; a new opacity does, read
    // by the frame drawn with it, not before.
    renderer.setVolumeView({ ...DEFAULT_VOLUME_VIEW })
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
    renderer.setVolumeView({ ...DEFAULT_VOLUME_VIEW, densityPerKm: DEFAULT_VOLUME_VIEW.densityPerKm * 2 })
    expect(map.triggerRepaint).toHaveBeenCalled()
    expect(pickVolume).toHaveBeenCalledTimes(1)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center', true)
    expect(mark(map)?.hidden).toBe(false)
    // Once: later frames read nothing more.
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)

    // A new timestep shown; the same one assembled again is not new.
    renderer.addVolumeFrame({} as never)
    map.fire('render', {})
    expect(readAgain()).toBe(2)
    renderer.addVolumeFrame({} as never)
    next = { kind: 'copy', frame: 1, step: 4, completes: false }
    renderer.addVolumeFrame({} as never)
    map.fire('render', {})
    expect(readAgain()).toBe(2)
    next = { kind: 'copy', frame: 0, step: 4, completes: true }
    renderer.addVolumeFrame({} as never)
    map.fire('render', {})
    expect(readAgain()).toBe(3)

    // Terrain turned on moves the volume's floor.
    let terrain: unknown = null
    Object.assign(map, {
      setTerrain: (spec: unknown) => {
        terrain = spec
      },
      getTerrain: () => terrain,
    })
    layer.setTerrainExaggeration = vi.fn()
    renderer.toggleTerrain(true)
    map.fire('render', {})
    expect(readAgain()).toBe(4)
    expect(onClear).not.toHaveBeenCalled()
  })

  it('puts a center reading away when the volume it was read again from no longer draws', () => {
    const { map, renderer } = withVolume(() => pick)
    const layer = (renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolumeView = vi.fn()
    ;(renderer as unknown as { volume: { view: unknown } }).volume.view = { ...DEFAULT_VOLUME_VIEW }
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(vi.fn(), onClear)
    keyMove(map)
    map.fire('render', {})
    layer.volumeState = () => 'failed'
    renderer.setVolumeView({ ...DEFAULT_VOLUME_VIEW, densityPerKm: DEFAULT_VOLUME_VIEW.densityPerKm * 2 })
    map.fire('render', {})
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(mark(map)?.hidden).toBe(true)
  })

  it('reads nothing again under a pointer reading, or once a move has taken the center away', () => {
    const { map, renderer, pickVolume } = withVolume(() => pick)
    const layer = (renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolumeView = vi.fn()
    ;(renderer as unknown as { volume: { view: unknown } }).volume.view = { ...DEFAULT_VOLUME_VIEW }
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    keyMove(map)
    map.fire('render', {})
    // A view change, then a tour's flight before the frame.
    renderer.setVolumeView({ ...DEFAULT_VOLUME_VIEW, densityPerKm: DEFAULT_VOLUME_VIEW.densityPerKm * 2 })
    otherMove(map)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('leaves a pointer reading when the volume is drawn differently, as before', () => {
    const { map, renderer } = withVolume(() => pick)
    const layer = (renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolumeView = vi.fn()
    ;(renderer as unknown as { volume: { view: unknown } }).volume.view = { ...DEFAULT_VOLUME_VIEW }
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(vi.fn(), onClear)
    map.fire('mousemove', at(100, 50))
    renderer.setVolumeView({ ...DEFAULT_VOLUME_VIEW, densityPerKm: DEFAULT_VOLUME_VIEW.densityPerKm * 2 })
    expect(onClear).not.toHaveBeenCalled()
  })

  it('takes the mark away with the handlers', () => {
    const { map, renderer } = withVolume(() => pick)
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    keyMove(map)
    map.fire('render', {})
    renderer.clearLatLngCallbacks()
    expect(mark(map)?.hidden).toBe(true)
    // And the keyboard's listeners: Enter reads nothing now.
    press(map, 'keydown', 'Enter')
    expect(mark(map)?.hidden).toBe(true)
  })

  /** The layer saying the texels a `'pending'` readout waited on have
   *  landed (`EarthTileLayer.onVolumeReadsLanded`, Phase 4e-3). */
  const landed = (renderer: MapRenderer) =>
    (renderer as unknown as { latLngVolumeReadsLanded: (() => void) | null }).latLngVolumeReadsLanded?.()
  /** A layer answering `answers` in turn, then the last one for good. */
  const inTurn = (...answers: unknown[]) => () => (answers.length > 1 ? answers.shift() : answers[0])

  it('keeps what the strip shows while the texels are on their way, and reads the same point once they land', () => {
    const { map, renderer, pickVolume } = withVolume(inTurn('pending', pick))
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    map.fire('mousemove', at(100, 50))
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onClear).not.toHaveBeenCalled()
    landed(renderer)
    expect(pickVolume).toHaveBeenCalledTimes(2)
    expect(pickVolume).toHaveBeenLastCalledWith(-0.5, 0.5)
    expect(onUpdate).toHaveBeenCalledWith(38.2, -97.5, pick, 'pointer')
    // Read once: a later landing (another reading's texels) reads nothing.
    landed(renderer)
    expect(pickVolume).toHaveBeenCalledTimes(2)
  })

  it('reads the surface under a point that waited, where the volume turns out to show nothing', () => {
    const { map, renderer } = withVolume(inTurn('pending', null))
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(12, 34))
    landed(renderer)
    expect(onUpdate).toHaveBeenCalledWith(34, 12, null, 'pointer')
  })

  it('reads only the newest point while texels are on their way', () => {
    const { map, renderer, pickVolume } = withVolume(inTurn('pending', 'pending', pick))
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(100, 50))
    map.fire('mousemove', at(300, 150))
    landed(renderer)
    expect(pickVolume).toHaveBeenCalledTimes(3)
    expect(pickVolume).toHaveBeenLastCalledWith(0.5, -0.5)
    expect(onUpdate).toHaveBeenCalledTimes(1)
  })

  it('drops a reading on its way when the pointer leaves, or the volume goes', () => {
    const left = withVolume(() => 'pending')
    const onClear = vi.fn()
    left.renderer.setLatLngCallbacks(vi.fn(), onClear)
    left.map.fire('mousemove', at(100, 50))
    left.map.fire('mouseout', {})
    expect(onClear).toHaveBeenCalledTimes(1)
    landed(left.renderer)
    expect(left.pickVolume).toHaveBeenCalledTimes(1)

    const dropped = withVolume(() => 'pending')
    const layer = (dropped.renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolume = vi.fn()
    layer.setVolumeView = vi.fn()
    dropped.renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    dropped.map.fire('mousemove', at(100, 50))
    dropped.renderer.setVolume(null)
    landed(dropped.renderer)
    expect(dropped.pickVolume).toHaveBeenCalledTimes(1)
  })

  it('reads the center once its texels land, and drops it when the view moves on first', () => {
    const { map, renderer, pickVolume } = withVolume(inTurn('pending', pick))
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(map)
    map.fire('render', {})
    expect(onUpdate).not.toHaveBeenCalled()
    expect(mark(map)).toBeNull()
    landed(renderer)
    expect(pickVolume).toHaveBeenLastCalledWith(0, 0)
    expect(onUpdate).toHaveBeenCalledWith(38.2, -97.5, pick, 'center')
    expect(mark(map)?.hidden).toBe(false)

    const moved = withVolume(() => 'pending')
    moved.renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    keyMove(moved.map)
    moved.map.fire('render', {})
    // A tour's flight takes the center elsewhere before the texels land.
    otherMove(moved.map)
    landed(moved.renderer)
    expect(moved.pickVolume).toHaveBeenCalledTimes(1)
  })

  it('reads a center reading taken again as one taken again, once its texels land', () => {
    const { map, renderer } = withVolume(inTurn(pick, 'pending', pick))
    const layer = (renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolumeView = vi.fn()
    ;(renderer as unknown as { volume: { view: unknown } }).volume.view = { ...DEFAULT_VOLUME_VIEW }
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(map)
    map.fire('render', {})
    renderer.setVolumeView({ ...DEFAULT_VOLUME_VIEW, densityPerKm: DEFAULT_VOLUME_VIEW.densityPerKm * 2 })
    map.fire('render', {})
    expect(onUpdate).toHaveBeenCalledTimes(1)
    landed(renderer)
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center', true)
  })

  it('drops a pointer reading on its way when the pointer leaves, keeping the center reading shown', () => {
    const { map, renderer, pickVolume } = withVolume(inTurn(pick, 'pending', pick))
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    keyMove(map)
    map.fire('render', {})
    map.fire('mousemove', at(100, 50))
    expect(pickVolume).toHaveBeenCalledTimes(2)
    map.fire('mouseout', {})
    expect(onClear).not.toHaveBeenCalled()
    landed(renderer)
    // Not read where the pointer was, over the keyboard's reading.
    expect(pickVolume).toHaveBeenCalledTimes(2)
    expect(onUpdate).toHaveBeenCalledTimes(1)
    expect(mark(map)?.hidden).toBe(false)
  })

  it('keeps a center reading on its way when the pointer leaves, and reads and says it once it lands', () => {
    // A pointer's reading shown, then Enter, whose texels are on their way.
    const { map, renderer, pickVolume } = withVolume(inTurn(pick, 'pending', pick))
    const onUpdate = vi.fn()
    const onClear = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, onClear)
    map.fire('mousemove', at(100, 50))
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'pointer')
    keyMove(map)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
    map.fire('mouseout', {})
    // The pointer's reading goes with the pointer...
    expect(onClear).toHaveBeenCalledTimes(1)
    landed(renderer)
    // ...and the keyboard's lands, said as a new reading.
    expect(pickVolume).toHaveBeenCalledTimes(3)
    expect(pickVolume).toHaveBeenLastCalledWith(0, 0)
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center')
    expect(mark(map)?.hidden).toBe(false)
  })

  it('drops any reading on its way when the camera moves, the pointer’s too', () => {
    const { map, renderer, pickVolume } = withVolume(inTurn('pending', pick))
    renderer.setLatLngCallbacks(vi.fn(), vi.fn())
    map.fire('mousemove', at(100, 50))
    otherMove(map)
    landed(renderer)
    expect(pickVolume).toHaveBeenCalledTimes(1)
  })

  it('lets a pointer reading on its way land over a center reading the volume redraws', () => {
    const { map, renderer, pickVolume } = withVolume(inTurn(pick, 'pending', pick))
    const layer = (renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolumeView = vi.fn()
    ;(renderer as unknown as { volume: { view: unknown } }).volume.view = { ...DEFAULT_VOLUME_VIEW }
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(map)
    map.fire('render', {})
    map.fire('mousemove', at(100, 50))
    // A new picture before the pointer's texels land reads no center.
    renderer.setVolumeView({ ...DEFAULT_VOLUME_VIEW, densityPerKm: DEFAULT_VOLUME_VIEW.densityPerKm * 2 })
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
    landed(renderer)
    expect(pickVolume).toHaveBeenLastCalledWith(...ndc(100, 50))
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'pointer')
  })

  it('still says a center reading Enter asked for when a new picture reads it again before it lands', () => {
    const { map, renderer, pickVolume } = withVolume(inTurn(pick, 'pending', 'pending', pick))
    const layer = (renderer as unknown as { earthLayer: Record<string, unknown> }).earthLayer
    layer.setVolumeView = vi.fn()
    ;(renderer as unknown as { volume: { view: unknown } }).volume.view = { ...DEFAULT_VOLUME_VIEW }
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    keyMove(map)
    map.fire('render', {})
    press(map, 'keydown', 'Enter')
    press(map, 'keyup', 'Enter')
    expect(pickVolume).toHaveBeenCalledTimes(2)
    renderer.setVolumeView({ ...DEFAULT_VOLUME_VIEW, densityPerKm: DEFAULT_VOLUME_VIEW.densityPerKm * 2 })
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(3)
    landed(renderer)
    // Said, as Enter asked: not shown quietly as a picture's reading.
    expect(onUpdate).toHaveBeenCalledTimes(2)
    expect(onUpdate.mock.calls[1]).toEqual([38.2, -97.5, pick, 'center'])
  })

  it('keeps a center reading on its way through a mousemove that moved nothing', () => {
    const { map, renderer, pickVolume } = withVolume(inTurn(pick, 'pending', pick))
    const onUpdate = vi.fn()
    renderer.setLatLngCallbacks(onUpdate, vi.fn())
    map.fire('mousemove', at(100, 50))
    keyMove(map)
    map.fire('render', {})
    expect(pickVolume).toHaveBeenCalledTimes(2)
    map.fire('mousemove', at(100, 50))
    expect(pickVolume).toHaveBeenCalledTimes(2)
    landed(renderer)
    expect(onUpdate).toHaveBeenLastCalledWith(38.2, -97.5, pick, 'center')
  })

  it('asks nothing of the layer with no volume shown', () => {
    const { renderer, pickVolume } = withVolume(() => pick)
    ;(renderer as unknown as { volume: unknown }).volume = null
    expect(renderer.probeVolumeAt({ x: 1, y: 1 })).toBeNull()
    expect(pickVolume).not.toHaveBeenCalled()
  })
})

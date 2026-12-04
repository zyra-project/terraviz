// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Auto-rotate stops for a person moving the globe, whichever way they
 * move it, and the move is then reported once. It stopped on mousedown
 * and touchstart only, so an arrow key moved the globe, the next tick
 * spun it on, and because the renderer still believed it was rotating,
 * the keyboard's settle was never reported.
 *
 * Driven with a stand-in map, following `mapRendererStyleDeadline.test.ts`.
 * The stand-in cannot reproduce MapLibre's handler re-entrancy, so the
 * one rule that depends on it is pinned as a call: stopping from inside
 * a gesture must not call `map.stop()`, which cancels the gesture
 * itself. On MapLibre 6.9.1 that cut a wheel notch to a tenth of its
 * step and reported its settle twice (measured against a real map in
 * review; not kept here, since it needs MapLibre's unexported test GL).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { emitCameraSettled } = vi.hoisted(() => ({ emitCameraSettled: vi.fn() }))
vi.mock('../analytics', () => ({ emitCameraSettled, emit: vi.fn(), reportError: vi.fn() }))

import { CAMERA_SYNC_EVENT, MapRenderer } from './mapRenderer'

type Listener = (e: { originalEvent?: unknown; terravizCameraSync?: boolean }) => void

function startRotating({ rotate = true } = {}) {
  const listeners = new Map<string, Set<Listener>>()
  const camera = { lng: 10, lat: 20, zoom: 3 }
  const map = {
    on: vi.fn((type: string, fn: Listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    }),
    off: vi.fn((type: string, fn: Listener) => { listeners.get(type)?.delete(fn) }),
    getCenter: () => ({ lng: camera.lng, lat: camera.lat }),
    getZoom: () => camera.zoom,
    getBearing: () => 0,
    getPitch: () => 0,
    easeTo: vi.fn(),
    stop: vi.fn(),
  }
  const r = new MapRenderer()
  const inner = r as unknown as {
    map: unknown; autoRotating: boolean; onMoveEnd: () => void; onAutoRotateStopped: (() => void) | null
    lastRest: string | null; cameraKey: () => string | null
  }
  inner.map = map
  const stopped = vi.fn()
  inner.onAutoRotateStopped = stopped
  // The settle handler `init` registers, and the rest it starts from,
  // on the stand-in (`init` itself needs a real MapLibre).
  map.on('moveend', inner.onMoveEnd)
  inner.lastRest = inner.cameraKey()
  if (rotate) expect(r.toggleAutoRotate()).toBe(true)
  const fire = (type: string, e: Parameters<Listener>[0] = {}) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(e)
  }
  return { r, map, camera, fire, rotating: () => inner.autoRotating, listeners, stopped }
}

beforeEach(() => {
  vi.useFakeTimers()
  emitCameraSettled.mockClear()
})
afterEach(() => vi.useRealTimers())

describe('auto-rotate', () => {
  it('keeps turning through its own eases, which carry no event, and reports none of them', () => {
    const { fire, rotating, map, stopped } = startRotating()
    fire('movestart')
    fire('moveend')
    expect(rotating()).toBe(true)
    expect(stopped).not.toHaveBeenCalled()
    expect(emitCameraSettled).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10_000)
    expect(map.easeTo).toHaveBeenCalledTimes(2)
  })

  for (const [what, originalEvent] of [
    ['an arrow key', () => new KeyboardEvent('keydown', { key: 'ArrowLeft' })],
    ['the wheel', () => new WheelEvent('wheel', { deltaY: -4 })],
  ] as const) {
    it(`stops for ${what}, leaves the gesture alone, and reports its settle once`, () => {
      const { fire, rotating, map, camera, listeners, stopped } = startRotating()
      const stops = map.stop.mock.calls.length
      fire('movestart', { originalEvent: originalEvent() })
      expect(rotating()).toBe(false)
      // So the Tools menu's button stops saying it is on.
      expect(stopped).toHaveBeenCalledOnce()
      // MapLibre has ended the rotation's ease already; stopping the
      // map from inside its own gesture would cancel the gesture.
      expect(map.stop).toHaveBeenCalledTimes(stops)
      expect(listeners.get('movestart')?.size ?? 0).toBe(0)
      camera.lng = 12
      fire('moveend', { originalEvent: originalEvent() })
      expect(emitCameraSettled).toHaveBeenCalledOnce()
      expect(emitCameraSettled.mock.calls[0][0]).toMatchObject({ center_lat: 20, center_lon: 12, zoom: 3 })
      vi.advanceTimersByTime(30_000)
      expect(map.easeTo).toHaveBeenCalledTimes(1)
    })
  }

  it('still stops for a press, cancelling the ease it interrupts', () => {
    const { fire, rotating, map, stopped } = startRotating()
    const stops = map.stop.mock.calls.length
    fire('mousedown')
    expect(rotating()).toBe(false)
    expect(stopped).toHaveBeenCalledOnce()
    expect(map.stop.mock.calls.length).toBeGreaterThan(stops)
  })

  it('does not report the ease a press cancels, which is where the spin was', () => {
    const { fire, map, camera } = startRotating()
    // MapLibre ends a cancelled ease with a `moveend`, synchronously.
    map.stop.mockImplementation(() => { camera.lng -= 1; fire('moveend') })
    fire('mousedown')
    // The press did cancel the ease, so its `moveend` was fired and dropped.
    expect(map.stop).toHaveBeenCalled()
    expect(emitCameraSettled).not.toHaveBeenCalled()
  })

  it('reports the next move a person makes once the cancelled ease is dropped', () => {
    // Left set, every later settle on this panel would go unreported for
    // the rest of the session.
    for (const stop of ['press', 'another panel'] as const) {
      emitCameraSettled.mockClear()
      const { r, fire, map, camera } = startRotating()
      map.stop.mockImplementation(() => { camera.lng -= 1; fire('moveend') })
      if (stop === 'press') fire('mousedown')
      else r.interruptAutoRotate()
      expect(emitCameraSettled).not.toHaveBeenCalled()
      camera.zoom = 4
      fire('moveend', { originalEvent: new MouseEvent('mouseup') })
      expect(emitCameraSettled).toHaveBeenCalledOnce()
    }
  })

  it('stops for a person on another panel, cancelling the ease, and says so', () => {
    const { r, rotating, map, stopped } = startRotating()
    const stops = map.stop.mock.calls.length
    r.interruptAutoRotate()
    expect(rotating()).toBe(false)
    expect(map.stop.mock.calls.length).toBeGreaterThan(stops)
    expect(stopped).toHaveBeenCalledOnce()
    // A globe not rotating ignores it.
    r.interruptAutoRotate()
    expect(stopped).toHaveBeenCalledOnce()
  })
})

describe('auto-rotate turned on or off by a control', () => {
  // The Tools menu's button, Home and a promoted panel set the state
  // they want and report what the globe then does, as terrain does.
  it('turns on and off as asked, and says so', () => {
    const { r, rotating, map } = startRotating({ rotate: false })
    expect(r.toggleAutoRotate(true)).toBe(true)
    expect(rotating()).toBe(true)
    expect(r.isAutoRotating()).toBe(true)
    expect(map.easeTo).toHaveBeenCalledOnce()
    expect(r.toggleAutoRotate(false)).toBe(false)
    expect(r.isAutoRotating()).toBe(false)
    vi.advanceTimersByTime(30_000)
    expect(map.easeTo).toHaveBeenCalledOnce()
  })

  it('does nothing when asked for the state it is in', () => {
    // A second "on" restarting the spin would jump its ease; a second
    // "off" would cancel whatever ease the globe is in for nothing.
    const { r, map } = startRotating()
    expect(r.toggleAutoRotate(true)).toBe(true)
    expect(map.easeTo).toHaveBeenCalledOnce()
    r.toggleAutoRotate(false)
    const stops = map.stop.mock.calls.length
    expect(r.toggleAutoRotate(false)).toBe(false)
    expect(map.stop).toHaveBeenCalledTimes(stops)
  })

  it('moves when turned on after a tour stopped it by setting the rate to 0', () => {
    // The rate is kept, so the spin eased to the centre it was at, every
    // ten seconds, under a button announcing it enabled.
    const { r, map } = startRotating({ rotate: false })
    r.setRotationRate(0.5)
    r.setRotationRate(0)
    map.easeTo.mockClear()
    expect(r.toggleAutoRotate(true)).toBe(true)
    expect(map.easeTo).toHaveBeenCalledOnce()
    expect(map.easeTo.mock.calls[0][0]).toMatchObject({ center: [10 - 30, 20] })
    expect(r.getRotationRate()).toBe(1)
  })

  it('refuses to start on a globe whose graphics were lost, by either way in', () => {
    // MapLibre drops the style on a lost context and stops drawing, so
    // the spin's eases never advance; "on" would be a still globe.
    const { r, map } = startRotating({ rotate: false })
    ;(r as unknown as { graphicsLost: boolean }).graphicsLost = true
    expect(r.toggleAutoRotate(true)).toBe(false)
    r.setRotationRate(0.5)
    expect(r.isAutoRotating()).toBe(false)
    expect(map.easeTo).not.toHaveBeenCalled()
    // Turning off still works.
    expect(r.toggleAutoRotate(false)).toBe(false)
  })

  it('stops a spin when the graphics are lost, and says so as a stop', () => {
    // MapLibre stops drawing a lost globe, so the spin stops moving; the
    // Tools menu's button, told through the stop callback, must not stay on.
    const { r, fire, map, camera, stopped } = startRotating()
    map.stop.mockImplementation(() => { camera.lng -= 1; fire('moveend') })
    ;(r as unknown as { loseGraphics: () => void }).loseGraphics()
    expect(r.hasLostGraphics()).toBe(true)
    expect(r.isAutoRotating()).toBe(false)
    expect(stopped).toHaveBeenCalledOnce()
    expect(emitCameraSettled).not.toHaveBeenCalled()
    // And a tour cannot start it again.
    r.setRotationRate(1)
    expect(r.isAutoRotating()).toBe(false)
  })

  it('does not report where the spin was when a tour stops it with rate 0', () => {
    const { r, fire, map, camera } = startRotating()
    map.stop.mockImplementation(() => { camera.lng -= 1; fire('moveend') })
    r.setRotationRate(0)
    expect(r.isAutoRotating()).toBe(false)
    expect(map.stop).toHaveBeenCalled()
    expect(emitCameraSettled).not.toHaveBeenCalled()
  })

  it('leaves a globe that is not spinning alone when the rate is set to 0', () => {
    // `map.stop()` would cut short whatever ease the globe is in.
    const { r, map } = startRotating({ rotate: false })
    r.setRotationRate(0)
    expect(map.stop).not.toHaveBeenCalled()
    expect(r.isAutoRotating()).toBe(false)
  })

  it('still flips with no argument', () => {
    const { r } = startRotating({ rotate: false })
    expect(r.toggleAutoRotate()).toBe(true)
    expect(r.toggleAutoRotate()).toBe(false)
  })

  it('does not report where the spin was when turned off, nor call the stop callback', () => {
    // The callback is for a stop the caller did not make; whoever turns
    // it off reports the result itself.
    const { r, fire, map, camera, stopped } = startRotating()
    map.stop.mockImplementation(() => { camera.lng -= 1; fire('moveend') })
    expect(r.toggleAutoRotate(false)).toBe(false)
    expect(map.stop).toHaveBeenCalled()
    expect(emitCameraSettled).not.toHaveBeenCalled()
    expect(stopped).not.toHaveBeenCalled()
    // And the next move a person makes is reported.
    camera.zoom = 4
    fire('moveend', { originalEvent: new MouseEvent('mouseup') })
    expect(emitCameraSettled).toHaveBeenCalledOnce()
  })
})

describe('camera settles', () => {
  it('reports a move a person made, once', () => {
    const { fire, camera } = startRotating({ rotate: false })
    camera.zoom = 4
    fire('moveend', { originalEvent: new WheelEvent('wheel') })
    expect(emitCameraSettled).toHaveBeenCalledOnce()
  })

  it('does not report a move made to keep the panel in step with another', () => {
    // A drag on one of four globes moved the other three by `jumpTo` on
    // every frame, and each reported a settle until the budget ran out.
    const { fire, camera } = startRotating({ rotate: false })
    for (let frame = 0; frame < 5; frame++) {
      camera.lng += 1
      fire('moveend', CAMERA_SYNC_EVENT)
    }
    expect(emitCameraSettled).not.toHaveBeenCalled()
  })

  it('counts the camera the globe opens at as a rest', () => {
    // + at a zoom already at the limit, before anything else moved it.
    const { fire } = startRotating({ rotate: false })
    fire('moveend', { originalEvent: new KeyboardEvent('keydown', { key: '+' }) })
    expect(emitCameraSettled).not.toHaveBeenCalled()
  })

  it('does not report a move that changed nothing, judged from where the camera last rested', () => {
    const { fire, camera } = startRotating({ rotate: false })
    camera.zoom = 4
    fire('moveend', { originalEvent: new KeyboardEvent('keydown', { key: '+' }) })
    expect(emitCameraSettled).toHaveBeenCalledOnce()
    // + again at the zoom limit: MapLibre still eases, and ends.
    fire('moveend', { originalEvent: new KeyboardEvent('keydown', { key: '+' }) })
    expect(emitCameraSettled).toHaveBeenCalledOnce()
    // Kept in step elsewhere, then a press that leaves it there: the
    // camera did not move since it last rested, so nothing is new.
    camera.lng = 40
    fire('moveend', CAMERA_SYNC_EVENT)
    fire('moveend', { originalEvent: new KeyboardEvent('keydown', { key: '-' }) })
    expect(emitCameraSettled).toHaveBeenCalledOnce()
    camera.zoom = 3
    fire('moveend', { originalEvent: new KeyboardEvent('keydown', { key: '-' }) })
    expect(emitCameraSettled).toHaveBeenCalledTimes(2)
  })
})

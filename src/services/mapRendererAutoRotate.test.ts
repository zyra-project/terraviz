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

import { MapRenderer } from './mapRenderer'

type Listener = (e: { originalEvent?: unknown }) => void

function startRotating() {
  const listeners = new Map<string, Set<Listener>>()
  const map = {
    on: vi.fn((type: string, fn: Listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    }),
    off: vi.fn((type: string, fn: Listener) => { listeners.get(type)?.delete(fn) }),
    getCenter: () => ({ lng: 10, lat: 20 }),
    getZoom: () => 3,
    getBearing: () => 0,
    getPitch: () => 0,
    easeTo: vi.fn(),
    stop: vi.fn(),
  }
  const r = new MapRenderer()
  const inner = r as unknown as {
    map: unknown; autoRotating: boolean; onMoveEnd: () => void; onAutoRotateStopped: (() => void) | null
  }
  inner.map = map
  const stopped = vi.fn()
  inner.onAutoRotateStopped = stopped
  // The settle handler `init` registers, on the stand-in.
  map.on('moveend', inner.onMoveEnd)
  expect(r.toggleAutoRotate()).toBe(true)
  const fire = (type: string, e: { originalEvent?: unknown } = {}) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(e)
  }
  return { map, fire, rotating: () => inner.autoRotating, listeners, stopped }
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
      const { fire, rotating, map, listeners, stopped } = startRotating()
      const stops = map.stop.mock.calls.length
      fire('movestart', { originalEvent: originalEvent() })
      expect(rotating()).toBe(false)
      // So the Tools menu's button stops saying it is on.
      expect(stopped).toHaveBeenCalledOnce()
      // MapLibre has ended the rotation's ease already; stopping the
      // map from inside its own gesture would cancel the gesture.
      expect(map.stop).toHaveBeenCalledTimes(stops)
      expect(listeners.get('movestart')?.size ?? 0).toBe(0)
      fire('moveend', { originalEvent: originalEvent() })
      expect(emitCameraSettled).toHaveBeenCalledOnce()
      expect(emitCameraSettled.mock.calls[0][0]).toMatchObject({ center_lat: 20, center_lon: 10, zoom: 3 })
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
})

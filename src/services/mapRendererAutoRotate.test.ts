// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Auto-rotate stops for a person moving the globe, whichever way they
 * move it. It stopped on mousedown and touchstart only, so an arrow key
 * moved the globe, the next tick spun it on, and because the renderer
 * still believed it was rotating, the keyboard's move was never
 * reported as a settle. Driven with a stand-in map, following
 * `mapRendererStyleDeadline.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MapRenderer } from './mapRenderer'

type Listener = (e: { originalEvent?: unknown }) => void

function rotating() {
  const listeners = new Map<string, Set<Listener>>()
  const map = {
    on: vi.fn((type: string, fn: Listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    }),
    off: vi.fn((type: string, fn: Listener) => { listeners.get(type)?.delete(fn) }),
    getCenter: () => ({ lng: 0, lat: 0 }),
    easeTo: vi.fn(),
    stop: vi.fn(),
  }
  const r = new MapRenderer()
  ;(r as unknown as { map: unknown }).map = map
  expect(r.toggleAutoRotate()).toBe(true)
  const fire = (type: string, e: { originalEvent?: unknown } = {}) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(e)
  }
  const state = () => (r as unknown as { autoRotating: boolean }).autoRotating
  return { map, fire, state, listeners }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('auto-rotate', () => {
  it('keeps turning through its own eases, which carry no event', () => {
    const { fire, state, map } = rotating()
    fire('movestart')
    expect(state()).toBe(true)
    vi.advanceTimersByTime(10_000)
    expect(map.easeTo).toHaveBeenCalledTimes(2)
  })

  it('stops for a move a person started, the keyboard and the wheel included', () => {
    const { fire, state, map, listeners } = rotating()
    fire('movestart', { originalEvent: new KeyboardEvent('keydown', { key: 'ArrowLeft' }) })
    expect(state()).toBe(false)
    vi.advanceTimersByTime(30_000)
    expect(map.easeTo).toHaveBeenCalledTimes(1)
    // And stops listening.
    expect(listeners.get('movestart')?.size ?? 0).toBe(0)
  })

  it('still stops for a press', () => {
    const { fire, state } = rotating()
    fire('mousedown')
    expect(state()).toBe(false)
  })
})

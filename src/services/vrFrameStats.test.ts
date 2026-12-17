// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { createVrFrameStats, frameRate, frameSummary } from './vrFrameStats'

describe('frameSummary', () => {
  it('has nothing to say about no frames', () => {
    expect(frameSummary([])).toBeNull()
  })

  it('takes the median and the 95th percentile, whatever the order', () => {
    // 90 Hz with a few missed deadlines.
    const intervals = [...Array<number>(95).fill(11.1), 22.2, 22.2, 22.2, 33.3, 33.3]
    expect(frameSummary(intervals.reverse())).toEqual({ median: 11.1, p95: 22.2 })
  })

  it('reads one frame as both', () => {
    expect(frameSummary([13.9])).toEqual({ median: 13.9, p95: 13.9 })
  })

  it('does not reorder what it was given', () => {
    const intervals = [3, 1, 2]
    frameSummary(intervals)
    expect(intervals).toEqual([3, 1, 2])
  })
})

describe('frameRate', () => {
  it('has nothing to say about no frames', () => {
    expect(frameRate([])).toBeNull()
  })

  it('counts missed deadlines that the median and p95 do not show', () => {
    // 96 frames at 90 Hz and four doubled: the percentiles read a clean
    // 11.1 ms, but only 86.5 frames a second reached the display.
    const intervals = [...Array<number>(96).fill(1000 / 90), ...Array<number>(4).fill(2000 / 90)]
    expect(frameSummary(intervals)).toEqual({ median: 1000 / 90, p95: 1000 / 90 })
    const rate = frameRate(intervals)!
    expect(rate.fps).toBeCloseTo(86.54, 2)
    expect(rate.long).toBe(4)
  })

  it('reads a steady 72 Hz as 72 with none long', () => {
    expect(frameRate(Array<number>(144).fill(1000 / 72))).toEqual({ fps: expect.closeTo(72, 9), long: 0 })
  })
})

describe('the readout line (Phase 3d)', () => {
  /** What the last draw wrote, line by line. */
  let lines: string[] = []
  beforeEach(() => {
    lines = []
    const ctx = new Proxy({} as Record<PropertyKey, unknown>, {
      get(target, prop) {
        if (prop in target) return target[prop]
        if (prop === 'clearRect') return () => { lines = [] }
        if (prop === 'fillText') return (text: string) => { lines.push(text) }
        return () => {}
      },
      set(target, prop, value) {
        target[prop] = value
        return true
      },
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as never)
  })
  afterEach(() => vi.restoreAllMocks())

  /** Stats over a context with no GPU timer. */
  const stats = () => createVrFrameStats(THREE, { getExtension: () => null } as unknown as WebGL2RenderingContext)
  const MARCH = { width: 960, height: 528, steps: 48 }
  const readout = () => lines.find(l => l.startsWith('readout'))

  it('gives the readout’s median and longest time over its last picks', () => {
    const s = stats()
    s.setMarch(MARCH)
    s.frame(0)
    expect(readout()).toBeUndefined()
    for (const ms of [0.5, 1.5, 1]) s.notePick(ms)
    s.frame(10_000)
    expect(readout()).toBe('readout 1.00 ms (max 1.50)')
    // A long pick ages out of the window once twenty more are noted.
    s.notePick(9)
    for (let i = 0; i < 20; i++) s.notePick(0.25)
    s.frame(20_000)
    expect(readout()).toBe('readout 0.25 ms (max 0.25)')
  })

  it('forgets its picks when the volume goes', () => {
    const s = stats()
    s.setMarch(MARCH)
    s.notePick(2)
    s.setMarch(null)
    s.setMarch(MARCH)
    s.frame(0)
    expect(readout()).toBeUndefined()
  })
})

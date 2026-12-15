// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it } from 'vitest'
import { frameRate, frameSummary } from './vrFrameStats'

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

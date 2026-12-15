// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it } from 'vitest'
import { frameSummary } from './vrFrameStats'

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

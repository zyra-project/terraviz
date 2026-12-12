// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The dev fixture is packed the way a producer packs a volume: read back
 * through the march's own reader, every level holds the fixture's field.
 */
import { describe, expect, it } from 'vitest'
import { parseColorScale } from '../types/color-scale'
import { buildVolumeFixture, FIXTURE_HEIGHTS, fixtureCode } from './volumeFixture'
import { frameTexels } from './volumeRaymarch'

describe('buildVolumeFixture', () => {
  const fixture = buildVolumeFixture()

  it('packs every level where the layout says, readable by the march', () => {
    const { layout, plane } = fixture
    expect(layout.levels.map(l => l.heightM)).toEqual(FIXTURE_HEIGHTS)
    const tx = frameTexels(layout, [{ data: plane.data, stride: plane.width }])
    for (let level = 0; level < tx.levels; level++) {
      for (const [col, row] of [[0, 0], [500, 240], [tx.width - 1, tx.height - 1], [190, 233]]) {
        expect(tx.fetch(level, col, row)).toBe(fixtureCode(level, (col + 0.5) / tx.width, (row + 0.5) / tx.height))
      }
    }
  })

  it('has a plume and clear air around it', () => {
    expect(fixtureCode(0, 0.19, 0.47)).toBeGreaterThan(150)
    expect(fixtureCode(0, 0.9, 0.1)).toBe(0)
    expect(fixtureCode(FIXTURE_HEIGHTS.length - 1, 0.05, 0.9)).toBe(0)
  })

  it('carries a palette the colour-scale parser accepts', () => {
    expect(parseColorScale(fixture.scale)).not.toBeNull()
  })
})

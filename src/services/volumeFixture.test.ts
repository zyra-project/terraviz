// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The dev fixture is packed the way a producer packs a volume: read back
 * through the march's own reader, every level holds the fixture's field.
 */
import { describe, expect, it } from 'vitest'
import { parseColorScale } from '../types/color-scale'
import { surfaceLayer } from '../types/volume-layout'
import { buildVolumeFixture, FIXTURE_HEIGHTS, fixtureCode, fixtureElevation, fixtureElevationCode } from './volumeFixture'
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

  it('packs a surface tile the march reads as the layer after the levels', () => {
    const { layout, plane } = fixture
    const layer = surfaceLayer(layout)
    expect(layer).toBe(FIXTURE_HEIGHTS.length)
    const tx = frameTexels(layout, [{ data: plane.data, stride: plane.width }])
    for (const [col, row] of [[0, 0], [500, 240], [tx.width - 1, tx.height - 1], [190, 233]]) {
      expect(tx.fetch(layer as number, col, row)).toBe(fixtureElevationCode((col + 0.5) / tx.width, (row + 0.5) / tx.height))
    }
  })

  it('has sea to the west and mountains under the plume and along the Rockies', () => {
    expect(fixtureElevation(0.02, 0.5)).toBe(0)
    // The plume's source, about 38°N 119.5°W.
    expect(fixtureElevation(0.196, 0.469)).toBeGreaterThan(1500)
    // About 39°N 107.5°W.
    expect(fixtureElevation(0.358, 0.4375)).toBeGreaterThan(2000)
    // The Gulf of Mexico.
    expect(fixtureElevation(0.6, 0.85)).toBe(0)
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

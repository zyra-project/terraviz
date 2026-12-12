// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the volume atlas sidecar.
 *
 * The fixtures are the plans Phase 0 encoded and measured
 * (`scripts/volume-spike/atlas.py`): near-native 8K at one frame a
 * timestep, native 8K at two with a header, and near-native with the
 * pressure slots. Most cases pin the parser's refusals, since a layout
 * it half-understands would draw levels in the wrong place.
 */
import { describe, expect, it } from 'vitest'
import {
  boxWidthDeg,
  buildLevelLut,
  codedTileValue,
  decodeVolumeHeader,
  encodeVolumeHeader,
  fieldTexelInFrame,
  fractionalLevel,
  isCompleteTimestep,
  layoutMatchesBox,
  levelFromLut,
  levelsInFrame,
  nearestLevel,
  parseVolumeLayout,
  pressureAtHeight,
  ratioSubTileRect,
  ratioSubTileSize,
  ratioValue,
  rasterRect,
  readVolumeHeaderBits,
  slotOrigin,
  surfaceLayer,
  VOLUME_HEADER_BITS,
  volumeLayerCount,
  VOLUME_LAYOUT_MAX_CHARS,
  type VolumeLayout,
} from './volume-layout'

const HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]

/** near8k_g8: 4×4 slots of 2048×1024, 15 levels and elevation in one frame. */
function near8k(): Record<string, unknown> {
  return {
    version: 1,
    box: { n: 53, s: 21, w: -134, e: -60 },
    frame: { width: 8192, height: 4096 },
    framesPerStep: 1,
    grid: { cols: 4, rows: 4 },
    tile: { width: 2032, height: 1008, gutter: 8, pitch: { width: 2048, height: 1024 } },
    projection: 'equirect',
    levels: HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
    verticalDatum: 'agl',
    heightSource: 'model-geopotential',
    nearSurface: 'field',
    surfaceTile: { at: { frame: 0, slot: 15 }, vmin: -100, vmax: 4000 },
    defaultExaggeration: 40,
  }
}

/** native8k_g8: 3×3 slots of the native 2563×1186 raster at pitch
 *  2624×1216, levels interleaved across two frames, elevation in the
 *  lighter frame, the header in the bottom strip. */
function native8k(): Record<string, unknown> {
  const levels = HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: i % 2, slot: Math.floor(i / 2) } }))
  return {
    ...near8k(),
    framesPerStep: 2,
    grid: { cols: 3, rows: 3 },
    tile: { width: 2563, height: 1186, gutter: 8, pitch: { width: 2624, height: 1216 } },
    levels,
    surfaceTile: { at: { frame: 1, slot: 7 }, vmin: -100, vmax: 4000 },
    header: { x: 0, y: 3712, blocks: 24 },
  }
}

const P_HEIGHTS = [0, 250, 500, 1000, 1500, 2000, 3000, 4000, 5000, 6000, 8000, 10000, 12000]

/** The carried-pressure plan: 13 levels, elevation, surface pressure,
 *  and the ratio sub-tiles 4×4 in the last slot. */
function withPressure(): Record<string, unknown> {
  return {
    ...near8k(),
    levels: P_HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
    surfaceTile: { at: { frame: 0, slot: 13 }, vmin: -100, vmax: 4000 },
    pressure: {
      surface: { at: { frame: 0, slot: 14 }, vmin: 600, vmax: 1050 },
      ratio: {
        at: { frame: 0, slot: 15 },
        subGrid: { cols: 4, rows: 4 },
        ranges: P_HEIGHTS.map((h): [number, number] =>
          h === 0 ? [1, 1] : [Math.exp(-h / 7000) - 0.03, Math.exp(-h / 9000) + 0.01]),
      },
    },
  }
}

/** Native at two frames with pressure in the last slot of each: the
 *  plan's "+ pressure (18 slots), F = 2" row. */
function nativeWithPressure(): Record<string, unknown> {
  return {
    ...native8k(),
    pressure: {
      surface: { at: { frame: 0, slot: 8 }, vmin: 600, vmax: 1050 },
      ratio: {
        at: { frame: 1, slot: 8 },
        subGrid: { cols: 4, rows: 4 },
        ranges: HEIGHTS.map((h): [number, number] =>
          h === 0 ? [1, 1] : [Math.exp(-h / 7000) - 0.03, Math.exp(-h / 9000) + 0.01]),
      },
    },
  }
}

function parsed(raw: Record<string, unknown>): VolumeLayout {
  const l = parseVolumeLayout(raw)
  if (!l) throw new Error('fixture did not parse')
  return l
}

function edit(raw: Record<string, unknown>, f: (r: any) => void): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(raw))
  f(copy)
  return copy
}

describe('parseVolumeLayout: the measured plans', () => {
  it('parses near-native at one frame a timestep', () => {
    const l = parsed(near8k())
    expect(l.framesPerStep).toBe(1)
    expect(l.levels).toHaveLength(15)
    expect(l.surfaceTile).toEqual({ at: { frame: 0, slot: 15 }, vmin: -100, vmax: 4000 })
    expect(l.header).toBeUndefined()
    expect(l.defaultExaggeration).toBe(40)
  })

  it('parses native at two frames with a header', () => {
    const l = parsed(native8k())
    expect(l.framesPerStep).toBe(2)
    expect(l.header).toEqual({ x: 0, y: 3712, blocks: 24 })
  })

  it('parses the pressure plan, keeping every range', () => {
    const l = parsed(withPressure())
    expect(l.pressure?.ratio.ranges).toHaveLength(13)
    expect(l.pressure?.surface).toEqual({ at: { frame: 0, slot: 14 }, vmin: 600, vmax: 1050 })
  })

  it('accepts the JSON string D1 stores, and round-trips', () => {
    const l = parsed(withPressure())
    expect(parseVolumeLayout(JSON.stringify(l))).toEqual(l)
    expect(parseVolumeLayout(l)).toEqual(l)
  })

  it('ignores unknown keys, so an additive field does not stop an older reader', () => {
    expect(parseVolumeLayout(edit(near8k(), r => { r.somethingLater = { a: 1 } }))).not.toBeNull()
  })

  it('carries its box, and shows the volume only on a row with that box', () => {
    const l = parsed(near8k())
    expect(l.box).toEqual({ n: 53, s: 21, w: -134, e: -60 })
    expect(layoutMatchesBox(l, { n: 53, s: 21, w: -134, e: -60 })).toBe(true)
    // An absent box, which readers default to the globe, and an edited one.
    expect(layoutMatchesBox(l, undefined)).toBe(false)
    expect(layoutMatchesBox(l, null)).toBe(false)
    expect(layoutMatchesBox(l, { n: 53, s: 21, w: -134, e: -61 })).toBe(false)
  })

  it('accepts a box across the antimeridian and one a whole turn wide', () => {
    expect(parseVolumeLayout(edit(near8k(), r => { r.box = { n: 10, s: -10, w: 170, e: -170 } }))).not.toBeNull()
    expect(parseVolumeLayout(edit(near8k(), r => { r.box = { n: 90, s: -90, w: -180, e: 180 } }))).not.toBeNull()
    expect(boxWidthDeg({ n: 10, s: -10, w: 170, e: -170 })).toBe(20)
    expect(boxWidthDeg({ n: 90, s: -90, w: -180, e: 180 })).toBe(360)
  })

  it('carries pressure at native resolution, sub-tiles rounded down to the CTU grid', () => {
    // 2624×1216 is 41×19 CTUs, so no grid of sub-tiles divides it.
    const l = parsed(nativeWithPressure())
    const p = l.pressure!
    expect(p).toBeDefined()
    // Slot 8 is at (5248, 2432); level 5 is sub-tile (1, 1) of 640×256.
    expect(ratioSubTileRect(l, p, 5)).toEqual({ frame: 1, x: 5248 + 640 + 8, y: 2432 + 256 + 8, width: 624, height: 240 })
    expect(ratioSubTileSize(l, p)).toEqual({ width: 624, height: 240 })
    // The last sub-tile ends inside its slot.
    const last = ratioSubTileRect(l, p, 14)
    expect(last.x + last.width + 8).toBeLessThanOrEqual(5248 + 2624)
    expect(last.y + last.height + 8).toBeLessThanOrEqual(2432 + 1216)
  })

  it('drops a header on a one-frame layout rather than refusing it', () => {
    const l = parsed(edit(near8k(), r => { r.header = { x: 0, y: 3968, blocks: 24 } }))
    expect(l.header).toBeUndefined()
  })
  it('reads how opacity is drawn: by value unless the producer says by palette', () => {
    expect(parseVolumeLayout(near8k())!.extinction).toBeUndefined()
    expect(parseVolumeLayout(edit(near8k(), r => { r.extinction = 'palette' }))!.extinction).toBe('palette')
    expect(parseVolumeLayout(edit(near8k(), r => { r.extinction = 'value' }))!.extinction).toBe('value')
  })
})

describe('parseVolumeLayout: refusals', () => {
  const refused: Array<[string, Record<string, unknown> | string]> = [
    ['no version', edit(near8k(), r => { delete r.version })],
    ['a version this reader does not know', edit(near8k(), r => { r.version = 2 })],
    ['an extinction rule this reader does not know', edit(near8k(), r => { r.extinction = 'emission' })],
    ['an extinction rule written as null rather than left out', edit(near8k(), r => { r.extinction = null })],
    ['no box', edit(near8k(), r => { delete r.box })],
    ['a box with no height', edit(near8k(), r => { r.box.s = 53 })],
    ['a box past a pole', edit(near8k(), r => { r.box.n = 91 })],
    ['a box with no width', edit(near8k(), r => { r.box.e = -134 })],
    ['a box whose corners are a whole turn apart the wrong way', edit(near8k(), r => { r.box = { n: 10, s: -10, w: 180, e: -180 } })],
    ['a box whose corners are more than a turn apart the wrong way', edit(near8k(), r => { r.box = { n: 10, s: -10, w: 300, e: -300 } })],
    ['a box wider than a turn', edit(near8k(), r => { r.box = { n: 10, s: -10, w: -180, e: 200 } })],
    ['a box corner that is not a number', edit(near8k(), r => { r.box.w = '-134' })],
    ['an unmeasured frame shape of the same pixel count', edit(near8k(), r => { r.frame = { width: 6144, height: 5632 } })],
    ['a pitch off the 64-texel grid', edit(native8k(), r => { r.tile.pitch.width = 2600 })],
    ['a gutter narrower than measured', edit(near8k(), r => { r.tile.gutter = 4; r.tile.width = 2040; r.tile.height = 1016 })],
    ['a raster and gutters wider than the pitch', edit(near8k(), r => { r.tile.width = 2040 })],
    ['a grid wider than the frame', edit(near8k(), r => { r.grid.cols = 5 })],
    ['levels not ascending', edit(near8k(), r => { r.levels[3].heightM = 250 })],
    ['a negative height', edit(near8k(), r => { r.levels[0].heightM = -10 })],
    ['a level in the wrong frame of the interleave', edit(native8k(), r => { r.levels[2].at = { frame: 1, slot: 5 } })],
    ['two levels in one slot', edit(near8k(), r => { r.levels[4].at.slot = 3 })],
    ['a slot past the grid', edit(near8k(), r => { r.levels[14].at.slot = 16 })],
    ['a frame past the timestep', edit(near8k(), r => { r.levels[0].at.frame = 1 })],
    ['the elevation tile in a level\'s slot', edit(near8k(), r => { r.surfaceTile.at.slot = 2 })],
    ['several frames with no header', edit(native8k(), r => { delete r.header })],
    ['a header across a tile', edit(native8k(), r => { r.header.y = 3584 })],
    ['a header off the block grid', edit(native8k(), r => { r.header.x = 32 })],
    ['a header past the frame', edit(native8k(), r => { r.header.x = 6720 })],
    ['a header of another width', edit(native8k(), r => { r.header.blocks = 16 })],
    ['more frames a timestep than the ceiling', edit(near8k(), r => {
      r.framesPerStep = 5
      r.levels.forEach((lv: any, i: number) => { lv.at = { frame: i % 5, slot: Math.floor(i / 5) } })
      r.surfaceTile.at = { frame: 0, slot: 3 }
      r.header = { x: 0, y: 3072, blocks: 24 }
    })],
    ['one level', edit(near8k(), r => { r.levels = r.levels.slice(0, 1); delete r.surfaceTile })],
    ['a projection other than equirect', edit(near8k(), r => { r.projection = 'lambert' })],
    ['heights above sea level', edit(near8k(), r => { r.verticalDatum = 'msl' })],
    ['an unknown height source', edit(near8k(), r => { r.heightSource = 'guessed' })],
    ['a fractional dimension', edit(near8k(), r => { r.tile.width = 2031.5 })],
    ['a transposed flag that is not a boolean', edit(near8k(), r => { r.tile.transposed = 'yes' })],
    ['malformed JSON', '{"frame":'],
    ['an oversize string', ' '.repeat(VOLUME_LAYOUT_MAX_CHARS + 1)],
    ['an oversize object, held to the same cap as a string', edit(near8k(), r => {
      r.padding = 'x'.repeat(VOLUME_LAYOUT_MAX_CHARS)
    })],
  ]
  for (const [what, raw] of refused) {
    it(`refuses ${what}`, () => {
      expect(parseVolumeLayout(raw)).toBeNull()
    })
  }

  it('refuses things that are not layouts at all', () => {
    for (const v of [null, undefined, 42, 'text', [], [near8k()]]) expect(parseVolumeLayout(v)).toBeNull()
  })
})

describe('parseVolumeLayout: optional blocks cost only themselves', () => {
  it('drops a surface tile with no range and keeps the volume', () => {
    const l = parsed(edit(near8k(), r => { r.surfaceTile.vmax = -100 }))
    expect(l.surfaceTile).toBeUndefined()
    expect(l.levels).toHaveLength(15)
  })

  it('still counts a dropped block\'s slot: a bad surface tile on a level is refused', () => {
    expect(parseVolumeLayout(edit(near8k(), r => { r.surfaceTile = { at: { frame: 0, slot: 1 }, vmin: 5, vmax: 1 } }))).toBeNull()
  })

  const droppedPressure: Array<[string, (r: any) => void]> = [
    ['a ratio range per level short by one', r => { r.pressure.ratio.ranges.pop() }],
    ['a ratio above one', r => { r.pressure.ratio.ranges[5] = [0.5, 1.2] }],
    ['a ratio of zero', r => { r.pressure.ratio.ranges[5] = [0, 0.5] }],
    ['an inverted ratio range', r => { r.pressure.ratio.ranges[5] = [0.6, 0.5] }],
    ['a sub-grid too small for the levels', r => { r.pressure.ratio.subGrid = { cols: 4, rows: 3 } }],
    ['sub-tiles smaller than a CTU', r => { r.pressure.ratio.subGrid = { cols: 1, rows: 32 } }],
    ['sub-tiles with no room inside their gutters', r => {
      r.tile = { width: 1984, height: 960, gutter: 32, pitch: { width: 2048, height: 1024 } }
      r.pressure.ratio.subGrid = { cols: 1, rows: 16 }
    }],
    ['a surface pressure range that is not positive', r => { r.pressure.surface.vmin = -5 }],
    ['no ratio block', r => { delete r.pressure.ratio }],
    ['a ratio slot past the grid', r => { r.pressure.ratio.at.slot = 16 }],
  ]
  for (const [what, f] of droppedPressure) {
    it(`drops pressure for ${what}, keeping the volume`, () => {
      const l = parsed(edit(withPressure(), f))
      expect(l.pressure).toBeUndefined()
      expect(l.levels).toHaveLength(13)
    })
  }

  it('rounds a sub-grid that does not divide the pitch down to the CTU grid', () => {
    const l = parsed(edit(withPressure(), r => { r.pressure.ratio.subGrid = { cols: 3, rows: 5 } }))
    // 2048 / 3 rounds to 640 and 1024 / 5 to 192; level 12 is sub-tile (0, 4).
    expect(ratioSubTileRect(l, l.pressure!, 12)).toEqual({ frame: 0, x: 6144 + 8, y: 3072 + 4 * 192 + 8, width: 624, height: 176 })
  })

  it('refuses pressure claiming a level\'s slot, though pressure alone is optional', () => {
    expect(parseVolumeLayout(edit(withPressure(), r => { r.pressure.ratio.at.slot = 12 }))).toBeNull()
  })

  it('drops a default exaggeration that is not positive or not plausible', () => {
    expect(parsed(edit(near8k(), r => { r.defaultExaggeration = 0 })).defaultExaggeration).toBeUndefined()
    expect(parsed(edit(near8k(), r => { r.defaultExaggeration = 1e12 })).defaultExaggeration).toBeUndefined()
  })

  it('drops an unknown near-surface rule', () => {
    expect(parsed(edit(near8k(), r => { r.nearSurface = 'extrapolated' })).nearSurface).toBeUndefined()
  })
})

describe('addressing', () => {
  it('places slots row-major from the top left, in frame texels', () => {
    const l = parsed(native8k())
    expect(slotOrigin(l, 0)).toEqual({ x: 0, y: 0 })
    expect(slotOrigin(l, 4)).toEqual({ x: 2624, y: 1216 })
    expect(rasterRect(l, { frame: 1, slot: 5 })).toEqual({ frame: 1, x: 2 * 2624 + 8, y: 1216 + 8, width: 2563, height: 1186 })
  })

  it('interleaves levels across frames', () => {
    const l = parsed(native8k())
    expect(levelsInFrame(l, 0)).toEqual([0, 2, 4, 6, 8, 10, 12, 14])
    expect(levelsInFrame(l, 1)).toEqual([1, 3, 5, 7, 9, 11, 13])
  })

  it('puts the surface tile in the array layer after the levels', () => {
    const l = parsed(native8k())
    expect(surfaceLayer({ ...l, surfaceTile: undefined })).toBeNull()
    expect(volumeLayerCount({ ...l, surfaceTile: undefined })).toBe(l.levels.length)
    const ground = { ...l, surfaceTile: { at: { frame: 1, slot: 7 }, vmin: -100, vmax: 4400 } }
    expect(surfaceLayer(ground)).toBe(l.levels.length)
    expect(volumeLayerCount(ground)).toBe(l.levels.length + 1)
  })

  it('stores a transposed tile on its side', () => {
    // A tall box on the 4K frame: 448 wide and 960 tall, stored 960 wide.
    const raw = {
      version: 1,
      box: { n: 49, s: 25, w: -125, e: -114 },
      frame: { width: 4096, height: 2048 },
      framesPerStep: 1,
      grid: { cols: 4, rows: 4 },
      tile: { width: 448, height: 960, gutter: 8, pitch: { width: 1024, height: 512 }, transposed: true },
      projection: 'equirect',
      levels: [0, 500, 1000].map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
      verticalDatum: 'agl',
      heightSource: 'hypsometric',
    }
    const l = parsed(raw)
    const rect = rasterRect(l, { frame: 0, slot: 1 })
    expect(rect).toEqual({ frame: 0, x: 1032, y: 8, width: 960, height: 448 })
    // Field column 3 (east), row 10 (south) is stored at x + row, y + col.
    expect(fieldTexelInFrame(l, rect, 3, 10)).toEqual({ x: 1042, y: 11 })
    // The same tile unflipped would not fit its pitch.
    expect(parseVolumeLayout({ ...raw, tile: { ...raw.tile, transposed: false } })).toBeNull()
  })

  it('places ratio sub-tiles where the spike packed them', () => {
    const l = parsed(withPressure())
    const p = l.pressure!
    // Slot 15 is at (6144, 3072); level 5 is sub-tile (1, 1) of 512×256.
    expect(ratioSubTileRect(l, p, 5)).toEqual({ frame: 0, x: 6144 + 512 + 8, y: 3072 + 256 + 8, width: 496, height: 240 })
    expect(ratioSubTileSize(l, p)).toEqual({ width: 496, height: 240 })
  })
})

describe('heights', () => {
  const l = parsed(near8k())

  it('interpolates linearly in height between unevenly spaced levels', () => {
    expect(fractionalLevel(l, 0)).toBe(0)
    expect(fractionalLevel(l, 50)).toBeCloseTo(0.5)
    expect(fractionalLevel(l, 175)).toBeCloseTo(1.5)
    expect(fractionalLevel(l, 9000)).toBeCloseTo(12.5)
    expect(fractionalLevel(l, 12000)).toBe(14)
  })

  it('says nothing below ground or above the top', () => {
    expect(fractionalLevel(l, -1)).toBeNull()
    expect(fractionalLevel(l, 12000.5)).toBeNull()
    expect(fractionalLevel(l, Number.NaN)).toBeNull()
  })

  it('says nothing below the lowest level, whatever nearSurface records', () => {
    // nearSurface is provenance: the pipeline fills to the ground when
    // it can, and a level above 0 m is a statement that nothing lower is known.
    const raised = (near: string | undefined) => parsed(edit(near8k(), r => {
      r.levels = r.levels.slice(1).map((lv: any, i: number) => ({ ...lv, at: { frame: 0, slot: i } }))
      r.surfaceTile.at.slot = 14
      if (near) r.nearSurface = near; else delete r.nearSurface
    }))
    for (const near of [undefined, 'held', 'field']) {
      expect(fractionalLevel(raised(near), 50)).toBeNull()
      expect(fractionalLevel(raised(near), 100)).toBe(0)
    }
    expect(raised('held').nearSurface).toBe('held')
  })

  it('reports the nearest measured level for the readout, ties going down', () => {
    expect(nearestLevel(l, 60)).toBe(1)
    expect(nearestLevel(l, 50)).toBe(0)
    expect(nearestLevel(l, 11999)).toBe(14)
    expect(nearestLevel(l, 13000)).toBeNull()
  })

  it('reads the shader\'s table as the shader does', () => {
    const lut = buildLevelLut(l, 1024)
    expect(lut).toHaveLength(1024)
    expect(lut[0]).toBe(0)
    expect(lut[1023]).toBe(14)
    // Away from a level height the read is the exact lookup.
    expect(levelFromLut(l, lut, 50)).toBeCloseTo(0.5, 5)
    expect(levelFromLut(l, lut, 9000)).toBeCloseTo(12.5, 5)
    expect(levelFromLut(l, lut, 12000)).toBeCloseTo(14, 5)
    // Within an entry of one, off by a quarter of an entry times the
    // change in slope: (1/100 - 1/150) · 11.7 m / 4, under 0.01 of a level.
    expect(Math.abs(levelFromLut(l, lut, 100)! - 1)).toBeLessThan(0.01)
    expect(levelFromLut(l, lut, -0.01)).toBeNull()
    expect(levelFromLut(l, lut, 12000.01)).toBeNull()
    expect(levelFromLut(l, lut, Number.NaN)).toBeNull()
  })

  it('puts the table\'s floor at the lowest level exactly, not an entry away', () => {
    const raised = parsed(edit(near8k(), r => {
      r.levels = r.levels.slice(1).map((lv: any, i: number) => ({ ...lv, at: { frame: 0, slot: i } }))
      r.surfaceTile.at.slot = 14
    }))
    const lut = buildLevelLut(raised, 1024)
    // 11.6 m an entry: a sentinel below 100 m would have moved the edge.
    expect(levelFromLut(raised, lut, 99.9)).toBeNull()
    expect(levelFromLut(raised, lut, 100)).toBe(0)
    expect(levelFromLut(raised, lut, 175)).toBeCloseTo(0.5, 4)
  })
})

describe('headers', () => {
  it('writes the spike\'s bits exactly', () => {
    // From scripts/volume-spike/atlas.py header_bits(step, sub), LSB first.
    const spike: Array<[number, number, string]> = [
      [7, 1, '111000000000000010001110'],
      [0, 0, '000000000000000000001111'],
      [65535, 15, '111111111111111111110010'],
      [1234, 3, '010010110010000011001001'],
    ]
    for (const [step, frame, bits] of spike) expect(encodeVolumeHeader(step, frame).join('')).toBe(bits)
  })

  it('round-trips every frame index and a spread of timesteps', () => {
    for (const step of [0, 1, 17, 255, 4096, 65535]) {
      for (let frame = 0; frame < 16; frame++) {
        expect(decodeVolumeHeader(encodeVolumeHeader(step, frame))).toEqual({ step, frame })
      }
    }
  })

  it('refuses a header whose check disagrees', () => {
    const bits = encodeVolumeHeader(300, 1)
    for (let b = 0; b < VOLUME_HEADER_BITS; b++) {
      const flipped = [...bits]
      flipped[b] ^= 1
      // One flipped bit anywhere changes the check or the word it checks.
      expect(decodeVolumeHeader(flipped)).toBeNull()
    }
    expect(decodeVolumeHeader(bits.slice(1))).toBeNull()
    expect(decodeVolumeHeader(bits.map(b => b * 2))).toBeNull()
  })

  it('reads blocks back through codec noise and deblocking at their edges', () => {
    const header = { x: 64, y: 64, blocks: 24 }
    const stride = 64 + 24 * 64 + 64
    const plane = new Uint8Array(stride * 192)
    const bits = encodeVolumeHeader(4321, 1)
    let seed = 1
    const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed % 81) - 40 }
    for (let y = 64; y < 128; y++) {
      for (let b = 0; b < 24; b++) {
        for (let x = 0; x < 64; x++) {
          const edge = x < 4 || x > 59 || y < 68 || y > 123
          const base = bits[b] ? 235 : 20
          // The rim smeared towards mid-grey, the interior noisy.
          plane[y * stride + 64 + b * 64 + x] = edge ? 128 : Math.max(0, Math.min(255, base + noise()))
        }
      }
    }
    expect(decodeVolumeHeader(readVolumeHeaderBits(plane, stride, header))).toEqual({ step: 4321, frame: 1 })
  })

  it('reads each block\'s interior, not its rim', () => {
    // Weak blocks just either side of mid-grey, ringed 4 px deep by the
    // opposite extreme: a whole-block mean reads every bit backwards.
    const header = { x: 0, y: 0, blocks: 24 }
    const stride = 24 * 64
    const plane = new Uint8Array(stride * 64)
    const bits = encodeVolumeHeader(1234, 2)
    for (let y = 0; y < 64; y++) {
      for (let b = 0; b < 24; b++) {
        for (let x = 0; x < 64; x++) {
          const rim = x < 4 || x > 59 || y < 4 || y > 59
          plane[y * stride + b * 64 + x] = bits[b] ? (rim ? 0 : 150) : (rim ? 255 : 105)
        }
      }
    }
    expect(decodeVolumeHeader(readVolumeHeaderBits(plane, stride, header))).toEqual({ step: 1234, frame: 2 })
  })

  it('assembles a timestep only from its own frames, in order', () => {
    const l = parsed(native8k())
    expect(isCompleteTimestep(l, [{ step: 9, frame: 0 }, { step: 9, frame: 1 }])).toBe(true)
    // A dropped callback: the second frame belongs to the next timestep.
    expect(isCompleteTimestep(l, [{ step: 9, frame: 1 }, { step: 10, frame: 0 }])).toBe(false)
    expect(isCompleteTimestep(l, [{ step: 9, frame: 0 }, { step: 10, frame: 1 }])).toBe(false)
    expect(isCompleteTimestep(l, [{ step: 9, frame: 0 }, null])).toBe(false)
    expect(isCompleteTimestep(l, [{ step: 9, frame: 0 }])).toBe(false)
  })
})

describe('values and pressure', () => {
  it('maps coded tiles over their full range', () => {
    expect(codedTileValue(0, { vmin: -100, vmax: 4000 })).toBe(-100)
    expect(codedTileValue(255, { vmin: -100, vmax: 4000 })).toBe(4000)
    const p = parsed(withPressure()).pressure!
    expect(ratioValue(0, p, 0)).toBe(1)
    expect(ratioValue(255, p, 0)).toBe(1)
    expect(ratioValue(255, p, 4)).toBeCloseTo(p.ratio.ranges[4][1])
  })

  // An isothermal atmosphere is exactly exponential in height, so ln p
  // is exactly linear and the reconstruction must reproduce it.
  const H = 8000
  const exact = (ps: number, h: number) => ps * Math.exp(-h / H)

  it('interpolates ln p in height, exact for an exponential atmosphere', () => {
    const l = parsed(withPressure())
    const ratios = P_HEIGHTS.map(h => Math.exp(-h / H))
    for (const h of [0, 125, 777, 2500, 7000, 11000, 12000]) {
      expect(pressureAtHeight(l, h, 850, ratios)).toBeCloseTo(exact(850, h), 6)
    }
    // Linear in p would be off by tens of hPa across the 2 km gap at 9 km.
    const linear = (exact(850, 8000) + exact(850, 10000)) / 2
    expect(Math.abs(linear - exact(850, 9000))).toBeGreaterThan(1)
  })

  // A troposphere with a lapse rate: ln p curves in height, so only the
  // right bracket reproduces the interpolation. Each expectation names
  // its bracket by hand rather than searching for it.
  const lapse = (ps: number, h: number) => ps * (1 - (0.0065 * h) / 288.15) ** 5.2559
  const lnLerp = (a: number, b: number, f: number) => Math.exp(Math.log(a) * (1 - f) + Math.log(b) * f)

  it('interpolates between the levels either side, and is exact at a level', () => {
    const l = parsed(withPressure())
    const ps = 850
    const ratios = P_HEIGHTS.map(h => lapse(ps, h) / ps)
    for (const h of [250, 500, 3000, 12000]) expect(pressureAtHeight(l, h, ps, ratios)).toBeCloseTo(lapse(ps, h), 6)
    const cases: Array<[number, number, number]> = [[125, 0, 250], [777, 500, 1000], [2500, 2000, 3000], [11000, 10000, 12000]]
    for (const [h, lo, hi] of cases) {
      const expected = lnLerp(lapse(ps, lo), lapse(ps, hi), (h - lo) / (hi - lo))
      expect(pressureAtHeight(l, h, ps, ratios)).toBeCloseTo(expected, 6)
    }
  })

  it('uses the ground below the lowest level', () => {
    const l = parsed(edit(withPressure(), r => {
      r.levels = r.levels.slice(1).map((lv: any, i: number) => ({ ...lv, at: { frame: 0, slot: i } }))
      r.surfaceTile.at.slot = 12
      r.pressure.ratio.ranges = r.pressure.ratio.ranges.slice(1)
    }))
    const ratios = P_HEIGHTS.slice(1).map(h => Math.exp(-h / H))
    expect(pressureAtHeight(l, 0, 900, ratios)).toBeCloseTo(900, 9)
    expect(pressureAtHeight(l, 100, 900, ratios)).toBeCloseTo(exact(900, 100), 6)
    // With curvature, the ground and the lowest level bracket it; the
    // two lowest levels extrapolated down land 0.09 hPa away.
    const curved = P_HEIGHTS.slice(1).map(h => lapse(900, h) / 900)
    expect(pressureAtHeight(l, 100, 900, curved)).toBeCloseTo(lnLerp(900, lapse(900, 250), 100 / 250), 6)
  })

  it('says nothing outside the volume or from nonsense inputs', () => {
    const l = parsed(withPressure())
    const ratios = P_HEIGHTS.map(h => Math.exp(-h / H))
    expect(pressureAtHeight(l, -5, 850, ratios)).toBeNull()
    expect(pressureAtHeight(l, 12001, 850, ratios)).toBeNull()
    expect(pressureAtHeight(l, 100, 0, ratios)).toBeNull()
    expect(pressureAtHeight(l, 100, 850, ratios.slice(1))).toBeNull()
    expect(pressureAtHeight(l, 300, 850, ratios.map((r, i) => (i === 2 ? 0 : r)))).toBeNull()
  })
})

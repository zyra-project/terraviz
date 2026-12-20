// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the volume raymarch's TypeScript mirror. The box clip is
 * checked against brute force along random rays, since an analytic
 * clip that is too tight drops smoke at the box's edge and one that is
 * too loose only costs steps; the integration against the closed form
 * of a uniform column and a thin slanted layer, since that is where
 * "exaggeration thins as it stretches" is a number rather than a claim.
 */
import { describe, expect, it } from 'vitest'
import { buildColorScaleLut, lumaToValue, type ColorScale } from '../types/color-scale'
import {
  buildLevelLut,
  fieldTexelInFrame,
  levelFromLut,
  parseVolumeLayout,
  rasterRect,
  surfaceLayer,
  type VolumeBox,
  type VolumeLayout,
} from '../types/volume-layout'
import { directionToLatLon, latLonToDirection, type Vec3 } from '../output/equirectRtt'
import {
  boxUv,
  displayCode,
  FLOOR_RECT_SPAN,
  floorFootprint,
  floorLift,
  footprintTexelCount,
  frameTexels,
  marchFootprint,
  marchRay,
  marchSpan,
  pixelJitter,
  raySphere,
  readVoxel,
  shellTopRadius,
  VOLUME_MARCH_GLSL,
  VOLUME_MAX_STEPS,
  VOLUME_SAMPLER_TYPES,
  VOLUME_UNIFORM_TYPES,
  volumeUniforms,
  type MarchVolume,
  type VolumeTexels,
  sampleOpacity,
  texelCentreLatLon,
  volumeScaleProblem,
  type TexelRect,
} from './volumeRaymarch'

const HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]
const CONUS: VolumeBox = { n: 53, s: 21, w: -134, e: -60 }

/** A surface tile in the slot after the levels: code 0 is 100 m below
 *  sea level, 255 is 4,400 m above it. */
const SURFACE = { at: { frame: 0, slot: HEIGHTS.length }, vmin: -100, vmax: 4400 }

function layout(box: VolumeBox = CONUS, surface = false): VolumeLayout {
  const l = parseVolumeLayout({
    ...(surface ? { surfaceTile: SURFACE } : {}),
    version: 1,
    box,
    frame: { width: 8192, height: 4096 },
    framesPerStep: 1,
    grid: { cols: 4, rows: 4 },
    tile: { width: 2032, height: 1008, gutter: 8, pitch: { width: 2048, height: 1024 } },
    projection: 'equirect',
    levels: HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
    verticalDatum: 'agl',
    heightSource: 'model-geopotential',
  })
  if (!l) throw new Error('layout did not parse')
  return l
}

const SCALE: ColorScale = {
  stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 1, rgba: [255, 128, 0, 255] }],
  vmin: 0,
  vmax: 100,
  units: 'ug m-3',
  transparentRange: 12 / 256,
}

function texels(fetch: VolumeTexels['fetch'], width = 64, height = 32): VolumeTexels {
  return { width, height, levels: HEIGHTS.length, fetch }
}

function volume(tx: VolumeTexels, scale: ColorScale = SCALE): MarchVolume {
  const l = layout()
  return { layout: l, texels: tx, scale, lut: buildColorScaleLut(scale), levelLut: buildLevelLut(l) }
}

const scaleBy = (v: Vec3, k: number): Vec3 => ({ x: v.x * k, y: v.y * k, z: v.z * k })
const neg = (v: Vec3): Vec3 => scaleBy(v, -1)

/** A camera `altitude` Earth radii above a point, looking straight down. */
function overhead(lat: number, lon: number, altitude: number): { o: Vec3; d: Vec3 } {
  const n = latLonToDirection(lat, lon)
  return { o: scaleBy(n, 1 + altitude), d: neg(n) }
}

describe('geometry', () => {
  it('intersects a sphere', () => {
    expect(raySphere({ x: 0, y: 0, z: 3 }, { x: 0, y: 0, z: -1 }, 1)).toEqual([2, 4])
    expect(raySphere({ x: 0, y: 2, z: 3 }, { x: 0, y: 0, z: -1 }, 1)).toBeNull()
  })

  it('maps the box to image-space UV, across the antimeridian too', () => {
    expect(boxUv(CONUS, 53, -134)).toEqual({ u: 0, v: 0 })
    expect(boxUv(CONUS, 21, -60)).toEqual({ u: 1, v: 1 })
    expect(boxUv(CONUS, 37, -97)).toEqual({ u: 0.5, v: 0.5 })
    expect(boxUv(CONUS, 54, -97)).toBeNull()
    expect(boxUv(CONUS, 37, -59)).toBeNull()
    const pacific = { n: 10, s: -10, w: 170, e: -170 }
    expect(boxUv(pacific, 0, 175)?.u).toBeCloseTo(0.25)
    expect(boxUv(pacific, 0, -175)?.u).toBeCloseTo(0.75)
    expect(boxUv(pacific, 0, 0)).toBeNull()
    const wide = { n: 80, s: -80, w: -170, e: 100 }
    expect(boxUv(wide, 0, 0)?.u).toBeCloseTo(170 / 270)
    expect(boxUv(wide, 0, 120)).toBeNull()
  })

  it('starts at the camera when the camera is inside the shell', () => {
    const l = layout({ n: 90, s: -90, w: 0, e: 360 })
    const top = shellTopRadius(l, 40)
    const o = scaleBy(latLonToDirection(37, -97), (1 + top) / 2)
    const span = marchSpan(o, latLonToDirection(0, 0), l, 40)
    expect(span?.t0).toBe(0)
  })

  it('stops at the ground in front of the camera', () => {
    const { o, d } = overhead(37, -97, 0.5)
    const span = marchSpan(o, d, layout(), 40)!
    expect(span.t1).toBeCloseTo(0.5, 9)
    expect(span.t0).toBeCloseTo(1.5 - shellTopRadius(layout(), 40), 9)
  })

  it('lets a camera on the ground see up but not down, whichever side of it rounding lands', () => {
    const n = latLonToDirection(37, -97)
    const rad = Math.PI / 180
    // East at -97°, tilted a little above the horizon.
    const east = { x: -Math.sin(-97 * rad), y: 0, z: Math.cos(-97 * rad) }
    const up = { x: east.x + 0.01 * n.x, y: east.y + 0.01 * n.y, z: east.z + 0.01 * n.z }
    // Float32's rounding near 1 (about 6e-8) and a camera well inside
    // the tolerance band, which the shader must call on the ground too.
    for (const k of [1, 1 - 1e-15, 1 + 1e-15, 1 - 6e-8, 1 + 6e-8, 1 - 5e-7]) {
      const o = scaleBy(n, k)
      // Looking down from the surface used to march the far side of the
      // planet. Now it sees nothing, or the nanometres above the ground.
      const down = marchSpan(o, neg(n), layout(), 40)
      expect(down === null || down.t1 < 1e-6).toBe(true)
      const span = marchSpan(o, up, layout(), 40)
      expect(span).not.toBeNull()
      expect(span!.t0).toBe(0)
    }
  })

  it('marches a ray from a camera just under the ground, which only the tolerance put on it', () => {
    const n = latLonToDirection(37, -97)
    const rad = Math.PI / 180
    const east = { x: -Math.sin(-97 * rad), y: 0, z: Math.cos(-97 * rad) }
    const o = scaleBy(n, 1 - 5e-7)
    const v = volume(texels(() => 200))
    const alphaAt = (jitter: number) =>
      marchRay(o, { x: east.x + 0.001 * n.x, y: east.y + 0.001 * n.y, z: east.z + 0.001 * n.z }, v,
        { exaggeration: 40, densityPerKm: 0.1, steps: 64, jitter }).alpha
    // The first sample, at no jitter, is the camera itself, a hair under
    // the sphere: passed over, not taken for a mountain ending the ray.
    expect(alphaAt(0)).toBeGreaterThan(0.1)
    expect(alphaAt(0)).toBeCloseTo(alphaAt(0.01), 1)
  })

  it('lets a camera inside the Earth see out through it', () => {
    const n = latLonToDirection(37, -97)
    const span = marchSpan(scaleBy(n, 0.5), n, layout(), 40)!
    expect(span.t0).toBeCloseTo(0.5, 12)
    expect(span.t1).toBeCloseTo(shellTopRadius(layout(), 40) - 0.5, 12)
  })

  it('puts a camera just past the tolerance inside the Earth', () => {
    const n = latLonToDirection(37, -97)
    // At CONUS's antipode, looking straight down at it. 5e-7 below the
    // surface is the ground, which sees nothing below its horizon; 2e-6
    // (about 13 m) is inside, and sees CONUS out through the far side.
    expect(marchSpan(scaleBy(neg(n), 1 - 5e-7), n, layout(), 40)).toBeNull()
    const span = marchSpan(scaleBy(neg(n), 1 - 2e-6), n, layout(), 40)
    expect(span).not.toBeNull()
    expect(span!.t0).toBeGreaterThan(1.9)
  })

  // The clip against brute force: every in-box point of the shell along
  // the ray lies inside the span, and the span is no wider than they are.
  const boxes: Array<[string, VolumeBox]> = [
    ['CONUS', CONUS],
    ['across the antimeridian', { n: 30, s: -20, w: 150, e: -140 }],
    ['wider than a half turn', { n: 60, s: -40, w: -170, e: 100 }],
    ['to the North Pole', { n: 90, s: 55, w: -180, e: 180 }],
    ['wholly southern', { n: -10, s: -70, w: 20, e: 120 }],
    ['the globe', { n: 90, s: -90, w: -180, e: 180 }],
  ]
  for (const [what, box] of boxes) {
    it(`clips to a box ${what}, matching brute force`, () => {
      const l = layout(box)
      const e = 40
      const top = shellTopRadius(l, e)
      let seed = 7
      const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
      const midLat = (box.n + box.s) / 2
      const midLon = box.w + (((box.e - box.w) % 360) + 360) % 360 / 2
      let compared = 0
      for (let k = 0; k < 60; k++) {
        // Cameras around the box, aimed near it, some grazing.
        const cam = latLonToDirection(midLat + (rand() - 0.5) * 80, midLon + (rand() - 0.5) * 120)
        const o = scaleBy(cam, 1.02 + rand() * 2)
        const aim = scaleBy(latLonToDirection(midLat + (rand() - 0.5) * 60, midLon + (rand() - 0.5) * 90), 1 + rand() * (top - 1))
        const dv = { x: aim.x - o.x, y: aim.y - o.y, z: aim.z - o.z }
        const dl = Math.hypot(dv.x, dv.y, dv.z)
        const d = scaleBy(dv, 1 / dl)
        const shell = raySphere(o, d, top)
        if (!shell) continue
        const ground = raySphere(o, d, 1)
        const a = Math.max(0, shell[0])
        const b = ground && ground[0] > 0 ? Math.min(shell[1], ground[0]) : shell[1]
        if (!(b > a)) continue
        const N = 4000
        const step = (b - a) / N
        let lo = Infinity
        let hi = -Infinity
        for (let i = 0; i <= N; i++) {
          const t = a + i * step
          const p = { x: o.x + d.x * t, y: o.y + d.y * t, z: o.z + d.z * t }
          const { lat, lon } = directionToLatLon(p)
          if (boxUv(box, lat, lon)) { lo = Math.min(lo, t); hi = Math.max(hi, t) }
        }
        const span = marchSpan(o, d, l, e)
        if (lo === Infinity) {
          // Nothing found by sampling: a span may still hold a sliver thinner than a step.
          if (span) expect(span.t1 - span.t0).toBeLessThan(2 * step)
          continue
        }
        expect(span).not.toBeNull()
        expect(span!.t0).toBeLessThanOrEqual(lo + 1e-12)
        expect(span!.t1).toBeGreaterThanOrEqual(hi - 1e-12)
        expect(span!.t0).toBeGreaterThan(lo - step - 1e-12)
        expect(span!.t1).toBeLessThan(hi + step + 1e-12)
        compared++
      }
      expect(compared).toBeGreaterThan(10)
    })
  }
})

describe('sampling', () => {
  it('blends linearly between levels and bilinearly within one', () => {
    const v = volume(texels((level, col) => 20 + 10 * level + 2 * col))
    // Level 2.25 at u where x = u·64 - 0.5 = 10.25: 20 + 22.5 + 20.5.
    const u = 10.75 / 64
    expect(displayCode(v, 2.25, u, 0.5).code).toBeCloseTo(63, 9)
    expect(displayCode(v, 2.25, u, 0.5).present).toBe(1)
  })

  it('reads v north to south on every path', () => {
    // Row 0 is the box's north edge, so v = 0.25 is a quarter of the way
    // south: y = 0.25·32 - 0.5 = 7.5. A flipped V reads 23.5.
    const byRow = texels((_l, _c, row) => 20 + row)
    expect(displayCode(volume(byRow), 0, 0.5, 0.25).code).toBeCloseTo(27.5, 9)
    expect(displayCode(volume(byRow), 0, 0.5, 0.25, true).code).toBe(28)
    const banded: ColorScale = { ...SCALE, transparentRange: undefined, dataMinLuma: 16 }
    expect(displayCode(volume(byRow, banded), 0, 0.5, 0.25).code).toBeCloseTo(27.5, 9)
  })

  it('shows voxels unblended on request, ties going to the lower level', () => {
    const v = volume(texels((level, col) => 20 + 10 * level + 2 * col))
    // Level 2.6 is nearest level 3; u in column 10.
    expect(displayCode(v, 2.6, 10.75 / 64, 0.5, true)).toEqual({ code: 70, present: 1 })
    expect(displayCode(v, 2.5, 10.75 / 64, 0.5, true)).toEqual({ code: 60, present: 1 })
  })

  it('drops no-data taps and renormalises where a palette volume declares a band', () => {
    const scale: ColorScale = { ...SCALE, transparentRange: undefined, dataMinLuma: 16 }
    // Columns below 10 are no data; the rest read 100.
    const tx = texels((_level, col) => (col < 10 ? 0 : 100))
    const v = volume(tx, scale)
    const palette: MarchVolume = { ...v, layout: { ...v.layout, extinction: 'palette' } }
    // x = 9.5: half the taps are column 9 (absent), half column 10.
    const s = displayCode(palette, 3, 10 / 64, 0.5)
    expect(s.code).toBeCloseTo(100, 9)
    expect(s.present).toBeCloseTo(0.5, 9)
    // The plain path would have blended in the absent zeros.
    expect(displayCode(volume(tx), 3, 10 / 64, 0.5).code).toBeCloseTo(50, 9)
  })

  it('blends a value volume plainly even with a band, its no-data drawing as nothing', () => {
    const scale: ColorScale = { ...SCALE, transparentRange: undefined, dataMinLuma: 1 }
    const v = volume(texels((_level, col) => (col < 10 ? 0 : 100)), scale)
    // Smoke's case: the two reads a step, the absent code fading the edge.
    const s = displayCode(v, 3, 10 / 64, 0.5)
    expect(s.code).toBeCloseTo(50, 9)
    expect(s.present).toBe(1)
    // And the absent code itself draws nothing.
    expect(sampleOpacity(v, 0, 1, 1)).toBe(0)
  })

  it('reads levels straight from frames, transposed tiles included', () => {
    const l = parseVolumeLayout({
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
    })!
    const data = new Uint8Array(4096 * 2048)
    const rect = rasterRect(l, l.levels[1].at)
    for (let row = 0; row < 960; row++) {
      for (let col = 0; col < 448; col++) {
        const { x, y } = fieldTexelInFrame(l, rect, col, row)
        data[y * 4096 + x] = (col * 3 + row) & 0xff
      }
    }
    const tx = frameTexels(l, [{ data, stride: 4096 }])
    expect([tx.width, tx.height, tx.levels]).toEqual([448, 960, 3])
    for (const [col, row] of [[0, 0], [447, 0], [0, 959], [123, 456]]) {
      expect(tx.fetch(1, col, row)).toBe((col * 3 + row) & 0xff)
    }
  })
})

describe('the march', () => {
  const lut = buildColorScaleLut(SCALE)

  it('takes a sample’s opacity from its value, or from the palette for an intensive field', () => {
    const value = { layout: layout(), scale: SCALE }
    const palette = { layout: { ...layout(), extinction: 'palette' as const }, scale: SCALE }
    const banded = { layout: layout(), scale: { ...SCALE, transparentRange: 0, dataMinLuma: 16 } }
    // [volume, code, present, alpha, expected]
    const cases: Array<[typeof value, number, number, number, number]> = [
      [value, 200, 1, 0.8, 200 / 255],
      [value, 255, 1, 1, 1],
      [value, 0, 1, 0, 0],
      // The gate: a value under a transparent band stops no light.
      [value, 11.4, 1, 0, 0],
      [value, 11.6, 1, 0.05, 11.6 / 255],
      // Absence-aware: the present fraction scales it.
      [value, 200, 0.25, 0.8, (0.25 * 200) / 255],
      // From the bottom of the scale where a no-data band is declared.
      [banded, 16, 1, 0.1, 0],
      [banded, 135.5, 1, 0.5, 0.5],
      [palette, 200, 1, 0.8, 0.8],
      [palette, 200, 0.5, 0.8, 0.4],
      [palette, 0, 1, 0, 0],
    ]
    for (const [vol, code, present, alpha, expected] of cases) {
      expect(sampleOpacity(vol, code, present, alpha)).toBeCloseTo(expected, 12)
    }
  })

  it('keeps a column seen straight down as opaque at 1× as at 40×', () => {
    const v = volume(texels(() => 200))
    // A `value` volume's opacity is its value's share of the scale.
    const expected = 1 - Math.exp(-0.05 * (200 / 255) * 12)
    for (const e of [1, 40]) {
      const { o, d } = overhead(37, -97, 0.3)
      const r = marchRay(o, d, v, { exaggeration: e, densityPerKm: 0.05, steps: 256 })
      expect(r.alpha).toBeCloseTo(expected, 3)
      // Colour is the palette's at that code, weighted by what accumulated.
      expect(r.rgb[0] / r.alpha).toBeCloseTo(lut[200 * 4] / 255, 6)
    }
  })

  it('thins a layer as it stretches, so a slanted ray finds it as opaque at any exaggeration', () => {
    // Smoke in the lowest 250 m, fading to none at 500 m: thin enough
    // that even at 40× the curvature across it is small.
    const v = volume(texels(level => (level <= 2 ? 200 : 0)))
    const target = latLonToDirection(37, -97)
    // About 42° from vertical where it reaches the ground.
    const o = scaleBy(latLonToDirection(37, -100), 1.05)
    const d = { x: target.x - o.x, y: target.y - o.y, z: target.z - o.z }
    const len = Math.hypot(d.x, d.y, d.z)
    const cosA = -(d.x * target.x + d.y * target.y + d.z * target.z) / len
    // 375 m of smoke at 200/255, crossed at the angle A from vertical.
    const tau = (1.0 * (200 / 255) * 0.375) / cosA
    const at = (e: number) => marchRay(o, d, v, { exaggeration: e, densityPerKm: 1, steps: 512 }).alpha
    expect(Math.acos(cosA) * (180 / Math.PI)).toBeCloseTo(41.8, 0)
    // 0.326 at 1×, 10× and 40×, and 0.3245 at 200×, where the curvature
    // across 100 km of displayed layer starts to tell. Counting only the
    // radial step as stretched, as the first build did, the 40× layer
    // was crossed tens of times as far and read nearly opaque.
    for (const e of [1, 10, 40, 50, 200]) expect(at(e)).toBeCloseTo(1 - Math.exp(-tau), 2)
  })

  it('draws a narrow feature seen at a slant fainter when stretched, never more opaque', () => {
    // A north-south wall two texels (about 230 km) across, from the
    // ground to the top. At 1× the ray from the thinning test leaves
    // through its top; stretched, it crosses it sideways, a path that
    // counts 1/e of itself: the error the rule chooses over claiming
    // more than the data holds.
    const v = volume(texels((_level, col) => (col === 31 || col === 32 ? 200 : 0)))
    const target = latLonToDirection(37, -97)
    const o = scaleBy(latLonToDirection(37, -100), 1.05)
    const d = { x: target.x - o.x, y: target.y - o.y, z: target.z - o.z }
    const at = (e: number) => marchRay(o, d, v, { exaggeration: e, densityPerKm: 0.1, steps: 1024 }).alpha
    const one = at(1)
    expect(one).toBeGreaterThan(0.5)
    for (const e of [10, 50, 200]) expect(at(e)).toBeLessThan(one)
    expect(at(50)).toBeLessThan(one / 3)
  })

  it('stops light in proportion to the value, and leaves the transparent band clear', () => {
    // A palette whose alpha levels off, as published palettes do: its
    // alpha says nothing about how much is there, and the value does.
    const plateau: ColorScale = {
      ...SCALE,
      stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 0.2, rgba: [255, 128, 0, 242] }, { t: 1, rgba: [255, 128, 0, 242] }],
    }
    const tauOf = (code: number, extinction?: 'palette') => {
      const v = volume(texels(() => code), plateau)
      if (extinction) v.layout = { ...v.layout, extinction }
      const { o, d } = overhead(37, -97, 0.3)
      return -Math.log(1 - marchRay(o, d, v, { exaggeration: 1, densityPerKm: 0.02, steps: 256 }).alpha)
    }
    expect(tauOf(120) / tauOf(60)).toBeCloseTo(2, 3)
    expect(tauOf(120, 'palette') / tauOf(60, 'palette')).toBeCloseTo(1, 3)
    // Below the transparent cut (12/256 of the range) nothing is drawn.
    expect(tauOf(10)).toBeCloseTo(0, 12)
  })

  it('counts a value from the bottom of its scale where a no-data band is declared', () => {
    const banded: ColorScale = { ...SCALE, transparentRange: 0, dataMinLuma: 16 }
    const v = volume(texels(() => 16 + 60), banded)
    const { o, d } = overhead(37, -97, 0.3)
    const r = marchRay(o, d, v, { exaggeration: 1, densityPerKm: 0.05, steps: 256 })
    expect(-Math.log(1 - r.alpha)).toBeCloseTo(0.05 * (60 / (255 - 16)) * 12, 3)
  })

  it('stops early once nothing behind would show', () => {
    const v = volume(texels(() => 255))
    const { o, d } = overhead(37, -97, 0.3)
    const r = marchRay(o, d, v, { exaggeration: 40, densityPerKm: 50, steps: 256 })
    expect(r.alpha).toBeGreaterThan(0.99)
    expect(r.stepsTaken).toBeLessThan(256)
  })

  it('draws nothing for a ray that misses the box', () => {
    const v = volume(texels(() => 255))
    const { o, d } = overhead(-37, 60, 0.3)
    expect(marchRay(o, d, v, { exaggeration: 40, densityPerKm: 1, steps: 64 })).toEqual({
      rgb: [0, 0, 0], alpha: 0, stepsTaken: 0, pick: null,
    })
  })

  it('picks the layer that contributed most, and reads its exact code', () => {
    // Clear air except a smoke layer at 2 km (level 6).
    const v = volume(texels(level => (level === 6 ? 220 : 0)))
    const { o, d } = overhead(37, -97, 0.3)
    const r = marchRay(o, d, v, { exaggeration: 40, densityPerKm: 0.05, steps: 512 })
    expect(r.pick).not.toBeNull()
    expect(r.pick!.heightM).toBeGreaterThan(1500)
    expect(r.pick!.heightM).toBeLessThan(2500)
    expect(r.pick!.lat).toBeCloseTo(37, 6)
    expect(r.pick!.lon).toBeCloseTo(-97, 6)
    // The readout never interpolates: at 2 km the nearest level is 6.
    const atLayer = readVoxel(v, { ...r.pick!, heightM: 2000 })!
    expect(atLayer.level).toBe(6)
    expect(atLayer.code).toBe(220)
    expect(atLayer.value).toBeCloseTo(lumaToValue(220, SCALE), 9)
    // Clear air reports no value rather than vmin.
    expect(readVoxel(v, { ...r.pick!, heightM: 0, level: 0 })!.value).toBeNull()
  })

  it('reports a drawn voxel the sample blended where the nearest one is hidden', () => {
    // Smoke at level 6 in columns 33 and east, clear air west of them. A
    // sample at column 32.9 rounds to the clear column 32, while the blend
    // draws it from column 33 too.
    const v = volume(texels((level, col) => (level === 6 && col >= 33 ? 220 : 0)))
    const sample = { heightM: 2000, level: 6, u: 32.9 / 64, v: 16.5 / 32 }
    const smooth = readVoxel(v, sample)!
    expect([smooth.level, smooth.col, smooth.code]).toEqual([6, 33, 220])
    expect(smooth.value).toBeCloseTo(lumaToValue(220, SCALE), 9)
    // Grid cells are drawn unblended: the nearest is the one shown.
    const voxels = readVoxel(v, sample, true)!
    expect([voxels.col, voxels.code, voxels.value]).toEqual([32, 0, null])
    // Nothing drawn among the taps leaves the nearest, as before.
    const clear = volume(texels(() => 0))
    expect(readVoxel(clear, sample)!.col).toBe(32)
    // Among drawn taps, the one with the most weight: level 7 at 0.9 of
    // the way up outweighs level 6's east column.
    const both = volume(texels((level, col) => ((level === 6 && col >= 33) || level === 7 ? 200 : 0)))
    const up = readVoxel(both, { ...sample, level: 6.9 })!
    expect(up.level).toBe(7)
  })

  it('reads a value volume\'s clear air as clear with no transparent band, and reports the smoke beside it', () => {
    // An opaque palette and no transparent band: code 0 is drawn by the
    // palette but adds no opacity, since a value volume's opacity
    // follows its value. Reporting it read "0" over drawn smoke.
    const opaque: ColorScale = {
      stops: [{ t: 0, rgba: [0, 0, 0, 255] }, { t: 1, rgba: [255, 128, 0, 255] }],
      vmin: 0,
      vmax: 100,
      units: 'ug m-3',
    }
    const v = volume(texels((level, col) => (level === 6 && col >= 33 ? 220 : 0)), opaque)
    const at = readVoxel(v, { heightM: 2000, level: 6, u: 32.9 / 64, v: 16.5 / 32 })!
    expect([at.col, at.code]).toEqual([33, 220])
    expect(at.value).toBeCloseTo(lumaToValue(220, opaque), 9)
  })

  it('reports the tap that shows most, not the one weighted most', () => {
    // Just above the transparent band at level 6 (weight 0.32), dense at
    // level 7 (weight 0.08): the dense one shows about four times as much.
    const v = volume(texels((level, col) => (col < 33 ? 0 : level === 6 ? 14 : level === 7 ? 250 : 0)))
    const at = readVoxel(v, { heightM: 2000, level: 6.2, u: 32.9 / 64, v: 16.5 / 32 })!
    expect([at.level, at.col, at.code]).toEqual([7, 33, 250])
  })

  it("follows the palette's alpha for an intensive field", () => {
    // `extinction: 'palette'`: the palette alone says what draws, the
    // value nothing.
    // A code an opaque palette draws is reported though its value is
    // the bottom of the scale: under this rule it shows, where a value
    // volume would fall back to the smoke beside it.
    const field = texels((level, col) => (level === 6 && col >= 33 ? 220 : 0))
    const sample = { heightM: 2000, level: 6, u: 32.9 / 64, v: 16.5 / 32 }
    const opaque: ColorScale = { ...SCALE, stops: [{ t: 0, rgba: [0, 0, 255, 255] }, { t: 1, rgba: [255, 0, 0, 255] }], transparentRange: undefined }
    const drawn = { ...volume(field, opaque), layout: { ...layout(), extinction: 'palette' as const } }
    const at = readVoxel(drawn, sample)!
    expect([at.col, at.code, at.value]).toEqual([32, 0, 0])
    expect(readVoxel(volume(field, opaque), sample)!.col).toBe(33)
  })

  it("reads a value volume's clear air at the bottom of its data as clear", () => {
    // Codes below 16 are absent and 16 is the scale's bottom: clear air,
    // which adds no opacity though an opaque palette draws a colour for
    // it, so the smoke beside it is reported.
    const scale: ColorScale = {
      ...SCALE,
      stops: [{ t: 0, rgba: [0, 0, 0, 255] }, { t: 1, rgba: [255, 128, 0, 255] }],
      transparentRange: 0,
      dataMinLuma: 16,
    }
    const v = volume(texels((level, col) => (level === 6 && col >= 33 ? 220 : 16)), scale)
    const at = readVoxel(v, { heightM: 2000, level: 6, u: 32.9 / 64, v: 16.5 / 32 })!
    expect([at.col, at.code]).toEqual([33, 220])
    expect(at.value).toBeCloseTo(lumaToValue(220, scale), 9)
  })

  it('picks smoke where it is in the box, north being row 0', () => {
    // Smoke only in the box's northern half, at 2 km.
    const v = volume(texels((level, _col, row) => (level === 6 && row < 16 ? 220 : 0)))
    const look = (lat: number) => {
      const { o, d } = overhead(lat, -97, 0.3)
      return marchRay(o, d, v, { exaggeration: 40, densityPerKm: 0.05, steps: 512 })
    }
    // 45.3°N is 7.7/32 of the way south from 53°N: row 7.
    const north = look(45.3)
    expect(north.alpha).toBeGreaterThan(0)
    expect(north.pick!.v).toBeCloseTo(7.7 / 32, 9)
    const at = readVoxel(v, north.pick!)!
    expect([at.level, at.col, at.row, at.code]).toEqual([6, 32, 7, 220])
    // The mirror image, 7.7/32 north of 21°N, is clear.
    expect(look(28.7).alpha).toBe(0)
  })

  it('works in metres of true height', () => {
    // A camera exactly at the shell's top over the box: the first sample
    // is half a step below 12 km of true height.
    const l = layout()
    const top = shellTopRadius(l, 10)
    const n = latLonToDirection(37, -97)
    const v = volume(texels(level => (level === 14 ? 255 : 0)))
    const r = marchRay(scaleBy(n, top), neg(n), v, { exaggeration: 10, densityPerKm: 1, steps: 1200 })
    expect(r.pick!.heightM).toBeGreaterThan(12000 - (12000 / 1200))
    expect(r.pick!.heightM).toBeLessThanOrEqual(12000)
  })
})

describe('the floor over terrain', () => {
  const R = 6_371_000
  const lifted = layout(CONUS, true)
  const LIFTED = surfaceLayer(lifted) as number

  /** A volume over a surface tile, `ground(col, row)` its codes. */
  function terrainVolume(field: (level: number, col: number, row: number) => number, ground: (col: number, row: number) => number, width = 64, height = 32): MarchVolume {
    const tx: VolumeTexels = {
      width, height, levels: HEIGHTS.length,
      fetch: (layer, col, row) => (layer === LIFTED ? ground(col, row) : field(layer, col, row)),
    }
    return { layout: lifted, texels: tx, scale: SCALE, lut: buildColorScaleLut(SCALE), levelLut: buildLevelLut(lifted) }
  }

  it('lifts by the elevation times the terrain\'s exaggeration, never below sea level', () => {
    expect(floorLift(layout(), 5)).toBeNull()
    expect(floorLift(lifted, 0)).toBeNull()
    expect(floorLift(lifted, undefined)).toBeNull()
    const lift = floorLift(lifted, 5)!
    const metres = (code: number) => ((lift.a + lift.b * code) * R) / 5
    expect(metres(0)).toBeCloseTo(-100, 9)
    expect(metres(255)).toBeCloseTo(4400, 9)
    expect(lift.max).toBeCloseTo((5 * 4400) / R, 15)
  })

  it('puts a level at its true height above the ground under it, the ground below sea level at sea level', () => {
    // Clear but for smoke at 1,500 m (level 5), seen straight down.
    for (const [code, elevationM] of [[200, -100 + (200 / 255) * 4500], [0, 0]]) {
      const v = terrainVolume(level => (level === 5 ? 220 : 0), () => code)
      const { o, d } = overhead(37, -97, 0.5)
      const r = marchRay(o, d, v, { exaggeration: 10, densityPerKm: 0.05, steps: 4096, terrainExaggeration: 50 })
      expect(r.pick).not.toBeNull()
      // The readout's height is above ground, at whatever lift.
      expect(Math.abs(r.pick!.heightM - 1500)).toBeLessThan(250)
      // And it is drawn that far above the lifted floor.
      const radius = 1.5 - r.pick!.t
      const floor = 1 + (50 * elevationM) / R
      expect(Math.abs((radius - floor) * R / 10 - r.pick!.heightM)).toBeLessThan(1)
    }
  })

  it('draws a column whose floor is lifted past the top of the unlifted shell', () => {
    // At 1× a 12 km column, lifted 220 km onto a 50× plateau.
    const v = terrainVolume(() => 200, () => 255)
    const { o, d } = overhead(37, -97, 0.2)
    const flat = marchRay(o, d, volume(texels(() => 200)), { exaggeration: 1, densityPerKm: 0.1, steps: 4096 })
    const high = marchRay(o, d, v, { exaggeration: 1, densityPerKm: 0.1, steps: 4096, terrainExaggeration: 50 })
    expect(flat.alpha).toBeGreaterThan(0.3)
    expect(high.alpha).toBeCloseTo(flat.alpha, 2)
  })

  it('hides what lies behind a ridge', () => {
    // A ridge 1° wide at 4,400 m, smoke only east of it, and a ray from
    // west of the ridge to east of it at 12 km displayed, which passes
    // the ridge about 10 km up: under 22 km of 5× ridge, over 0 of sea.
    const width = 740 // 0.1° a texel
    const ridge = (col: number) => (col >= 300 && col <= 310 ? 255 : 23)
    const field = (_level: number, col: number) => (col >= 315 ? 220 : 0)
    const v = terrainVolume(field, ridge, width, 32)
    const at = (lon: number) => scaleBy(latLonToDirection(37, lon), 1 + 12_000 / R)
    const o = at(-134 + 29)
    const target = at(-134 + 32)
    const d = { x: target.x - o.x, y: target.y - o.y, z: target.z - o.z }
    const opts = { exaggeration: 50, densityPerKm: 0.4, steps: 4096 }
    expect(marchRay(o, d, v, opts).alpha).toBeGreaterThan(0.2)
    expect(marchRay(o, d, v, { ...opts, terrainExaggeration: 5 }).alpha).toBe(0)
  })

  it('needs the ground read before the levels, and reads it in bounded pieces', () => {
    const opts = { exaggeration: 50, steps: 256, terrainExaggeration: 5 }
    const cam = scaleBy(latLonToDirection(30, -125), 1.02)
    const target = scaleBy(latLonToDirection(45, -70), 1.01)
    const d = { x: target.x - cam.x, y: target.y - cam.y, z: target.z - cam.z }
    const v = { layout: lifted, levelLut: buildLevelLut(lifted) }
    expect(() => marchFootprint(cam, d, v, opts)).toThrow(/surface/)
    const floor = floorFootprint(cam, d, v, opts)
    expect(floor.length).toBe(HEIGHTS.length + 1)
    expect(floor.slice(0, LIFTED).every(runs => runs.length === 0)).toBe(true)
    expect(floor[LIFTED].length).toBeGreaterThan(1)
    for (const r of floor[LIFTED]) {
      expect(r.col1 - r.col0).toBeLessThan(FLOOR_RECT_SPAN)
      expect(r.row1 - r.row0).toBeLessThan(FLOOR_RECT_SPAN)
    }
    // Nothing to read first where the floor is not lifted.
    expect(floorFootprint(cam, d, v, { ...opts, terrainExaggeration: 0 }).every(runs => runs.length === 0)).toBe(true)
  })

  it('holds every texel the march, its floor and the voxel read touch, read in the readout’s order', () => {
    let s = 11
    const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32)
    const W = lifted.tile.width
    const H = lifted.tile.height
    const field = (level: number, col: number, row: number) => {
      const k = (Math.imul(col, 73856093) ^ Math.imul(row, 19349663) ^ Math.imul(level, 83492791)) >>> 0
      return k % 4 === 0 ? 0 : 40 + (k % 200)
    }
    // Mountains in ridges across the box, sea between.
    const ground = (col: number, row: number) => Math.max(0, Math.round(255 * Math.sin(col / 90) * Math.cos(row / 70)))
    const inside = (rects: TexelRect[], col: number, row: number) =>
      rects.some(r => col >= r.col0 && col <= r.col1 && row >= r.row0 && row <= r.row1)
    const base = { layout: lifted, scale: SCALE, lut: buildColorScaleLut(SCALE), levelLut: buildLevelLut(lifted) }
    let stopped = 0
    for (let i = 0; i < 300; i++) {
      /** Texels as the readout has them: only what `allowed` read, and a
       *  fetch of anything else throws, as `readShown`'s does. */
      const readBack = (allowed: TexelRect[][], what: string): VolumeTexels => ({
        width: W, height: H, levels: HEIGHTS.length,
        fetch(layer, col, row) {
          if (!inside(allowed[layer], col, row)) throw new Error(`ray ${i}: ${what} fetched (${layer}, ${col}, ${row}), not read`)
          return layer === LIFTED ? ground(col, row) : field(layer, col, row)
        },
      })
      const e = [10, 50, 200][i % 3]
      const terrain = [5, 40][i % 2]
      const lat = CONUS.s + next() * (CONUS.n - CONUS.s)
      const lon = CONUS.w + next() * (CONUS.e - CONUS.w)
      const target = scaleBy(latLonToDirection(lat, lon), 1 + (e * next() * 12000) / R)
      const cam = scaleBy(latLonToDirection(lat + (next() - 0.5) * 30, lon + (next() - 0.5) * 30), 1.02 + next() * 0.5)
      const d = { x: target.x - cam.x, y: target.y - cam.y, z: target.z - cam.z }
      const opts = { exaggeration: e, densityPerKm: 0.4, steps: 64, jitter: 0.5, terrainExaggeration: terrain, voxels: i % 5 === 0 }
      // The first read: the ground, with nothing read yet.
      const first = floorFootprint(cam, d, base, opts)
      // The second: the levels, from the ground the first read alone.
      const rects = marchFootprint(cam, d, { ...base, texels: readBack(first, 'the second footprint') }, opts)
      // The march and the voxel read, from what the second asked for.
      const v: MarchVolume = { ...base, texels: readBack(rects, 'the march') }
      const r = marchRay(cam, d, v, opts)
      if (r.pick) readVoxel(v, r.pick, opts.voxels)
      if (r.stepsTaken < 64 && r.alpha < 0.99) stopped++
    }
    // Some rays met the ground and stopped there, so the stop was checked.
    expect(stopped).toBeGreaterThan(20)
  })
})

describe('the readout’s footprint', () => {
  // The atlas's own grid, as the readout reads it.
  const l = layout()
  const W = l.tile.width
  const H = l.tile.height
  // Smoke in patches, a quarter of the texels clear, so the march both
  // samples and skips.
  const field = (level: number, col: number, row: number) => {
    const k = (Math.imul(col, 73856093) ^ Math.imul(row, 19349663) ^ Math.imul(level, 83492791)) >>> 0
    return k % 4 === 0 ? 0 : 40 + (k % 200)
  }
  const inside = (rects: TexelRect[], col: number, row: number) =>
    rects.some(r => col >= r.col0 && col <= r.col1 && row >= r.row0 && row <= r.row1)

  /** A seeded walk, so a failure names the same ray every run. */
  function rng(seed: number) {
    let s = seed >>> 0
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      return s / 2 ** 32
    }
  }

  it('holds every texel the march and the voxel read touch', () => {
    const next = rng(7)
    const scales: ColorScale[] = [SCALE, { ...SCALE, transparentRange: 0, dataMinLuma: 16 }]
    let picked = 0
    for (let i = 0; i < 400; i++) {
      const e = [1, 10, 50, 200][i % 4]
      const voxels = i % 3 === 0
      const scale = scales[i % 2]
      // A point in the box at a true height, seen from a camera somewhere
      // above the box at a slant.
      const lat = CONUS.s + next() * (CONUS.n - CONUS.s)
      const lon = CONUS.w + next() * (CONUS.e - CONUS.w)
      const target = scaleBy(latLonToDirection(lat, lon), 1 + (e * next() * 12000) / 6_371_000)
      const cam = scaleBy(
        latLonToDirection(lat + (next() - 0.5) * 30, lon + (next() - 0.5) * 30),
        1.02 + next() * 0.5,
      )
      const d = { x: target.x - cam.x, y: target.y - cam.y, z: target.z - cam.z }
      const seen: Array<[number, number, number]> = []
      const tx: VolumeTexels = {
        width: W, height: H, levels: HEIGHTS.length,
        fetch(level, col, row) {
          seen.push([level, col, row])
          return field(level, col, row)
        },
      }
      const v: MarchVolume = { layout: l, texels: tx, scale, lut: buildColorScaleLut(scale), levelLut: buildLevelLut(l) }
      const opts = { exaggeration: e, densityPerKm: 0.4, steps: 64, jitter: 0.5, voxels }
      const rects = marchFootprint(cam, d, v, opts)
      const r = marchRay(cam, d, v, opts)
      if (r.pick) {
        picked++
        readVoxel(v, r.pick, voxels)
      }
      for (const [level, col, row] of seen) {
        if (!inside(rects[level], col, row)) {
          throw new Error(`ray ${i}: (${level}, ${col}, ${row}) outside ${JSON.stringify(rects[level])}`)
        }
      }
    }
    // Most rays met smoke, so the voxel read was checked, not skipped.
    expect(picked).toBeGreaterThan(200)
  })

  it('reads a little of each level for a slanted ray, not the run of the whole ray', () => {
    const v = { layout: l, levelLut: buildLevelLut(l) }
    // 50× and 50° from the vertical, through 2 km over Kansas.
    const target = scaleBy(latLonToDirection(38, -98), 1 + (50 * 2000) / 6_371_000)
    const up = latLonToDirection(38, -98)
    const east = { x: -Math.sin((-98 * Math.PI) / 180), y: 0, z: Math.cos((-98 * Math.PI) / 180) }
    const tilt = (50 * Math.PI) / 180
    const back = {
      x: up.x * Math.cos(tilt) + east.x * Math.sin(tilt),
      y: up.y * Math.cos(tilt) + east.y * Math.sin(tilt),
      z: up.z * Math.cos(tilt) + east.z * Math.sin(tilt),
    }
    const cam = { x: target.x + back.x * 0.3, y: target.y + back.y * 0.3, z: target.z + back.z * 0.3 }
    const rects = marchFootprint(cam, neg(back), v, { exaggeration: 50, steps: 64 })
    const met = rects.filter(runs => runs.length > 0)
    expect(met.length).toBeGreaterThan(5)
    const all = rects.flat()
    const whole = {
      cols: Math.max(...all.map(r => r.col1)) - Math.min(...all.map(r => r.col0)) + 1,
      rows: Math.max(...all.map(r => r.row1)) - Math.min(...all.map(r => r.row0)) + 1,
    }
    expect(whole.cols).toBeGreaterThan(100)
    // Every level together, a small share of one rectangle over the run.
    expect(footprintTexelCount(rects)).toBeLessThan((whole.cols * whole.rows * met.length) / 10)
  })

  it('reads each crossing of a ray past the limb, not the run between them', () => {
    // At 50×, a ray heading north-east that bottoms out 3 km over Kansas
    // crosses every level above that twice, going down and coming up,
    // over a thousand kilometres apart.
    const v = { layout: l, levelLut: buildLevelLut(l) }
    const lat = (37 * Math.PI) / 180
    const lon = (-97 * Math.PI) / 180
    const east = { x: -Math.sin(lon), y: 0, z: Math.cos(lon) }
    const north = { x: -Math.sin(lat) * Math.cos(lon), y: Math.cos(lat), z: -Math.sin(lat) * Math.sin(lon) }
    const d = {
      x: (north.x + east.x) / Math.SQRT2,
      y: (north.y + east.y) / Math.SQRT2,
      z: (north.z + east.z) / Math.SQRT2,
    }
    const lowest = scaleBy(latLonToDirection(37, -97), 1 + (50 * 3000) / 6_371_000)
    const o = { x: lowest.x - d.x * 3, y: lowest.y - d.y * 3, z: lowest.z - d.z * 3 }
    const rects = marchFootprint(o, d, v, { exaggeration: 50, steps: 64 })
    // The top level, met going in and coming out.
    expect(rects[HEIGHTS.length - 1]).toHaveLength(2)
    const [a, b] = rects[HEIGHTS.length - 1]
    const apart = Math.max(b.col0 - a.col1, a.col0 - b.col1)
    expect(apart).toBeGreaterThan(100)
    // One rectangle per level over both crossings read millions of
    // texels; one per crossing, a few hundred thousand even with the
    // readback's margin.
    const merged = rects.map(runs => (runs.length === 0 ? [] : [{
      col0: Math.min(...runs.map(r => r.col0)),
      row0: Math.min(...runs.map(r => r.row0)),
      col1: Math.max(...runs.map(r => r.col1)),
      row1: Math.max(...runs.map(r => r.row1)),
    }]))
    expect(footprintTexelCount(merged)).toBeGreaterThan(2_000_000)
    expect(footprintTexelCount(rects, { margin: 16, width: W, height: H })).toBeLessThan(1 << 20)
  })

  it('counts a footprint with the readback\'s margin, clipped to the level', () => {
    const rects = [[{ col0: 0, row0: 10, col1: 9, row1: 19 }], [], [{ col0: W - 2, row0: H - 2, col1: W - 1, row1: H - 1 }]]
    expect(footprintTexelCount(rects)).toBe(100 + 4)
    // 2 wider each side, clipped at the level's edges: 12 × 14 at the
    // west edge, and 4 × 4 in the south-east corner.
    expect(footprintTexelCount(rects, { margin: 2, width: W, height: H })).toBe(12 * 14 + 4 * 4)
  })

  it('holds the nearest level where the height table cannot resolve the levels', () => {
    // Five levels a metre apart under one 12 km gap: an entry of the
    // 1024-entry table is 11.7 m, so at 5 m the table reads about level
    // 2.1 while the level nearest the height is 5.
    const tight = parseVolumeLayout({
      version: 1,
      box: CONUS,
      frame: { width: 8192, height: 4096 },
      framesPerStep: 1,
      grid: { cols: 4, rows: 4 },
      tile: { width: 2032, height: 1008, gutter: 8, pitch: { width: 2048, height: 1024 } },
      projection: 'equirect',
      levels: [0, 1, 2, 3, 4, 5, 12000].map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
      verticalDatum: 'agl',
      heightSource: 'model-geopotential',
    })!
    const levelLut = buildLevelLut(tight)
    // A camera 10 m up, looking down: one step, its sample at 5 m.
    const n = latLonToDirection(37, -97)
    const o = scaleBy(n, 1 + 10 / 6_371_000)
    const rects = marchFootprint(o, neg(n), { layout: tight, levelLut }, { exaggeration: 1, steps: 1 })
    const seen: Array<[number, number, number]> = []
    const tx: VolumeTexels = {
      width: tight.tile.width, height: tight.tile.height, levels: 7,
      fetch(level, col, row) {
        seen.push([level, col, row])
        return 200
      },
    }
    const v: MarchVolume = { layout: tight, texels: tx, scale: SCALE, lut: buildColorScaleLut(SCALE), levelLut }
    const sample = { heightM: 5, level: levelFromLut(tight, levelLut, 5)!, ...boxUv(CONUS, 37, -97)! }
    const at = readVoxel(v, sample)!
    expect(at.level).toBe(5)
    // Grid cells are drawn from the table's level, and named by it.
    const cell = readVoxel(v, sample, true)!
    expect(cell.level).toBe(Math.ceil(sample.level - 0.5))
    expect(cell.level).toBe(2)
    for (const [level, col, row] of seen) expect(inside(rects[level], col, row)).toBe(true)
  })

  it('is empty for a ray that misses the volume', () => {
    const { o, d } = overhead(0, 0, 0.3)
    const rects = marchFootprint(o, d, { layout: l, levelLut: buildLevelLut(l) }, { exaggeration: 50, steps: 64 })
    expect(rects.every(runs => runs.length === 0)).toBe(true)
    expect(footprintTexelCount(rects)).toBe(0)
  })

  it('names a texel by its centre', () => {
    // Column 0 and row 0 are the box's west and north edges.
    const nw = texelCentreLatLon(CONUS, 74, 32, 0, 0)
    expect(nw.lat).toBeCloseTo(53 - 0.5, 9)
    expect(nw.lon).toBeCloseTo(-134 + 0.5, 9)
    // Across the antimeridian, back into [-180, 180).
    const pacific = texelCentreLatLon({ n: 10, s: -10, w: 170, e: -170 }, 20, 20, 15, 10)
    expect(pacific.lon).toBeCloseTo(-174.5, 9)
    expect(pacific.lat).toBeCloseTo(-0.5, 9)
  })
})

describe('the scale an opacity rule needs', () => {
  it('holds a value volume to a scale from 0, and leaves a palette volume alone', () => {
    expect(volumeScaleProblem({}, { vmin: 0, vmax: 100 })).toBeNull()
    expect(volumeScaleProblem({ extinction: 'value' }, { vmin: 0, vmax: 100 })).toBeNull()
    // A temperature that left out extinction: 'palette', an anomaly, and
    // an inverted scale, which would draw its smallest values most opaque.
    expect(volumeScaleProblem({}, { vmin: 200, vmax: 320 })).toMatch(/scale from 0/)
    expect(volumeScaleProblem({ extinction: 'value' }, { vmin: -5, vmax: 5 })).toMatch(/scale from 0/)
    expect(volumeScaleProblem({}, { vmin: 0, vmax: -10 })).toMatch(/rising from 0/)
    expect(volumeScaleProblem({ extinction: 'palette' }, { vmin: 200, vmax: 320 })).toBeNull()
  })
})

describe('the GLSL', () => {
  it('declares exactly the uniforms and samplers the tables name', () => {
    const declared = [...VOLUME_MARCH_GLSL.matchAll(/^uniform (?:highp )?(\w+) (\w+);$/gm)]
      .map(m => [m[2], m[1]] as const)
    expect(Object.fromEntries(declared)).toEqual({ ...VOLUME_UNIFORM_TYPES, ...VOLUME_SAMPLER_TYPES })
  })

  it('carries the mirror\'s constants', () => {
    expect(VOLUME_MARCH_GLSL).toContain('const float VOLUME_EARTH_RADIUS_M = 6371000.0;')
    expect(VOLUME_MARCH_GLSL).toContain('const float VOLUME_MIN_TRANSMITTANCE = 0.01;')
    expect(VOLUME_MARCH_GLSL).toContain(`const int VOLUME_MAX_STEPS = ${VOLUME_MAX_STEPS};`)
    // A ground radius float32 can tell from 1, with room for a camera's
    // rounding: one 5e-7 below the surface is on the ground, one 2e-6
    // below it is inside, in float32 as in the mirror.
    const r2 = Math.fround(Number(/VOLUME_GROUND_R2 = ([\d.]+);/.exec(VOLUME_MARCH_GLSL)![1]))
    expect(Math.fround(Math.fround(1 - 5e-7) ** 2)).toBeGreaterThanOrEqual(r2)
    expect(Math.fround(Math.fround(1 - 2e-6) ** 2)).toBeLessThan(r2)
    expect(VOLUME_MARCH_GLSL).toContain('const float VOLUME_HULL_TOLERANCE = ')
  })

  it('packs a box into the uniforms the clip reads', () => {
    const u = volumeUniforms(volume(texels(() => 0)), { exaggeration: 40, densityPerKm: 0.5, steps: 96 })
    expect(u.uVolumeBox).toEqual([21, 53, -134, 74])
    expect(u.uVolumeLatSin[0]).toBeCloseTo(Math.sin((21 * Math.PI) / 180), 12)
    expect(u.uVolumeLatSin[1]).toBeCloseTo(Math.sin((53 * Math.PI) / 180), 12)
    // A meridian's normal is perpendicular to its own direction.
    const w = latLonToDirection(0, -134)
    expect(w.x * u.uVolumeMeridians[0] + w.z * u.uVolumeMeridians[1]).toBeCloseTo(0, 12)
    const e = latLonToDirection(0, -60)
    expect(e.x * u.uVolumeMeridians[2] + e.z * u.uVolumeMeridians[3]).toBeCloseTo(0, 12)
    expect(u.uVolumeClip).toEqual([1, 1, 1, 0])
    expect(u.uVolumeHeights).toEqual([0, 12000])
    expect(u.uVolumeLevels).toBe(HEIGHTS.length)
    expect(u.uVolumeFloor).toEqual([0, 0, 0])
    expect(u.uVolumeLifted).toBe(false)
    expect(u.uVolumeNoData).toBe(0)
    expect(u.uVolumeOpacityFromValue).toBe(true)
    expect(u.uVolumeVoxels).toBe(false)
    const palette = volume(texels(() => 0))
    palette.layout = { ...palette.layout, extinction: 'palette' }
    expect(volumeUniforms(palette, { exaggeration: 1, densityPerKm: 1, steps: 1 }).uVolumeOpacityFromValue).toBe(false)
  })

  it('clips a wide wedge as a union and a whole globe not at all', () => {
    const wide = { ...volume(texels(() => 0)), layout: layout({ n: 80, s: -80, w: -170, e: 100 }) }
    expect(volumeUniforms(wide, { exaggeration: 1, densityPerKm: 1, steps: 1 }).uVolumeClip).toEqual([1, 1, 1, 1])
    const globe = { ...volume(texels(() => 0)), layout: layout({ n: 90, s: -90, w: 0, e: 360 }) }
    // Wider than a half turn, but with the meridian clip off that says nothing.
    expect(volumeUniforms(globe, { exaggeration: 1, densityPerKm: 1, steps: 1 }).uVolumeClip).toEqual([0, 0, 0, 1])
  })

  it('lifts the floor only for a surface tile under drawn terrain', () => {
    const flat = volume(texels(() => 0))
    const ground = { ...flat, layout: layout(CONUS, true) }
    const opts = { exaggeration: 40, densityPerKm: 0.5, steps: 96 }
    expect(volumeUniforms(flat, { ...opts, terrainExaggeration: 5 }).uVolumeLifted).toBe(false)
    expect(volumeUniforms(ground, opts).uVolumeLifted).toBe(false)
    const u = volumeUniforms(ground, { ...opts, terrainExaggeration: 5 })
    expect(u.uVolumeLifted).toBe(true)
    const lift = floorLift(ground.layout, 5)!
    expect(u.uVolumeFloor).toEqual([lift.a, lift.b, lift.max])
    // The surface sits after the levels, which the level lookups stop short of.
    expect(u.uVolumeLevels).toBe(HEIGHTS.length)
    for (const terrainExaggeration of [-1, Number.NaN, Infinity]) {
      expect(() => volumeUniforms(ground, { ...opts, terrainExaggeration })).toThrow(RangeError)
    }
  })

  it('refuses a step count the shader cannot take', () => {
    const v = volume(texels(() => 0))
    for (const steps of [0, 1.5, VOLUME_MAX_STEPS + 1]) {
      expect(() => volumeUniforms(v, { exaggeration: 1, densityPerKm: 1, steps })).toThrow(RangeError)
    }
    expect(volumeUniforms(v, { exaggeration: 1, densityPerKm: 1, steps: VOLUME_MAX_STEPS }).uVolumeSteps).toBe(VOLUME_MAX_STEPS)
  })

  it('jitters every pixel within its step', () => {
    let lo = 1
    let hi = 0
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const j = pixelJitter(x + 0.5, y + 0.5)
        lo = Math.min(lo, j)
        hi = Math.max(hi, j)
      }
    }
    expect(lo).toBeGreaterThanOrEqual(0)
    expect(hi).toBeLessThan(1)
    expect(hi - lo).toBeGreaterThan(0.9)
  })
})

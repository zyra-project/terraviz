// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the volume pass's pure half: the rays it reads off
 * MapLibre's matrix, the swap into the march's frame, and the readout's
 * pick over a texel reader, plus which frame the pass's own `pick` reads
 * by, over a context that draws nothing. The draw itself needs WebGL;
 * the march it runs is held to its mirror by `scripts/volume-parity`.
 */
import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { latLonToDirection } from '../output/equirectRtt'
import { buildColorScaleLut, lumaToValue, type ColorScale } from '../types/color-scale'
import { buildLevelLut, parseVolumeLayout, type VolumeBox, type VolumeLayout } from '../types/volume-layout'
import {
  invert4,
  pickVolumeAlong,
  pickVolumeRay,
  pixelRays,
  toMarchFrame,
  volumePickSteps,
  VolumePass,
  type PixelRays,
  type Vec3,
} from './volumePass'
import { VOLUME_READ_MARGIN } from './volumeAtlas'
import { footprintTexelCount, marchFootprint, marchRay, type TexelRect, type VolumeTexels } from './volumeRaymarch'
import { DEFAULT_VOLUME_VIEW } from './volumeView'
import { globeClipMatrix, globeFrameRay } from './vrVolume'

type Mat4 = number[]

/** What the stand-in atlas's snapshot reads, per test. Building a real
 *  atlas needs WebGL; `setVolume` runs as written around this one. */
const atlasReads = vi.hoisted(() => ({
  read: null as ((rects: never) => unknown) | null,
  /** What `requestShown` answers, when it is not `read`'s. */
  request: null as ((rects: never) => unknown) | null,
  collected: 0,
  settles: false,
  pending: false,
  /** Picks the pass said were answered (`readoutAnswered`). */
  answered: 0,
}))
vi.mock('./volumeAtlas', async (importOriginal) => {
  const real = await importOriginal<typeof import('./volumeAtlas')>()
  class VolumeAtlas {
    texture = {}
    levelLut = {}
    readShown(rects: never) {
      return atlasReads.read!(rects)
    }
    requestShown(rects: never) {
      return (atlasReads.request ?? atlasReads.read)!(rects)
    }
    collectReads() {
      atlasReads.collected++
      return atlasReads.settles
    }
    readoutAnswered() {
      atlasReads.answered++
    }
    get readsPending() {
      return atlasReads.pending
    }
    dispose() {}
  }
  return { ...real, VolumeAtlas }
})

/** Column-major product a · b. */
function mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Array(16).fill(0)
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]
  return out
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(...a)
  return [a[0] / l, a[1] / l, a[2] / l]
}

function lookAt(eye: Vec3, target: Vec3, up: Vec3): Mat4 {
  const f = norm(sub(target, eye))
  const s = norm(cross(f, up))
  const u = cross(s, f)
  return [s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -dot(s, eye), -dot(u, eye), dot(f, eye), 1]
}

/** A perspective projection, shifted off centre by `(sx, sy)` in NDC, as
 *  MapLibre's padding does. */
function perspective(fovY: number, aspect: number, near: number, far: number, sx = 0, sy = 0): Mat4 {
  const f = 1 / Math.tan(fovY / 2)
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, sx, sy, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]
}

function project(m: Mat4, p: Vec3): [number, number] {
  const c = [0, 1, 3].map(r => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r])
  return [c[0] / c[2], c[1] / c[2]]
}

describe('pixelRays', () => {
  const cases: Array<[string, Vec3, Vec3, number, number, number]> = [
    ['a camera over North America', [-0.9, 1.1, 1.6], [0, 0, 0], 0, 0, 0],
    ['an off-centre projection close to the ground', [0.2, 0.75, 0.66], [0.15, 0.7, 0.68], 0.3, -0.2, 0],
    ['a camera inside the Earth', [0.1, 0.2, 0.3], [0.5, 0.5, 0.5], 0, 0, 0],
    // w taking a share of x: the near plane no longer divides by a
    // constant, so dividing near-plane points through bends the rays.
    ['a keystoned projection', [-0.9, 1.1, 1.6], [0, 0, 0], 0.1, 0, 0.3],
  ]
  it.each(cases)('finds the camera and the ray through every point: %s', (_, eye, target, sx, sy, keystone) => {
    const k: Mat4 = [1, 0, 0, keystone, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    const m = mul(k, mul(perspective(0.6, 1.7, 1e-3, 10, sx, sy), lookAt(eye, target, [0, 1, 0])))
    const rays = pixelRays(m)
    expect(rays).not.toBeNull()
    const r = rays!
    for (let i = 0; i < 3; i++) expect(r.eye[i]).toBeCloseTo(eye[i], 9)
    for (const p of [target, [0, 0.8, 0.6], [-0.3, 0.9, 0.3]] as Vec3[]) {
      const toP = sub(p, eye)
      if (dot(toP, sub(target, eye)) <= 0) continue
      const [x, y] = project(m, p)
      const d: Vec3 = [0, 1, 2].map(i => r.d0[i] + x * r.dx[i] + y * r.dy[i]) as Vec3
      // The ray through the point's pixel passes through the point.
      expect(Math.hypot(...cross(norm(d), norm(toP)))).toBeLessThan(1e-9)
      expect(dot(d, toP)).toBeGreaterThan(0)
    }
  })

  it('has no camera for an orthographic matrix', () => {
    const ortho = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -0.2, 0, 0, 0, -1, 1]
    expect(pixelRays(mul(ortho, lookAt([0, 0, 3], [0, 0, 0], [0, 1, 0])))).toBeNull()
  })

  it('refuses a matrix that does not invert', () => {
    expect(invert4(new Array(16).fill(0))).toBeNull()
    expect(pixelRays(new Array(16).fill(0))).toBeNull()
  })

  it('inverts in double precision', () => {
    const m = mul(perspective(0.6, 1.5, 1e-4, 10), lookAt([0.3, 0.9, 0.4], [0.3, 0.88, 0.41], [0, 1, 0]))
    const inv = invert4(m)!
    const id = mul(Array.from(inv), m)
    for (let i = 0; i < 16; i++) expect(id[i]).toBeCloseTo(i % 5 === 0 ? 1 : 0, 7)
  })
})

describe('toMarchFrame', () => {
  it("takes MapLibre's globe to the march's frame", () => {
    for (const [lat, lon] of [[0, 0], [0, 90], [37, -97], [-60, 150], [89, 10]]) {
      const r = (lat * Math.PI) / 180
      const l = (lon * Math.PI) / 180
      // MapLibre's unit sphere: longitude 0 on +z, 90°E on +x.
      const ml: Vec3 = [Math.cos(r) * Math.sin(l), Math.sin(r), Math.cos(r) * Math.cos(l)]
      const want = latLonToDirection(lat, lon)
      const got = toMarchFrame(ml)
      expect(got[0]).toBeCloseTo(want.x, 12)
      expect(got[1]).toBeCloseTo(want.y, 12)
      expect(got[2]).toBeCloseTo(want.z, 12)
    }
  })
})

describe('the readout', () => {
  const HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]
  const CONUS: VolumeBox = { n: 53, s: 21, w: -134, e: -60 }
  const SCALE: ColorScale = {
    stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 1, rgba: [255, 128, 0, 255] }],
    vmin: 0,
    vmax: 100,
    units: 'ug m-3',
    transparentRange: 12 / 256,
  }

  function layout(box: VolumeBox = CONUS, heights = HEIGHTS, heightSource = 'model-geopotential'): VolumeLayout {
    const l = parseVolumeLayout({
      version: 1,
      box,
      frame: { width: 8192, height: 4096 },
      framesPerStep: 1,
      grid: { cols: 4, rows: 4 },
      tile: { width: 2032, height: 1008, gutter: 8, pitch: { width: 2048, height: 1024 } },
      projection: 'equirect',
      levels: heights.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
      verticalDatum: 'agl',
      heightSource,
      ...(heightSource === 'standard-atmosphere' ? { pressure: undefined } : {}),
    })
    if (!l) throw new Error('layout did not parse')
    return l
  }

  const volumeOf = (l: VolumeLayout) =>
    ({ layout: l, scale: SCALE, lut: buildColorScaleLut(SCALE), levelLut: buildLevelLut(l) })

  /** A reader over a field that, like the atlas's snapshot, refuses a
   *  texel it was not asked for. Records what it was asked. */
  function reader(l: VolumeLayout, field: (level: number, col: number, row: number) => number) {
    const asked: TexelRect[][][] = []
    const read = (rects: TexelRect[][]): VolumeTexels => {
      asked.push(rects)
      return {
        width: l.tile.width,
        height: l.tile.height,
        levels: l.levels.length,
        fetch(level, col, row) {
          const ok = rects[level].some(r => col >= r.col0 && col <= r.col1 && row >= r.row0 && row <= r.row1)
          if (!ok) throw new RangeError(`texel (${level}, ${col}, ${row}) was not read`)
          return field(level, col, row)
        },
      }
    }
    return { read, asked }
  }

  /** Rays from a camera `altitude` Earth radii over a place, its centre
   *  pixel looking straight down, in MapLibre's frame. */
  function overhead(lat: number, lon: number, altitude: number): PixelRays {
    const n = latLonToDirection(lat, lon)
    const m: Vec3 = [n.x, n.y, n.z]
    const eye = toMarchFrame([m[0] * (1 + altitude), m[1] * (1 + altitude), m[2] * (1 + altitude)])
    const down = toMarchFrame([-m[0], -m[1], -m[2]])
    // Any two small vectors across the view: only the centre is read.
    return { eye, d0: down, dx: [1e-4, 0, 0], dy: [0, 1e-4, 0] }
  }

  /** `l` over a surface tile after its levels, 100 m below sea level at
   *  code 0 and 4,400 m above it at 255. */
  const withSurface = (l: VolumeLayout): VolumeLayout =>
    ({ ...l, surfaceTile: { at: { frame: 0, slot: l.levels.length }, vmin: -100, vmax: 4400 } })

  it('reads the ground under a lifted floor first, then the levels down to it', () => {
    const l = withSurface(layout())
    const ground = l.levels.length
    // Smoke at 2 km (level 6) over ground at 2,550 m (code 150).
    const field = (layer: number) => (layer === ground ? 150 : layer === 6 ? 220 : 0)
    const rays = overhead(37, -97, 0.3)
    const { read, asked } = reader(l, field)
    const pick = pickVolumeRay(rays, 0, 0, volumeOf(l), { ...DEFAULT_VOLUME_VIEW, terrainExaggeration: 5 }, read)
    expect(asked).toHaveLength(2)
    // First the ground alone, then the levels and the ground again.
    expect(asked[0].map(runs => runs.length > 0)).toEqual(l.levels.map(() => false).concat(true))
    expect(asked[1][ground].length).toBeGreaterThan(0)
    expect(asked[1].slice(0, ground).some(runs => runs.length > 0)).toBe(true)
    // All of the first read's ground is asked for again, so the atlas
    // keeps it for the next pick rather than trimming it and reading it
    // over (it is already read, so asking costs nothing).
    expect(asked[1][ground].slice(0, asked[0][ground].length)).toEqual(asked[0][ground])
    expect(pick).not.toBeNull()
    expect(pick).not.toBe('unread')
    const p = pick as Exclude<typeof pick, 'unread' | null>
    // True height above the ground, whatever the lift.
    expect(p.heightM).toBe(2000)
    expect(p.reading.value).toBeCloseTo(lumaToValue(220, SCALE), 9)
    // With no terrain drawn there is nothing to read first.
    const once = reader(l, field)
    pickVolumeRay(rays, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, once.read)
    expect(once.asked).toHaveLength(1)
    expect(once.asked[0][ground]).toEqual([])
  })

  it('says it cannot read when the ground under the ray is too much to read', () => {
    const l = withSurface(layout())
    const { read, asked } = reader(l, () => 100)
    const rays = overhead(37, -97, 0.3)
    expect(pickVolumeRay(rays, 0, 0, volumeOf(l), { ...DEFAULT_VOLUME_VIEW, terrainExaggeration: 5 }, read, 4)).toBe('unread')
    expect(asked).toHaveLength(0)
  })

  it('samples finely enough to name every level, the ground included', () => {
    // 12 km over a closest spacing of 100 m: steps of 50 m.
    expect(volumePickSteps(layout(), 64)).toBe(240)
    // Never fewer than the picture's own.
    expect(volumePickSteps(layout(), 512)).toBe(512)
    // Capped where levels a metre apart would ask for 24,000.
    expect(volumePickSteps(layout(CONUS, [0, 1, 12000]), 64)).toBe(4096)
  })

  it('counts a lifted floor in its steps, so the ground level is still named over it', () => {
    // 4,400 m of ground at 5× lifts the floor 22 km: at 1× that is 22 km
    // more ray than the 12 km column.
    expect(volumePickSteps(layout(), 64, 22_000)).toBe(680)
    const l = withSurface(layout())
    const surface = l.levels.length
    const view = { ...DEFAULT_VOLUME_VIEW, exaggeration: 1, terrainExaggeration: 5 }
    // Ground at several heights, each moving the floor against the
    // samples, which an overhead ray's fixed span does not.
    const named = [255, 240, 225, 210, 195, 180].map((code) => {
      const field = (level: number) => (level === surface ? code : level === 0 ? 200 : level === 1 ? 100 : 0)
      const pick = pickVolumeRay(overhead(37, -97, 0.3), 0, 0, volumeOf(l), view, reader(l, field).read)
      return pick && pick !== 'unread' ? pick.heightM : pick
    })
    expect(named).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('names the ground level over a column densest at the ground', () => {
    // 200 at 0 m, 100 at 100 m, clear above.
    const l = layout()
    const field = (level: number) => (level === 0 ? 200 : level === 1 ? 100 : 0)
    const rays = overhead(37, -97, 0.3)
    const { read } = reader(l, field)
    const pick = pickVolumeRay(rays, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, read)
    expect(pick).not.toBeNull()
    expect(pick).not.toBe('unread')
    const p = pick as Exclude<typeof pick, 'unread' | null>
    expect(p.heightM).toBe(0)
    expect(p.reading.value).toBeCloseTo(lumaToValue(200, SCALE), 9)
    expect(p.lat).toBeCloseTo(37, 1)
    expect(p.lon).toBeCloseTo(-97, 1)
    // At the picture's own 64 steps, the lowest sample is 94 m up and
    // nearer the 100 m level: the ground could not be named.
    const full = { ...volumeOf(l), texels: read(HEIGHTS.map(() => [{ col0: 0, row0: 0, col1: 2031, row1: 1007 }])) }
    const [ex, ey, ez] = toMarchFrame(rays.eye)
    const [dx, dy, dz] = toMarchFrame(rays.d0)
    const coarse = marchRay({ x: ex, y: ey, z: ez }, { x: dx, y: dy, z: dz }, full, { ...DEFAULT_VOLUME_VIEW, jitter: 0.5 })
    expect(coarse.pick!.heightM).toBeGreaterThan(90)
  })

  it('says only what was drawn, and only inside the frame', () => {
    const l = layout()
    const rays = overhead(37, -97, 0.3)
    // Outside the frame: never drawn, and nothing read.
    const outside = reader(l, () => 200)
    expect(pickVolumeRay(rays, 1.5, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, outside.read)).toBeNull()
    expect(pickVolumeRay(rays, 0, -1.01, volumeOf(l), DEFAULT_VOLUME_VIEW, outside.read)).toBeNull()
    expect(outside.asked).toHaveLength(0)
    // A ray that misses the box reads nothing either.
    const away = overhead(-37, 60, 0.3)
    const missed = reader(l, () => 200)
    expect(pickVolumeRay(away, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, missed.read)).toBeNull()
    expect(missed.asked).toHaveLength(0)
    // A snapshot that could not be taken, over a volume on screen, is a
    // value that could not be read, not the surface behind it.
    expect(pickVolumeRay(rays, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, () => null)).toBe('unread')
  })

  it('leaves a pixel the volume barely changes to the surface', () => {
    const l = layout()
    const rays = overhead(37, -97, 0.3)
    const view = DEFAULT_VOLUME_VIEW
    const alphaFor = (code: number) => {
      const { read } = reader(l, level => (level === 6 ? code : 0))
      const eye = toMarchFrame(rays.eye)
      const d = toMarchFrame(rays.d0)
      const full = { ...volumeOf(l), texels: read(HEIGHTS.map(() => [{ col0: 0, row0: 0, col1: 2031, row1: 1007 }])) }
      return marchRay({ x: eye[0], y: eye[1], z: eye[2] }, { x: d[0], y: d[1], z: d[2] }, full,
        { ...view, steps: volumePickSteps(l, view.steps), jitter: 0.5 }).alpha
    }
    // A code whose pixel is two to four 8-bit steps (one layer of 13 is
    // about half a step), and the first at four or more: the threshold
    // is four steps, not merely some threshold.
    let faint = -1
    let seen = -1
    for (let code = 13; code < 256; code++) {
      const a = alphaFor(code) * 255
      if (a >= 2 && a < 4 && faint < 0) faint = code
      if (a >= 4) {
        seen = code
        break
      }
    }
    expect(faint).toBeGreaterThan(0)
    expect(seen).toBeGreaterThan(faint)
    const pickAt = (code: number) =>
      pickVolumeRay(rays, 0, 0, volumeOf(l), view, reader(l, level => (level === 6 ? code : 0)).read)
    expect(pickAt(faint)).toBeNull()
    expect((pickAt(seen) as { heightM: number }).heightM).toBe(2000)
  })

  it('says it cannot read a ray whose readback would be too large, and reads nothing', () => {
    // A small box at the atlas's full raster, about 9 texels a kilometre,
    // and a ray running level through it at 11 km, corner to corner: one
    // stretch across each of the two levels either side, the whole of each.
    const box: VolumeBox = { n: 38, s: 37, w: -98, e: -96 }
    const l = layout(box)
    const lat = (37.5 * Math.PI) / 180
    const lon = (-97 * Math.PI) / 180
    const east = { x: -Math.sin(lon), y: 0, z: Math.cos(lon) }
    const north = { x: -Math.sin(lat) * Math.cos(lon), y: Math.cos(lat), z: -Math.sin(lat) * Math.sin(lon) }
    const d = { x: (north.x + east.x) / Math.SQRT2, y: (north.y + east.y) / Math.SQRT2, z: (north.z + east.z) / Math.SQRT2 }
    const p = latLonToDirection(37.5, -97)
    const r = 1 + (DEFAULT_VOLUME_VIEW.exaggeration * 11000) / 6_371_000
    const o = { x: p.x * r - d.x * 0.5, y: p.y * r - d.y * 0.5, z: p.z * r - d.z * 0.5 }
    const rays: PixelRays = { eye: toMarchFrame([o.x, o.y, o.z]), d0: toMarchFrame([d.x, d.y, d.z]), dx: [0, 0, 0], dy: [0, 0, 0] }
    const big = reader(l, () => 200)
    expect(pickVolumeRay(rays, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, big.read)).toBe('unread')
    expect(big.asked).toHaveLength(0)
  })

  it('holds the readback to the cap with its margin counted', () => {
    // Straight down: a few texels a level bare, a 33-texel square a
    // level once widened by the readback's margin.
    const l = layout()
    const rays = overhead(37, -97, 0.3)
    const [ex, ey, ez] = toMarchFrame(rays.eye)
    const [dx, dy, dz] = toMarchFrame(rays.d0)
    const opts = { ...DEFAULT_VOLUME_VIEW, steps: volumePickSteps(l, DEFAULT_VOLUME_VIEW.steps), jitter: 0.5 }
    const rects = marchFootprint({ x: ex, y: ey, z: ez }, { x: dx, y: dy, z: dz }, volumeOf(l), opts)
    const bare = footprintTexelCount(rects)
    const widened = footprintTexelCount(rects, { margin: VOLUME_READ_MARGIN, width: l.tile.width, height: l.tile.height })
    expect(widened).toBeGreaterThan(10 * bare)
    const between = Math.floor((bare + widened) / 2)
    const capped = reader(l, level => (level === 6 ? 220 : 0))
    expect(pickVolumeRay(rays, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, capped.read, between)).toBe('unread')
    expect(capped.asked).toHaveLength(0)
    const room = reader(l, level => (level === 6 ? 220 : 0))
    expect(pickVolumeRay(rays, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, room.read, widened)).not.toBe('unread')
    expect(room.asked).toHaveLength(1)
  })

  it('says heights from a standard atmosphere are approximate', () => {
    const l = layout(CONUS, HEIGHTS, 'standard-atmosphere')
    const rays = overhead(37, -97, 0.3)
    const pick = pickVolumeRay(rays, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, reader(l, level => (level === 6 ? 220 : 0)).read)
    expect((pick as { approximate: boolean }).approximate).toBe(true)
    const own = pickVolumeRay(rays, 0, 0, volumeOf(layout()), DEFAULT_VOLUME_VIEW, reader(layout(), level => (level === 6 ? 220 : 0)).read)
    expect((own as { approximate: boolean }).approximate).toBe(false)
  })

  it('carries how the gap under the lowest real level was filled, and reads a code as the 2D probe does', () => {
    const rays = overhead(37, -97, 0.3)
    const held: VolumeLayout = { ...layout(), nearSurface: 'held' }
    const top = pickVolumeRay(rays, 0, 0, volumeOf(held), DEFAULT_VOLUME_VIEW, reader(held, level => (level === 6 ? 255 : 0)).read)
    const p = top as Exclude<typeof top, 'unread' | null>
    expect(p.nearSurface).toBe('held')
    // The top code holds vmax and everything above it.
    expect(p.reading).toMatchObject({ value: 100, units: 'ug m-3', noData: false, clipped: 'atLeast' })
    expect(p.reading.quantisationStep).toBeCloseTo(100 / 255, 12)
    // A layout that does not say leaves it unsaid.
    const plain = pickVolumeRay(rays, 0, 0, volumeOf(layout()), DEFAULT_VOLUME_VIEW, reader(layout(), level => (level === 6 ? 220 : 0)).read)
    expect(plain).not.toHaveProperty('nearSurface')
  })

  describe('along a ray: the VR controller (Phase 3d)', () => {
    const field = (level: number) => (level === 6 ? 220 : 0)

    it('reads along a pixel\'s ray what the pixel reads', () => {
      const l = layout()
      const n = latLonToDirection(37, -97)
      const eye = toMarchFrame([n.x * 1.3, n.y * 1.3, n.z * 1.3])
      const rays = pixelRays(mul(perspective(0.6, 1, 1e-3, 10), lookAt(eye, [0, 0, 0], [0, 1, 0])))!
      let read = 0
      for (const [x, y] of [[0, 0], [0.4, -0.2], [-0.7, 0.55]]) {
        const want = pickVolumeRay(rays, x, y, volumeOf(l), DEFAULT_VOLUME_VIEW, reader(l, field).read)
        const d = [0, 1, 2].map(i => rays.d0[i] + x * rays.dx[i] + y * rays.dy[i]) as Vec3
        expect(pickVolumeAlong(rays.eye, d, volumeOf(l), DEFAULT_VOLUME_VIEW, reader(l, field).read)).toEqual(want)
        if (want && want !== 'unread') read++
      }
      // Not a set of misses agreeing.
      expect(read).toBeGreaterThan(1)
    })

    it("reads along a controller's ray in a headset what a camera there reads at its centre", () => {
      // The flat readout's own tests, from a ray rather than a pixel: a
      // globe placed, turned and zoomed as a session leaves it, and a
      // controller below and to the side of the eye, outside the Earth,
      // aimed at smoke 2 km up over Kansas at ×50. The globe's sphere is
      // three's: longitude 0 on +x, 90°E on −z, north +y.
      const radius = 0.5
      const controller = new THREE.Vector3(0.25, 1.05, -0.3)
      const la = (37 * Math.PI) / 180
      const lo = (-97 * Math.PI) / 180
      const kansas = new THREE.Vector3(Math.cos(la) * Math.cos(lo), Math.sin(la), -Math.cos(la) * Math.sin(lo))
      const globe = new THREE.Object3D()
      globe.position.set(0.3, 1.2, -1.4)
      // Kansas turned toward the controller, then rolled about that line
      // and tipped 0.3 rad aside, so the ray meets the smoke obliquely.
      const facing = controller.clone().sub(globe.position).normalize()
      globe.quaternion
        .setFromUnitVectors(kansas, facing)
        .premultiply(new THREE.Quaternion().setFromAxisAngle(facing, 0.7))
        .premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.3))
      globe.scale.setScalar(1.7)
      globe.updateMatrixWorld(true)
      const l = layout()
      const lift = 1 + (DEFAULT_VOLUME_VIEW.exaggeration * 2000) / 6_371_000
      const smoke = globe.localToWorld(kansas.clone().multiplyScalar(radius * lift))
      const direction = smoke.clone().sub(controller)
      const ray = globeFrameRay(globe.matrixWorld.elements, radius, [controller.x, controller.y, controller.z], [direction.x, direction.y, direction.z])
      expect(ray).not.toBeNull()
      expect(Math.hypot(...ray!.origin)).toBeGreaterThan(1.2)
      // A camera at the controller, looking along its ray.
      const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 100)
      camera.position.copy(controller)
      camera.lookAt(smoke)
      camera.updateMatrixWorld(true)
      const m = globeClipMatrix(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, globe.matrixWorld.elements, radius)
      const want = pickVolumeRay(pixelRays(m)!, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, reader(l, field).read)
      expect(want).not.toBeNull()
      expect(want).not.toBe('unread')
      expect((want as { heightM: number }).heightM).toBe(2000)
      const got = pickVolumeAlong(ray!.origin, ray!.direction, volumeOf(l), DEFAULT_VOLUME_VIEW, reader(l, field).read)
      expect(got).toEqual(want)
    })

    it('reads nothing behind where the ray starts', () => {
      const l = layout()
      const rays = overhead(37, -97, 0.3)
      // From the same point, away from the Earth.
      const up = reader(l, () => 200)
      expect(pickVolumeAlong(rays.eye, rays.d0.map(c => -c) as Vec3, volumeOf(l), DEFAULT_VOLUME_VIEW, up.read)).toBeNull()
      expect(up.asked).toHaveLength(0)
      // From below the smoke, toward the ground: the smoke at 2 km is
      // behind it.
      const n = latLonToDirection(37, -97)
      const low = 1 + (DEFAULT_VOLUME_VIEW.exaggeration * 500) / 6_371_000
      const under = reader(l, field)
      expect(pickVolumeAlong(toMarchFrame([n.x * low, n.y * low, n.z * low]), rays.d0, volumeOf(l), DEFAULT_VOLUME_VIEW, under.read)).toBeNull()
      // And from above it, the same way, reads it.
      expect((pickVolumeAlong(rays.eye, rays.d0, volumeOf(l), DEFAULT_VOLUME_VIEW, reader(l, field).read) as { heightM: number }).heightM).toBe(2000)
    })

    it('reads nothing along a ray with no direction, or not a number', () => {
      const l = layout()
      const rays = overhead(37, -97, 0.3)
      const asked = reader(l, () => 200)
      expect(pickVolumeAlong(rays.eye, [0, 0, 0], volumeOf(l), DEFAULT_VOLUME_VIEW, asked.read)).toBeNull()
      expect(pickVolumeAlong(rays.eye, [Number.NaN, 0, 1], volumeOf(l), DEFAULT_VOLUME_VIEW, asked.read)).toBeNull()
      expect(pickVolumeAlong([Infinity, 0, 0], rays.d0, volumeOf(l), DEFAULT_VOLUME_VIEW, asked.read)).toBeNull()
      expect(asked.asked).toHaveLength(0)
    })
  })

  describe("the pass's pick", () => {
    /** A pass showing a volume, set by `setVolume`, over a context whose
     *  every call does nothing, its atlas's snapshot a reader over `field`. */
    function passOver(l: VolumeLayout, field: (level: number, col: number, row: number) => number) {
      let lost = false
      const gl = new Proxy({}, {
        get: (_, k) => {
          if (k === 'isContextLost') return () => lost
          if (typeof k !== 'string') return undefined
          if (/^[A-Z0-9_]+$/.test(k)) return 0
          return k.startsWith('create') ? () => ({}) : () => null
        },
      }) as WebGL2RenderingContext
      const { read, asked } = reader(l, field)
      atlasReads.read = read as never
      atlasReads.request = null
      atlasReads.collected = 0
      atlasReads.settles = false
      atlasReads.pending = false
      // The constructor compiles the march, which needs WebGL: its own
      // fields are set as it sets them, and the rest is the class's.
      const pass = Object.create(VolumePass.prototype) as VolumePass
      Object.assign(pass, {
        gl, program: {}, vao: {}, locations: new Map(),
        atlas: null, lut: null, spec: null, lutBytes: null, levelLutValues: null,
        view: { ...DEFAULT_VOLUME_VIEW }, terrain: 0, failed: null, drawn: null,
      })
      pass.setVolume({ layout: l, scale: SCALE })
      expect(pass.failure).toBeNull()
      return { pass, asked, lose: () => { lost = true } }
    }
    /** MapLibre's matrix for a camera 0.3 radii over a place, looking at the centre of the Earth. */
    function overheadMatrix(lat: number, lon: number): Mat4 {
      const n = latLonToDirection(lat, lon)
      const eye = toMarchFrame([n.x * 1.3, n.y * 1.3, n.z * 1.3])
      return mul(perspective(0.6, 1, 1e-3, 10), lookAt(eye, [0, 0, 0], [0, 1, 0]))
    }
    const l = layout()
    const field = (level: number) => (level === 6 ? 220 : 0)
    const m = overheadMatrix(37, -97)

    it('reads the frame drawn, and nothing before one is', () => {
      const { pass, asked } = passOver(l, field)
      expect(pass.pick(0, 0)).toBeNull()
      expect(asked).toHaveLength(0)
      expect(pass.draw(m)).toBe(true)
      const want = pickVolumeRay(pixelRays(m)!, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, reader(l, field).read)
      expect(want).not.toBeNull()
      expect(pass.pick(0, 0)).toEqual(want)
    })

    it('reads nothing once a frame draws no volume', () => {
      const { pass } = passOver(l, field)
      expect(pass.draw(m)).toBe(true)
      expect(pass.pick(0, 0)).not.toBeNull()
      pass.skipFrame()
      expect(pass.pick(0, 0)).toBeNull()
      // Nor after a draw that drew nothing: a matrix with no camera.
      expect(pass.draw(m)).toBe(true)
      expect(pass.pick(0, 0)).not.toBeNull()
      const ortho = mul([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -0.2, 0, 0, 0, -1, 1], lookAt([0, 0, 3], [0, 0, 0], [0, 1, 0]))
      expect(pass.draw(ortho)).toBe(false)
      expect(pass.pick(0, 0)).toBeNull()
    })

    it("does not read a new volume by the last one's frame", () => {
      const { pass } = passOver(l, field)
      expect(pass.draw(m)).toBe(true)
      expect(pass.pick(0, 0)).not.toBeNull()
      pass.setVolume({ layout: l, scale: SCALE })
      expect(pass.failure).toBeNull()
      expect(pass.pick(0, 0)).toBeNull()
      // Until it is drawn.
      expect(pass.draw(m)).toBe(true)
      expect(pass.pick(0, 0)).not.toBeNull()
    })

    it('reads by the terrain the frame was drawn over, not one set since', () => {
      const lifted = withSurface(l)
      const ground = (layer: number) => (layer === lifted.levels.length ? 150 : field(layer))
      const { pass, asked } = passOver(lifted, ground)
      pass.setTerrainExaggeration(40)
      expect(pass.draw(m)).toBe(true)
      pass.setTerrainExaggeration(0)
      const want = pickVolumeRay(pixelRays(m)!, 0, 0, volumeOf(lifted), { ...DEFAULT_VOLUME_VIEW, terrainExaggeration: 40 }, reader(lifted, ground).read)
      expect(want).not.toBeNull()
      expect(pass.pick(0, 0)).toEqual(want)
      // Over a lifted floor the ground is read first: two reads, not one.
      expect(asked).toHaveLength(2)
      expect(asked[0].slice(0, lifted.levels.length).every(runs => runs.length === 0)).toBe(true)
    })

    it('says when terrain is drawn under a volume with no ground to lift it by', () => {
      const { pass } = passOver(l, field)
      expect(pass.floorUnlifted).toBe(false)
      pass.setTerrainExaggeration(5)
      expect(pass.floorUnlifted).toBe(true)
      pass.setVolume({ layout: withSurface(l), scale: SCALE })
      expect(pass.floorUnlifted).toBe(false)
      pass.setVolume(null)
      expect(pass.floorUnlifted).toBe(false)
      for (const bad of [-1, Number.NaN, Infinity]) expect(() => pass.setTerrainExaggeration(bad)).toThrow(RangeError)
    })

    it('reads nothing on a lost context, where nothing shows', () => {
      const { pass, asked, lose } = passOver(l, field)
      expect(pass.draw(m)).toBe(true)
      expect(pass.pick(0, 0)).not.toBeNull()
      const reads = asked.length
      lose()
      expect(pass.pick(0, 0)).toBeNull()
      expect(pass.pickAlong(pixelRays(m)!.eye, pixelRays(m)!.d0)).toBeNull()
      expect(asked).toHaveLength(reads)
    })

    it('reads along a ray by the frame drawn, as it reads a pixel', () => {
      const { pass, asked } = passOver(l, field)
      const rays = pixelRays(m)!
      expect(pass.pickAlong(rays.eye, rays.d0)).toBeNull()
      expect(asked).toHaveLength(0)
      // By the view the frame was drawn with, not one set since.
      pass.setView({ ...DEFAULT_VOLUME_VIEW, exaggeration: 50 })
      expect(pass.draw(m)).toBe(true)
      pass.setView({ ...DEFAULT_VOLUME_VIEW, exaggeration: 5 })
      const view = { ...DEFAULT_VOLUME_VIEW, exaggeration: 50, terrainExaggeration: 0 }
      const want = pickVolumeAlong(rays.eye, rays.d0, volumeOf(l), view, reader(l, field).read)
      expect(want).not.toBeNull()
      expect(pass.pickAlong(rays.eye, rays.d0)).toEqual(want)
      expect(pass.pickAlong(rays.eye, rays.d0)).toEqual(pass.pick(0, 0))
      pass.skipFrame()
      expect(pass.pickAlong(rays.eye, rays.d0)).toBeNull()
    })

    it("reads through the atlas's request, and passes on a read still on its way", () => {
      const { pass, asked } = passOver(l, field)
      expect(pass.draw(m)).toBe(true)
      const rays = pixelRays(m)!
      const requested: unknown[] = []
      atlasReads.request = ((rects: never) => {
        requested.push(rects)
        return 'pending'
      }) as never
      const answered = atlasReads.answered
      expect(pass.pick(0, 0)).toBe('pending')
      expect(pass.pickAlong(rays.eye, rays.d0)).toBe('pending')
      expect(requested).toHaveLength(2)
      // Not read some other way meanwhile, and not answered.
      expect(asked).toHaveLength(0)
      expect(atlasReads.answered).toBe(answered)
      // Once landed, the same ask reads, and the atlas hears it was
      // answered, which ends its run of reads landed on a timestep gone.
      atlasReads.request = null
      expect(pass.pick(0, 0)).toEqual(pickVolumeRay(rays, 0, 0, volumeOf(l), DEFAULT_VOLUME_VIEW, reader(l, field).read))
      expect(atlasReads.answered).toBe(answered + 1)
      // A pick with no frame drawn asks the atlas nothing, and says
      // nothing to it either.
      pass.skipFrame()
      expect(pass.pick(0, 0)).toBeNull()
      expect(atlasReads.answered).toBe(answered + 1)
    })

    it('stops at the ground while its read is on its way, over a lifted floor', () => {
      const lifted = withSurface(l)
      const ground = (layer: number) => (layer === lifted.levels.length ? 150 : field(layer))
      const { pass } = passOver(lifted, ground)
      pass.setTerrainExaggeration(40)
      expect(pass.draw(m)).toBe(true)
      let asks = 0
      atlasReads.request = (() => {
        asks++
        return 'pending'
      }) as never
      expect(pass.pick(0, 0)).toBe('pending')
      // The levels wait on where the ray meets the ground.
      expect(asks).toBe(1)
    })

    it("lands the atlas's reads, and says when any are on their way", () => {
      const { pass, lose } = passOver(l, field)
      expect(pass.readsPending).toBe(false)
      atlasReads.pending = true
      expect(pass.readsPending).toBe(true)
      expect(pass.collectReads()).toBe(false)
      atlasReads.settles = true
      expect(pass.collectReads()).toBe(true)
      expect(atlasReads.collected).toBe(2)
      // On a lost context the atlas still hears it, to let go of reads
      // the context took with it (its own tests hold that it does).
      lose()
      atlasReads.settles = false
      expect(pass.collectReads()).toBe(false)
      expect(atlasReads.collected).toBe(3)
    })
  })
})

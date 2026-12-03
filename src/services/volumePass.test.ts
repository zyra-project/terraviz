// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the volume pass's pure half: the rays it reads off
 * MapLibre's matrix and the swap into the march's frame. The draw itself
 * needs WebGL; the march it runs is held to its mirror by
 * `scripts/volume-parity`.
 */
import { describe, expect, it } from 'vitest'
import { latLonToDirection } from '../output/equirectRtt'
import { DEFAULT_VOLUME_VIEW, invert4, pixelRays, toMarchFrame, volumeViewProblem, type Vec3 } from './volumePass'
import { VOLUME_MAX_STEPS } from './volumeRaymarch'

type Mat4 = number[]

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

describe('volumeViewProblem', () => {
  it('takes the default view', () => {
    expect(volumeViewProblem(DEFAULT_VOLUME_VIEW)).toBeNull()
    expect(Object.isFrozen(DEFAULT_VOLUME_VIEW)).toBe(true)
  })

  it.each([
    ['no exaggeration', { exaggeration: 0 }],
    ['a NaN exaggeration', { exaggeration: Number.NaN }],
    ['a negative density', { densityPerKm: -0.1 }],
    ['an infinite density', { densityPerKm: Number.POSITIVE_INFINITY }],
    ['no steps', { steps: 0 }],
    ['fractional steps', { steps: 1.5 }],
    ['more steps than the loop allows', { steps: VOLUME_MAX_STEPS + 1 }],
    ['voxels that are not a boolean', { voxels: 1 as unknown as boolean }],
  ])('refuses %s', (_, change) => {
    expect(volumeViewProblem({ ...DEFAULT_VOLUME_VIEW, ...change })).not.toBeNull()
  })

  it("takes clear air and the loop's limit", () => {
    expect(volumeViewProblem({ ...DEFAULT_VOLUME_VIEW, densityPerKm: 0, steps: VOLUME_MAX_STEPS })).toBeNull()
  })
})

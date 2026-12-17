// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The VR volume's geometry: the march's texture for a frame's eyes, and
 * the matrix that hands `VolumePass` an eye in MapLibre's globe frame.
 * The pass itself is tested in `volumePass.test.ts`; what is new here is
 * that a point of the VR globe's texture and the same latitude and
 * longitude in the march land on the same pixel.
 */

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { globeClipMatrix, globeFrameRay, marchImageLayout, multiply4, readableGlobeRay, shellScreenBounds } from './vrVolume'
import { pixelRays } from './volumePass'

const RADIUS = 0.5

/** A latitude and longitude, degrees, on MapLibre's unit globe: lon 0
 *  on +z, 90°E on +x, north on +y. */
function mapLibrePoint(lat: number, lon: number): [number, number, number] {
  const la = (lat * Math.PI) / 180
  const lo = (lon * Math.PI) / 180
  return [Math.cos(la) * Math.sin(lo), Math.sin(la), Math.cos(la) * Math.cos(lo)]
}

function apply(m: ArrayLike<number>, v: readonly number[]): number[] {
  return [0, 1, 2, 3].map(r => m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r] * v[3])
}

/** A globe somewhere off-axis, turned and scaled, as a session leaves
 *  one after placement, a drag and a zoom. */
function placedGlobe(): THREE.Object3D {
  const globe = new THREE.Object3D()
  globe.position.set(0.3, 1.2, -1.4)
  globe.quaternion.setFromEuler(new THREE.Euler(0.4, -1.1, 0.25))
  globe.scale.setScalar(1.7)
  globe.updateMatrixWorld(true)
  return globe
}

/** A headset-like eye: off-centre frustum, looking roughly at the globe. */
function eye(): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera()
  camera.position.set(0.03, 1.6, 0.1)
  camera.lookAt(0.3, 1.2, -1.4)
  camera.updateMatrixWorld(true)
  camera.projectionMatrix.makePerspective(-0.05, 0.035, 0.045, -0.04, 0.05, 100)
  return camera
}

describe('marchImageLayout', () => {
  it('puts each eye side by side at half its viewport', () => {
    const layout = marchImageLayout([
      { x: 0, y: 0, width: 1680, height: 1760 },
      { x: 1680, y: 0, width: 1680, height: 1760 },
    ])
    expect(layout).toEqual({
      width: 1680,
      height: 880,
      rects: [
        { x: 0, y: 0, width: 840, height: 880 },
        { x: 840, y: 0, width: 840, height: 880 },
      ],
    })
  })

  it('rounds up, so no eye loses its last row or column', () => {
    const layout = marchImageLayout([{ x: 0, y: 0, width: 101, height: 3 }], 0.5)
    expect(layout.rects[0]).toEqual({ x: 0, y: 0, width: 51, height: 2 })
    expect(marchImageLayout([{ x: 0, y: 0, width: 1, height: 1 }], 0.1).rects[0]).toEqual({ x: 0, y: 0, width: 1, height: 1 })
  })

  it('is empty before the session reports a viewport', () => {
    expect(marchImageLayout([])).toEqual({ width: 0, height: 0, rects: [] })
    expect(marchImageLayout([
      { x: 0, y: 0, width: 1680, height: 1760 },
      { x: 0, y: 0, width: 0, height: 0 },
    ])).toEqual({ width: 0, height: 0, rects: [] })
  })
})

describe('multiply4', () => {
  it('agrees with three.js', () => {
    const a = new THREE.Matrix4().compose(new THREE.Vector3(1, -2, 3), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, 0.2, -0.7)), new THREE.Vector3(2, 2, 2))
    const b = new THREE.Matrix4().makePerspective(-0.1, 0.12, 0.08, -0.09, 0.05, 50)
    const want = new THREE.Matrix4().multiplyMatrices(a, b).elements
    const got = multiply4(a.elements, b.elements)
    for (let i = 0; i < 16; i++) expect(got[i]).toBeCloseTo(want[i], 9)
  })
})

describe('globeClipMatrix', () => {
  it("puts each vertex of the VR globe's sphere where the march puts its latitude and longitude", () => {
    // The VR globe is a SphereGeometry wrapping an equirectangular
    // texture: u = 0 at 180°W, v = 1 at the north pole.
    const globe = placedGlobe()
    const camera = eye()
    const matrix = globeClipMatrix(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, globe.matrixWorld.elements, RADIUS)
    const threeClip = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(globe.matrixWorld)
    const sphere = new THREE.SphereGeometry(RADIUS, 24, 12)
    const position = sphere.getAttribute('position')
    const uv = sphere.getAttribute('uv')
    let checked = 0
    for (let i = 0; i < position.count; i++) {
      const lat = uv.getY(i) * 180 - 90
      // The poles' longitude is undefined; their position is not.
      const lon = uv.getX(i) * 360 - 180
      const want = apply(threeClip.elements, [position.getX(i), position.getY(i), position.getZ(i), 1])
      const got = apply(matrix, [...mapLibrePoint(lat, lon), 1])
      // To float precision: the sphere's vertices and three's matrices
      // are 32-bit.
      for (let k = 0; k < 4; k++) expect(got[k]).toBeCloseTo(want[k], 6)
      checked++
    }
    expect(checked).toBe(25 * 13)
  })

  it('gives the march the eye where the globe sees it', () => {
    const globe = placedGlobe()
    const camera = eye()
    const rays = pixelRays(globeClipMatrix(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, globe.matrixWorld.elements, RADIUS))
    expect(rays).not.toBeNull()
    // The camera in the globe's own frame, then in MapLibre's: x = −z,
    // y = y, z = x, over the radius.
    const local = globe.worldToLocal(camera.position.clone()).divideScalar(RADIUS)
    const want = [-local.z, local.y, local.x]
    for (let k = 0; k < 3; k++) expect(rays!.eye[k]).toBeCloseTo(want[k], 9)
  })

  it('sends the pixel a point projects to along a ray through that point', () => {
    const globe = placedGlobe()
    const camera = eye()
    const matrix = globeClipMatrix(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, globe.matrixWorld.elements, RADIUS)
    const rays = pixelRays(matrix)!
    // Smoke 12 km up over 38°N 105°W, at the flat globe's ×50.
    const lift = 1 + (12 * 50) / 6371
    const p = mapLibrePoint(38, -105).map(c => c * lift)
    const clip = apply(matrix, [...p, 1])
    const x = clip[0] / clip[3]
    const y = clip[1] / clip[3]
    const d = [0, 1, 2].map(k => rays.d0[k] + x * rays.dx[k] + y * rays.dy[k])
    const to = [0, 1, 2].map(k => p[k] - rays.eye[k])
    const cross = [
      d[1] * to[2] - d[2] * to[1],
      d[2] * to[0] - d[0] * to[2],
      d[0] * to[1] - d[1] * to[0],
    ]
    expect(Math.hypot(...cross) / (Math.hypot(...d) * Math.hypot(...to))).toBeLessThan(1e-9)
    // And forward along it, not behind the eye.
    expect(d[0] * to[0] + d[1] * to[1] + d[2] * to[2]).toBeGreaterThan(0)
  })
})

describe('globeFrameRay', () => {
  it("takes a ray in the scene to the globe's frame, where the march drew it", () => {
    const globe = placedGlobe()
    const camera = eye()
    const rays = pixelRays(globeClipMatrix(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, globe.matrixWorld.elements, RADIUS))!
    // From the eye toward smoke 12 km up over 38°N 105°W at ×50, in the
    // scene: the sphere's point, which puts longitude 0 on +x and 90°E
    // on −z, out to the smoke and through the globe's world matrix.
    const lift = 1 + (12 * 50) / 6371
    const la = (38 * Math.PI) / 180
    const lo = (-105 * Math.PI) / 180
    const smoke = globe.localToWorld(new THREE.Vector3(Math.cos(la) * Math.cos(lo), Math.sin(la), -Math.cos(la) * Math.sin(lo)).multiplyScalar(RADIUS * lift))
    const d = smoke.clone().sub(camera.position)
    const ray = globeFrameRay(globe.matrixWorld.elements, RADIUS, [camera.position.x, camera.position.y, camera.position.z], [d.x, d.y, d.z])
    expect(ray).not.toBeNull()
    // It starts where the march puts the eye...
    for (let k = 0; k < 3; k++) expect(ray!.origin[k]).toBeCloseTo(rays.eye[k], 9)
    // ...and runs through the same latitude and longitude at that height.
    const p = mapLibrePoint(38, -105).map(c => c * lift)
    const to = [0, 1, 2].map(k => p[k] - ray!.origin[k])
    const dir = ray!.direction
    const cross = [
      dir[1] * to[2] - dir[2] * to[1],
      dir[2] * to[0] - dir[0] * to[2],
      dir[0] * to[1] - dir[1] * to[0],
    ]
    expect(Math.hypot(...cross) / (Math.hypot(...dir) * Math.hypot(...to))).toBeLessThan(1e-6)
    expect(dir[0] * to[0] + dir[1] * to[1] + dir[2] * to[2]).toBeGreaterThan(0)
  })

  it('has no ray for a globe scaled to nothing', () => {
    const globe = placedGlobe()
    globe.scale.setScalar(0)
    globe.updateMatrixWorld(true)
    expect(globeFrameRay(globe.matrixWorld.elements, RADIUS, [0, 1.6, 0], [0, 0, -1])).toBeNull()
  })
})

describe('readableGlobeRay', () => {
  it('reads from outside the Earth, the shell included, and not from inside it', () => {
    const globe = placedGlobe()
    const world = globe.matrixWorld.elements
    const centre = globe.position
    // The globe's sphere is 0.85 m across the scene at 1.7×.
    const r = RADIUS * 1.7
    const from = (k: number): [number, number, number] => [centre.x, centre.y, centre.z + k * r]
    const toCentre: [number, number, number] = [0, 0, -1]
    // In front of the globe, and in the smoke just over its surface.
    expect(readableGlobeRay(world, RADIUS, from(1.5), toCentre)).toEqual(globeFrameRay(world, RADIUS, from(1.5), toCentre))
    expect(readableGlobeRay(world, RADIUS, from(1.01), toCentre)).not.toBeNull()
    // A controller reached into the planet: refused aimed in, toward the
    // far side, and aimed back out through the near side alike.
    expect(readableGlobeRay(world, RADIUS, from(0.74), toCentre)).toBeNull()
    expect(readableGlobeRay(world, RADIUS, from(0.74), [0, 0, 1])).toBeNull()
    // And a globe scaled to nothing, as `globeFrameRay`.
    globe.scale.setScalar(0)
    globe.updateMatrixWorld(true)
    expect(readableGlobeRay(globe.matrixWorld.elements, RADIUS, from(1.5), toCentre)).toBeNull()
  })
})

describe('shellScreenBounds', () => {
  const camera = eye()
  const projection = camera.projectionMatrix.elements

  /** Points over a sphere, as a fibonacci lattice. */
  function surface(centre: readonly [number, number, number], radius: number, n = 400): THREE.Vector3[] {
    const out: THREE.Vector3[] = []
    for (let i = 0; i < n; i++) {
      const y = 1 - (2 * (i + 0.5)) / n
      const r = Math.sqrt(1 - y * y)
      const a = i * Math.PI * (3 - Math.sqrt(5))
      out.push(new THREE.Vector3(centre[0] + radius * r * Math.cos(a), centre[1] + radius * y, centre[2] + radius * r * Math.sin(a)))
    }
    return out
  }

  it('holds every point of a sphere in front of the eye that lands on screen', () => {
    const cases: Array<[[number, number, number], number]> = [
      [[0, 0, -2], 0.5],
      [[0.6, -0.3, -1.5], 0.3],
      [[-0.2, 0.4, -0.5], 0.1],
    ]
    for (const [centre, radius] of cases) {
      const [x0, y0, x1, y1] = shellScreenBounds(projection, centre, radius)
      expect(x0).toBeLessThan(x1)
      expect(y0).toBeLessThan(y1)
      for (const p of surface(centre, radius)) {
        const ndc = p.clone().applyMatrix4(camera.projectionMatrix)
        if (Math.abs(ndc.x) > 1 || Math.abs(ndc.y) > 1) continue
        expect(ndc.x).toBeGreaterThanOrEqual(x0)
        expect(ndc.x).toBeLessThanOrEqual(x1)
        expect(ndc.y).toBeGreaterThanOrEqual(y0)
        expect(ndc.y).toBeLessThanOrEqual(y1)
      }
    }
  })

  it('is smaller than the screen for a small, distant shell', () => {
    const [x0, y0, x1, y1] = shellScreenBounds(projection, [0, 0, -3], 0.2)
    expect((x1 - x0) * (y1 - y0)).toBeLessThan(0.2 * 4)
  })

  it('is the whole screen when the eye is in or behind the shell', () => {
    expect(shellScreenBounds(projection, [0, 0, -0.1], 0.5)).toEqual([-1, -1, 1, 1])
    expect(shellScreenBounds(projection, [0, 0, 1], 0.5)).toEqual([-1, -1, 1, 1])
  })

  it('is empty for a shell off to one side', () => {
    const [x0, , x1] = shellScreenBounds(projection, [20, 0, -2], 0.5)
    expect(x0).toBeGreaterThanOrEqual(x1)
  })
})

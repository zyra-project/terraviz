// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  arcOffset,
  createGlobeRecede,
  FRAME_HALF_ANGLE_DEG,
  flyToStep,
  flyToVia,
  framingScale,
  framingScaleFrom,
  gazeOnGlobe,
  globePoint,
  MIN_NEAR_DISTANCE_M,
  northUpOrientation,
  recedeDistance,
  regionView,
} from './vrGlobeView'

const R = 0.5
const MAX = 20
/** The HRRR smoke test box: CONUS. */
const CONUS = { n: 53, s: 21, w: -134, e: -60 }

/** The globe and a head as the default VR scene stands them. */
function standing(): { globe: THREE.Mesh; head: THREE.Vector3 } {
  const globe = new THREE.Mesh()
  globe.position.set(0, 1.3, -1.5)
  return { globe, head: new THREE.Vector3(0, 1.65, 0) }
}

/** The distance from `head` to the nearest point of `globe`. */
function nearest(globe: THREE.Object3D, head: THREE.Vector3): number {
  return head.distanceTo(globe.position) - R * globe.scale.x
}

/** The angle at the eye between the line to the globe's centre and the
 *  globe's point at `lat`, `lon` once turned by its quaternion, degrees. */
function seenAngle(globe: THREE.Object3D, head: THREE.Vector3, lat: number, lon: number): number {
  const p = globePoint(THREE, lat, lon).applyQuaternion(globe.quaternion).multiplyScalar(R * globe.scale.x).add(globe.position)
  const toPoint = p.sub(head).normalize()
  const toCentre = globe.position.clone().sub(head).normalize()
  return (Math.acos(Math.min(1, toPoint.dot(toCentre))) * 180) / Math.PI
}

/** As `seenAngle`, for the point `top` times the globe's radius out
 *  over `lat`, `lon`: the top of a volume's smoke. */
function seenTopAngle(globe: THREE.Object3D, head: THREE.Vector3, lat: number, lon: number, top: number): number {
  const p = globePoint(THREE, lat, lon).applyQuaternion(globe.quaternion).multiplyScalar(top * R * globe.scale.x).add(globe.position)
  const toPoint = p.sub(head).normalize()
  const toCentre = globe.position.clone().sub(head).normalize()
  return (Math.acos(Math.min(1, toPoint.dot(toCentre))) * 180) / Math.PI
}

describe('recedeDistance', () => {
  it('is nothing up to 1× and the radius grown past it', () => {
    expect(recedeDistance(0.3, R)).toBe(0)
    expect(recedeDistance(1, R)).toBe(0)
    expect(recedeDistance(2, R)).toBeCloseTo(0.5)
    expect(recedeDistance(20, R)).toBeCloseTo(9.5)
  })
})

describe('createGlobeRecede', () => {
  it('zooms about the centre up to 1×, as before', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    for (const s of [0.3, 0.7, 1]) {
      globe.scale.setScalar(s)
      recede.apply(globe, head)
      expect(globe.position.toArray()).toEqual([0, 1.3, -1.5])
    }
  })

  it('keeps the nearest point where it was at 1× as the globe grows', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    const atOne = nearest(globe, head)
    for (const s of [1.5, 2.5, 10, 20]) {
      globe.scale.setScalar(s)
      recede.apply(globe, head)
      expect(nearest(globe, head)).toBeCloseTo(atOne, 9)
    }
    // A 10 m planet, about a metre away rather than round the head.
    expect(globe.scale.x * R).toBe(10)
    expect(atOne).toBeCloseTo(Math.hypot(0.35, 1.5) - R, 9)
  })

  it('holds its line while larger than 1×, however the head moves', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    globe.scale.setScalar(5)
    recede.apply(globe, head)
    const before = globe.position.clone()
    recede.apply(globe, new THREE.Vector3(1, 1.2, 0.5))
    expect(globe.position.distanceTo(before)).toBe(0)
  })

  it('follows the head again only at 1× or below, where it moves nothing', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    const moved = new THREE.Vector3(1.5, 1.3, -1.5)
    recede.apply(globe, moved)
    // The axis turned to the new head, and the globe has not moved.
    expect(recede.axis.x).toBeCloseTo(-1)
    expect(globe.position.toArray()).toEqual([0, 1.3, -1.5])
    globe.scale.setScalar(3)
    recede.apply(globe, moved)
    expect(globe.position.x).toBeCloseTo(-1)
    expect(nearest(globe, moved)).toBeCloseTo(1.5 - R, 9)
  })

  it('keeps its last line for a head at the centre', () => {
    const { globe } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, globe.position.clone())
    expect(recede.axis.toArray()).toEqual([0, 0, -1])
  })

  it('stands the globe from a moved home', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.home.set(0.4, 0.8, -1)
    recede.apply(globe, head)
    expect(globe.position.toArray()).toEqual([0.4, 0.8, -1])
  })

  it('turns its line to a new head at once when aimed, whatever the scale', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    globe.scale.setScalar(5)
    recede.apply(globe, head)
    // A placement moves the home to the viewer's side; the held line
    // would now run past them, so the placement re-aims it.
    const moved = new THREE.Vector3(1.5, 1.3, -1.5)
    recede.aim(moved)
    recede.apply(globe, moved)
    expect(recede.axis.x).toBeCloseTo(-1)
    expect(nearest(globe, moved)).toBeCloseTo(1.5 - R, 9)
    // A head at the home keeps the last line.
    recede.aim(recede.home.clone())
    expect(recede.axis.x).toBeCloseTo(-1)
  })

  it('says where the centre will stand at a scale', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    const at = recede.centreAt(4, new THREE.Vector3())
    globe.scale.setScalar(4)
    recede.apply(globe, head)
    expect(at.distanceTo(globe.position)).toBeCloseTo(0, 12)
  })
})

describe('arcOffset', () => {
  /** The scene's first neighbour: 1.2 m along world x at 1×. */
  const SLOT = { x: 1.2, y: 0, z: 0 }
  const yawAxis = (deg: number) => new THREE.Vector3(Math.sin(deg * Math.PI / 180), -0.2, -Math.cos(deg * Math.PI / 180)).normalize()

  it('is the offset scaled at 1× and below, whatever the axis', () => {
    for (const deg of [0, 60, 90, 180, 250]) {
      for (const s of [0.3, 0.7, 1]) {
        const out = arcOffset(SLOT, s, yawAxis(deg), new THREE.Vector3())
        expect(out.x).toBeCloseTo(1.2 * s, 12)
        expect(out.z).toBeCloseTo(0, 12)
      }
    }
  })

  it('changes nothing for a viewer facing world −z, as the scene stands', () => {
    const out = arcOffset(SLOT, 20, new THREE.Vector3(0, -0.23, -0.97), new THREE.Vector3())
    expect(out.x).toBeCloseTo(24, 9)
    expect(out.z).toBeCloseTo(0, 9)
  })

  it('lies across the axis from 2×, so a neighbour never swings toward the viewer', () => {
    for (const deg of [30, 60, 90, 135, 180, 225, 300]) {
      const axis = yawAxis(deg)
      for (const s of [2, 5, 20]) {
        const out = arcOffset(SLOT, s, axis, new THREE.Vector3())
        expect(out.dot(axis)).toBeCloseTo(0, 9)
        expect(out.length()).toBeCloseTo(1.2 * s, 9)
      }
    }
  })

  it('keeps its side: a viewer gone round behind the globe keeps the neighbour on world +x', () => {
    const out = arcOffset(SLOT, 10, new THREE.Vector3(0, 0, 1), new THREE.Vector3())
    expect(out.x).toBeCloseTo(12, 9)
  })

  it('never brings neighbours closer than their size allows', () => {
    // Two neighbours along one arc, at every scale and facing.
    const next = { x: 2.4, y: 0, z: 0 }
    for (let deg = 0; deg < 360; deg += 15) {
      const axis = yawAxis(deg)
      for (const s of [1, 1.1, 1.4, 2, 3, 5.5, 12, 20]) {
        const a = arcOffset(SLOT, s, axis, new THREE.Vector3())
        const b = arcOffset(next, s, axis, new THREE.Vector3())
        // From the primary and from each other: centres 1.2 m apart at 1×.
        expect(a.length()).toBeCloseTo(1.2 * s, 9)
        expect(a.distanceTo(b)).toBeCloseTo(1.2 * s, 9)
      }
    }
  })

  it('turns nothing for an axis straight down', () => {
    const out = arcOffset(SLOT, 5, new THREE.Vector3(0, -1, 0), new THREE.Vector3())
    expect(out.x).toBeCloseTo(6, 12)
    expect(out.z).toBeCloseTo(0, 12)
  })
})

describe('regionView', () => {
  it('turns to the middle of the box and reaches its farthest corner', () => {
    const v = regionView(CONUS)!
    expect(v.lat).toBe(37)
    expect(v.lon).toBe(-97)
    // The southern corners are the farther: about 35.8°.
    expect((v.halfArc * 180) / Math.PI).toBeCloseTo(35.8, 1)
  })

  it('finds the middle of a box across the antimeridian', () => {
    const v = regionView({ n: 10, s: -10, w: 170, e: -170 })!
    expect(v.lon).toBe(180)
    const w = regionView({ n: 10, s: -10, w: 160, e: -170 })!
    expect(w.lon).toBeCloseTo(175)
    const e = regionView({ n: 10, s: -10, w: 170, e: -160 })!
    expect(e.lon).toBeCloseTo(-175)
    expect(e.halfArc).toBeCloseTo(w.halfArc, 12)
  })

  it('brings a middle written past ±180° into (−180, 180]', () => {
    expect(regionView({ n: 10, s: -10, w: -190, e: -170 })!.lon).toBe(180)
    expect(regionView({ n: 10, s: -10, w: -200, e: -180 })!.lon).toBeCloseTo(170)
    expect(regionView({ n: 10, s: -10, w: 190, e: 210 })!.lon).toBeCloseTo(-160)
  })

  it('does not turn to a box a hemisphere wide or tall, or to no box', () => {
    expect(regionView({ n: 90, s: -90, w: -180, e: 180 })).toBeNull()
    expect(regionView({ n: 50, s: 10, w: -100, e: 80 })).toBeNull()
    expect(regionView({ n: 60, s: -30, w: 0, e: 40 })).toBeNull()
    expect(regionView({ n: 10, s: 10, w: 0, e: 40 })).toBeNull()
    expect(regionView({ n: 10, s: 0, w: 180, e: -180 })).toBeNull()
  })
})

describe('framingScale', () => {
  const D = Math.hypot(0.35, 1.5) - R

  it('frames CONUS at about the old 2.5× limit', () => {
    expect(framingScale(regionView(CONUS)!.halfArc, D, R, MAX)).toBeCloseTo(2.5, 1)
  })

  it('reaches the 20× limit by a box about a state across', () => {
    const colorado = regionView({ n: 41, s: 37, w: -109, e: -102 })!
    expect(framingScale(colorado.halfArc, D, R, MAX)).toBe(MAX)
    const wider = regionView({ n: 45, s: 33, w: -115, e: -96 })!
    expect(framingScale(wider.halfArc, D, R, MAX)).toBeGreaterThan(5)
    expect(framingScale(wider.halfArc, D, R, MAX)).toBeLessThan(MAX)
  })

  it('frames a region larger than the globe shows by its limb', () => {
    // At 30° the limb fills the view on a globe as large as the distance.
    for (const deg of [80, 130]) {
      expect(framingScale((deg * Math.PI) / 180, D, R, MAX)).toBeCloseTo(D / R, 2)
    }
  })

  it('stays at 1× where the limb already fills the view', () => {
    expect(framingScale((80 * Math.PI) / 180, 0.4, R, MAX)).toBe(1)
  })

  it('frames from a short step back for a head at or in the globe', () => {
    const a = regionView(CONUS)!.halfArc
    expect(framingScale(a, -0.3, R, MAX)).toBe(framingScale(a, 0.25, R, MAX))
  })

  it('puts the farthest corner at the half-angle on a globe that grows away', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    const v = regionView({ n: 45, s: 33, w: -115, e: -96 })!
    const scale = framingScale(v.halfArc, nearest(globe, head), R, MAX)
    globe.scale.setScalar(scale)
    recede.apply(globe, head)
    const toward = head.clone().sub(globe.position).normalize()
    northUpOrientation(THREE, v.lat, v.lon, toward, globe.quaternion)
    // The middle faces the head, and the farthest corner sits at 30°.
    expect(seenAngle(globe, head, v.lat, v.lon)).toBeCloseTo(0, 4)
    const corners = [[45, -115], [45, -96], [33, -115], [33, -96]] as const
    const widest = Math.max(...corners.map(([lat, lon]) => seenAngle(globe, head, lat, lon)))
    expect(widest).toBeCloseTo(FRAME_HALF_ANGLE_DEG, 4)
  })

  it('frames the top of the smoke, which a tall volume brings nearer', () => {
    const conus = regionView(CONUS)!.halfArc
    const colorado = regionView({ n: 41, s: 37, w: -109, e: -102 })!.halfArc
    // The fixture's smoke: its 12 km top at the default 50× heights,
    // about 0.094 radii up.
    expect(framingScale(conus, D, R, MAX, 1.094)).toBeCloseTo(2.09, 2)
    expect(framingScale(colorado, D, R, MAX, 1.094)).toBeCloseTo(10.17, 1)
    // Shorter smoke frames nearer; 1 frames the ground.
    expect(framingScale(conus, D, R, MAX, 1)).toBe(framingScale(conus, D, R, MAX))
    expect(framingScale(conus, D, R, MAX, 0.5)).toBe(framingScale(conus, D, R, MAX))
  })

  it("puts the smoke's top over the farthest corner at the half-angle", () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    const top = 1.094
    const v = regionView({ n: 41, s: 37, w: -109, e: -102 })!
    globe.scale.setScalar(framingScale(v.halfArc, nearest(globe, head), R, MAX, top))
    recede.apply(globe, head)
    const toward = head.clone().sub(globe.position).normalize()
    northUpOrientation(THREE, v.lat, v.lon, toward, globe.quaternion)
    const corners = [[41, -109], [41, -102], [37, -109], [37, -102]] as const
    const widest = Math.max(...corners.map(([lat, lon]) => seenTopAngle(globe, head, lat, lon, top)))
    expect(widest).toBeCloseTo(FRAME_HALF_ANGLE_DEG, 4)
  })

  it('keeps the smoke a step from the eye for a tall volume on a small region', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    const top = 1.2
    const tiny = regionView({ n: 40.5, s: 39.5, w: -105.5, e: -104.5 })!
    const scale = framingScale(tiny.halfArc, nearest(globe, head), R, MAX, top)
    expect(scale).toBeLessThan(MAX)
    globe.scale.setScalar(scale)
    recede.apply(globe, head)
    // The top of the smoke over the near point.
    const smoke = head.distanceTo(globe.position) - top * R * globe.scale.x
    expect(smoke).toBeCloseTo(MIN_NEAR_DISTANCE_M, 9)
  })

  it('frames from the line as it stands for a viewer on it', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    const D = nearest(globe, head)
    for (const [halfArc, top] of [[regionView(CONUS)!.halfArc, 1], [regionView(CONUS)!.halfArc, 1.094], [0.05, 1.2], [1.4, 1]] as const) {
      expect(framingScaleFrom(THREE, halfArc, head, recede, R, MAX, top)).toBeCloseTo(framingScale(halfArc, D, R, MAX, top), 6)
    }
  })

  it('keeps the smoke off the eye of a viewer who stepped aside past 1×', () => {
    // The line held at 3×, the viewer then a metre and a half aside:
    // their distance to the home overstates how far the grown globe's
    // near point will be.
    const globe = new THREE.Mesh()
    globe.position.set(0, 1.65, -1.5)
    const head = new THREE.Vector3(0, 1.65, 0)
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    globe.scale.setScalar(3)
    recede.apply(globe, head)
    const aside = new THREE.Vector3(1.5, 1.65, 0)
    const top = 1.2
    const tiny = regionView({ n: 40.5, s: 39.5, w: -105.5, e: -104.5 })!.halfArc
    const smokeFrom = (scale: number) => aside.distanceTo(recede.centreAt(scale, new THREE.Vector3())) - top * R * scale
    // Framed from the distance to the home, the smoke reaches the eye.
    const naive = framingScale(tiny, aside.distanceTo(recede.home) - R, R, MAX, top)
    expect(smokeFrom(naive)).toBeLessThan(0)
    const scale = framingScaleFrom(THREE, tiny, aside, recede, R, MAX, top)
    expect(scale).toBeGreaterThan(1)
    expect(smokeFrom(scale)).toBeCloseTo(MIN_NEAR_DISTANCE_M, 6)
  })

  it('puts the limb at the half-angle for a region past it', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    globe.scale.setScalar(framingScale((80 * Math.PI) / 180, nearest(globe, head), R, MAX))
    recede.apply(globe, head)
    const limb = (Math.asin((R * globe.scale.x) / head.distanceTo(globe.position)) * 180) / Math.PI
    expect(limb).toBeCloseTo(FRAME_HALF_ANGLE_DEG, 6)
  })
})

describe('northUpOrientation', () => {
  const up = new THREE.Vector3(0, 1, 0)

  it('turns the point to face along the direction', () => {
    const toward = new THREE.Vector3(0.3, 0.2, 1).normalize()
    for (const [lat, lon] of [[37, -97], [-60, 140], [0, 0], [80, 10], [-10, 180]] as const) {
      const q = northUpOrientation(THREE, lat, lon, toward, new THREE.Quaternion())
      const p = globePoint(THREE, lat, lon).applyQuaternion(q)
      expect(p.distanceTo(toward)).toBeCloseTo(0, 9)
    }
  })

  it('keeps north up the view wherever the point was', () => {
    const toward = new THREE.Vector3(0, 0.23, 0.97).normalize()
    // The upright direction across the view at the point.
    const viewUp = up.clone().addScaledVector(toward, -toward.y).normalize()
    for (const [lat, lon] of [[37, -97], [37, 90], [-45, 0], [10, 179]] as const) {
      const q = northUpOrientation(THREE, lat, lon, toward, new THREE.Quaternion())
      // A step north of the point lands up the view, not to either side.
      const p = globePoint(THREE, lat, lon).applyQuaternion(q)
      const step = globePoint(THREE, lat + 1, lon).applyQuaternion(q).sub(p).normalize()
      expect(step.dot(viewUp)).toBeCloseTo(1, 4)
      // The north pole leans toward world up, never under the globe.
      expect(new THREE.Vector3(0, 1, 0).applyQuaternion(q).y).toBeGreaterThan(0)
    }
  })

  it('needs no turn for the point that already faces the viewer', () => {
    // 90°W faces +z at rest, north up.
    const q = northUpOrientation(THREE, 0, -90, new THREE.Vector3(0, 0, 1), new THREE.Quaternion())
    expect(Math.abs(q.w)).toBeCloseTo(1, 9)
  })

  it('falls back to the shortest turn when the viewer is straight above', () => {
    const toward = new THREE.Vector3(0, 1, 0)
    const q = northUpOrientation(THREE, 20, 30, toward, new THREE.Quaternion())
    expect(globePoint(THREE, 20, 30).applyQuaternion(q).distanceTo(toward)).toBeCloseTo(0, 9)
  })

  it("takes north up the view's own up when the viewer stands over the globe", () => {
    // An AR globe on the floor, the viewer over it looking down, the
    // view's up pointing away from them across the floor.
    const viewUp = new THREE.Vector3(0, 0, -1)
    for (const fromVertical of [0, 5, 14]) {
      const a = (fromVertical * Math.PI) / 180
      const toward = new THREE.Vector3(0, Math.cos(a), Math.sin(a))
      const q = northUpOrientation(THREE, 37, -97, toward, new THREE.Quaternion(), viewUp)
      const p = globePoint(THREE, 37, -97).applyQuaternion(q)
      expect(p.distanceTo(toward)).toBeCloseTo(0, 9)
      const step = globePoint(THREE, 38, -97).applyQuaternion(q).sub(p).normalize()
      const across = viewUp.clone().addScaledVector(toward, -viewUp.dot(toward)).normalize()
      expect(step.dot(across)).toBeCloseTo(1, 4)
    }
  })

  it("keeps world up for a viewer well off the vertical, whatever the view's up", () => {
    const toward = new THREE.Vector3(0, 0.23, 0.97).normalize()
    const tilted = new THREE.Vector3(0.5, 0.8, 0).normalize()
    const a = northUpOrientation(THREE, 37, -97, toward, new THREE.Quaternion())
    const b = northUpOrientation(THREE, 37, -97, toward, new THREE.Quaternion(), tilted)
    expect(a.angleTo(b)).toBeCloseTo(0, 6)
  })
})

describe('flyToVia', () => {
  it('turns at the smaller end for a small turn', () => {
    expect(flyToVia(1, 2.5, 0.3)).toBe(1)
    expect(flyToVia(4, 2, 0.5)).toBe(2)
    expect(flyToVia(1, 1, 0)).toBe(1)
  })

  it('turns a large globe at no more than π / turn times 1×', () => {
    // A quarter turn at 20× would sweep metres of surface past the eye.
    expect(flyToVia(20, 20, Math.PI / 2)).toBeCloseTo(2, 12)
    expect(flyToVia(20, 10, Math.PI)).toBe(1)
    expect(flyToVia(20, 20, 0.1)).toBe(20)
  })

  it('never shrinks a globe below 1× to turn it', () => {
    expect(flyToVia(20, 20, Math.PI)).toBe(1)
    // One already smaller turns where it is.
    expect(flyToVia(0.5, 20, Math.PI)).toBe(0.5)
  })
})

describe('flyToStep', () => {
  it('turns over the whole flight when nothing zooms', () => {
    const zoom = { from: 2, via: 2, to: 2 }
    expect(flyToStep(0, zoom)).toEqual({ turn: 0, scale: 2 })
    expect(flyToStep(0.5, zoom).turn).toBeCloseTo(0.5, 12)
    expect(flyToStep(1, zoom)).toEqual({ turn: 1, scale: 2 })
  })

  it('shrinks to the via scale, turns there, and grows to the end', () => {
    const zoom = { from: 20, via: 2, to: 10 }
    expect(flyToStep(0, zoom)).toEqual({ turn: 0, scale: 20 })
    // Shrunk and holding by 0.4, before the turn is half done.
    expect(flyToStep(0.4, zoom).scale).toBeCloseTo(2, 12)
    expect(flyToStep(0.4, zoom).turn).toBeLessThan(0.5)
    expect(flyToStep(0.5, zoom).turn).toBeCloseTo(0.5, 12)
    expect(flyToStep(0.5, zoom).scale).toBe(2)
    expect(flyToStep(0.6, zoom).scale).toBeCloseTo(2, 12)
    const end = flyToStep(1, zoom)
    expect(end.turn).toBe(1)
    expect(end.scale).toBeCloseTo(10, 12)
  })

  it('eases each zoom in its logarithm, the middle at the geometric mean', () => {
    const zoom = { from: 1, via: 1, to: 16 }
    expect(flyToStep(0.8, zoom).scale).toBeCloseTo(4, 9)
    // The turn takes the flight up to the zoom's end.
    expect(flyToStep(0, zoom).turn).toBe(0)
    expect(flyToStep(0.8, zoom).turn).toBe(1)
  })

  it('holds the ends outside 0 to 1', () => {
    const zoom = { from: 1, via: 1, to: 4 }
    expect(flyToStep(-0.2, zoom)).toEqual(flyToStep(0, zoom))
    expect(flyToStep(1.5, zoom)).toEqual(flyToStep(1, zoom))
  })
})

describe('gazeOnGlobe', () => {
  it('reads the point the eye looks at on a globe grown away from it', () => {
    const { globe, head } = standing()
    const recede = createGlobeRecede(THREE, globe.position, R)
    recede.apply(globe, head)
    globe.scale.setScalar(2.5)
    recede.apply(globe, head)
    const toward = head.clone().sub(globe.position).normalize()
    northUpOrientation(THREE, 37, -97, toward, globe.quaternion)
    globe.updateMatrixWorld()
    const look = globe.position.clone().sub(head).normalize()
    const gaze = gazeOnGlobe(THREE, head, look, globe, R)!
    // The facing point, not the one on the far side of the globe.
    expect(gaze.lat).toBeCloseTo(37, 6)
    expect(gaze.lon).toBeCloseTo(-97, 6)
  })

  it("reads three's longitudes: 0 on +x, 90°E on −z", () => {
    const globe = new THREE.Mesh()
    globe.position.set(0, 0, 0)
    globe.updateMatrixWorld()
    const atPlusX = gazeOnGlobe(THREE, new THREE.Vector3(3, 0, 0), new THREE.Vector3(-1, 0, 0), globe, R)!
    expect(atPlusX.lat).toBeCloseTo(0, 9)
    expect(atPlusX.lon).toBeCloseTo(0, 9)
    const atMinusZ = gazeOnGlobe(THREE, new THREE.Vector3(0, 0, -3), new THREE.Vector3(0, 0, 1), globe, R)!
    expect(atMinusZ.lon).toBeCloseTo(90, 9)
    const atTop = gazeOnGlobe(THREE, new THREE.Vector3(0, 3, 0), new THREE.Vector3(0, -1, 0), globe, R)!
    expect(atTop.lat).toBeCloseTo(90, 9)
  })

  it('reads nothing for a look that misses the globe or starts inside it', () => {
    const { globe, head } = standing()
    globe.updateMatrixWorld()
    expect(gazeOnGlobe(THREE, head, new THREE.Vector3(0, 0, 1), globe, R)).toBeNull()
    expect(gazeOnGlobe(THREE, globe.position.clone(), new THREE.Vector3(0, 0, 1), globe, R)).toBeNull()
  })
})

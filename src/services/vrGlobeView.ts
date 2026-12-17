// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Where the VR globe stands as it zooms, and how it turns to a region
 * (`docs/VOLUMETRIC_DATA_PLAN.md` Part 5, Phase 3c).
 *
 * **Growing away from you.** Up to 1× the globe zooms about its centre,
 * as it always has. Past 1× it recedes as it grows: its centre moves
 * back along the line from the viewer's head through its *home* (where
 * the centre stands at 1×), by as much as its radius has grown, so the
 * point nearest the viewer stays where the surface was at 1×. A 20×
 * globe is a 10 m planet whose surface is still about a metre away,
 * rather than a sphere around the viewer's head, as zooming about the
 * centre made of anything past about 2.5×.
 *
 * The line is the head's as it last stood with the globe at or below
 * 1×. It is held while the globe is larger, so the globe does not swing
 * round as the viewer moves, and is free to follow the head again only
 * where the recession is nothing, so it never jumps.
 *
 * Placement writes the home, not the globe: the AR anchor and the Place
 * button set it, the default stands it where the scene put the globe,
 * and the panels (HUD, browse, tour strip and overlays, time label)
 * hang from it, so they stay in reach of a globe that has receded ten
 * metres. They draw with no depth test, so the globe growing round them
 * does not hide them.
 *
 * **Turning to a region** ({@link regionView}, {@link framingScale},
 * {@link northUpOrientation}): a regional volume's middle is turned to
 * face the viewer with north up, and the globe zoomed until the box's
 * farthest corner, or the limb for a box larger than the globe shows, is
 * {@link FRAME_HALF_ANGLE_DEG} from the middle of the view, as the flat
 * globe frames a volume on load (`MapRenderer.frameVolume`).
 *
 * Pure geometry on three.js types, with no scene of its own, so the
 * session (`vrSession.ts`) drives it and the tests run without a GPU.
 */

import type * as THREE from 'three'
import { boxWidthDeg, type VolumeBox } from '../types/volume-layout'

/**
 * How far into the view a region is framed: from the middle of the
 * view to the box's farthest corner. A headset shows about 100° across,
 * so a 30° half-diagonal leaves a margin all round, as the flat globe's
 * padding does.
 */
export const FRAME_HALF_ANGLE_DEG = 30

/**
 * A box this wide or tall, or more, is a hemisphere's worth, and the
 * globe does not fly to it: there is no one side of the globe to face.
 * The flat globe's threshold for framing by tilt alone
 * (`VOLUME_WHOLE_GLOBE_DEG` in `mapRenderer.ts`); keep the two equal.
 */
export const WHOLE_GLOBE_DEG = { width: 180, height: 90 } as const

/**
 * The nearest the framing takes the viewer to be, in metres from the
 * globe's surface. A head at or inside the 1× globe has no distance to
 * frame from; this stands in, and frames as if from a short step back.
 */
const MIN_NEAR_DISTANCE_M = 0.25

const RAD = Math.PI / 180

/**
 * How far the globe's centre has moved back at `scale`, in metres, for
 * a globe of `radius` at 1×: nothing up to 1×, then as much as its
 * radius has grown, so its nearest point stays where 1×'s was.
 */
export function recedeDistance(scale: number, radius: number): number {
  return radius * Math.max(0, scale - 1)
}

export interface GlobeRecede {
  /**
   * Where the globe's centre stands at 1× and below. Placement writes
   * here, and the panels hang from here.
   */
  readonly home: THREE.Vector3
  /** The way the globe recedes: the unit vector from the head toward
   *  `home`, as it stood when the globe was last at or below 1×. */
  readonly axis: THREE.Vector3
  /**
   * Stand `globe` for its scale, from `home` along `axis`, following
   * the head with the axis while the globe is at or below 1×. Once a
   * frame, after the zoom and before anything reads the globe's
   * position.
   */
  apply(globe: THREE.Object3D, head: THREE.Vector3): void
  /** Where the globe's centre will stand at `scale` along the axis as
   *  it is now, written into `out`. */
  centreAt(scale: number, out: THREE.Vector3): THREE.Vector3
}

/**
 * The recession for a globe of `radius` metres at 1×, homed at `home`
 * (copied). The axis starts straight ahead (−z), and turns to the head
 * on the first {@link GlobeRecede.apply}.
 */
export function createGlobeRecede(
  THREE_: typeof THREE,
  home: { x: number; y: number; z: number },
  radius: number,
): GlobeRecede {
  const homeV = new THREE_.Vector3(home.x, home.y, home.z)
  const axis = new THREE_.Vector3(0, 0, -1)
  const toHome = new THREE_.Vector3()
  return {
    home: homeV,
    axis,
    apply(globe, head) {
      const scale = globe.scale.x
      if (scale <= 1) {
        toHome.copy(homeV).sub(head)
        const length = toHome.length()
        // A head at the centre has no direction to it: keep the last.
        if (length > 1e-3) axis.copy(toHome).divideScalar(length)
      }
      globe.position.copy(homeV).addScaledVector(axis, recedeDistance(scale, radius))
    },
    centreAt(scale, out) {
      return out.copy(homeV).addScaledVector(axis, recedeDistance(scale, radius))
    },
  }
}

/** A volume's region as the globe turns to it. */
export interface RegionView {
  /** The box's middle, which turns to face the viewer, in degrees. */
  lat: number
  /** In (−180, 180]. */
  lon: number
  /** The angle at the Earth's centre from the middle to the box's
   *  farthest corner, in radians. */
  halfArc: number
}

/** The angle at the Earth's centre between two points, in radians
 *  (haversine, which holds for points close together). */
function centralAngle(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * RAD
  const dLon = (lon2 - lon1) * RAD
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2
  return 2 * Math.asin(Math.min(1, Math.sqrt(h)))
}

/**
 * Where the globe turns for a volume's `box` (`w > e` crosses the
 * antimeridian), or `null` for a box with no one side of the globe to
 * face: one {@link WHOLE_GLOBE_DEG} wide or tall, or no box at all.
 */
export function regionView(box: VolumeBox): RegionView | null {
  const width = boxWidthDeg(box)
  const height = box.n - box.s
  if (!(width > 0) || !(height > 0)) return null
  if (width >= WHOLE_GLOBE_DEG.width || height >= WHOLE_GLOBE_DEG.height) return null
  const lat = (box.n + box.s) / 2
  let lon = box.w + width / 2
  if (lon > 180) lon -= 360
  const east = box.w + width
  const halfArc = Math.max(
    centralAngle(lat, lon, box.n, box.w),
    centralAngle(lat, lon, box.n, east),
    centralAngle(lat, lon, box.s, box.w),
    centralAngle(lat, lon, box.s, east),
  )
  return { lat, lon, halfArc }
}

/**
 * The scale at which a region `halfArc` radians about the globe's
 * nearest point fills `halfAngleDeg` of the view, seen from
 * `nearDistance` metres in front of that point, for a globe of `radius`
 * metres at 1× that grows away from the viewer (so the distance holds at
 * every scale); between 1 and `max`.
 *
 * On a globe of radius `r` whose near point is `D` away, a corner `a`
 * round from the near point is seen at
 * `atan(r sin a / (D + r (1 - cos a)))` from the line to that point,
 * which grows with `r`. Set to the half-angle `θ` and solved, it gives
 * `r = D tan θ / (sin a - tan θ (1 - cos a))`, infinite where that is not
 * positive. That holds while the corner is this side of the limb, which
 * it is on globes up to `D cos a / (1 - cos a)`; past it the region's
 * farthest visible point is the limb, seen at `asin(r / (D + r))`, at the
 * half-angle on a globe of `D sin θ / (1 - sin θ)`. So a region larger
 * than the globe shows is framed by its limb: the whole visible disc
 * filling the view, as near as the region can.
 */
export function framingScale(
  halfArc: number,
  nearDistance: number,
  radius: number,
  max: number,
  halfAngleDeg = FRAME_HALF_ANGLE_DEG,
): number {
  const tan = Math.tan(halfAngleDeg * RAD)
  const sin = Math.sin(halfAngleDeg * RAD)
  const d = Math.max(MIN_NEAR_DISTANCE_M, nearDistance)
  const cosA = Math.cos(halfArc)
  const denominator = Math.sin(halfArc) - tan * (1 - cosA)
  const atCorner = denominator > 0 ? (d * tan) / denominator : Infinity
  const cornerShows = cosA <= 0 ? 0 : 1 - cosA > 1e-12 ? (d * cosA) / (1 - cosA) : Infinity
  const atLimb = (d * sin) / (1 - sin)
  const r = Math.max(atLimb, Math.min(atCorner, cornerShows))
  return Math.min(max, Math.max(1, r / radius))
}

/**
 * The globe's point at `lat`, `lon` in its own frame, as three.js's
 * `SphereGeometry` wraps an equirectangular texture: longitude 0 on +x,
 * 90°E on −z, north on +y.
 */
export function globePoint(THREE_: typeof THREE, lat: number, lon: number, out = new THREE_.Vector3()): THREE.Vector3 {
  const phi = lat * RAD
  const lambda = lon * RAD
  return out.set(Math.cos(phi) * Math.cos(lambda), Math.sin(phi), -Math.cos(phi) * Math.sin(lambda))
}

/**
 * The orientation that turns the globe's point at `lat`, `lon` to face
 * along `toward` (a unit vector from the globe's centre to the viewer)
 * with north up: the meridian through the point runs up the viewer's
 * view, toward world up. Written into `out`.
 *
 * Where `toward` is straight up or down, "up the view" has no
 * direction, and the turn is the shortest from no turn at all, as
 * `flyToOnGlobe` always turned before Phase 3c.
 */
export function northUpOrientation(
  THREE_: typeof THREE,
  lat: number,
  lon: number,
  toward: THREE.Vector3,
  out: THREE.Quaternion,
): THREE.Quaternion {
  const point = globePoint(THREE_, lat, lon)
  // North along the surface at the point: the derivative in latitude.
  const phi = lat * RAD
  const lambda = lon * RAD
  const north = new THREE_.Vector3(-Math.sin(phi) * Math.cos(lambda), Math.cos(phi), Math.sin(phi) * Math.sin(lambda))
  // World up, less its part along `toward`.
  const up = new THREE_.Vector3(0, 1, 0).addScaledVector(toward, -toward.y)
  if (up.lengthSq() < 1e-8) return out.setFromUnitVectors(point, toward)
  up.normalize()
  // The rotation that takes the frame (point, north, point × north) to
  // (toward, up, toward × up): the second, times the first transposed.
  const local = new THREE_.Matrix4().makeBasis(point, north, new THREE_.Vector3().crossVectors(point, north)).transpose()
  const world = new THREE_.Matrix4().makeBasis(toward, up, new THREE_.Vector3().crossVectors(toward, up))
  return out.setFromRotationMatrix(world.multiply(local))
}

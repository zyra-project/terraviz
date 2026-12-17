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
import { boxWidthDeg, VOLUME_WHOLE_GLOBE_DEG, type VolumeBox } from '../types/volume-layout'

/**
 * How far into the view a region is framed: from the middle of the
 * view to the box's farthest corner. A headset shows about 100° across,
 * so a 30° half-diagonal leaves a margin all round, as the flat globe's
 * padding does.
 */
export const FRAME_HALF_ANGLE_DEG = 30

/**
 * The nearest a fly-to brings the smoke, in metres from the eye, and
 * the least distance the framing takes the viewer to be from the
 * globe's surface: a head at or inside the 1× globe has no distance to
 * frame from, and frames as if from this short step back.
 */
export const MIN_NEAR_DISTANCE_M = 0.25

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
  /**
   * Turn the axis to `head` whatever the scale: for a placement, which
   * moves the home at once, so a globe larger than 1× recedes from
   * where the viewer now stands rather than along a line that may now
   * run toward them.
   */
  aim(head: THREE.Vector3): void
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
    aim(head) {
      toHome.copy(homeV).sub(head)
      const length = toHome.length()
      if (length > 1e-3) axis.copy(toHome).divideScalar(length)
    },
    centreAt(scale, out) {
      return out.copy(homeV).addScaledVector(axis, recedeDistance(scale, radius))
    },
  }
}

/**
 * Where a neighbouring globe of a multi-globe layout stands from the
 * primary's centre at `scale`, for its `offset` at 1× (metres; the
 * scene lays them along world x), the primary receding along `axis`
 * ({@link GlobeRecede.axis}). Written into `out`.
 *
 * Up to 1× it is the offset scaled, as it always was, so nothing moves
 * there, where the axis follows the head and would swing the arc as the
 * viewer walks round it. Past 1× its length keeps growing with the
 * scale, so the globes never come closer than their size allows, and
 * its direction turns, over 1× to 2×, to lie across the axis (on the
 * side nearer its 1× direction, so the arc keeps its side): left along
 * world x, a globe placed off to one side would send its neighbour 24 m
 * along a line running partly toward the viewer at 20×, near enough to
 * swallow the head. An axis straight up or down has no across, and
 * turns nothing.
 */
export function arcOffset(
  offset: { x: number; y: number; z: number },
  scale: number,
  axis: { x: number; y: number; z: number },
  out: THREE.Vector3,
): THREE.Vector3 {
  const length = Math.hypot(offset.x, offset.z)
  let dirX = length > 0 ? offset.x / length : 1
  let dirZ = length > 0 ? offset.z / length : 0
  const turn = clamp01(scale - 1)
  // Across the axis, horizontally: axis × up.
  let acrossX = -axis.z
  let acrossZ = axis.x
  const across = Math.hypot(acrossX, acrossZ)
  if (turn > 0 && across > 1e-6) {
    acrossX /= across
    acrossZ /= across
    if (acrossX * dirX + acrossZ * dirZ < 0) {
      acrossX = -acrossX
      acrossZ = -acrossZ
    }
    // Turned that share of the way from the 1× direction to across.
    const angle = turn * Math.atan2(dirX * acrossZ - dirZ * acrossX, dirX * acrossX + dirZ * acrossZ)
    const c = Math.cos(angle)
    const sn = Math.sin(angle)
    const x = dirX * c - dirZ * sn
    dirZ = dirX * sn + dirZ * c
    dirX = x
  }
  return out.set(dirX * length * scale, offset.y * scale, dirZ * length * scale)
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
 * face: one `VOLUME_WHOLE_GLOBE_DEG` wide or tall, as the flat globe's
 * `frameVolume` judges it, or no box at all.
 */
export function regionView(box: VolumeBox): RegionView | null {
  const width = boxWidthDeg(box)
  const height = box.n - box.s
  if (!(width > 0) || !(height > 0)) return null
  if (width >= VOLUME_WHOLE_GLOBE_DEG.width || height >= VOLUME_WHOLE_GLOBE_DEG.height) return null
  const lat = (box.n + box.s) / 2
  // Into (−180, 180]: a box's edges may be written from −360 to 360.
  let lon = box.w + width / 2
  lon -= 360 * Math.ceil((lon - 180) / 360)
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
 * every scale); between 1 and `max`. What is framed is the region at
 * `shellTop` times the globe's radius (the top of a volume's smoke,
 * `shellTopRadius`), which a tall volume on a large globe brings a good
 * way toward the eye; 1 frames the ground.
 *
 * On a globe of radius `r` whose near point is `D` away, the top `k`
 * over a corner `a` round from the near point is seen at
 * `atan(k r sin a / (D + r (1 - k cos a)))` from the line to that
 * point, which grows with `r`. Set to the half-angle `θ` and solved, it
 * gives `r = D tan θ / (k sin a - tan θ (1 - k cos a))`, infinite where
 * that is not positive. That holds while the corner is this side of the
 * top's limb, which it is on globes up to `D cos a / (k - cos a)`; past
 * it the region's farthest visible point is that limb, seen at
 * `asin(k r / (D + r))`, at the half-angle on a globe of
 * `D sin θ / (k - sin θ)`. So a region larger than the globe shows is
 * framed by its limb: the whole visible disc filling the view, as near
 * as the region can. Last, the top over the near point stays
 * {@link MIN_NEAR_DISTANCE_M} from the eye, on globes up to
 * `(D - min) / (k - 1)`: a tall volume on a small region is otherwise
 * framed with the smoke at the viewer's face.
 */
export function framingScale(
  halfArc: number,
  nearDistance: number,
  radius: number,
  max: number,
  shellTop = 1,
  halfAngleDeg = FRAME_HALF_ANGLE_DEG,
): number {
  const tan = Math.tan(halfAngleDeg * RAD)
  const sin = Math.sin(halfAngleDeg * RAD)
  const k = Math.max(1, shellTop)
  const d = Math.max(MIN_NEAR_DISTANCE_M, nearDistance)
  const cosA = Math.cos(halfArc)
  const denominator = k * Math.sin(halfArc) - tan * (1 - k * cosA)
  const atCorner = denominator > 0 ? (d * tan) / denominator : Infinity
  const cornerShows = cosA <= 0 ? 0 : k - cosA > 1e-12 ? (d * cosA) / (k - cosA) : Infinity
  const atLimb = (d * sin) / (k - sin)
  const clear = k > 1 ? (d - MIN_NEAR_DISTANCE_M) / (k - 1) : Infinity
  const r = Math.min(clear, Math.max(atLimb, Math.min(atCorner, cornerShows)))
  return Math.min(max, Math.max(1, r / radius))
}

/**
 * {@link framingScale} for a viewer at `head` and a globe receding along
 * `recede`'s axis as it stands, which past 1× is held and may no longer
 * run through the head: a viewer who stepped aside is further from the
 * home than from the line, so the distance to the near point shrinks
 * as the globe grows and recedes. Framing from the distance at 1× would
 * then bring a tall volume's smoke round the eye. A fly-to turns the
 * region to face the head from where the centre will stand
 * (`centreAt`), so the near point at scale `s` is `|head − centreAt(s)|
 * − radius·s` away, which never grows with `s`, while the scale framed
 * from a distance never shrinks with it: the scale wanted is the one
 * place they meet, found by halving. On the line (the usual case, and
 * always at or below 1×, where the axis follows the head) the distance
 * holds and this is {@link framingScale} itself.
 */
export function framingScaleFrom(
  THREE_: typeof THREE,
  halfArc: number,
  head: THREE.Vector3,
  recede: GlobeRecede,
  radius: number,
  max: number,
  shellTop = 1,
): number {
  const centre = new THREE_.Vector3()
  const nearAt = (scale: number) => head.distanceTo(recede.centreAt(scale, centre)) - radius * scale
  const framed = (scale: number) => framingScale(halfArc, nearAt(scale), radius, max, shellTop)
  if (framed(1) <= 1) return 1
  if (framed(max) >= max) return max
  let low = 1
  let high = max
  for (let i = 0; i < 50; i++) {
    const mid = (low + high) / 2
    if (framed(mid) > mid) low = mid
    else high = mid
  }
  return low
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

/** Above this, the viewer is so nearly over the globe (or under it)
 *  that world up says little about which way is up their view, and the
 *  view's own up takes over (cosine of the angle from vertical). */
const OVERHEAD_FROM = Math.cos(35 * RAD)
const OVERHEAD_FULL = Math.cos(15 * RAD)

/**
 * The orientation that turns the globe's point at `lat`, `lon` to face
 * along `toward` (a unit vector from the globe's centre to the viewer)
 * with north up: the meridian through the point runs up the viewer's
 * view, toward world up. Written into `out`.
 *
 * Seen from nearly overhead (an AR globe on the floor with the viewer
 * standing over it), world up runs almost along `toward` and its
 * remainder swings round as the head crosses the centre, so between 35°
 * and 15° from vertical it gives way to `viewUp`, the up of the
 * viewer's view, where one is given. Straight overhead with none, "up
 * the view" has no direction, and the turn is the shortest from no turn
 * at all, as `flyToOnGlobe` always turned before Phase 3c.
 */
export function northUpOrientation(
  THREE_: typeof THREE,
  lat: number,
  lon: number,
  toward: THREE.Vector3,
  out: THREE.Quaternion,
  viewUp?: THREE.Vector3,
): THREE.Quaternion {
  const point = globePoint(THREE_, lat, lon)
  const dir = toward.clone().normalize()
  // North along the surface at the point: the derivative in latitude.
  const phi = lat * RAD
  const lambda = lon * RAD
  const north = new THREE_.Vector3(-Math.sin(phi) * Math.cos(lambda), Math.cos(phi), Math.sin(phi) * Math.sin(lambda))
  // Up across the view: world up, giving way to the view's own overhead.
  const up = new THREE_.Vector3(0, 1, 0)
  if (viewUp) {
    const overhead = Math.abs(dir.y)
    const w = overhead <= OVERHEAD_FROM ? 0 : overhead >= OVERHEAD_FULL ? 1 : (overhead - OVERHEAD_FROM) / (OVERHEAD_FULL - OVERHEAD_FROM)
    up.multiplyScalar(1 - w).addScaledVector(viewUp, w)
  }
  // Less its part along `toward`.
  up.addScaledVector(dir, -up.dot(dir))
  if (up.lengthSq() < 1e-8) return out.setFromUnitVectors(point, dir)
  up.normalize()
  // The rotation that takes the frame (point, north, point × north) to
  // (toward, up, toward × up): the second, times the first transposed.
  const local = new THREE_.Matrix4().makeBasis(point, north, new THREE_.Vector3().crossVectors(point, north)).transpose()
  const world = new THREE_.Matrix4().makeBasis(dir, up, new THREE_.Vector3().crossVectors(dir, up))
  return out.setFromRotationMatrix(world.multiply(local))
}

/**
 * How far a fly-to lets the globe's surface sweep past the viewer while
 * it turns: what a 1× globe's sweeps in half a turn. A turn of `turn`
 * radians at scale `s` sweeps `s` times as far as at 1×, a metre-off
 * blur at 20×, so the globe turns at no more than `π / turn` times 1×
 * (and never below 1×, nor above where it starts or ends): the scale
 * the fly-to passes through, which MapLibre's `flyTo` does the same way
 * by zooming out over a long pan.
 */
export function flyToVia(from: number, to: number, turn: number): number {
  const low = Math.min(from, to)
  if (!(turn > 1e-6)) return low
  return Math.min(low, Math.max(1, Math.PI / turn))
}

/** Ease in and out, cubic: MapLibre's `flyTo` pacing. */
function ease(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

function clamp01(t: number): number {
  return Math.min(1, Math.max(0, t))
}

/** A fly-to's zoom: from, the scale it turns at, and to. */
export interface FlyToZoom {
  from: number
  via: number
  to: number
}

/**
 * Where a fly-to stands at `t` (0 to 1 over its duration): how far
 * through its turn (eased, 0 to 1) and at what scale. With nothing to
 * zoom, the turn takes the whole flight. Otherwise the globe first
 * shrinks to `via` (over the first 0.4, if it is larger), turns (from
 * 0.2, or the start, to 0.8, or the end), and grows to `to` (over the
 * last 0.4, if that is larger), so the turn happens mostly at `via`.
 * Each zoom is eased in its logarithm, so each doubling takes as long
 * as the last.
 */
export function flyToStep(t: number, zoom: FlyToZoom): { turn: number; scale: number } {
  const time = clamp01(t)
  const out = zoom.from > zoom.via
  const into = zoom.to > zoom.via
  if (!out && !into) return { turn: ease(time), scale: zoom.via }
  const turnFrom = out ? 0.2 : 0
  const turnTo = into ? 0.8 : 1
  const turn = ease(clamp01((time - turnFrom) / (turnTo - turnFrom)))
  let scale = zoom.via
  if (out && time < 0.4) scale = zoom.from * Math.pow(zoom.via / zoom.from, ease(time / 0.4))
  else if (into && time > 0.6) scale = zoom.via * Math.pow(zoom.to / zoom.via, ease((time - 0.6) / 0.4))
  return { turn, scale }
}

/**
 * The point on the globe along a ray (`origin`, unit `direction`), in
 * degrees, for `camera_settled`'s gaze: `null` when the ray misses it,
 * or starts inside it, where the first point it meets is not one the
 * eye sees. `radius` is the globe's at 1×.
 */
export function gazeOnGlobe(
  THREE_: typeof THREE,
  origin: THREE.Vector3,
  direction: THREE.Vector3,
  globe: THREE.Object3D,
  radius: number,
): { lat: number; lon: number } | null {
  const centre = globe.getWorldPosition(new THREE_.Vector3())
  const r = radius * globe.scale.x
  if (origin.distanceTo(centre) <= r) return null
  const hit = new THREE_.Ray(origin, direction).intersectSphere(new THREE_.Sphere(centre, r), new THREE_.Vector3())
  if (!hit) return null
  // Into the globe's own frame, its turn undone.
  const local = hit.sub(centre).divideScalar(r).applyQuaternion(globe.quaternion.clone().invert())
  return {
    lat: (Math.asin(Math.max(-1, Math.min(1, local.y))) * 180) / Math.PI,
    lon: (Math.atan2(-local.z, local.x) * 180) / Math.PI,
  }
}

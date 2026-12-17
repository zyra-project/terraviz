// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The two-hand grab on the globe: pinch to zoom, twist to turn. Runs
 * the real `createVrInteraction` with two stub controllers aimed at a
 * real sphere, so the grab is taken through the same raycasts the
 * headset uses, and the hands are then moved as a pair.
 *
 * Past 1× a twist turns the globe less in proportion, so its surface
 * moves past the viewer no faster than at 1× (Phase 3c,
 * `docs/VOLUMETRIC_DATA_PLAN.md`). The turn is taken a frame at a time,
 * so spreading the hands with a twist held turns nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import type { XRControllerModelFactory } from 'three/examples/jsm/webxr/XRControllerModelFactory.js'
import { createVrInteraction, type VrInteractionContext, type VrInteractionHandle } from './vrInteraction'
import { createVrBrowse } from './vrBrowse'
import type { VrHudHandle } from './vrHud'
import type { VrTourControlsHandle } from './vrTourControls'
import type { VrTourOverlayHandle } from './vrTourOverlay'

const FRAME = 1 / 72
/** `ROTATION_SENSITIVITY` in vrInteraction.ts: the globe turns twice the hands' turn at 1×. */
const SENSITIVITY = 2
const DEG = Math.PI / 180

/** The shared canvas stub lacks some of what the browse panel draws with. */
function permissive2dContext(): CanvasRenderingContext2D {
  const props: Record<PropertyKey, unknown> = {}
  return new Proxy(props, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (prop === 'measureText') return () => ({ width: 40 })
      return () => {}
    },
    set(target, prop, value) {
      target[prop] = value
      return true
    },
  }) as unknown as CanvasRenderingContext2D
}

class StubControllerModelFactory {
  createControllerModel(): THREE.Object3D {
    return new THREE.Group()
  }
}

interface Harness {
  interaction: VrInteractionHandle
  globe: THREE.Mesh
  gestureStarts: () => number
  /**
   * Stand the hands `spread` metres apart about a midpoint 1 m below
   * the globe's line of sight, both aimed at the globe's centre, the
   * pair rolled `rollDeg` about the line from the eye to the globe.
   */
  hands(spread: number, rollDeg: number): void
  press(): void
  release(): void
  frame(): void
}

function createHarness(scale: number): Harness {
  const controllers = [new THREE.Group(), new THREE.Group()]
  const renderer = {
    xr: {
      getController: (i: number) => controllers[i],
      getControllerGrip: () => new THREE.Group(),
      getSession: () => null,
    },
  } as unknown as THREE.WebGLRenderer

  // Far enough that its surface stays in front of the hands at any
  // scale the tests use.
  const globe = new THREE.Mesh(new THREE.SphereGeometry(0.5, 32, 16), new THREE.MeshBasicMaterial())
  globe.position.set(0, 0, -6)
  globe.scale.setScalar(scale)
  globe.updateMatrixWorld()

  const browse = createVrBrowse(THREE)
  browse.setVisible(false)
  const hudMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.01, 0.01))
  hudMesh.position.set(0, 50, 0)
  hudMesh.updateMatrixWorld()
  let starts = 0
  const ctx: VrInteractionContext = {
    scene: new THREE.Scene(),
    globe,
    getAllGlobes: () => [globe],
    panelAnchor: new THREE.Vector3(),
    hud: {
      mesh: hudMesh,
      hitTest: () => null,
      noticeTargets: () => [],
      hitTestNotice: () => null,
      volumeTargets: () => [],
      hoverVolume: () => {},
    } as unknown as VrHudHandle,
    browse,
    tourControls: { isVisible: () => false, mesh: new THREE.Mesh() } as unknown as VrTourControlsHandle,
    tourOverlay: {
      getInteractiveMeshes: () => [],
      getDraggableMeshes: () => [],
    } as unknown as VrTourOverlayHandle,
    placement: null,
    renderer,
    onHudAction: () => {},
    onBrowseAction: () => {},
    onTourAction: () => {},
    onPlaceButton: () => {},
    onPlaceConfirm: () => {},
    onExit: () => {},
    onGestureStart: () => { starts++ },
  }
  const interaction = createVrInteraction(
    THREE,
    StubControllerModelFactory as unknown as typeof XRControllerModelFactory,
    ctx,
  )
  for (const c of controllers) {
    c.dispatchEvent({ type: 'connected', data: { targetRayMode: 'tracked-pointer' } as XRInputSource } as never)
  }

  const forward = new THREE.Vector3(0, 0, -1)
  const roll = new THREE.Quaternion()
  const centre = new THREE.Vector3()

  return {
    interaction,
    globe,
    gestureStarts: () => starts,
    hands(spread, rollDeg) {
      globe.getWorldPosition(centre)
      roll.setFromAxisAngle(forward, rollDeg * DEG)
      for (const [i, side] of [[0, -1], [1, 1]] as const) {
        const c = controllers[i]
        c.position.set((side * spread) / 2, 0, 0).applyQuaternion(roll)
        // Aimed at the centre, then rolled with the pair, so each
        // controller's own up turns with the twist as a wrist does.
        const aim = centre.clone().sub(c.position).normalize()
        c.quaternion.setFromUnitVectors(forward, aim)
        c.quaternion.premultiply(roll)
        c.updateMatrixWorld()
      }
    },
    press() {
      for (const c of controllers) c.dispatchEvent({ type: 'selectstart' } as never)
    },
    release() {
      for (const c of controllers) c.dispatchEvent({ type: 'selectend' } as never)
    },
    frame() {
      interaction.update(FRAME)
    },
  }
}

/** The globe's turn about the eye's line of sight (−z), in degrees,
 *  signed as the hands' roll is. */
function rollOf(q: THREE.Quaternion): number {
  const x = new THREE.Vector3(1, 0, 0).applyQuaternion(q)
  return Math.atan2(-x.y, x.x) / DEG
}

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => permissive2dContext() as never,
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('two-hand grab on the globe', () => {
  it('takes the grab as a gesture, once, and lets it go on release', () => {
    const h = createHarness(1)
    h.hands(0.3, 0)
    h.press()
    h.frame()
    expect(h.interaction.isGesturing()).toBe(true)
    expect(h.gestureStarts()).toBe(1)
    h.frame()
    h.release()
    h.frame()
    expect(h.interaction.isGesturing()).toBe(false)
    expect(h.gestureStarts()).toBe(1)
  })

  it('turns the globe twice the twist at 1×', () => {
    const h = createHarness(1)
    h.hands(0.3, 0)
    h.press()
    h.frame()
    for (let deg = 2; deg <= 10; deg += 2) {
      h.hands(0.3, deg)
      h.frame()
    }
    expect(rollOf(h.globe.quaternion)).toBeCloseTo(SENSITIVITY * 10, 3)
    expect(h.globe.scale.x).toBeCloseTo(1, 9)
  })

  it('turns a globe past 1× less in proportion', () => {
    const h = createHarness(4)
    h.hands(0.3, 0)
    h.press()
    h.frame()
    for (let deg = 2; deg <= 10; deg += 2) {
      h.hands(0.3, deg)
      h.frame()
    }
    expect(rollOf(h.globe.quaternion)).toBeCloseTo((SENSITIVITY * 10) / 4, 3)
  })

  it('turns nothing more when the hands spread with a twist held', () => {
    const h = createHarness(1)
    h.hands(0.3, 0)
    h.press()
    h.frame()
    h.hands(0.3, 10)
    h.frame()
    const twisted = h.globe.quaternion.clone()
    // Spread to four times as far apart, the twist held: the globe
    // grows to 4× and keeps the turn it had.
    for (const spread of [0.45, 0.6, 0.9, 1.2]) {
      h.hands(spread, 10)
      h.frame()
    }
    expect(h.globe.scale.x).toBeCloseTo(4, 6)
    expect(h.globe.quaternion.angleTo(twisted)).toBeCloseTo(0, 6)
  })
})

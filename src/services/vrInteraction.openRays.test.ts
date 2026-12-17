// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The controllers' open rays (`openRays`), which the volume readout
 * reads along (`docs/VOLUMETRIC_DATA_PLAN.md` Part 5, Phase 3d): a ray on
 * the primary globe or on nothing is open, one on a panel or a secondary
 * globe is not, and a controller with no pose has none. Driven through
 * the real `createVrInteraction` and HUD, with stub controllers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import type { XRControllerModelFactory } from 'three/examples/jsm/webxr/XRControllerModelFactory.js'
import { createVrInteraction, type VrInteractionContext } from './vrInteraction'
import { createVrHud } from './vrHud'
import type { VrBrowseHandle } from './vrBrowse'
import type { VrTourControlsHandle } from './vrTourControls'
import type { VrTourOverlayHandle } from './vrTourOverlay'

/** Answers every method with a no-op. */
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

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => permissive2dContext() as never)
})
afterEach(() => vi.restoreAllMocks())

function harness() {
  const controllers = [new THREE.Group(), new THREE.Group()]
  const renderer = {
    xr: {
      getController: (i: number) => controllers[i],
      getControllerGrip: () => new THREE.Group(),
      getSession: () => ({}),
    },
  } as unknown as THREE.WebGLRenderer
  const sphere = new THREE.SphereGeometry(0.5, 32, 16)
  // The primary ahead and to the left, a secondary to the right, the
  // HUD straight ahead and nearer.
  const globe = new THREE.Mesh(sphere, new THREE.MeshBasicMaterial())
  globe.position.set(-1, 0, -3)
  globe.updateMatrixWorld(true)
  const secondary = new THREE.Mesh(sphere, new THREE.MeshBasicMaterial())
  secondary.position.set(1.5, 0, -3)
  secondary.updateMatrixWorld(true)
  const hud = createVrHud(THREE)
  hud.mesh.position.set(0, 0, -1)
  hud.mesh.updateMatrixWorld(true)
  const ctx: VrInteractionContext = {
    scene: new THREE.Scene(),
    globe,
    getAllGlobes: () => [globe, secondary],
    panelAnchor: new THREE.Vector3(),
    hud,
    browse: { isVisible: () => false, mesh: new THREE.Mesh() } as unknown as VrBrowseHandle,
    tourControls: { isVisible: () => false, mesh: new THREE.Mesh() } as unknown as VrTourControlsHandle,
    tourOverlay: { getInteractiveMeshes: () => [], getDraggableMeshes: () => [] } as unknown as VrTourOverlayHandle,
    placement: null,
    renderer,
    onHudAction: () => {},
    onBrowseAction: () => {},
    onTourAction: () => {},
    onPlaceButton: () => {},
    onPlaceConfirm: () => {},
    onExit: () => {},
  }
  const interaction = createVrInteraction(THREE, StubControllerModelFactory as unknown as typeof XRControllerModelFactory, ctx)
  const forward = new THREE.Vector3(0, 0, -1)
  /** Aim a controller from where it stands at a point in the scene. */
  const aimAt = (which: number, point: THREE.Vector3) => {
    const c = controllers[which]
    c.quaternion.setFromUnitVectors(forward, point.clone().sub(c.position).normalize())
    c.updateMatrixWorld(true)
  }
  return { controllers, globe, secondary, hud, interaction, aimAt }
}

describe('openRays', () => {
  it('opens a ray on the primary globe, and one on nothing', () => {
    const h = harness()
    h.controllers[0].position.set(0.2, -0.3, 0)
    h.aimAt(0, h.globe.position)
    // Straight up, past everything.
    h.aimAt(1, new THREE.Vector3(0, 5, 0))
    h.interaction.update(1 / 72)
    const rays = h.interaction.openRays()
    expect(rays).toHaveLength(2)
    // In controller order, from each controller along its aim.
    expect(rays[0].origin.toArray()).toEqual([0.2, -0.3, 0])
    const toGlobe = h.globe.position.clone().sub(h.controllers[0].position).normalize()
    expect(rays[0].direction.distanceTo(toGlobe)).toBeLessThan(1e-9)
    expect(rays[1].direction.distanceTo(new THREE.Vector3(0, 1, 0))).toBeLessThan(1e-9)
  })

  it('opens none on a panel, its blank middle included, or on a secondary globe', () => {
    const h = harness()
    // The HUD's middle, where the title is and no button: a ray there
    // ends on the HUD, which draws over whatever is behind it.
    h.aimAt(0, new THREE.Vector3(0.01, 0.005, -1))
    h.aimAt(1, h.secondary.position)
    h.interaction.update(1 / 72)
    expect(h.interaction.openRays()).toHaveLength(0)
  })

  it('opens none for a controller with no pose', () => {
    const h = harness()
    h.aimAt(0, h.globe.position)
    h.aimAt(1, h.globe.position)
    h.controllers[0].visible = false
    h.interaction.update(1 / 72)
    const rays = h.interaction.openRays()
    expect(rays).toHaveLength(1)
    // The second controller's, which stands at the origin.
    expect(rays[0].origin.toArray()).toEqual([0, 0, 0])
  })

  it('follows the controllers from frame to frame', () => {
    const h = harness()
    h.aimAt(0, h.globe.position)
    h.controllers[1].visible = false
    h.interaction.update(1 / 72)
    expect(h.interaction.openRays()).toHaveLength(1)
    h.aimAt(0, new THREE.Vector3(0.01, 0.005, -1))
    h.interaction.update(1 / 72)
    expect(h.interaction.openRays()).toHaveLength(0)
  })
})

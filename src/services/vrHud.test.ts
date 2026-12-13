// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The HUD's data notice bar and panel (`vrDataNotice.ts`) driven through
 * the real `createVrInteraction`, with a stub controller aimed at them,
 * so a press reaches `onHudAction` through the same raycasts the
 * headset uses.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import type { XRControllerModelFactory } from 'three/examples/jsm/webxr/XRControllerModelFactory.js'
import { createVrInteraction, type VrInteractionContext } from './vrInteraction'
import { createVrHud, type VrHudAction, type VrHudHandle, type VrHudState } from './vrHud'
import { vrNoticeEntries } from './vrDataNotice'
import type { VrBrowseHandle } from './vrBrowse'
import type { VrTourControlsHandle } from './vrTourControls'
import type { VrTourOverlayHandle } from './vrTourOverlay'

let clears = 0

/** Answers every method with a no-op, counting `clearRect` (one per
 *  redraw of a canvas). */
function permissive2dContext(): CanvasRenderingContext2D {
  const props: Record<PropertyKey, unknown> = {}
  return new Proxy(props, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (prop === 'measureText') return () => ({ width: 40 })
      if (prop === 'clearRect') return () => { clears++ }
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

const NOTICES = vrNoticeEntries(
  [{ slot: 0, datasetId: 'SMOKE', title: 'HRRR Smoke', notice: { label: 'RESEARCH PURPOSES ONLY', text: 'Experimental.', lang: 'en', icon: 'research' } }],
  1,
  0,
  'HRRR Smoke',
)

const BASE: VrHudState = {
  datasetTitle: 'HRRR Smoke',
  isPlaying: false,
  hasVideo: false,
  isMuted: true,
  panelCount: 1,
  primaryIndex: 0,
  browseOpen: false,
}

function harness() {
  const controllers = [new THREE.Group(), new THREE.Group()]
  const renderer = {
    xr: {
      getController: (i: number) => controllers[i],
      getControllerGrip: () => new THREE.Group(),
      getSession: () => null,
    },
  } as unknown as THREE.WebGLRenderer

  const hud: VrHudHandle = createVrHud(THREE)
  // Straight ahead of the controller, 1 m away.
  hud.mesh.position.set(0, 0, -1)
  hud.mesh.updateMatrixWorld(true)

  const actions: VrHudAction[] = []
  const ctx: VrInteractionContext = {
    scene: new THREE.Scene(),
    globe: new THREE.Mesh(),
    getAllGlobes: () => [],
    hud,
    browse: { isVisible: () => false, mesh: new THREE.Mesh() } as unknown as VrBrowseHandle,
    tourControls: { isVisible: () => false, mesh: new THREE.Mesh() } as unknown as VrTourControlsHandle,
    tourOverlay: { getInteractiveMeshes: () => [], getDraggableMeshes: () => [] } as unknown as VrTourOverlayHandle,
    placement: null,
    renderer,
    onHudAction: (action) => {
      actions.push(action)
      // As the session does.
      if (action === 'notice') hud.toggleNotice()
    },
    onBrowseAction: () => {},
    onTourAction: () => {},
    onPlaceButton: () => {},
    onPlaceConfirm: () => {},
    onExit: () => {},
  }
  createVrInteraction(THREE, StubControllerModelFactory as unknown as typeof XRControllerModelFactory, ctx)
  const controller = controllers[0]
  controller.dispatchEvent({ type: 'connected', data: { targetRayMode: 'tracked-pointer' } as XRInputSource } as never)

  const forward = new THREE.Vector3(0, 0, -1)
  const target = new THREE.Vector3()
  return {
    hud,
    actions,
    /** Aim at a mesh's centre and press and release there. */
    tap(mesh: THREE.Object3D) {
      mesh.getWorldPosition(target)
      controller.quaternion.setFromUnitVectors(forward, target.normalize())
      controller.updateMatrixWorld()
      controller.dispatchEvent({ type: 'selectstart' } as never)
      controller.dispatchEvent({ type: 'selectend' } as never)
    },
  }
}

beforeEach(() => {
  clears = 0
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => permissive2dContext() as never)
})
afterEach(() => vi.restoreAllMocks())

describe('VR HUD data notice', () => {
  it('opens the text on a press on the bar, and closes it on a press on the panel', () => {
    const h = harness()
    h.hud.setState({ ...BASE, dataNotices: NOTICES })
    const [bar] = h.hud.noticeTargets()
    expect(bar).toBeDefined()

    h.tap(bar)
    expect(h.actions).toEqual(['notice'])
    const targets = h.hud.noticeTargets()
    expect(targets).toHaveLength(2)

    h.tap(targets[1])
    expect(h.actions).toEqual(['notice', 'notice'])
    expect(h.hud.noticeTargets()).toEqual([bar])
  })

  it('shows no bar while the HUD says the data did not load', () => {
    const h = harness()
    h.hud.setState({ ...BASE, dataNotices: NOTICES })
    const [bar] = h.hud.noticeTargets()
    h.hud.setState({ ...BASE, dataNotices: NOTICES, notice: 'Data did not load' })
    expect(h.hud.noticeTargets()).toEqual([])
    h.tap(bar)
    expect(h.actions).not.toContain('notice')
  })

  it('shows no bar for a dataset without a notice', () => {
    const h = harness()
    h.hud.setState({ ...BASE, dataNotices: [] })
    expect(h.hud.noticeTargets()).toEqual([])
  })

  it('redraws when only the value readout changes', () => {
    const hud = createVrHud(THREE)
    hud.setState({ ...BASE, probeReadout: '3 kg m-2' })
    const before = clears
    hud.setState({ ...BASE, probeReadout: '4 kg m-2' })
    expect(clears).toBe(before + 1)
    hud.setState({ ...BASE, probeReadout: '4 kg m-2' })
    expect(clears).toBe(before + 1)
  })
})

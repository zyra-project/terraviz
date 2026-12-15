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
import { __resetVrInteractionThrottleForTests, createVrInteraction, type VrInteractionContext } from './vrInteraction'
import { __peek, resetForTests } from '../analytics/emitter'
import { setTier } from '../analytics/config'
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

function harness(options: { browseOverPanel?: boolean } = {}) {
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

  const actions: Array<VrHudAction | 'browse-close'> = []
  // A browse panel standing in front of where the notice's text panel
  // opens, nearer the viewer, as it can from some angles in a session.
  const browseMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.8, 0.9), new THREE.MeshBasicMaterial())
  browseMesh.position.set(0.1, 0.3, -0.9)
  browseMesh.updateMatrixWorld(true)
  const browse = options.browseOverPanel
    ? { isVisible: () => true, mesh: browseMesh, hitTest: () => ({ kind: 'close' }) }
    : { isVisible: () => false, mesh: new THREE.Mesh() }

  const ctx: VrInteractionContext = {
    scene: new THREE.Scene(),
    globe: new THREE.Mesh(),
    getAllGlobes: () => [],
    hud,
    browse: browse as unknown as VrBrowseHandle,
    tourControls: { isVisible: () => false, mesh: new THREE.Mesh() } as unknown as VrTourControlsHandle,
    tourOverlay: { getInteractiveMeshes: () => [], getDraggableMeshes: () => [] } as unknown as VrTourOverlayHandle,
    placement: null,
    renderer,
    onHudAction: (action) => {
      actions.push(action)
      // As the session does.
      if (action === 'notice') hud.toggleNotice()
      if (action === 'notice-next') hud.advanceNotice()
    },
    onBrowseAction: () => { actions.push('browse-close') },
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
    /** Aim just off a mesh's centre and press and release there. Off
     *  it, because a plane's centre lies on the edge its two triangles
     *  share, where a ray can pass between them. */
    tap(mesh: THREE.Object3D) {
      mesh.getWorldPosition(target)
      target.x += 0.013
      target.y += 0.007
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

    // One short notice is one page: a press on it closes it.
    h.tap(targets[1])
    expect(h.actions).toEqual(['notice', 'notice-next'])
    expect(h.hud.noticeTargets()).toEqual([bar])

    // And a press on the bar while open closes it too.
    h.tap(bar)
    h.tap(bar)
    expect(h.actions).toEqual(['notice', 'notice-next', 'notice', 'notice'])
    expect(h.hud.noticeTargets()).toEqual([bar])
  })

  it('takes a press on the open text where it covers the browse panel, which it draws over', () => {
    const h = harness({ browseOverPanel: true })
    h.hud.setState({ ...BASE, dataNotices: NOTICES })
    h.hud.toggleNotice()
    const [, panel] = h.hud.noticeTargets()
    h.tap(panel)
    expect(h.actions).toEqual(['notice-next'])
  })

  it('counts a notice press as one HUD tap, as any HUD button press is counted', () => {
    localStorage.clear()
    resetForTests()
    __resetVrInteractionThrottleForTests()
    setTier('research')
    try {
      const h = harness()
      h.hud.setState({ ...BASE, dataNotices: NOTICES })
      h.tap(h.hud.noticeTargets()[0])
      h.tap(h.hud.noticeTargets()[1])
      const taps = __peek().filter(e => e.event_type === 'vr_interaction' && e.gesture === 'hud_tap')
      expect(h.actions).toEqual(['notice', 'notice-next'])
      expect(taps).toHaveLength(2)
    } finally {
      resetForTests()
      __resetVrInteractionThrottleForTests()
      localStorage.clear()
    }
  })

  it('takes no press and moves nothing while the HUD is hidden', () => {
    const h = harness()
    h.hud.setState({ ...BASE, dataNotices: NOTICES })
    expect(h.hud.noticeBarDrop()).toBeGreaterThan(0)
    const [bar] = h.hud.noticeTargets()
    // The loading scene hides the HUD, and its children with it.
    h.hud.mesh.visible = false
    expect(h.hud.noticeTargets()).toEqual([])
    expect(h.hud.noticeBarDrop()).toBe(0)
    h.tap(bar)
    expect(h.actions).toEqual([])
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
    expect(h.hud.noticeBarDrop()).toBe(0)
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

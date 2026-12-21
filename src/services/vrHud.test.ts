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
import { layoutVolumeStrip, type VrVolumeControl, type VrVolumeStripState } from './vrVolumeStrip'
import { createSeenMemory, DATA_NOTICE_VR_SEEN_STORAGE_KEY, type SeenMemory } from '../ui/dataNoticeUI'
import type { VrBrowseHandle } from './vrBrowse'
import type { VrTourControlsHandle } from './vrTourControls'
import type { VrTourOverlayHandle } from './vrTourOverlay'

let clears = 0
/** What the canvases wrote, in order: the text, where, and in what font. */
let written: Array<{ text: string; y: number; font: string; maxWidth?: number }> = []

/** Answers every method with a no-op, counting `clearRect` (one per
 *  redraw of a canvas). */
function permissive2dContext(): CanvasRenderingContext2D {
  const props: Record<PropertyKey, unknown> = {}
  return new Proxy(props, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (prop === 'measureText') return () => ({ width: 40 })
      if (prop === 'clearRect') return () => { clears++ }
      if (prop === 'fillText') return (text: string, _x: number, y: number, maxWidth?: number) => { written.push({ text, y, font: String(target.font), maxWidth }) }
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

/** From the HUD's centre to its Exit VR button. */
const EXIT_DX = 0.25

const BASE: VrHudState = {
  datasetTitle: 'HRRR Smoke',
  isPlaying: false,
  hasVideo: false,
  isMuted: true,
  panelCount: 1,
  primaryIndex: 0,
  browseOpen: false,
}

/** Every wording already met, so the panel opens only when pressed. */
const ALL_SEEN: SeenMemory = { has: () => true, mark: () => {} }

function harness(options: { browseOverPanel?: boolean; seen?: SeenMemory; globeBehind?: boolean } = {}) {
  const controllers = [new THREE.Group(), new THREE.Group()]
  // The thumbstick, as a Quest controller reports it: axes 2 and 3.
  const axes = [0, 0, 0, 0]
  const renderer = {
    xr: {
      getController: (i: number) => controllers[i],
      getControllerGrip: () => new THREE.Group(),
      getSession: () => ({}),
    },
  } as unknown as THREE.WebGLRenderer

  const hud: VrHudHandle = createVrHud(THREE, { seenNotices: options.seen ?? ALL_SEEN })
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

  // A globe behind the HUD and above it, as a session stands one, where
  // a ray through the volume strip's reading bar would meet it.
  const globe = options.globeBehind
    ? new THREE.Mesh(new THREE.SphereGeometry(0.5, 32, 16), new THREE.MeshBasicMaterial())
    : new THREE.Mesh()
  globe.position.set(0, 0.3, -2.5)
  globe.updateMatrixWorld(true)
  const ctx: VrInteractionContext = {
    scene: new THREE.Scene(),
    globe,
    getAllGlobes: () => (options.globeBehind ? [globe] : []),
    panelAnchor: new THREE.Vector3(),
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
  const interaction = createVrInteraction(THREE, StubControllerModelFactory as unknown as typeof XRControllerModelFactory, ctx)
  const controller = controllers[0]
  controller.dispatchEvent({ type: 'connected', data: { targetRayMode: 'tracked-pointer', gamepad: { axes } } as unknown as XRInputSource } as never)

  const forward = new THREE.Vector3(0, 0, -1)
  const target = new THREE.Vector3()
  /** Aim a controller (the first by default) at a point. */
  const aimAt = (point: THREE.Vector3, which = 0) => {
    controllers[which].quaternion.setFromUnitVectors(forward, target.copy(point).normalize())
    controllers[which].updateMatrixWorld()
  }
  return {
    hud,
    actions,
    axes,
    interaction,
    controller: controllers[0],
    globe: ctx.globe,
    aimAt,
    /** Press and release where the controller aims. */
    press() {
      controller.dispatchEvent({ type: 'selectstart' } as never)
      controller.dispatchEvent({ type: 'selectend' } as never)
    },
    /** Aim just off a mesh's centre and press and release there. Off
     *  it, because a plane's centre lies on the edge its two triangles
     *  share, where a ray can pass between them. */
    tap(mesh: THREE.Object3D, dx = 0) {
      mesh.getWorldPosition(target)
      target.x += 0.013 + dx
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
  written = []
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

  it('counts a notice press as a notice tap, and a HUD button press as a HUD tap', () => {
    localStorage.clear()
    resetForTests()
    __resetVrInteractionThrottleForTests()
    setTier('research')
    try {
      const h = harness()
      h.hud.setState({ ...BASE, dataNotices: NOTICES })
      h.tap(h.hud.noticeTargets()[0])
      h.tap(h.hud.noticeTargets()[1])
      // Exit VR, at the HUD's end: u 0.82 to 1 of its 0.6 m.
      h.tap(h.hud.mesh, EXIT_DX)
      const gestures = __peek().flatMap(e => (e.event_type === 'vr_interaction' ? [e.gesture] : []))
      expect(h.actions).toEqual(['notice', 'notice-next', 'exit-vr'])
      expect(gestures).toEqual(['notice_tap', 'notice_tap', 'hud_tap'])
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
    // Nor its own buttons: Exit VR, unseen under the loading scene.
    h.tap(h.hud.mesh, EXIT_DX)
    expect(h.actions).toEqual([])
    h.hud.mesh.visible = true
    h.tap(h.hud.mesh, EXIT_DX)
    expect(h.actions).toEqual(['exit-vr'])
  })

  it('opens the notice by itself once the loading scene lifts, the first time it is met in VR', () => {
    const store = new Map<string, string>()
    const seen = createSeenMemory({ getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value) } }, DATA_NOTICE_VR_SEEN_STORAGE_KEY)
    const h = harness({ seen })
    // The session hides the HUD under the loading scene, then sets its state.
    h.hud.mesh.visible = false
    h.hud.setState({ ...BASE, dataNotices: NOTICES })
    expect(seen.has(NOTICES[0]!.wordingKey)).toBe(false)
    h.hud.mesh.visible = true
    h.hud.setState({ ...BASE, dataNotices: NOTICES })
    const [bar, panel] = h.hud.noticeTargets()
    expect(panel).toBeDefined()
    expect(seen.has(NOTICES[0]!.wordingKey)).toBe(true)
    // A press on it closes it, as on a panel the visitor opened.
    h.tap(panel)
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
    expect(h.hud.noticeBarDrop()).toBe(0)
  })

  it('narrows a long value readout rather than cutting its end', () => {
    // The end of a reading is its units or its "or no data"; an ellipsis
    // there would leave "< 4.7 µg m-…".
    const hud = createVrHud(THREE)
    written = []
    hud.setState({ ...BASE, probeReadout: '< 4.7 µg m-3 or no data' })
    const line = written.find(w => w.text === '< 4.7 µg m-3 or no data')
    expect(line).toBeDefined()
    expect(line!.maxWidth).toBeGreaterThan(0)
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

describe('VR HUD volume reading bar (Phase 3d)', () => {
  const ALL_ON = { 'heights-down': true, 'heights-up': true, 'opacity-down': true, 'opacity-up': true }
  const LABEL: VrVolumeStripState = { heights: 'Heights ×50 · 0–12 km', opacity: 'Opacity ×1', enabled: ALL_ON }
  const READING = { value: '42 ug m-3', level: '2.5 km above ground' }
  const bar = (hud: VrHudHandle) => hud.mesh.getObjectByName('vr-volume-reading') as THREE.Mesh

  it('draws the reading on a bar of its own, and leaves the title, the surface readout and the notice where they were', () => {
    const hud = createVrHud(THREE)
    hud.setState({ ...BASE, probeReadout: '3 kg m-2' })
    const titleWas = written.find(w => w.text === 'HRRR Smoke')!.y
    hud.setState({ ...BASE, probeReadout: '3 kg m-2', volume: LABEL })
    written = []
    hud.setState({ ...BASE, probeReadout: '3 kg m-2', volume: LABEL, volumeReadout: READING })
    const value = written.find(w => w.text === READING.value)!
    const level = written.find(w => w.text === READING.level)!
    expect(value.y).toBeLessThan(level.y)
    // The number in the readout's fixed pitch, the height in prose, and
    // neither under Meta's 14 sp minimum at the HUD's distance.
    expect(value.font).toContain('56px')
    expect(value.font).toContain('monospace')
    expect(level.font).toContain('52px')
    expect(level.font).not.toContain('monospace')
    // The bar is the strip's: the HUD did not redraw for the reading.
    expect(written.some(w => w.text === 'HRRR Smoke')).toBe(false)
    written = []
    hud.setState({ ...BASE, notice: 'Data not loaded', volume: LABEL, volumeReadout: { unavailable: '3D value not available here' } })
    expect(written.find(w => w.text === 'HRRR Smoke')!.y).toBe(titleWas)
    expect(written.some(w => w.text === 'Data not loaded')).toBe(true)
    expect(written.some(w => w.text === '3D value not available here')).toBe(true)
  })

  it('keeps the title still while the strip shows, as a ray hands the readout between the bar and the HUD', () => {
    const hud = createVrHud(THREE)
    const titleAt = (state: VrHudState) => {
      written = []
      hud.setState(state)
      return written.find(w => w.text === 'HRRR Smoke')?.y
    }
    const centred = titleAt(BASE)
    const lifted = titleAt({ ...BASE, probeReadout: '3 kg m-2' })
    expect(lifted).toBeLessThan(centred!)
    // With a volume, lifted whether or not the surface reads.
    expect(titleAt({ ...BASE, volume: LABEL, volumeReadout: READING })).toBe(lifted)
    expect(titleAt({ ...BASE, volume: LABEL, volumeReadout: { hint: 'h' }, probeReadout: '3 kg m-2' })).toBe(lifted)
    // No redraw at all when only the surface's readout comes and goes there.
    expect(titleAt({ ...BASE, volume: LABEL, volumeReadout: { hint: 'h' }, probeReadout: '3 kg m-2' })).toBeUndefined()
    // And centred again once the volume goes.
    expect(titleAt(BASE)).toBe(centred)
  })

  it('stands above the controls whenever they show, and takes the strip up with it', () => {
    const hud = createVrHud(THREE)
    hud.setState({ ...BASE, volume: LABEL, volumeReadout: { hint: 'Point at the 3D layer to read its value' } })
    const strip = hud.mesh.getObjectByName('vr-volume-strip') as THREE.Mesh
    const stripH = (strip.geometry as THREE.PlaneGeometry).parameters.height
    const barH = (bar(hud).geometry as THREE.PlaneGeometry).parameters.height
    expect(bar(hud).parent).toBe(strip)
    expect(bar(hud).position.y - barH / 2).toBeGreaterThan(stripH / 2)
    // 9.4 cm, two lines of at least 48 px.
    expect(barH).toBeCloseTo(160 / (1024 / 0.6), 9)
    expect(hud.stripRise()).toBeCloseTo(strip.position.y + bar(hud).position.y + barH / 2 - 0.15 / 2, 9)
    expect(hud.volumeTargets()).toEqual([strip, bar(hud)])
    hud.setState({ ...BASE, volume: null, volumeReadout: READING })
    expect(hud.stripRise()).toBe(0)
    expect(hud.volumeTargets()).toEqual([])
  })

  it('redraws the bar when the reading changes, and nothing else', () => {
    const hud = createVrHud(THREE)
    hud.setState({ ...BASE, volume: LABEL, volumeReadout: READING })
    const before = clears
    hud.setState({ ...BASE, volume: LABEL, volumeReadout: { ...READING } })
    expect(clears).toBe(before)
    hud.setState({ ...BASE, volume: LABEL, volumeReadout: { ...READING, level: '3 km above ground' } })
    expect(clears).toBe(before + 1)
    hud.setState({ ...BASE, volume: LABEL, volumeReadout: { unavailable: '3D value not available here' } })
    expect(clears).toBe(before + 2)
    hud.setState({ ...BASE, volume: LABEL, volumeReadout: { hint: 'Point at the 3D layer to read its value' } })
    expect(clears).toBe(before + 3)
  })

  it('stops a ray: a press on it grabs nothing, the stick does nothing, and the ray reads nothing', () => {
    const h = harness({ globeBehind: true })
    h.hud.setState({ ...BASE, volume: LABEL, volumeReadout: READING })
    const frame = () => h.interaction.update(1 / 72)
    const start = () => h.controller.dispatchEvent({ type: 'selectstart' } as never)
    const end = () => h.controller.dispatchEvent({ type: 'selectend' } as never)
    const pushStick = () => {
      h.axes[3] = 0
      frame()
      h.axes[3] = -1
      frame()
      frame()
    }
    // Over the bar, the globe stands behind it.
    const onBar = bar(h.hud).getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0.013, 0.007, 0))
    const offPanels = new THREE.Vector3(0, 0.75, -2.5)
    // Off every panel, on the globe: open, grabbed by a press, zoomed by
    // the stick.
    h.aimAt(offPanels)
    frame()
    expect(h.interaction.openRays()).toHaveLength(1)
    start()
    expect(h.interaction.isHolding()).toBe(true)
    end()
    pushStick()
    const zoomed = h.globe.scale.x
    expect(zoomed).not.toBe(1)
    // On the bar: none of that.
    h.aimAt(onBar)
    h.axes[3] = 0
    frame()
    expect(h.interaction.openRays()).toHaveLength(0)
    start()
    expect(h.interaction.isHolding()).toBe(false)
    end()
    pushStick()
    expect(h.globe.scale.x).toBe(zoomed)
    expect(h.actions).toEqual([])
    const hit = { object: bar(h.hud), uv: { x: 0.13, y: 0.5 } }
    expect(h.hud.hitTestVolume(hit)).toBeNull()
    expect(h.hud.volumeGroupAt(hit)).toBeNull()
  })

  it('says when a ray is on the bar, so the session keeps the reading up', () => {
    const h = harness()
    h.hud.setState({ ...BASE, volume: LABEL, volumeReadout: READING })
    h.aimAt(bar(h.hud).getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0.013, 0.007, 0)))
    h.interaction.update(1 / 72)
    expect(h.hud.volumeReadingAimed()).toBe(true)
    h.aimAt(new THREE.Vector3(0, 2, -1))
    h.interaction.update(1 / 72)
    expect(h.hud.volumeReadingAimed()).toBe(false)
  })

  it('does not count a controller that has lost its pose on the bar', () => {
    const h = harness()
    h.hud.setState({ ...BASE, volume: LABEL, volumeReadout: READING })
    h.aimAt(bar(h.hud).getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0.013, 0.007, 0)))
    h.interaction.update(1 / 72)
    expect(h.hud.volumeReadingAimed()).toBe(true)
    // Tracking lost where it stood: its last pose still points at the bar.
    h.controller.visible = false
    h.interaction.update(1 / 72)
    expect(h.hud.volumeReadingAimed()).toBe(false)
    h.controller.visible = true
    h.interaction.update(1 / 72)
    expect(h.hud.volumeReadingAimed()).toBe(true)
  })
})

describe('VR HUD volume strip', () => {
  const ALL_ON = { 'heights-down': true, 'heights-up': true, 'opacity-down': true, 'opacity-up': true }
  const LABEL: VrVolumeStripState = { heights: 'Heights ×50 · 0–12 km', opacity: 'Opacity ×1', enabled: ALL_ON }
  const strip = (hud: VrHudHandle) => hud.mesh.getObjectByName('vr-volume-strip')!
  /** The bottom edge of the notice's open text panel, in HUD space. */
  function panelBottom(hud: VrHudHandle): number {
    const [, panel] = hud.noticeTargets()
    const geometry = (panel as THREE.Mesh).geometry as THREE.PlaneGeometry
    return panel.position.y - geometry.parameters.height / 2
  }
  /** The top of the strip's reading bar, the highest thing on it. */
  function stripTop(hud: VrHudHandle): number {
    const s = strip(hud) as THREE.Mesh
    const r = s.getObjectByName('vr-volume-reading') as THREE.Mesh
    return s.position.y + r.position.y + (r.geometry as THREE.PlaneGeometry).parameters.height / 2
  }

  it('shows the disclosure above the HUD while a volume shows, and hides it after', () => {
    const hud = createVrHud(THREE)
    expect(strip(hud).visible).toBe(false)
    hud.setState({ ...BASE, volume: LABEL })
    expect(strip(hud).visible).toBe(true)
    expect(stripTop(hud)).toBeGreaterThan(0.15 / 2)
    hud.setState({ ...BASE, volume: null })
    expect(strip(hud).visible).toBe(false)
  })

  it('redraws the strip only when its words change', () => {
    const hud = createVrHud(THREE)
    hud.setState({ ...BASE, volume: LABEL })
    const before = clears
    hud.setState({ ...BASE, volume: LABEL, probeReadout: '3 kg m-2' })
    // The HUD redrew for the readout; the strip did not.
    expect(clears).toBe(before + 1)
    hud.setState({ ...BASE, volume: { ...LABEL, heights: 'Heights ×10 · 0–12 km' }, probeReadout: '3 kg m-2' })
    expect(clears).toBe(before + 2)
  })

  it("opens the notice's text above the strip, not over it", () => {
    const h = harness()
    h.hud.setState({ ...BASE, dataNotices: NOTICES })
    h.hud.toggleNotice()
    const without = panelBottom(h.hud)
    h.hud.setState({ ...BASE, dataNotices: NOTICES, volume: LABEL })
    expect(panelBottom(h.hud)).toBeGreaterThan(stripTop(h.hud))
    expect(panelBottom(h.hud)).toBeGreaterThan(without)
    // And back down when the volume goes.
    h.hud.setState({ ...BASE, dataNotices: NOTICES, volume: null })
    expect(panelBottom(h.hud)).toBeCloseTo(without, 9)
  })

  it("raises the session's floor for the text by as much as the strip rises, as the Place button is", () => {
    const h = harness()
    h.hud.setState({ ...BASE, dataNotices: NOTICES })
    h.hud.toggleNotice()
    expect(h.hud.stripRise()).toBe(0)
    h.hud.setNoticePanelFloor(0.2)
    expect(panelBottom(h.hud)).toBeCloseTo(0.2, 9)
    h.hud.setState({ ...BASE, dataNotices: NOTICES, volume: LABEL })
    const rise = h.hud.stripRise()
    expect(rise).toBeGreaterThan(0)
    expect(stripTop(h.hud)).toBeCloseTo(0.15 / 2 + rise, 9)
    expect(panelBottom(h.hud)).toBeCloseTo(0.2 + rise, 9)
    // With no floor asked for, the strip's own.
    h.hud.setNoticePanelFloor(0)
    expect(panelBottom(h.hud)).toBeGreaterThan(stripTop(h.hud))
    expect(panelBottom(h.hud)).toBeLessThan(0.2 + rise)
  })
})

describe('VR HUD volume strip controls', () => {
  const ALL_ON = { 'heights-down': true, 'heights-up': true, 'opacity-down': true, 'opacity-up': true }
  const STATE: VrVolumeStripState = { heights: 'Heights ×50 · 0–12 km', opacity: 'Opacity ×1', enabled: ALL_ON }
  /** A button's centre in world space, as the strip lays it out with
   *  the stub canvas's measure (40 px for any text). */
  function buttonPoint(hud: VrHudHandle, control: VrVolumeControl, state = STATE): THREE.Vector3 {
    const mesh = hud.mesh.getObjectByName('vr-volume-strip') as THREE.Mesh
    const { width, height } = (mesh.geometry as THREE.PlaneGeometry).parameters
    const l = layoutVolumeStrip(() => 40, state)
    const r = l.buttons[control]
    const u = (r.x + r.w / 2) / 1024
    const v = 1 - (r.y + r.h / 2) / l.groups.heights.h
    mesh.updateMatrixWorld(true)
    return mesh.localToWorld(new THREE.Vector3((u - 0.5) * width, (v - 0.5) * height, 0))
  }
  /** One XR frame: the thumbstick polls, then the ray updates. */
  const frame = (h: ReturnType<typeof harness>) => h.interaction.update(1 / 72)

  it('steps each half on a press on its buttons', () => {
    const h = harness()
    h.hud.setState({ ...BASE, volume: STATE })
    const controls: VrVolumeControl[] = ['heights-down', 'heights-up', 'opacity-down', 'opacity-up']
    for (const c of controls) {
      h.aimAt(buttonPoint(h.hud, c))
      h.press()
    }
    expect(h.actions).toEqual(controls.map(c => `volume-${c}`))
  })

  it('keeps a press on the strip where it draws over the browse panel, and a press on a dimmed button does nothing', () => {
    const h = harness({ browseOverPanel: true })
    const state = { ...STATE, enabled: { ...ALL_ON, 'heights-up': false } }
    h.hud.setState({ ...BASE, volume: state })
    h.aimAt(buttonPoint(h.hud, 'heights-down', state))
    h.press()
    // A dimmed button takes the press: it reaches neither the volume
    // nor the browse panel behind it.
    h.aimAt(buttonPoint(h.hud, 'heights-up', state))
    h.press()
    expect(h.actions).toEqual(['volume-heights-down'])
  })

  it('steps the half the ray is on with the thumbstick, once a push and again while held', () => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const h = harness()
    h.hud.setState({ ...BASE, volume: STATE })
    h.aimAt(buttonPoint(h.hud, 'opacity-down'))
    frame(h)
    // A light push, within the threshold, steps nothing.
    h.axes[3] = -0.4
    frame(h)
    expect(h.actions).toEqual([])
    // Forward steps up, once.
    h.axes[3] = -1
    frame(h)
    frame(h)
    expect(h.actions).toEqual(['volume-opacity-up'])
    // Held, it repeats.
    now += 500
    frame(h)
    expect(h.actions).toEqual(['volume-opacity-up', 'volume-opacity-up'])
    // Back to rest and pulled: down at once.
    h.axes[3] = 0
    frame(h)
    h.axes[3] = 1
    frame(h)
    expect(h.actions).toEqual(['volume-opacity-up', 'volume-opacity-up', 'volume-opacity-down'])
  })

  it('leaves the thumbstick to zoom when the ray is off the strip', () => {
    const h = harness()
    h.hud.setState({ ...BASE, volume: STATE })
    h.aimAt(new THREE.Vector3(0, -2, -1))
    frame(h)
    h.axes[3] = -1
    frame(h)
    frame(h)
    expect(h.actions).toEqual([])
    expect(h.globe.scale.x).toBeGreaterThan(1)
  })

  it('keeps zooming, and steps nothing, when a held zoom drifts onto the strip', () => {
    const h = harness()
    h.hud.setState({ ...BASE, volume: STATE })
    h.aimAt(new THREE.Vector3(0, -2, -1))
    frame(h)
    h.axes[3] = -1
    frame(h)
    const zoomed = h.globe.scale.x
    expect(zoomed).toBeGreaterThan(1)
    h.aimAt(buttonPoint(h.hud, 'heights-up'))
    frame(h)
    frame(h)
    expect(h.actions).toEqual([])
    expect(h.globe.scale.x).toBeGreaterThan(zoomed)
    // Released and pushed again on the strip, it steps.
    h.axes[3] = 0
    frame(h)
    h.axes[3] = -1
    frame(h)
    expect(h.actions).toEqual(['volume-heights-up'])
  })

  it('steps when the ray reaches the strip in the same frame as the push', () => {
    const h = harness()
    h.hud.setState({ ...BASE, volume: STATE })
    h.aimAt(new THREE.Vector3(0, -2, -1))
    frame(h)
    // No frame in between: last frame's dot was off the strip.
    h.aimAt(buttonPoint(h.hud, 'opacity-up'))
    h.axes[3] = -1
    frame(h)
    expect(h.actions).toEqual(['volume-opacity-up'])
    expect(h.globe.scale.x).toBe(1)
  })

  it('does not zoom when a held step slips off the strip', () => {
    const h = harness()
    h.hud.setState({ ...BASE, volume: STATE })
    h.aimAt(buttonPoint(h.hud, 'heights-up'))
    frame(h)
    h.axes[3] = -1
    frame(h)
    expect(h.actions).toEqual(['volume-heights-up'])
    h.aimAt(new THREE.Vector3(0, -2, -1))
    frame(h)
    frame(h)
    expect(h.globe.scale.x).toBe(1)
    expect(h.actions).toEqual(['volume-heights-up'])
  })

  it('lights the button under each ray, so either hand sees what it will press', () => {
    const h = harness()
    h.hud.setState({ ...BASE, volume: STATE })
    const hover = vi.spyOn(h.hud, 'hoverVolume')
    h.aimAt(buttonPoint(h.hud, 'heights-up'), 0)
    h.aimAt(buttonPoint(h.hud, 'opacity-down'), 1)
    frame(h)
    const hits = hover.mock.calls.at(-1)![0]
    expect(hits.map(hit => h.hud.hitTestVolume(hit))).toEqual(['volume-heights-up', 'volume-opacity-down'])
    // And none once the HUD hides.
    h.hud.mesh.visible = false
    frame(h)
    expect(hover.mock.calls.at(-1)![0]).toEqual([])
  })

  it('counts a press on the strip as one HUD tap, and a thumbstick step as nothing', () => {
    localStorage.clear()
    resetForTests()
    __resetVrInteractionThrottleForTests()
    setTier('research')
    try {
      const h = harness()
      h.hud.setState({ ...BASE, volume: STATE })
      h.aimAt(buttonPoint(h.hud, 'heights-up'))
      h.press()
      frame(h)
      h.axes[3] = -1
      frame(h)
      expect(h.actions).toEqual(['volume-heights-up', 'volume-heights-up'])
      const vr = __peek().filter(e => e.event_type === 'vr_interaction')
      expect(vr).toHaveLength(1)
      expect(vr[0]).toMatchObject({ gesture: 'hud_tap' })
    } finally {
      resetForTests()
      __resetVrInteractionThrottleForTests()
      localStorage.clear()
    }
  })
})

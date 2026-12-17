// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * VR controller interaction layer.
 *
 * Wires the two XR controllers' input events (trigger = `select`,
 * grip = `squeeze`, thumbstick via gamepad API) into the semantic
 * actions the scene cares about:
 *
 *   - Trigger-drag while pointing at the globe  → rotate the globe
 *   - Trigger-click on a HUD button             → fire the HUD action
 *   - Grip press on either controller           → exit VR
 *   - Thumbstick Y on either controller         → zoom the globe
 *
 * The module is intentionally decoupled from session management:
 * `vrSession.ts` calls `update()` every frame, and receives
 * `onExit()` when the user asks out. All scene/mesh references come
 * in through the context so this can be re-used for the multi-globe
 * Phase 2.5 work without changing its internals.
 *
 * See {@link file://./../../docs/VR_INVESTIGATION_PLAN.md VR_INVESTIGATION_PLAN.md}.
 */

import type * as THREE from 'three'
import type { XRControllerModelFactory } from 'three/examples/jsm/webxr/XRControllerModelFactory.js'
import type { VrHudAction, VrHudHandle } from './vrHud'
import type { VrVolumeControlGroup } from './vrVolumeStrip'
import type { VrBrowseAction, VrBrowseHandle } from './vrBrowse'
import type { VrPlacementHandle } from './vrPlacement'
import type { VrTourControlsAction, VrTourControlsHandle } from './vrTourControls'
import type { VrTourInteractiveAction, VrTourOverlayHandle } from './vrTourOverlay'
import { MAX_GLOBE_SCALE, MIN_GLOBE_SCALE } from './vrScene'
import { logger } from '../utils/logger'
import { emit } from '../analytics'
import { t } from '../i18n'
import type { VrGesture } from '../types'

/** Per-gesture rate cap. Tier B `vr_interaction` events fire once
 * per discrete gesture (drag release, pinch release, flick start,
 * thumbstick-zoom release, hud tap, notice tap), but a user with twitchy
 * controllers can produce many in quick succession. Cap each
 * gesture type independently so a flurry of one type doesn't
 * starve the others off the wire. */
export const VR_INTERACTION_MAX_PER_MINUTE = 30
const VR_INTERACTION_WINDOW_MS = 60_000
const vrInteractionTimes = new Map<VrGesture, number[]>()

/** Emit a `vr_interaction` event if the per-gesture throttle
 * permits. Magnitude semantics vary per gesture (see emit sites)
 * but always rounded to 2 decimals so the wire stays narrow.
 *
 * Exported for tests; production callers should reach for it via
 * the gesture-specific emit sites in this file. */
export function emitVrInteraction(gesture: VrGesture, magnitude: number): void {
  const now = Date.now()
  let times = vrInteractionTimes.get(gesture)
  if (!times) {
    times = []
    vrInteractionTimes.set(gesture, times)
  }
  // Drop expired entries from the front of the window.
  const cutoff = now - VR_INTERACTION_WINDOW_MS
  while (times.length > 0 && times[0] < cutoff) times.shift()
  if (times.length >= VR_INTERACTION_MAX_PER_MINUTE) return
  times.push(now)
  emit({
    event_type: 'vr_interaction',
    gesture,
    magnitude: Math.round(magnitude * 100) / 100,
  })
}

/** Test-only — clears the throttle state so consecutive tests
 * don't leak emit counts between cases. */
export function __resetVrInteractionThrottleForTests(): void {
  vrInteractionTimes.clear()
}

/**
 * Strict payload-level equality for browse actions. The selectstart
 * / selectend click semantics require the "armed" action and the
 * action under the ray at release to match exactly — comparing
 * `kind` alone would fire the wrong dataset / category if the user
 * pressed on card A, slid to card B, and released. Kind-only
 * matching was the original Phase 3 stub; this tightens to per-
 * variant payload checks. `close` has no payload, so kind is enough.
 */
function browseActionsEqual(a: VrBrowseAction, b: VrBrowseAction): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'select' && b.kind === 'select') return a.datasetId === b.datasetId
  if (a.kind === 'category' && b.kind === 'category') return a.category === b.category
  return true // kind === 'close' — no payload to compare
}

/**
 * Thumbstick reading below this magnitude is treated as zero. Quest
 * thumbsticks rest slightly off-center; without a deadzone the globe
 * creeps when the user isn't touching anything.
 */
const THUMBSTICK_DEADZONE = 0.15

/** How far the thumbstick must be pushed, over the volume strip, to step
 *  the volume: well past the deadzone, so a stick drifting off rest
 *  does not step it. */
const VOLUME_STEP_THRESHOLD = 0.6
/** A held thumbstick over the volume strip steps again this often, ms:
 *  slow enough to read the factor between steps. */
const VOLUME_STEP_REPEAT_MS = 450

/**
 * Zoom rate at full-deflection — scale factor multiplier per second.
 *
 * At 2.5 it takes ~1 s at full thumbstick to cross half the
 * MIN→MAX range, which testers reported feels responsive without
 * being twitchy. The previous value of 1.3 took ~3.5 s for the same
 * range — called "slightly slow" on-headset.
 */
const ZOOM_RATE_PER_SECOND = 2.5

/**
 * Multiplier applied to every rotation delta (single-hand and
 * two-hand). On-headset feedback called the rotation "slow…
 * doesn't quite keep up with the controllers". The native rotation
 * rates are geometry-bound (surface-pinned) or input-bound
 * (rigid-body): both can produce sub-1:1 globe rotation per unit
 * of physical motion, which feels sluggish.
 *
 * 2.0 doubles the rotation produced per unit of input. Trade-off:
 * surface-pinning becomes approximate (the grab point drifts under
 * the ray during fast drags) but the rotation amount feels closer
 * to the user's expectation of "the globe matches my motion". If
 * 2.0 still feels slow, try 3.0; if it overshoots, drop to 1.5.
 */
const ROTATION_SENSITIVITY = 2.0
/**
 * How far the hands may turn from a two-hand grab's start before the
 * start is re-taken (the turn so far kept): a quarter turn, well short
 * of the half turn where a quaternion's short way round flips sides.
 * Below it a twist is measured from the start, so hands brought back
 * bring the globe back.
 */
const TWIST_REANCHOR_RAD = Math.PI / 2

/**
 * Inertia parameters — match the 2D MapLibre "flick the globe and it
 * keeps spinning" feel.
 *
 * - `MIN_INERTIA_SPEED`: kick-off threshold (rad/s). Slow drags below
 *   this produce no inertia (no annoying micro-spins after a careful
 *   release). Also serves as the stop threshold — inertia ends when
 *   decayed velocity drops below it.
 * - `INERTIA_TIME_CONSTANT`: exponential decay τ in seconds. Velocity
 *   decays to 37 % at 1τ, 13 % at 2τ, 5 % at 3τ.
 * - `VELOCITY_SMOOTHING_ALPHA`: how much the per-frame measured
 *   velocity contributes to the running average. Lower = more
 *   smoothing, less jitter, but also more lag in capturing a flick.
 *
 * Tuning history:
 *   - τ=1.5 s, min=0.5 → spins lasted ~3.5 s. On-headset feedback:
 *     "stops should be a little snappier".
 *   - τ=0.7 s, min=1.0 → confident flicks last ~1 s, casual drags
 *     decay almost immediately. Current values.
 */
const MIN_INERTIA_SPEED = 1.0
const INERTIA_TIME_CONSTANT = 0.7
const VELOCITY_SMOOTHING_ALPHA = 0.4

/**
 * Length of the visible controller ray in metres. Matches the
 * Three.js WebXR examples' convention.
 */
const RAY_LENGTH = 5

export interface VrInteractionContext {
  scene: THREE.Scene
  /** Primary globe — scene slot 0. Drives rotation + surface-pinned raycast. */
  globe: THREE.Mesh
  /**
   * Every globe in the current layout (primary + secondaries). Used
   * for multi-globe hit-testing so grab/rotate picks up whichever
   * globe the controller is pointing at — the surface-pinned drag
   * math needs the hit globe's position as the pivot. For a 1-globe
   * session this is just `[globe]`. Function (not a snapshot) so
   * panel-count changes mid-session are reflected without
   * re-creating the interaction handle.
   */
  getAllGlobes: () => THREE.Mesh[]
  /**
   * Where the panels hang from: the globe's home, which stays put when
   * the globe grows away past 1× (`vrGlobeView.ts`). A dragged tour
   * overlay keeps its offset from here.
   */
  panelAnchor: THREE.Vector3
  hud: VrHudHandle
  /** In-VR dataset browse panel. */
  browse: VrBrowseHandle
  /** In-VR tour control strip — visible only while a tour is active. */
  tourControls: VrTourControlsHandle
  /** Tour overlay manager — exposes interactive meshes (currently question panels) for controller raycast. */
  tourOverlay: VrTourOverlayHandle
  /** AR-only spatial placement. Null in VR mode or when hit-test isn't available. */
  placement: VrPlacementHandle | null
  renderer: THREE.WebGLRenderer
  /** Fired when the user taps a HUD button. */
  onHudAction: (action: VrHudAction) => void
  /** Fired when the user interacts with the browse panel (close / select dataset). */
  onBrowseAction: (action: VrBrowseAction) => void
  /** Fired when the user taps a tour-control button (prev/play-pause/next/stop). */
  onTourAction: (action: VrTourControlsAction) => void
  /** Fired when the user taps the floating Place button — caller toggles Place mode. */
  onPlaceButton: () => void
  /** Fired when the user pulls trigger while in Place mode — caller anchors the globe. */
  onPlaceConfirm: () => void
  /** Fired when the user squeezes the grip — caller ends the session. */
  onExit: () => void
  /**
   * Fired when globe manipulation settles: trigger-drag release
   * (to idle, not inertia), two-hand pinch release, flick-inertia
   * decay stop, or thumbstick-zoom release. Caller computes the
   * gaze-to-globe lat/lon and emits `camera_settled` with
   * `projection='vr'|'ar'`. The per-session throttle in
   * `analytics/camera.ts` rate-limits the emit across 2D + VR.
   */
  onCameraSettled?: () => void
}

export interface VrInteractionHandle {
  /** Drive per-frame polling (thumbstick zoom, drag tracking). */
  update(deltaSeconds: number): void
  /**
   * Mesh-local UV under whichever controller is currently aimed at a
   * globe, or null when neither is. Drives the data-encoded value
   * readout — the in-VR equivalent of the 2D globe's pointer position.
   *
   * Raycasts on demand rather than caching per frame, because the only
   * caller is the readout and it is already throttled by the HUD's own
   * update cadence.
   */
  globeHoverUv(): { x: number; y: number } | null
  /**
   * The world-space rays of the controllers whose ray ends on no panel:
   * on the primary globe, or on nothing at all, since a volume's smoke
   * stands off the globe's surface and past its limb, where a ray meets
   * no mesh. What the volume readout reads along (Phase 3d,
   * `docs/VOLUMETRIC_DATA_PLAN.md` Part 5). In controller order, as
   * `globeHoverUv` takes them, and as of the last `update`. A controller
   * that is not tracked, or whose ray ends on a panel (which draws over
   * the smoke) or on a secondary globe, has none. The rays are the
   * handle's own and are overwritten by the next `update`.
   */
  openRays(): readonly THREE.Ray[]
  /**
   * The primary globe's point (mesh UV) where the first of `openRays`
   * that ends on it does, or null where none does, as of the last
   * `update`. While a volume is drawn the surface's readout reads here
   * rather than at `globeHoverUv`, so it follows the rays the volume's
   * reads along: not through a panel the ray's dot is on (the HUD's
   * open middle, which a press passes through), nor on a secondary
   * globe. The point is the handle's own, overwritten by the next
   * `update`.
   */
  openGlobeUv(): { x: number; y: number } | null
  /**
   * Whether the viewer has hold of the globe: a grab, a pinch, or a
   * thumbstick zoom. Not a spin coasting from one, which nobody is
   * holding. The host's fly-tos give way while this is true, checked
   * every frame, so one started mid-gesture gives way too.
   */
  isHolding(): boolean
  /** Stop a spin coasting from a released grab, where there is one: a
   *  fly-to takes the globe, and a coast left running would carry it
   *  off its target once the flight ends. */
  endCoast(): void
  dispose(): void
}

/**
 * Rotation mode — mutually-exclusive union of the three states the
 * globe can be in based on how many triggers are on the globe:
 *
 * - `idle` — no rotation happening
 * - `single` — one trigger on globe; surface-pinned raycast drag.
 *   Lateral controller motion rotates the globe because the grab
 *   point stays pinned under the current ray. Matches MapLibre's
 *   "drag the surface under your cursor" feel.
 * - `two-hand` — both triggers on globe; mobile-style pinch +
 *   rigid-body rotate. Distance between controllers scales the
 *   globe; orientation is built from the axis between the hands
 *   plus the average of their up-vectors, giving a full 3-DoF
 *   rotation that includes wrist-roll / twist around the
 *   connecting axis. See `computeTwoHandOrientation` for the math.
 *
 * Transitions recapture the baseline so switching modes never
 * introduces drift. Thumbstick zoom is active in `idle` + `single`
 * but suppressed in `two-hand` because pinch already handles zoom
 * and the two inputs would fight.
 */
type RotationMode =
  | { kind: 'idle' }
  | {
      kind: 'single'
      index: 0 | 1
      /** The specific globe mesh the user grabbed — may be any globe in the arc. */
      grabbedGlobe: THREE.Mesh
      /** Unit vector from globe center to grabbed surface point, world-space. */
      worldGrabDir: THREE.Vector3
      /** Globe quaternion when the single drag began. */
      globeStartQuat: THREE.Quaternion
    }
  | {
      kind: 'two-hand'
      /**
       * Orientation of the virtual "rigid body" defined by the two
       * controllers at gesture start (or at the last re-anchor, see
       * `twistFactor`). Derived from the axis between them (primary
       * direction) + the average of each controller's up-vector
       * projected onto the perpendicular plane. Capturing this —
       * instead of just the axis direction — means wrist twists
       * around the connecting axis also rotate the globe, which
       * matches the user's mental model of "grabbing the globe with
       * both hands".
       */
      startOrientation: THREE.Quaternion
      /** Distance between controllers when the two-hand gesture began. */
      startDistance: number
      /** Globe uniform scale when the two-hand gesture began. */
      startScale: number
      /** Globe quaternion at the same moment as `startOrientation`. */
      globeStartQuat: THREE.Quaternion
      /**
       * How much of the hands' turn the globe takes:
       * `ROTATION_SENSITIVITY`, shared out over the globe's size past
       * 1×. When it changes (the globe zoomed past 1×), the turn so far
       * is kept and both starts are re-taken, so the twist is measured
       * afresh at the new factor.
       */
      twistFactor: number
    }
  | {
      kind: 'inertia'
      /**
       * Angular velocity in world space — direction = rotation axis,
       * magnitude = radians per second. Decays exponentially each
       * frame; mode reverts to `idle` when speed drops below
       * `MIN_INERTIA_SPEED`. Cancelled instantly by any new trigger
       * press that hits the globe.
       */
      velocity: THREE.Vector3
    }

/**
 * Build a line segment extending from the controller along -Z. The
 * line is full-length (RAY_LENGTH) by default; the per-frame
 * `updateRayVisuals()` shortens it to the raycast hit distance via
 * `line.scale.z` so it visually "lands" on whatever the user is
 * pointing at, rather than poking through.
 */
function buildRayLine(THREE_: typeof THREE): THREE.Line {
  const geometry = new THREE_.BufferGeometry().setFromPoints([
    new THREE_.Vector3(0, 0, 0),
    new THREE_.Vector3(0, 0, -RAY_LENGTH),
  ])
  const material = new THREE_.LineBasicMaterial({
    color: 0x4da6ff, // --color-accent
    transparent: true,
    opacity: 0.6,
  })
  const line = new THREE_.Line(geometry, material)
  line.name = 'vr-controller-ray'
  return line
}

/**
 * Floating button-affordance label sprite that sits above the
 * controller. Sprites always face the camera, so the text stays
 * readable no matter how the user holds the controller.
 *
 * Phase 2.2 basic version: always-on labels for the three core
 * inputs, hand-tuned for Quest Touch position. Future polish
 * (fade-on-idle, mode-sensitive hints, per-controller-type
 * positioning via XR Input Profiles) is planned — see
 * VR_INVESTIGATION_PLAN.md.
 */
function buildControllerTooltip(THREE_: typeof THREE): THREE.Sprite {
  const canvas = document.createElement('canvas')
  canvas.width = 512
  canvas.height = 256
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('[VR tooltip] 2D canvas context unavailable')

  // Subtle translucent backplate — helps readability against both
  // dark VR void and bright AR passthrough backgrounds without
  // dominating the visual.
  ctx.fillStyle = 'rgba(13, 13, 18, 0.55)'
  // Rounded-rectangle shape for a polished look. Fall back to
  // plain rect if the Path2D helper is unavailable.
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath()
    ctx.roundRect(8, 8, 496, 240, 24)
    ctx.fill()
  } else {
    ctx.fillRect(8, 8, 496, 240)
  }

  // Thin accent border
  ctx.strokeStyle = 'rgba(77, 166, 255, 0.45)' // --color-accent
  ctx.lineWidth = 2
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath()
    ctx.roundRect(8, 8, 496, 240, 24)
    ctx.stroke()
  } else {
    ctx.strokeRect(8, 8, 496, 240)
  }

  // Label lines — matching the three input affordances exposed by
  // vrInteraction today.
  ctx.fillStyle = '#e8eaf0' // --color-text
  ctx.font = '500 38px system-ui, -apple-system, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(t('vr.controllerTooltip.trigger'), 256, 58)
  ctx.fillText(t('vr.controllerTooltip.grip'), 256, 128)
  ctx.fillText(t('vr.controllerTooltip.thumbstick'), 256, 198)

  const texture = new THREE_.CanvasTexture(canvas)
  texture.colorSpace = THREE_.SRGBColorSpace
  texture.minFilter = THREE_.LinearFilter
  texture.magFilter = THREE_.LinearFilter

  const material = new THREE_.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  })
  const sprite = new THREE_.Sprite(material)
  // 14 cm wide × 7 cm tall (matches 2:1 canvas aspect). Large enough
  // to read comfortably, small enough to not dominate peripheral view.
  sprite.scale.set(0.14, 0.07, 1)
  // 13 cm above the grip — safely clear of the controller body but
  // still close enough to feel attached.
  sprite.position.set(0, 0.13, 0)
  sprite.renderOrder = 12 // above the ray dot (11)
  return sprite
}

export function createVrInteraction(
  THREE_: typeof THREE,
  ControllerModelFactory: typeof XRControllerModelFactory,
  ctx: VrInteractionContext,
): VrInteractionHandle {
  const raycaster = new THREE_.Raycaster()
  // Scratch vectors + quaternions reused across frames. The VR
  // render loop calls these helpers 90+ times/sec; allocating new
  // Vector3 / Quaternion instances every call shows up as GC churn
  // on-device. Keep a small pool and `.set()` / `.copy()` them.
  const rayOrigin = new THREE_.Vector3()
  const rayDirection = new THREE_.Vector3()
  const scratchQuat = new THREE_.Quaternion()
  const scratchVec3A = new THREE_.Vector3()
  const scratchVec3B = new THREE_.Vector3()
  const scratchVec3C = new THREE_.Vector3()
  const scratchVec3D = new THREE_.Vector3()
  const scratchMatrix4 = new THREE_.Matrix4()
  const scratchQuatB = new THREE_.Quaternion()
  /** Quaternion that computeTwoHandOrientation writes into when called per-frame. */
  const twoHandOrientationScratch = new THREE_.Quaternion()
  /** Axis scratch for updateInertia — avoids a Vector3 alloc every inertia tick. */
  const inertiaAxisScratch = new THREE_.Vector3()

  // One controller per hand. Three.js assigns indices 0 and 1; the
  // mapping to left/right is set by the platform at runtime. For MVP
  // we don't care which is which — either trigger rotates, either
  // grip exits, either thumbstick zooms.
  const controllers: THREE.XRTargetRaySpace[] = []
  const rayLines: THREE.Line[] = []
  /**
   * Per-controller "is this trigger actively rotating the globe?".
   * True while a trigger was pressed while pointing at the globe
   * and has not yet been released. Separate from HUD arming so that
   * pointing at HUD buttons doesn't disturb rotation state.
   */
  const triggersOnGlobe: boolean[] = [false, false]
  /**
   * Whether each controller's most recent selectstart hit the HUD
   * instead of the globe. We only fire a HUD action on `selectend`
   * to match the DOM `click` model (press + release on the same
   * button).
   */
  const hudArmed: (VrHudAction | null)[] = [null, null]
  /** Per-controller "trigger pressed on the Place button" flag (DOM click semantics). */
  const placeArmed: boolean[] = [false, false]
  /** Per-controller browse action armed on selectstart (DOM click semantics). */
  const browseArmed: (VrBrowseAction | null)[] = [null, null]
  /** Per-controller tour-control action armed on selectstart (DOM click semantics). */
  const tourArmed: (VrTourControlsAction | null)[] = [null, null]
  /** Per-controller tour-overlay interactive action armed on selectstart (question answer / continue). */
  const tourOverlayArmed: (VrTourInteractiveAction | null)[] = [null, null]

  /**
   * Drag-to-reposition state. Populated on `selectstart` when the
   * ray hits a world-mode text / popup / image overlay (see
   * `tourOverlay.getDraggableMeshes`) and cleared on `selectend`.
   * While active, the per-frame `update` reads the controller's
   * world pose and writes a new custom offset onto the overlay so
   * the panel "follows" the controller like a held card.
   *
   * Stored offset is in controller-local coords at grab time,
   * rotated back to world by the current controller quaternion
   * each frame. That way the panel maintains its initial distance
   * + angle from the controller — feels natural whether the user
   * is pushing the panel away, pulling it in, or rotating the
   * wrist.
   */
  type OverlayDragState =
    | { kind: 'idle' }
    | {
        kind: 'overlay'
        controllerIndex: 0 | 1
        overlayId: string
        /** Offset from controller origin to panel center, in controller-local axes, captured at grab. */
        initialOffsetLocal: THREE.Vector3
      }
  let overlayDrag: OverlayDragState = { kind: 'idle' }
  /** Scratch vectors / quat reused each drag-update frame. */
  const dragScratchPos = new THREE_.Vector3()
  const dragScratchQuat = new THREE_.Quaternion()
  const dragScratchOffset = new THREE_.Vector3()

  /**
   * Touch drag-scroll state for the browse panel. Phones have no
   * thumbstick, so the list is scrolled by pressing on it and
   * dragging. Three phases:
   *
   *   - `idle` — no drag.
   *   - `pending` — a touch selectstart landed on the list viewport
   *     of a list that can scroll (`browse.canDragScrollAt`); we wait
   *     to see if it becomes a drag (movement past the threshold) or
   *     a clean tap. Pending lets a tap still select a dataset.
   *   - `scroll` — movement exceeded the threshold; the gesture is a
   *     drag-scroll. Any armed card select is cancelled so dragging
   *     on a card scrolls instead of selecting.
   *
   * Only inputs without a thumbstick open a pending drag (see
   * `isTouchInput`). A Quest trigger pull routinely rotates the
   * controller by ~1°, which at arm's length crosses the threshold,
   * so letting controllers in would turn ordinary clicks into
   * zero-length scrolls. Controllers keep thumbstick scroll + click.
   */
  type BrowseDragState =
    | { kind: 'idle' }
    | { kind: 'pending'; controllerIndex: 0 | 1; startUv: THREE.Vector2 }
    | { kind: 'scroll'; controllerIndex: 0 | 1 }
  let browseDrag: BrowseDragState = { kind: 'idle' }
  /**
   * Movement (in panel-UV units) before a press is treated as a drag
   * rather than a tap. ~0.02 ≈ 12 px on a 600-px-tall canvas — small
   * enough that an intentional drag registers immediately, large
   * enough that a slightly jittery tap still selects.
   */
  const BROWSE_DRAG_THRESHOLD = 0.02
  /** Per-controller "ray is currently on the browse panel" — drives thumbstick scroll. */
  const rayOnBrowse: boolean[] = [false, false]
  /** Per-controller: the half of the volume strip its ray is on, if
   *  any — the thumbstick then steps that half (`vrVolumeStrip.ts`) —
   *  or `'none'` on the strip's reading bar, where it does nothing:
   *  not a zoom of the globe the bar hides, nor a step of a half the
   *  ray is not on. */
  const rayOnVolume: Array<VrVolumeControlGroup | 'none' | null> = [null, null]
  /** Per-controller: when its thumbstick last stepped the volume, and
   *  which way, so a held stick repeats at `VOLUME_STEP_REPEAT_MS` and
   *  a stick back at rest re-arms at once. */
  const volumeStepAt: number[] = [-Infinity, -Infinity]
  const volumeStepDir: number[] = [0, 0]
  /** Per-controller: what its thumbstick's push is for, decided when the
   *  stick leaves rest and kept until it returns: a half of the volume
   *  strip, a scroll of the browse panel, a zoom, or nothing (on the
   *  strip's reading bar). A ray that drifts onto the strip mid-zoom
   *  must not step the volume, nor one that slips off it mid-step zoom
   *  the globe; null at rest. */
  const stickPush: Array<VrVolumeControlGroup | 'browse' | 'zoom' | 'none' | null> = [null, null]
  /** A controller's thumbstick's Y, as Quest controllers report it. */
  const stickY = (i: number) => {
    const gp = inputSources[i]?.gamepad
    return gp ? (gp.axes[3] ?? gp.axes[1] ?? 0) : 0
  }
  /** Forget a push whose stick is back at rest. Every frame, whatever
   *  the gesture: a pinch or a spin skips the thumbstick, and a push
   *  released during one must not stay decided. */
  function releaseSticksAtRest(): void {
    for (let i = 0; i < 2; i++) {
      if (Math.abs(stickY(i)) > THUMBSTICK_DEADZONE) continue
      volumeStepDir[i] = 0
      stickPush[i] = null
    }
  }
  /**
   * Per-controller reference to the globe mesh that was grabbed on
   * selectstart. Passed to captureSingleMode so the surface-pinned
   * rotation math uses the correct globe center — critical when the
   * user grabs a secondary globe at a different arc position.
   */
  const lastGrabbedGlobe: (THREE.Mesh | null)[] = [null, null]
  /** Current rotation mode — recomputed on every trigger state change. */
  let rotationMode: RotationMode = { kind: 'idle' }

  /**
   * Running track of the globe's angular velocity during single +
   * two-hand modes. We measure the actual quaternion delta produced
   * by each frame's rotation update (rather than deriving from
   * controller motion) so the tracker is agnostic to single vs.
   * two-hand math — both feed the same source.
   *
   * On release (mode → idle), if the smoothed velocity exceeds
   * `MIN_INERTIA_SPEED`, we transition to inertia mode instead and
   * the globe keeps spinning with exponential decay. This mirrors
   * the 2D MapLibre flick-to-spin behaviour requested by testers.
   */
  const velocityTracker = {
    /** Globe quaternion at the previous tick — used to compute deltas. */
    prevQuat: new THREE_.Quaternion(),
    /** Smoothed angular velocity (axis * rad/s). */
    velocity: new THREE_.Vector3(),
    /** True while we're actively tracking; false in idle / inertia. */
    active: false,
  }

  /**
   * Update `raycaster` so its ray matches the given controller's
   * world-space pose. Returns true (always) so callers can chain.
   */
  function setRaycasterFromController(controller: THREE.XRTargetRaySpace): boolean {
    controller.getWorldPosition(rayOrigin)
    // Controllers point down their local -Z axis. Rotating the
    // unit -Z vector by the controller's world quaternion gives us
    // the forward direction in world space. Reuses scratchQuat to
    // avoid per-call allocation — this runs 90+ times/sec in VR.
    controller.getWorldQuaternion(scratchQuat)
    rayDirection.set(0, 0, -1).applyQuaternion(scratchQuat)
    raycaster.ray.origin.copy(rayOrigin)
    raycaster.ray.direction.copy(rayDirection)
    return true
  }

  /**
   * Resolve what the controller is pointing at. Order matters: the
   * HUD is drawn on top of the globe (renderOrder + depthTest:false)
   * so from the user's visual perspective it should always win ties.
   *
   * Any globe hit (primary or secondary) returns `'globe'` with the
   * mesh reference — all globes rotate in lockstep, so grabbing any
   * of them initiates the same surface-pinned drag.
   */
  /**
   * Equality check for tour-overlay interactive actions — used by
   * the selectend "still armed on the same thing?" guard. Actions
   * discriminate by `kind`, then by `overlayId`, and for answer
   * hits also by `index`.
   */
  function tourOverlayActionsEqual(
    a: VrTourInteractiveAction,
    b: VrTourInteractiveAction,
  ): boolean {
    if (a.kind !== b.kind) return false
    if (a.overlayId !== b.overlayId) return false
    if (a.kind === 'question-answer' && b.kind === 'question-answer') {
      return a.index === b.index
    }
    return true
  }

  /** The tour strip's action under a ray hit on it, or null on a gap
   *  between its buttons. */
  function tourStripAction(hit: THREE.Intersection | undefined): VrTourControlsAction | null {
    if (!hit?.uv) return null
    return ctx.tourControls.hitTest({ x: hit.uv.x, y: hit.uv.y })
  }

  /**
   * Tour controls — checked before place button so the strip is
   * tappable even if the place reticle happens to overlap it in the
   * user's view. Gated by `isVisible()` so non-tour sessions skip the
   * extra raycast entirely. Reads the raycaster `pickHit` has aimed.
   */
  function tourControlHit(): { kind: 'tour-control'; action: VrTourControlsAction } | null {
    if (!ctx.tourControls.isVisible()) return null
    const action = tourStripAction(raycaster.intersectObject(ctx.tourControls.mesh, false)[0])
    return action ? { kind: 'tour-control', action } : null
  }

  function pickHit(controller: THREE.XRTargetRaySpace):
    | { kind: 'hud'; action: VrHudAction }
    | { kind: 'browse'; action: VrBrowseAction; uv: THREE.Vector2 }
    | { kind: 'browse-scroll'; uv: THREE.Vector2 }
    | { kind: 'tour-control'; action: VrTourControlsAction }
    | { kind: 'tour-overlay'; action: VrTourInteractiveAction }
    | { kind: 'overlay-drag'; overlayId: string; mesh: THREE.Mesh }
    | { kind: 'place-button' }
    | { kind: 'globe'; mesh: THREE.Mesh; uv: THREE.Vector2 | null }
    | null {
    setRaycasterFromController(controller)

    // Only while the HUD shows: a raycast ignores `visible`, and the
    // loading scene hides the HUD, so Exit VR could be pressed there
    // unseen (`noticeTargets` is empty then too).
    const hudHits = ctx.hud.mesh.visible ? raycaster.intersectObject(ctx.hud.mesh, false) : []
    if (hudHits.length > 0 && hudHits[0].uv) {
      const action = ctx.hud.hitTest({ x: hudHits[0].uv.x, y: hudHits[0].uv.y })
      if (action) return { kind: 'hud', action }
    }

    // The data notice (`vrDataNotice.ts`), taken before browse because
    // both its meshes draw over the browse panel and neither is depth
    // tested, so a press where they overlap is what the eye sees there:
    // the open text panel (render order 11) over everything, the bar
    // (10, against browse's 9) after only the tour strip, which the
    // session keeps below the bar and which keeps a press the two could
    // share. So the order is circular where all three meet (bar over
    // browse, strip over bar, browse over strip), which the session's
    // placement keeps from arising.
    const noticeTargets = ctx.hud.noticeTargets()
    const noticeHit = noticeTargets.length > 0 ? raycaster.intersectObjects(noticeTargets, false)[0] : undefined
    const noticeAction = noticeHit ? ctx.hud.hitTestNotice(noticeHit.object) : null
    if (noticeAction === 'notice-next') return { kind: 'hud', action: noticeAction }
    if (noticeAction) return tourControlHit() ?? { kind: 'hud', action: noticeAction }

    // The volume strip (`vrVolumeStrip.ts`), above the HUD and below
    // the notice's text panel, which opens above it and draws over it
    // where they could meet. Like the bar, it is not depth tested and
    // draws over the browse panel and the globes, so a press anywhere
    // on it stays on it: a button steps the volume, and a dimmed button
    // or the words take the press and do nothing, rather than grab a
    // globe the eye cannot see there.
    const volumeTargets = ctx.hud.volumeTargets()
    const volumeHit = volumeTargets.length > 0 ? raycaster.intersectObjects(volumeTargets, false)[0] : undefined
    if (volumeHit) {
      const action = ctx.hud.hitTestVolume(volumeHit)
      return action ? { kind: 'hud', action } : null
    }

    // Browse panel — checked before globe so the user can interact
    // with the panel even when it overlaps the globe from their angle.
    if (ctx.browse.isVisible()) {
      const browseHits = raycaster.intersectObject(ctx.browse.mesh, false)
      const uv = browseHits[0]?.uv
      if (uv) {
        // UV goes back to the caller, like the globe hit below, so a
        // touch press can open a drag-scroll without re-raycasting.
        const action = ctx.browse.hitTest(uv)
        if (action) return { kind: 'browse', action, uv }
        // Ray hit the panel but not a button/card — still counts as
        // a browse hit for scroll purposes.
        return { kind: 'browse-scroll', uv }
      }
    }

    const tourHit = tourControlHit()
    if (tourHit) return tourHit

    // Tour overlay interactive surfaces — currently question panels
    // with answer / Continue regions. Checked after tourControls so
    // an answer button that visually stacks near the strip still
    // goes to the strip (defensive — they're spatially separated in
    // practice). Short-circuits when no interactive overlays exist.
    const interactiveMeshes = ctx.tourOverlay.getInteractiveMeshes()
    if (interactiveMeshes.length > 0) {
      const overlayHits = raycaster.intersectObjects(interactiveMeshes, false)
      if (overlayHits.length > 0 && overlayHits[0].uv) {
        const hitMesh = overlayHits[0].object as THREE.Mesh
        const action = ctx.tourOverlay.hitTestInteractive(hitMesh, {
          x: overlayHits[0].uv.x,
          y: overlayHits[0].uv.y,
        })
        if (action) return { kind: 'tour-overlay', action }
      }
    }

    // Draggable tour overlay panels (world-mode text / popup /
    // image). Checked AFTER interactive meshes so a question panel
    // still routes its answer-button hits first; `getDraggableMeshes`
    // already excludes questions to prevent overlap. Ordered before
    // the place button and globes so a trigger on an overlay pans
    // into drag mode rather than falling through to a globe grab.
    const draggableMeshes = ctx.tourOverlay.getDraggableMeshes()
    if (draggableMeshes.length > 0) {
      const dragHits = raycaster.intersectObjects(draggableMeshes, false)
      if (dragHits.length > 0) {
        const hitMesh = dragHits[0].object as THREE.Mesh
        const overlayId = (hitMesh.userData as { overlayId?: string }).overlayId
        if (overlayId) {
          return { kind: 'overlay-drag', overlayId, mesh: hitMesh }
        }
      }
    }

    // Place button (AR-only, hit-test-supported sessions). Same
    // depth-overrides + renderOrder strategy as the HUD so it
    // always wins ties with the globe behind it.
    const place = ctx.placement
    if (place && place.placeButtonMesh.visible) {
      const placeHits = raycaster.intersectObject(place.placeButtonMesh, false)
      if (placeHits.length > 0 && placeHits[0].uv) {
        const action = place.hitTestButton({
          x: placeHits[0].uv.x,
          y: placeHits[0].uv.y,
        })
        if (action) return { kind: 'place-button' }
      }
    }

    // Raycast against every globe in the layout. All globes rotate
    // in lockstep (scene.update copies the primary's quaternion to
    // all secondaries), so we don't need to distinguish which globe
    // was hit — any grab initiates the same surface-pinned rotation.
    const allGlobes = ctx.getAllGlobes()
    const globeHits = raycaster.intersectObjects(allGlobes, false)
    if (globeHits.length > 0) {
      // Keep the UV. THREE populates it for free, and it is the
      // mesh-local texture coordinate — already accounting for the
      // globe's rotation — so the dataset readout can go straight
      // from here to a lat/lon without re-deriving anything.
      return {
        kind: 'globe',
        mesh: globeHits[0].object as THREE.Mesh,
        uv: globeHits[0].uv ?? null,
      }
    }

    return null
  }

  /**
   * Snapshot the single-drag baseline for the given controller.
   * Raycasts the controller against the globe; if the ray misses
   * (user's aim slipped during a mode transition) we fall back to
   * `idle` and the user can re-grab. Returns the new mode.
   */
  function captureSingleMode(index: 0 | 1, targetGlobe?: THREE.Mesh): RotationMode {
    const controller = controllers[index]
    setRaycasterFromController(controller)
    // If a specific globe was identified by pickHit, raycast against
    // it directly. Otherwise fall back to all globes (e.g. during
    // mode re-evaluation after the other trigger releases).
    const globe = targetGlobe ?? ctx.globe
    const hits = targetGlobe
      ? raycaster.intersectObject(targetGlobe, false)
      : raycaster.intersectObjects(ctx.getAllGlobes(), false)
    if (hits.length === 0 || !hits[0].point) return { kind: 'idle' }
    const hitGlobe = (hits[0].object as THREE.Mesh) ?? globe
    return {
      kind: 'single',
      index,
      grabbedGlobe: hitGlobe,
      worldGrabDir: hits[0].point.clone().sub(hitGlobe.position).normalize(),
      globeStartQuat: ctx.globe.quaternion.clone(),
    }
  }

  /**
   * Build the quaternion of the virtual "rigid body" the two
   * controllers define at their current poses. The frame is:
   *
   *   X axis — along the connecting axis (controller 0 → 1)
   *   Y axis — average of each controller's world +Y, projected onto
   *            the plane perpendicular to X (captures wrist rolls)
   *   Z axis — derived via cross product for right-handedness
   *
   * Fallback: if the averaged up-vector is parallel to the axis
   * (hands perfectly side-by-side with both aligned), pick a
   * perpendicular from world-up; if that too is parallel (axis
   * vertical), fall back to world-right. Fallback paths still
   * produce a stable rotation because the ambiguity is around a
   * vertical axis, which matters less for globe manipulation.
   */
  /**
   * Build a world-space orientation quaternion from the two
   * controllers' current poses. Called from updateTwoHand() every
   * frame during a two-hand gesture, so this must not allocate —
   * uses only the closure-scoped scratch vectors / quaternions /
   * matrix declared above.
   *
   * @param out Target quaternion to write into. Callers who need
   *   a persistent copy (e.g. `captureTwoHandMode` storing the
   *   baseline) pass a fresh Quaternion; per-frame
   *   callers pass a scratch.
   */
  function computeTwoHandOrientation(out: THREE.Quaternion): THREE.Quaternion {
    // pos0, pos1 → positions of both controllers in world space.
    const pos0 = scratchVec3A
    const pos1 = scratchVec3B
    controllers[0].getWorldPosition(pos0)
    controllers[1].getWorldPosition(pos1)

    // axis = unit vector from controller 0 → controller 1.
    const axis = scratchVec3C
    axis.copy(pos1).sub(pos0).normalize()

    // pos0 / pos1 no longer needed; reuse their slots as up0 / up1
    // (each controller's local +Y in world space).
    const up0 = pos0
    const up1 = pos1
    controllers[0].getWorldQuaternion(scratchQuat)
    up0.set(0, 1, 0).applyQuaternion(scratchQuat)
    controllers[1].getWorldQuaternion(scratchQuatB)
    up1.set(0, 1, 0).applyQuaternion(scratchQuatB)

    // avgUp = mean of both controller ups — the "which way is up"
    // for the virtual rigid body, including wrist-roll input.
    const avgUp = scratchVec3D
    avgUp.copy(up0).add(up1).multiplyScalar(0.5)

    // perpUp = component of avgUp perpendicular to the axis.
    // Remove the axis-parallel projection by subtracting
    // axis * (avgUp · axis). Reuses up0 as the projection scratch.
    const projection = up0
    projection.copy(axis).multiplyScalar(avgUp.dot(axis))
    const perpUp = up1
    perpUp.copy(avgUp).sub(projection)

    // Degenerate case: avgUp was parallel to axis. Fall back on
    // cross products against world-up then world-right.
    if (perpUp.lengthSq() < 0.001) {
      const worldAxis = scratchVec3A
      worldAxis.set(0, 1, 0)
      perpUp.crossVectors(axis, worldAxis)
      if (perpUp.lengthSq() < 0.001) {
        worldAxis.set(1, 0, 0)
        perpUp.crossVectors(axis, worldAxis)
      }
    }
    perpUp.normalize()

    // forward = axis × perpUp — completes the right-handed basis.
    const forward = scratchVec3D // reuse avgUp; no longer needed
    forward.crossVectors(axis, perpUp)

    scratchMatrix4.makeBasis(axis, perpUp, forward)
    return out.setFromRotationMatrix(scratchMatrix4)
  }

  /** Snapshot the two-hand baseline. Both controllers assumed on-globe. */
  function captureTwoHandMode(): RotationMode {
    const p0 = new THREE_.Vector3()
    const p1 = new THREE_.Vector3()
    controllers[0].getWorldPosition(p0)
    controllers[1].getWorldPosition(p1)
    const startDistance = p0.distanceTo(p1)
    // Guard against degenerate start distance (controllers coincident).
    // Fall back to idle; user can release and re-grab.
    if (startDistance < 0.001) return { kind: 'idle' }
    return {
      kind: 'two-hand',
      // Fresh quaternion — this is stored as the two-hand baseline
      // and needs to survive beyond the next frame's scratch reuse.
      startOrientation: computeTwoHandOrientation(new THREE_.Quaternion()),
      startDistance,
      startScale: ctx.globe.scale.x,
      globeStartQuat: ctx.globe.quaternion.clone(),
      twistFactor: twistFactorAt(ctx.globe.scale.x),
    }
  }

  /**
   * Rebuild `rotationMode` from the current `triggersOnGlobe` state.
   * Idempotent for mode kinds that are already correct — avoids
   * re-snapshotting on unrelated updates (e.g. HUD arming).
   *
   * On the rotation → idle transition, kicks off `inertia` mode if
   * the user was rotating fast enough at release. New presses on
   * the globe always cancel inertia (rotationMode becomes `single`
   * or `two-hand`, replacing the inertia state).
   */
  function reevaluateRotationMode(): void {
    const wasRotating =
      rotationMode.kind === 'single' || rotationMode.kind === 'two-hand'
    // Capture the SPECIFIC kind before the assignment below
    // overwrites it — needed to tag the Tier B vr_interaction event
    // with the right gesture (drag vs pinch).
    const wasTwoHand = rotationMode.kind === 'two-hand'
    const g0 = triggersOnGlobe[0]
    const g1 = triggersOnGlobe[1]
    if (g0 && g1) {
      if (rotationMode.kind !== 'two-hand') rotationMode = captureTwoHandMode()
    } else if (g0) {
      if (!(rotationMode.kind === 'single' && rotationMode.index === 0)) {
        rotationMode = captureSingleMode(0, lastGrabbedGlobe[0] ?? undefined)
      }
    } else if (g1) {
      if (!(rotationMode.kind === 'single' && rotationMode.index === 1)) {
        rotationMode = captureSingleMode(1, lastGrabbedGlobe[1] ?? undefined)
      }
    } else {
      // Releasing the last trigger. If the velocity tracker has a
      // significant signal, transition to inertia rather than
      // idle so the spin continues with decay.
      const releaseSpeed = velocityTracker.velocity.length()
      if (wasRotating && releaseSpeed > MIN_INERTIA_SPEED) {
        rotationMode = {
          kind: 'inertia',
          velocity: velocityTracker.velocity.clone(),
        }
        // Tier B: flick-to-spin started. Magnitude is the
        // initial angular speed in rad/s — surfaces "casual
        // tap" vs "vigorous flick" without leaking head pose.
        emitVrInteraction('flick_spin', releaseSpeed)
      } else {
        rotationMode = { kind: 'idle' }
        // Transitioned straight from rotating to idle — the user let
        // go without enough velocity for inertia. That's a settle.
        // Inertia → idle settles are emitted from the per-frame
        // update loop instead (when velocity decays below threshold).
        if (wasRotating) {
          ctx.onCameraSettled?.()
          // Tier B: rotation gesture released without a flick.
          // Magnitude is the velocity-tracker speed at release
          // (rad/s) rounded to 2 decimals — small for careful
          // panning, large for fast turns.
          emitVrInteraction(wasTwoHand ? 'pinch' : 'drag', releaseSpeed)
        }
      }
    }
  }

  /**
   * Whether this controller slot is an input with no thumbstick: a
   * phone's screen touch (`'screen'`) or a transient pointer such as
   * gaze-and-pinch (`'transient-pointer'`). Only these open a browse
   * drag-scroll; tracked controllers scroll with the thumbstick.
   */
  function isTouchInput(index: 0 | 1): boolean {
    const mode = inputSources[index]?.targetRayMode
    return mode === 'screen' || mode === 'transient-pointer'
  }

  /**
   * UV under this controller's ray on the browse panel alone, or null
   * on a miss. Used while a drag-scroll is live, so the gesture keeps
   * tracking the panel even if the HUD slides in front of it.
   */
  function browsePanelUv(index: 0 | 1): THREE.Vector2 | null {
    setRaycasterFromController(controllers[index])
    return raycaster.intersectObject(ctx.browse.mesh, false)[0]?.uv ?? null
  }

  function onSelectStart(index: 0 | 1): void {
    const controller = controllers[index]

    // Place mode short-circuits everything — trigger anywhere
    // confirms the placement at whatever the reticle currently
    // shows. Don't even bother with a raycast; just fire the
    // confirm callback. Globe-grab is suppressed during Place mode.
    if (ctx.placement?.isPlacing()) {
      ctx.onPlaceConfirm()
      return
    }

    const hit = pickHit(controller)
    if (!hit) return

    if (hit.kind === 'hud') {
      hudArmed[index] = hit.action
      return
    }

    if (hit.kind === 'browse' || hit.kind === 'browse-scroll') {
      // Card / chip / close presses arm here and fire on release. A
      // hit on the panel body (browse-scroll) has nothing to arm.
      if (hit.kind === 'browse') browseArmed[index] = hit.action
      // A touch press on a list that can scroll may turn into a
      // drag-scroll (phones have no thumbstick). Open a pending drag:
      // if the pointer moves past the threshold before release, the
      // gesture becomes a scroll and the armed card select is
      // cancelled. Controllers never open one — see BrowseDragState.
      if (isTouchInput(index) && ctx.browse.canDragScrollAt(hit.uv)) {
        browseDrag = { kind: 'pending', controllerIndex: index, startUv: hit.uv }
      }
      return
    }

    if (hit.kind === 'tour-control') {
      tourArmed[index] = hit.action
      return
    }

    if (hit.kind === 'tour-overlay') {
      tourOverlayArmed[index] = hit.action
      return
    }

    if (hit.kind === 'overlay-drag') {
      // Capture the current controller → panel offset in the
      // controller's local frame. Per-frame `update` applies the
      // current controller quaternion to this stored offset and
      // adds the controller world position, so the panel stays at
      // the same relative place as the user moves/rotates the
      // controller. Feels like "grabbing" the panel at its current
      // spot.
      const controller = controllers[index]
      controller.getWorldPosition(dragScratchPos)
      controller.getWorldQuaternion(dragScratchQuat)
      // offset_local = (panel_world - controller_world) rotated by
      // inverse-controller. Reuse scratch vectors to avoid GC.
      dragScratchOffset.copy(hit.mesh.position).sub(dragScratchPos)
      dragScratchQuat.invert()
      dragScratchOffset.applyQuaternion(dragScratchQuat)
      overlayDrag = {
        kind: 'overlay',
        controllerIndex: index,
        overlayId: hit.overlayId,
        // Clone — scratch is reused next frame, but our stored
        // offset needs to persist for the life of the drag.
        initialOffsetLocal: dragScratchOffset.clone(),
      }
      return
    }

    if (hit.kind === 'place-button') {
      placeArmed[index] = true
      return
    }

    // Any globe hit (primary or secondary) — flip this trigger's
    // rotation bit and capture which globe was grabbed so the
    // surface-pinned drag math uses the right center point.
    // All globes rotate in lockstep (scene.update copies the
    // primary's quaternion), so grabbing any globe works the same.
    lastGrabbedGlobe[index] = hit.mesh
    triggersOnGlobe[index] = true
    reevaluateRotationMode()
  }

  function onSelectEnd(index: 0 | 1): void {
    // HUD actions fire on release (mirrors DOM click semantics).
    if (hudArmed[index]) {
      const controller = controllers[index]
      const hit = pickHit(controller)
      // Only fire if the user is still pointing at the same action
      // as when they pressed — otherwise they slid off the button
      // and cancelled.
      if (hit?.kind === 'hud' && hit.action === hudArmed[index]) {
        const action = hudArmed[index]!
        ctx.onHudAction(action)
        // Tier B: HUD button activated, or the data notice's bar or
        // text panel pressed (`notice_tap`, counted apart so a notice
        // press is not read as use of the HUD's buttons). Magnitude is
        // always 1 — the event is presence/absence, not intensity.
        emitVrInteraction(action === 'notice' || action === 'notice-next' ? 'notice_tap' : 'hud_tap', 1)
      }
      hudArmed[index] = null
    }
    // Browse drag-scroll end. update() promotes a pending press at
    // most once per frame, so a quick flick can start and end between
    // two frames. Check the release point before the click handling
    // below: past the threshold, apply the whole movement as a scroll
    // and drop the armed select. A pending press still under the
    // threshold was a tap and falls through to the click; a 'scroll'
    // drag already cancelled its select on promotion.
    if (browseDrag.kind !== 'idle' && browseDrag.controllerIndex === index) {
      if (browseDrag.kind === 'pending') {
        const uv = browsePanelUv(index)
        if (uv && Math.abs(uv.y - browseDrag.startUv.y) >= BROWSE_DRAG_THRESHOLD) {
          browseArmed[index] = null
          ctx.browse.beginDrag(browseDrag.startUv)
          ctx.browse.dragTo(uv)
        }
      }
      browseDrag = { kind: 'idle' }
    }
    // Browse panel: same click semantics — fire only if still pointing
    // at the same action on release.
    if (browseArmed[index]) {
      const controller = controllers[index]
      const hit = pickHit(controller)
      if (hit?.kind === 'browse') {
        const armed = browseArmed[index]!
        if (browseActionsEqual(armed, hit.action)) {
          ctx.onBrowseAction(hit.action)
        }
      }
      browseArmed[index] = null
    }
    // Tour controls: same press-and-release-on-same-target click semantics.
    if (tourArmed[index]) {
      const controller = controllers[index]
      const hit = pickHit(controller)
      if (hit?.kind === 'tour-control' && hit.action === tourArmed[index]) {
        ctx.onTourAction(tourArmed[index]!)
      }
      tourArmed[index] = null
    }
    // Tour overlay interactions (question answers / continue).
    if (tourOverlayArmed[index]) {
      const controller = controllers[index]
      const hit = pickHit(controller)
      const armed = tourOverlayArmed[index]!
      if (hit?.kind === 'tour-overlay' && tourOverlayActionsEqual(hit.action, armed)) {
        ctx.tourOverlay.activateInteractive(armed)
      }
      tourOverlayArmed[index] = null
    }
    // Overlay drag end — release the held panel. The per-frame
    // `update` has been writing customWorldOffset via
    // `setOverlayCustomOffset`, so the panel stays at its last
    // drag position. No explicit "commit" action — the last
    // update's offset IS the committed state.
    if (overlayDrag.kind === 'overlay' && overlayDrag.controllerIndex === index) {
      overlayDrag = { kind: 'idle' }
    }
    // Place button: same press-and-release-on-same-target click semantics.
    if (placeArmed[index]) {
      const controller = controllers[index]
      const hit = pickHit(controller)
      if (hit?.kind === 'place-button') {
        ctx.onPlaceButton()
      }
      placeArmed[index] = false
    }
    if (triggersOnGlobe[index]) {
      triggersOnGlobe[index] = false
      lastGrabbedGlobe[index] = null
      reevaluateRotationMode()
    }
  }

  function onSqueezeStart(): void {
    // Grip = exit. Either controller does it.
    logger.info('[VR] Grip pressed — exiting VR session')
    ctx.onExit()
  }

  // --- Wire up both controllers ---

  // One factory shared between both controllers; the addon caches
  // model fetches internally so each controller doesn't re-download.
  const modelFactory = new ControllerModelFactory()

  // Per-controller grip spaces (where the controller body sits) and
  // small white dots placed at the raycast hit point each frame.
  // Grip space is distinct from the target-ray space (`getController`)
  // — the ray fires from a sensible "pointer" origin while the grip
  // tracks the physical controller body, which is what we want to
  // attach the visual model to.
  const grips: THREE.XRGripSpace[] = []
  const dots: THREE.Mesh[] = []
  // Button-affordance tooltip sprites attached to each grip — tracked
  // separately so we can dispose their canvases and materials.
  const tooltips: THREE.Sprite[] = []

  for (const i of [0, 1] as const) {
    const controller = ctx.renderer.xr.getController(i) as THREE.XRTargetRaySpace
    controllers.push(controller)
    const ray = buildRayLine(THREE_)
    rayLines.push(ray)
    controller.add(ray)
    ctx.scene.add(controller)

    // Controller model — auto-detects which Quest controller (Touch,
    // Touch Pro, etc.) and downloads the matching glTF from the
    // WebXR Input Profiles CDN. The model animates trigger pulls
    // and button presses automatically.
    const grip = ctx.renderer.xr.getControllerGrip(i) as THREE.XRGripSpace
    grip.add(modelFactory.createControllerModel(grip))
    ctx.scene.add(grip)
    grips.push(grip)

    // Button-affordance tooltip floating above each controller.
    // Shown on BOTH controllers for symmetry — either hand provides
    // the same hint regardless of dominance.
    const tooltip = buildControllerTooltip(THREE_)
    grip.add(tooltip)
    tooltips.push(tooltip)

    // Intersection dot — small white sphere positioned at the
    // raycast hit point each frame. Hidden when the ray misses.
    // Disable depth test so the dot never gets clipped behind the
    // surface it's resting on (robust against floating-point z-fight).
    const dotGeometry = new THREE_.SphereGeometry(0.008, 12, 12)
    const dotMaterial = new THREE_.MeshBasicMaterial({
      color: 0xffffff,
      depthTest: false,
    })
    const dot = new THREE_.Mesh(dotGeometry, dotMaterial)
    dot.renderOrder = 11 // above HUD (which is 10)
    dot.visible = false
    ctx.scene.add(dot)
    dots.push(dot)

    // Bind captured index so the shared handlers know which slot.
    controller.addEventListener('selectstart', () => onSelectStart(i))
    controller.addEventListener('selectend', () => onSelectEnd(i))
    controller.addEventListener('squeezestart', () => onSqueezeStart())

    // Stash this controller's XRInputSource on `connected`. Needed
    // by updateThumbstickZoom, which reads the gamepad — iterating
    // `session.inputSources` directly would conflate controller
    // indices with transient-pointer / gaze sources (which don't
    // have gamepads but still occupy an index in the list), causing
    // the rayOnBrowse lookup to land on the wrong hand.
    controller.addEventListener('connected', (ev: { data: XRInputSource }) => {
      inputSources[i] = ev.data
    })
    controller.addEventListener('disconnected', () => {
      inputSources[i] = null
    })
  }

  /**
   * Per-controller XRInputSource, populated on `connected` /
   * cleared on `disconnected`. Index matches `controllers[i]`, so
   * inputSources[0] is always the left-hand (or first-connected)
   * controller — stable across the session even when transient-
   * pointer / gaze sources come and go.
   */
  const inputSources: (XRInputSource | null)[] = [null, null]

  // Scratch vectors + quaternion reused every frame; avoids
  // allocation in the XR hot path.
  const currentWorldDir = new THREE_.Vector3()
  const deltaQ = new THREE_.Quaternion()
  const p0 = new THREE_.Vector3()
  const p1 = new THREE_.Vector3()

  /**
   * Scale the rotation a quaternion represents by `factor`, in place.
   * `q` is interpreted as a rotation by angle θ about some axis;
   * after the call it represents a rotation by `θ * factor` about
   * the same axis, clamped so the final angle stays within ±π
   * (Three.js wraps beyond that anyway, but explicit clamping
   * avoids the visible "snap" wraparound).
   */
  /** The share of the hands' turn a two-hand twist gives a globe at `scale`. */
  function twistFactorAt(scale: number): number {
    return ROTATION_SENSITIVITY / Math.max(1, scale)
  }

  function scaleRotationAngle(q: THREE.Quaternion, factor: number): void {
    // Normalize to the shortest-path representation (w ≥ 0). Both q
    // and -q encode the same rotation, but axis-angle decomposition
    // requires the canonical form.
    if (q.w < 0) {
      q.x = -q.x
      q.y = -q.y
      q.z = -q.z
      q.w = -q.w
    }
    const w = Math.min(1, q.w)
    const angle = 2 * Math.acos(w)
    if (angle < 1e-6) return
    const sinHalf = Math.sin(angle / 2)
    const ax = q.x / sinHalf
    const ay = q.y / sinHalf
    const az = q.z / sinHalf
    const newAngle = Math.min(Math.PI, angle * factor)
    const halfNew = newAngle / 2
    const sinHalfNew = Math.sin(halfNew)
    q.set(ax * sinHalfNew, ay * sinHalfNew, az * sinHalfNew, Math.cos(halfNew))
  }

  /** Apply the surface-pinned rotation for the active single-drag. */
  function updateSingle(mode: Extract<RotationMode, { kind: 'single' }>): void {
    // Guard: the grabbed globe may have been disposed mid-frame if
    // the 2D app dropped from a 2-globe to a 1-globe layout while
    // the user had trigger held — scene.setPanelCount pops and
    // disposes the secondary, leaving our captured reference
    // dangling. Raycasting against a disposed mesh would throw or
    // return garbage; cancel the mode back to idle and let the next
    // frame re-capture on the current geometry.
    if (!ctx.getAllGlobes().includes(mode.grabbedGlobe)) {
      rotationMode = { kind: 'idle' }
      return
    }
    const controller = controllers[mode.index]
    setRaycasterFromController(controller)
    // Raycast against the specific globe the user grabbed so the
    // surface-pinned math stays correct even when the grabbed globe
    // is a secondary at a different arc position than the primary.
    const hits = raycaster.intersectObject(mode.grabbedGlobe, false)
    // Ray swung off-globe — freeze rotation until it lands back on
    // the surface. Matches 2D mouse-off-canvas semantics.
    if (hits.length === 0 || !hits[0].point) return
    currentWorldDir.copy(hits[0].point).sub(mode.grabbedGlobe.position).normalize()
    deltaQ.setFromUnitVectors(mode.worldGrabDir, currentWorldDir)
    scaleRotationAngle(deltaQ, ROTATION_SENSITIVITY)
    // Always write to the PRIMARY globe's quaternion — scene.update()
    // copies it to all secondaries, so the lockstep stays intact.
    ctx.globe.quaternion.copy(mode.globeStartQuat).premultiply(deltaQ)
  }

  /** Apply pinch-scale + full rigid-body rotation for the two-hand gesture. */
  function updateTwoHand(mode: Extract<RotationMode, { kind: 'two-hand' }>): void {
    controllers[0].getWorldPosition(p0)
    controllers[1].getWorldPosition(p1)
    const currentDistance = p0.distanceTo(p1)
    // Degenerate mid-gesture (hands coincident) — freeze to avoid a
    // divide-by-zero-ish blow-up.
    if (currentDistance < 0.001) return

    // Pinch zoom: scale is proportional to the distance ratio,
    // clamped to the globe's configured min/max.
    const scale = Math.max(
      MIN_GLOBE_SCALE,
      Math.min(MAX_GLOBE_SCALE, mode.startScale * (currentDistance / mode.startDistance)),
    )
    ctx.globe.scale.setScalar(scale)

    // Rotation: full rigid-body delta. Earlier version only
    // considered the axis direction between the hands, so wrist
    // twists produced no globe rotation — users reported that
    // rotation "didn't keep up with the controllers". Capturing
    // the average up-vector inside the two-hand orientation picks
    // up wrist rolls too.
    // Writes into scratch — no allocation, per-frame safe.
    const currentOrientation = computeTwoHandOrientation(twoHandOrientationScratch)
    // delta = current * start⁻¹, then globe = delta * globeStart: the
    // whole turn since the start, so hands brought back to where they
    // started bring the globe back too (a turn re-applied a frame at a
    // time, magnified, would leave it turned after a wrist circle).
    deltaQ.copy(mode.startOrientation).invert().premultiply(currentOrientation)
    // The hands' turn since the start, before it is scaled: a
    // quaternion reads it the short way round, so a turn past 180°
    // flips to the other side, which a factor of 2 maps back to the
    // same globe turn but any other factor does not (at 4×, hands
    // going from 179° to 181° would swing the globe 179°).
    const handTurn = 2 * Math.acos(Math.min(1, Math.abs(deltaQ.w)))
    scaleRotationAngle(deltaQ, mode.twistFactor)
    ctx.globe.quaternion.copy(mode.globeStartQuat).premultiply(deltaQ)
    // Past 1× the turn is shared out over the larger globe, so a twist
    // moves its surface past the viewer no faster than at 1×: on a 20×
    // globe the whole turn would sweep metres of it by in a wrist roll.
    // When that share changes, keep the turn so far and start afresh
    // from here: rescaling the whole twist since the grab instead would
    // turn the globe back as the hands spread with a twist held. At or
    // below 1× the share never changes. A one-hand drag needs none of
    // this: its turn is the ray's sweep over the surface, which at a
    // larger size is already a smaller angle. Compared with a margin:
    // the hands' distance carries rounding from frame to frame, and
    // re-anchoring on that alone would make every twist path-dependent.
    // The start is also re-taken once the hands have turned a quarter
    // turn from it, so the turn read never nears 180°, where it flips.
    const factor = twistFactorAt(scale)
    if (Math.abs(factor - mode.twistFactor) > 1e-9 * mode.twistFactor || handTurn > TWIST_REANCHOR_RAD) {
      mode.twistFactor = factor
      mode.startOrientation.copy(currentOrientation)
      mode.globeStartQuat.copy(ctx.globe.quaternion)
    }
  }

  /**
   * Continue the decaying spin from a release-time velocity. Stops
   * (transitions to idle) when speed drops below `MIN_INERTIA_SPEED`
   * so we don't burn frames applying invisible rotations.
   */
  function updateInertia(
    mode: Extract<RotationMode, { kind: 'inertia' }>,
    deltaSeconds: number,
  ): void {
    // Exponential decay of velocity over wall-clock time.
    const decay = Math.exp(-deltaSeconds / INERTIA_TIME_CONSTANT)
    mode.velocity.multiplyScalar(decay)
    const speed = mode.velocity.length()
    if (speed < MIN_INERTIA_SPEED) {
      rotationMode = { kind: 'idle' }
      // Flick-inertia has decayed to a stop — the globe is now
      // settled at wherever the spin left it.
      ctx.onCameraSettled?.()
      return
    }
    const angle = speed * deltaSeconds
    // Normalize into a scratch rather than cloning the velocity —
    // this function runs every frame during a flick-to-spin, and
    // mode.velocity is a mutable vector we can't normalize in-place
    // (that would change its magnitude, which encodes speed).
    inertiaAxisScratch.copy(mode.velocity).normalize()
    deltaQ.setFromAxisAngle(inertiaAxisScratch, angle)
    ctx.globe.quaternion.premultiply(deltaQ)
  }

  /** Quaternion scratch reused for velocity-delta math. */
  const velDelta = new THREE_.Quaternion()
  const velPrevInverse = new THREE_.Quaternion()
  const velSampleAxis = new THREE_.Vector3()
  const velSample = new THREE_.Vector3()

  /**
   * Track the globe's angular velocity each frame during single +
   * two-hand modes. Activates on first frame of rotation, deactivates
   * outside those modes. Smoothes via `lerp` so a single jittery
   * frame doesn't poison the velocity captured at release.
   */
  function updateVelocityTracking(deltaSeconds: number, isRotating: boolean): void {
    if (!isRotating) {
      velocityTracker.active = false
      return
    }
    if (!velocityTracker.active) {
      // First frame of a fresh rotation — initialize, no sample yet.
      velocityTracker.prevQuat.copy(ctx.globe.quaternion)
      velocityTracker.velocity.set(0, 0, 0)
      velocityTracker.active = true
      return
    }
    if (deltaSeconds <= 0) return

    // delta = current * prev⁻¹  (rotation that takes prev → current).
    velPrevInverse.copy(velocityTracker.prevQuat).invert()
    velDelta.copy(ctx.globe.quaternion).multiply(velPrevInverse)

    // Convert delta quaternion to angular velocity vector. Take the
    // shortest-path interpretation (flip sign if w < 0).
    const w = Math.max(-1, Math.min(1, velDelta.w < 0 ? -velDelta.w : velDelta.w))
    const sign = velDelta.w < 0 ? -1 : 1
    const angle = 2 * Math.acos(w)
    if (angle > 1e-5) {
      const sinHalf = Math.sin(angle / 2)
      velSampleAxis.set(velDelta.x, velDelta.y, velDelta.z).multiplyScalar(sign / sinHalf)
      velSample.copy(velSampleAxis).multiplyScalar(angle / deltaSeconds)
    } else {
      velSample.set(0, 0, 0)
    }
    velocityTracker.velocity.lerp(velSample, VELOCITY_SMOOTHING_ALPHA)
    velocityTracker.prevQuat.copy(ctx.globe.quaternion)
  }

  /**
   * Per-frame: position the laser dot at each controller's raycast
   * intersection point and shorten the ray line so it visually
   * "lands" on the surface instead of poking through. Hides the dot
   * + restores full-length ray when the ray misses everything.
   *
   * Raycasts against the globe, HUD, AND the AR Place button
   * (when it's visible). Keeping this target list in sync with
   * `pickHit`'s list is important — if the ray visuals don't land
   * on the same surfaces `pickHit` considers interactive, aiming
   * at buttons feels broken. Run after rotation updates so the dot
   * reflects the current globe orientation.
   */
  const rayTargets: THREE.Object3D[] = []
  /**
   * One-shot suppression for the updateRayVisuals try/catch. First
   * exception logs; subsequent exceptions in the same session stay
   * silent to avoid spamming the Quest browser console at 72–90 Hz
   * if something unexpectedly goes persistent.
   */
  let rayVisualErrorLogged = false
  /** The rays' hits on the volume strip, refilled each frame. */
  const volumeHover: THREE.Intersection[] = []
  /** Each controller's ray as the last frame aimed it, and the ones of
   *  them that end on no panel (`openRays`), refilled each frame. */
  const aimedRays = [new THREE_.Ray(), new THREE_.Ray()]
  const openRays: THREE.Ray[] = []
  /** The primary globe's point (UV) under the first open ray that ends
   *  on it (`openGlobeUv`), and each controller's own to copy it into. */
  const openUvs = [new THREE_.Vector2(), new THREE_.Vector2()]
  let openUv: THREE.Vector2 | null = null
  /** Fill `rayTargets` with every surface a ray can end on this frame,
   *  and return the volume strip's, which `aimRay` needs apart. */
  function collectRayTargets(): readonly THREE.Mesh[] {
    // Reuse one closure-scoped array, clear-and-push each frame so
    // we don't allocate at XR frame rate. Includes every globe in
    // the layout (so the dot snaps to secondaries), the HUD, the
    // browse panel (when visible), and the AR Place button (when
    // visible).
    rayTargets.length = 0
    const allGlobes = ctx.getAllGlobes()
    for (let i = 0; i < allGlobes.length; i++) rayTargets.push(allGlobes[i])
    // Not while the loading scene hides it, as in `pickHit`.
    if (ctx.hud.mesh.visible) rayTargets.push(ctx.hud.mesh)
    const noticeTargets = ctx.hud.noticeTargets()
    for (let i = 0; i < noticeTargets.length; i++) rayTargets.push(noticeTargets[i])
    const volumeTargets = ctx.hud.volumeTargets()
    for (let i = 0; i < volumeTargets.length; i++) rayTargets.push(volumeTargets[i])
    if (ctx.browse.isVisible()) {
      rayTargets.push(ctx.browse.mesh)
    }
    if (ctx.tourControls.isVisible()) {
      rayTargets.push(ctx.tourControls.mesh)
    }
    // Tour-overlay interactive meshes — question panels only right
    // now. Fetched fresh each frame because the set changes as
    // tours advance (question appears/disappears between steps);
    // the tourOverlay handle returns an empty array when nothing
    // interactive is showing so the cost is negligible.
    const overlayTargets = ctx.tourOverlay.getInteractiveMeshes()
    for (let i = 0; i < overlayTargets.length; i++) {
      rayTargets.push(overlayTargets[i])
    }
    // Draggable overlays — world-mode text/popup/image. Added to
    // the ray-target list so the visible laser dot lands on them
    // like any other UI target; picking + arming happens via
    // `pickHit` above.
    const draggableTargets = ctx.tourOverlay.getDraggableMeshes()
    for (let i = 0; i < draggableTargets.length; i++) {
      rayTargets.push(draggableTargets[i])
    }
    if (ctx.placement && ctx.placement.placeButtonMesh.visible) {
      rayTargets.push(ctx.placement.placeButtonMesh)
    }
    return volumeTargets
  }

  /**
   * Cast controller `i`'s ray against `rayTargets` (`collectRayTargets`)
   * and set what it is on for the thumbstick (`rayOnBrowse`,
   * `rayOnVolume`); returns the hit its dot shows, and its hit on the
   * volume strip or the strip's reading bar if it is on either.
   */
  function aimRay(i: number, volumeTargets: readonly THREE.Mesh[]): { shown: THREE.Intersection | undefined; onVolume: THREE.Intersection | undefined } {
    setRaycasterFromController(controllers[i])
    // Closest hit across all interactive surfaces wins for the
    // ray-dot position + line length.
    const hits = raycaster.intersectObjects(rayTargets, false)
    // Except the data notice, as `pickHit` orders it: its open text
    // panel draws over every other panel, and its bar over all but
    // the tour strip, so a ray through one ends on it.
    let shown = hits[0]
    // A panel before a globe, as `pickHit` orders them: the panels draw
    // over the globes with no depth test, so a ray through one ends on
    // it even where a globe grown past 1× (`vrGlobeView.ts`) stands in
    // front of it.
    const globes = ctx.getAllGlobes()
    if (shown && globes.includes(shown.object as THREE.Mesh)) {
      for (let h = 1; h < hits.length; h++) {
        if (!globes.includes(hits[h].object as THREE.Mesh)) { shown = hits[h]; break }
      }
    }
    let onNotice = false
    let panelAt = -1
    let barAt = -1
    let onStrip = false
    for (let h = 0; h < hits.length; h++) {
      const notice = ctx.hud.hitTestNotice(hits[h].object)
      if (notice === 'notice-next' && panelAt < 0) panelAt = h
      else if (notice === 'notice' && barAt < 0) barAt = h
      // The strip keeps the press only on a button, as in `pickHit`.
      else if (hits[h].object === ctx.tourControls.mesh && tourStripAction(hits[h])) onStrip = true
    }
    const noticeAt = panelAt >= 0 ? panelAt : barAt >= 0 && !onStrip ? barAt : -1
    if (noticeAt >= 0) {
      shown = hits[noticeAt]
      onNotice = true
    }
    // And the volume strip, which takes every press on it.
    let onVolume: THREE.Intersection | undefined
    for (let h = 0; h < hits.length && !onNotice; h++) {
      if (volumeTargets.includes(hits[h].object as THREE.Mesh)) { onVolume = hits[h]; break }
    }
    if (onVolume) shown = onVolume
    // rayOnBrowse drives thumbstick-Y → scroll (vs. zoom). Match
    // `pickHit`'s priority: the browse panel wins over the globe
    // even if the globe is closer to the camera, so we check
    // whether browse.mesh is anywhere in the hit list, not just
    // at position 0. Without this, a ray that crosses both the
    // panel and a globe behind it would scroll-route incorrectly
    // (closest hit is globe → rayOnBrowse false → zoom instead of
    // scroll, mismatching the click-route above).
    // The notice over the browse panel takes the thumbstick too, so
    // it does not scroll a list hidden under the notice.
    const browseMesh = ctx.browse.mesh
    let onBrowse = false
    for (let h = 0; h < hits.length && !onNotice && !onVolume; h++) {
      if (hits[h].object === browseMesh) { onBrowse = true; break }
    }
    rayOnBrowse[i] = onBrowse
    // The volume strip takes the thumbstick for the half the ray is on.
    rayOnVolume[i] = onVolume ? ctx.hud.volumeGroupAt(onVolume) ?? 'none' : null
    return { shown, onVolume }
  }

  function updateRayVisuals(): void {
    // Emptied first, so a frame whose raycast throws leaves no stale ray.
    openRays.length = 0
    openUv = null
    const volumeTargets = collectRayTargets()
    // The rays' hits on the volume strip, for its hover.
    volumeHover.length = 0
    for (let i = 0; i < 2; i++) {
      const { shown, onVolume } = aimRay(i, volumeTargets)
      // `visible` is three's: false for a controller with no pose, whose
      // ray is cast from the last pose it had, so it reads nothing and
      // aims at nothing on the strip.
      const posed = controllers[i].visible
      // A ray on the primary globe, or on nothing, may be on its smoke.
      if (posed && (!shown || shown.object === ctx.globe)) {
        openRays.push(aimedRays[i].copy(raycaster.ray))
        if (!openUv && shown?.uv) openUv = openUvs[i].copy(shown.uv)
      }
      if (shown?.point) {
        const distance = shown.distance
        // Scale Z so the line ends exactly at the hit. Min clamp
        // avoids a degenerate zero-length scale on extreme close-up.
        rayLines[i].scale.z = Math.max(0.001, distance / RAY_LENGTH)
        dots[i].position.copy(shown.point)
        dots[i].visible = true
      } else {
        rayLines[i].scale.z = 1
        dots[i].visible = false
      }
      // Else a lost controller left on the bar holds its reading up forever.
      if (posed && onVolume) volumeHover.push(onVolume)
    }
    // The button a press would hit, lit, for each ray: either hand can
    // press, and a collider is wider than the box it lights.
    ctx.hud.hoverVolume(volumeHover)
  }

  /** Poll thumbstick Y across controllers and scale globe accordingly. */
  /** Scroll speed for the browse panel: canvas pixels per second at full thumbstick deflection. */
  const BROWSE_SCROLL_SPEED = 400

  function updateThumbstickZoom(deltaSeconds: number): void {
    // Each Quest controller maps axes [2, 3] to the thumbstick
    // (axes [0, 1] are the touchpad, which the Quest doesn't
    // have). We iterate our two controllers directly using the
    // stashed inputSources array rather than `session.inputSources`:
    // the former is indexed 1:1 with `controllers[i]` / `rayOnBrowse[i]`,
    // the latter can interleave transient-pointer / gaze sources
    // that throw off index-based lookups.
    const session = ctx.renderer.xr.getSession()
    if (!session) return
    let zoomAxis = 0
    let scrollAxis = 0
    /** The ray's surfaces, gathered once a frame and only when a push
     *  starts. */
    let latchTargets: readonly THREE.Mesh[] | undefined
    for (let i = 0; i < 2; i++) {
      const y = stickY(i)
      // At rest (`releaseSticksAtRest` has forgotten the push).
      if (Math.abs(y) <= THUMBSTICK_DEADZONE) continue
      // A push is for what the ray was on when it started, and stays
      // so until the stick is back at rest; if the ray leaves that, the
      // push does nothing.
      if (stickPush[i] === null) {
        // Decided by where the ray is now, not where last frame's dot
        // left it: aiming onto the strip and pushing in one frame is a
        // step, not a zoom for the whole push.
        // Defensive, as `updateRayVisuals` is: a failed raycast keeps
        // last frame's target rather than break the frame.
        try {
          aimRay(i, latchTargets ??= collectRayTargets())
        } catch { /* last frame's target stands */ }
      }
      const push = (stickPush[i] ??= rayOnVolume[i] ?? (rayOnBrowse[i] ? 'browse' : 'zoom'))
      if (push === 'none') continue
      if (push === 'browse') {
        // The browse panel takes the Y axis to scroll instead of zoom.
        if (rayOnBrowse[i] && Math.abs(y) > Math.abs(scrollAxis)) scrollAxis = y
        continue
      }
      if (push === 'zoom') {
        // Invert so pushing up → zoom in. Take the strongest signal
        // across controllers (user might use either hand).
        const signed = -y
        if (Math.abs(signed) > Math.abs(zoomAxis)) zoomAxis = signed
        continue
      }
      // On the volume strip: step the half the push started on, once
      // and again every `VOLUME_STEP_REPEAT_MS` while held, while the
      // ray stays on it.
      if (rayOnVolume[i] !== push || Math.abs(y) < VOLUME_STEP_THRESHOLD) continue
      const dir = y < 0 ? 1 : -1
      const now = performance.now()
      if (dir !== volumeStepDir[i] || now - volumeStepAt[i] >= VOLUME_STEP_REPEAT_MS) {
        volumeStepDir[i] = dir
        volumeStepAt[i] = now
        ctx.onHudAction(`volume-${push}-${dir > 0 ? 'up' : 'down'}`)
      }
    }
    if (zoomAxis !== 0) {
      // Capture the start-of-gesture scale on the rising edge so
      // the matching release can report a magnitude that means
      // "scale ratio over the whole gesture", not "ratio for the
      // last frame". Approximate log-ratio is the privacy-friendly
      // choice — small fractional values for small zooms,
      // ±1 / ±2 for an order-of-magnitude change.
      if (!wasZoomingThumbstick) {
        zoomGestureStartScale = ctx.globe.scale.x
      }
      const factor = Math.pow(ZOOM_RATE_PER_SECOND, zoomAxis * deltaSeconds)
      const next = ctx.globe.scale.x * factor
      const clamped = Math.max(MIN_GLOBE_SCALE, Math.min(MAX_GLOBE_SCALE, next))
      ctx.globe.scale.setScalar(clamped)
      wasZoomingThumbstick = true
    } else if (wasZoomingThumbstick) {
      // Thumbstick was pushing zoom last frame and returned to
      // neutral this frame — the user let go and the globe scale
      // is now settled.
      wasZoomingThumbstick = false
      ctx.onCameraSettled?.()
      // Tier B: thumbstick zoom released. Magnitude is the log2
      // ratio over the whole gesture: +1 = doubled, -1 = halved,
      // 0 = unchanged. Bounded by the MIN/MAX globe scale clamp
      // so it can't run away.
      const endScale = ctx.globe.scale.x
      if (zoomGestureStartScale > 0 && endScale > 0) {
        const log2Ratio = Math.log2(endScale / zoomGestureStartScale)
        emitVrInteraction('thumbstick_zoom', log2Ratio)
      }
      zoomGestureStartScale = 0
    }
    if (scrollAxis !== 0) {
      ctx.browse.scroll(scrollAxis * BROWSE_SCROLL_SPEED * deltaSeconds)
    }
  }
  /** Edge-triggered flag for thumbstick-zoom settle. Set true while
   * zoom axis is non-zero; flipping back to false fires one
   * `onCameraSettled` callback. */
  let wasZoomingThumbstick = false
  /** Globe scale at the moment the user started a thumbstick-zoom
   * gesture. Captured on the rising edge so the matching release
   * can report a magnitude that means "ratio over the whole
   * gesture", not "ratio for the last frame". */
  let zoomGestureStartScale = 0

  return {
    isHolding() {
      return rotationMode.kind === 'single' || rotationMode.kind === 'two-hand' || wasZoomingThumbstick
    },

    endCoast() {
      if (rotationMode.kind === 'inertia') rotationMode = { kind: 'idle' }
    },

    openRays() {
      return openRays
    },

    openGlobeUv() {
      return openUv
    },

    globeHoverUv() {
      for (const controller of controllers) {
        if (!controller) continue
        const hit = pickHit(controller)
        if (hit?.kind === 'globe' && hit.uv) return { x: hit.uv.x, y: hit.uv.y }
      }
      return null
    },
    update(deltaSeconds) {
      switch (rotationMode.kind) {
        case 'idle':
          break
        case 'single':
          updateSingle(rotationMode)
          break
        case 'two-hand':
          updateTwoHand(rotationMode)
          break
        case 'inertia':
          updateInertia(rotationMode, deltaSeconds)
          break
      }

      // Overlay drag — writes a new customWorldOffset to the
      // overlay manager each frame based on the controller's
      // current pose. tourOverlay.update (called later in
      // vrSession's render loop) picks it up and positions the
      // panel; the panel "follows" the controller like a held
      // card until the user releases the trigger.
      if (overlayDrag.kind === 'overlay') {
        const controller = controllers[overlayDrag.controllerIndex]
        controller.getWorldPosition(dragScratchPos)
        controller.getWorldQuaternion(dragScratchQuat)
        // Rotate the stored local offset into world space by the
        // current controller quaternion, then add controller pos.
        dragScratchOffset.copy(overlayDrag.initialOffsetLocal).applyQuaternion(dragScratchQuat)
        dragScratchOffset.add(dragScratchPos)
        // Now `dragScratchOffset` holds the desired panel world
        // position. Convert to relative to where the panels hang
        // before passing to setOverlayCustomOffset so the panel
        // continues to track the globe if it moves in AR placement.
        dragScratchOffset.sub(ctx.panelAnchor)
        ctx.tourOverlay.setOverlayCustomOffset(overlayDrag.overlayId, dragScratchOffset)
      }

      // Browse panel touch drag-scroll. Pending → scroll transitions
      // when the pointer moves past the threshold; once scrolling,
      // feed the live UV to the panel each frame. A touch tap (no
      // movement) stays pending and resolves as a select on release.
      // Phones have no thumbstick, so this is their only way to
      // scroll the list.
      if (browseDrag.kind !== 'idle') {
        const uv = browsePanelUv(browseDrag.controllerIndex)
        if (uv) {
          if (browseDrag.kind === 'pending') {
            if (Math.abs(uv.y - browseDrag.startUv.y) >= BROWSE_DRAG_THRESHOLD) {
              // Promote to a scroll and cancel the armed card select
              // so dragging on a card scrolls rather than selecting.
              // The baseline is the pointer now, not the press point,
              // so the list doesn't jump by the threshold distance.
              const idx = browseDrag.controllerIndex
              browseArmed[idx] = null
              ctx.browse.beginDrag(uv)
              browseDrag = { kind: 'scroll', controllerIndex: idx }
            }
          } else {
            ctx.browse.dragTo(uv)
          }
        }
      }

      // Velocity tracker only runs during user-driven rotation;
      // inertia drives itself from a captured velocity and would
      // otherwise feed back into its own decay calculation.
      const isUserRotating =
        rotationMode.kind === 'single' || rotationMode.kind === 'two-hand'
      updateVelocityTracking(deltaSeconds, isUserRotating)

      // Thumbstick zoom runs in idle + single modes. Suppressed
      // during two-hand (pinch owns scale) and inertia (avoid
      // accidental scale during a flick spin).
      releaseSticksAtRest()
      if (rotationMode.kind !== 'two-hand' && rotationMode.kind !== 'inertia') {
        updateThumbstickZoom(deltaSeconds)
      }

      // Update the visible laser dot + ray length last. The raycast
      // reads each globe's world matrix as the last render left it, so
      // the dot is a frame behind a globe turning, zooming or, past 1×,
      // receding (`vrGlobeView.ts`), which is not visible at 72 Hz.
      // The try/catch is defensive — the grabbed-globe guard in
      // updateSingle and the stable-array design of
      // ctx.getAllGlobes() should prevent raycast errors, but a
      // silent frame-break on an unexpected throw would be worse
      // than a frame with missing dots. Log once so persistent
      // failures are visible in the Quest console without spamming
      // the log at XR frame rate.
      try {
        updateRayVisuals()
      } catch (err) {
        if (!rayVisualErrorLogged) {
          rayVisualErrorLogged = true
          logger.warn('[VR] updateRayVisuals error (further errors suppressed):', err)
        }
      }
    },

    dispose() {
      // Three.js doesn't provide a `removeEventListener` for the
      // bound-lambda pattern without stashing references; instead
      // we remove the controllers from the scene entirely, which
      // releases the pose tracking and GC'd listeners with them.
      for (let i = 0; i < controllers.length; i++) {
        const controller = controllers[i]
        controller.remove(rayLines[i])
        ctx.scene.remove(controller)
        const line = rayLines[i]
        ;(line.geometry as THREE.BufferGeometry).dispose()
        ;(line.material as THREE.Material).dispose()
      }
      for (let i = 0; i < grips.length; i++) {
        // Removing the grip from the scene also removes the
        // controller-model child + releases its glTF resources via
        // Three.js' standard scene-graph disposal.
        ctx.scene.remove(grips[i])
      }
      for (const sprite of tooltips) {
        const mat = sprite.material as THREE.SpriteMaterial
        mat.map?.dispose()
        mat.dispose()
      }
      for (let i = 0; i < dots.length; i++) {
        const dot = dots[i]
        ctx.scene.remove(dot)
        ;(dot.geometry as THREE.BufferGeometry).dispose()
        ;(dot.material as THREE.Material).dispose()
      }
    },
  }
}

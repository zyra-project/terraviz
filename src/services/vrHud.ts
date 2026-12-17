// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Floating in-VR HUD — a small panel with dataset title, play/pause
 * button, and exit-VR button. Rendered as a `CanvasTexture` on a
 * `PlaneGeometry` so we can use familiar 2D canvas drawing (text,
 * icons) instead of spinning up another shader for UI work.
 *
 * The HUD exposes its mesh so `vrSession` can attach it to the scene,
 * and a `hitTest(uv)` method so `vrInteraction` can translate a
 * raycast intersection into a semantic action. `vrInteraction` is
 * responsible for doing the raycast — this module only knows about
 * the 2D layout of its own buttons in UV space.
 *
 * See {@link file://./../../docs/VR_INVESTIGATION_PLAN.md VR_INVESTIGATION_PLAN.md}.
 */

import type * as THREE from 'three'
import { createVrDataNotice, type VrNoticeEntry } from './vrDataNotice'
import { createVrVolumeStrip, type VrVolumeControl, type VrVolumeControlGroup, type VrVolumeStripState } from './vrVolumeStrip'
import { createSeenMemory, DATA_NOTICE_VR_SEEN_STORAGE_KEY, defaultSeenStorage, type SeenMemory } from '../ui/dataNoticeUI'

/** World-space size of the HUD plane. Wide strip that tucks below the globe. */
const HUD_WIDTH = 0.6
const HUD_HEIGHT = 0.15

/**
 * Where the HUD starts, and nothing more: from the session's first
 * frame `vrSession.ts` places it at the globe's position plus its
 * `hudOffset`, 0.65 m below the globe's centre and 0.15 m toward the
 * viewer, every frame, so it goes with a globe placed in AR, and turns
 * it to face the camera. That puts it just under the globe's lower
 * edge (a 0.5 m radius at the globe's starting scale), inside the gaze
 * cone of someone looking at the globe; with the default globe at
 * (0, 1.3, -1.5) on a local-floor space it is at (0, 0.65, -1.35),
 * about 1.5 to 1.7 m from a standing visitor's eyes, not the 1 m this
 * starting point suggests. What is read on or beside the HUD (the
 * data notice's sizes in `vrDataNotice.ts`) is sized for that
 * distance. `depthTest: false` and `renderOrder` on the mesh keep it
 * drawn over the globe wherever the two meet.
 *
 * An earlier placement put the HUD at chest level for a standing
 * user (y=0.75, z=-1.05): in the field of view, but on-headset
 * testing missed it, since seeing it took a deliberate look down.
 */
const HUD_POSITION = { x: 0, y: 1.0, z: -1.0 }

/** Between the volume strip's top and the notice's text panel. */
const STRIP_PANEL_GAP = 0.008

/** Canvas resolution. 4:1 ratio matches the 0.6 × 0.15 m plane. */
const CANVAS_WIDTH = 1024
const CANVAS_HEIGHT = 256

/**
 * Hit-region layout in UV space. `u` runs 0 (left) → 1 (right), `v`
 * runs 0 (bottom) → 1 (top) — Three.js' default PlaneGeometry UVs.
 * All regions are full-height bands; users don't need fine-grained
 * vertical targeting for buttons this small.
 *
 * Layout when a video dataset is loaded:
 *   [play-pause] [mute] [ title ...  ] [browse] [exit]
 *     0.00-0.14   .14-.28   0.28-0.64    0.64-    0.82-
 *                                         0.82     1.00
 *
 * The title shrank from 46 % of the bar to 36 % to fit the mute
 * button next to play-pause — those two are a logical group
 * ("audio/video playback controls") so they belong together.
 */
const BUTTON_LAYOUT = {
  playPause: { uMin: 0.0, uMax: 0.14 },
  mute: { uMin: 0.14, uMax: 0.28 },
  browse: { uMin: 0.64, uMax: 0.82 },
  exit: { uMin: 0.82, uMax: 1.0 },
  // 0.28-0.64 is the dataset title — non-interactive.
} as const

/** `notice` is a press on the data notice bar (`vrDataNotice.ts`),
 *  which opens or closes the full text; `notice-next` a press on the
 *  open text panel, which turns to its next page or, on the last,
 *  closes it. */
export type VrHudAction = 'play-pause' | 'mute' | 'browse' | 'exit-vr' | 'notice' | 'notice-next' | `volume-${VrVolumeControl}`

/**
 * The volume's reading on the HUD: the flat globe's pointer readout
 * over a volume (`formatVolumeReading`) without its place, which in a
 * headset is where the ray goes, split in two lines for the HUD's
 * narrow column; or the flat globe's words for a value not read
 * (`formatVolumeUnread`).
 */
export type VrVolumeReadout = { value: string; level: string } | { unavailable: string }

/** Whether two volume readings draw the same. */
export function sameVolumeReadout(a: VrVolumeReadout | null | undefined, b: VrVolumeReadout | null | undefined): boolean {
  if (!a || !b) return !a === !b
  if ('unavailable' in a || 'unavailable' in b) {
    return 'unavailable' in a && 'unavailable' in b && a.unavailable === b.unavailable
  }
  return a.value === b.value && a.level === b.level
}

/**
 * `text` at the largest of `sizes` (pixels, largest first) at which
 * `measure` finds it no wider than `maxWidth`; past the smallest, cut
 * with an ellipsis at that size until it fits, keeping at least four
 * characters, as the title is. A reading shrinks before it loses a
 * character, since the end of a reading is its units or its height.
 */
export function fitLine(
  measure: (text: string, px: number) => number,
  text: string,
  maxWidth: number,
  sizes: readonly number[],
): { text: string; px: number } {
  for (const px of sizes) {
    if (measure(text, px) <= maxWidth) return { text, px }
  }
  const px = sizes[sizes.length - 1]
  let cut = text
  while (measure(cut, px) > maxWidth && cut.length > 4) cut = cut.slice(0, -2) + '…'
  return { text: cut, px }
}

/** The volume reading's lines, each at the first size that fits: the
 *  value in the readout's face, the level and the words for a value not
 *  read in the title's, all no smaller than the volume strip's words
 *  shrink to (`vrVolumeStrip.ts`) but the value, a number in a fixed
 *  pitch. */
const VOLUME_VALUE_SIZES = [40, 36, 32] as const
const VOLUME_LEVEL_SIZES = [34, 32, 30] as const
const VOLUME_UNREAD_SIZES = [38, 34, 30] as const
const MONO_FACE = 'ui-monospace, SFMono-Regular, Menlo, monospace'
const PROSE_FACE = 'system-ui, -apple-system, sans-serif'

export interface VrHudState {
  /** Title shown in the middle of the panel. Null/empty renders "No dataset". */
  datasetTitle: string | null
  /** Drives the play/pause icon. */
  isPlaying: boolean
  /** Hides the play/pause + mute buttons when the loaded dataset is an image (no playback). */
  hasVideo: boolean
  /** Drives the speaker / muted-speaker icon variant on the mute button. */
  isMuted: boolean
  /**
   * Number of panels in the 2D layout (1/2/4). When > 1 the HUD renders
   * a small indicator strip so the user can see how many globes exist
   * and which one they're currently controlling.
   */
  panelCount: number
  /** Which panel index is primary — drives the highlighted dot in the strip. */
  primaryIndex: number
  /**
   * Drives the Browse button's active-state highlight. True when the
   * in-VR dataset browse panel is currently visible — gives the user
   * visual feedback that tapping the button will close it rather than
   * open a second one.
   */
  browseOpen: boolean
  /**
   * Value under the controller's aim on a data-encoded dataset, already
   * formatted with units — the in-VR counterpart of the 2D globe's
   * lat/lon strip. Null for a picture dataset, for a point outside a
   * regional dataset's box, or when nothing is aimed at a globe, in
   * which case the title keeps the full width it has today.
   */
  probeReadout?: string | null
  /**
   * Over the primary globe's 3D volume, what a controller's ray reads
   * there (`docs/VOLUMETRIC_DATA_PLAN.md` Part 5, Phase 3d), in place of
   * `probeReadout`: one cell of air's value with its level's height on a
   * line beneath, or the words for a value that could not be read there.
   * Null or absent while no ray reads the volume.
   */
  volumeReadout?: VrVolumeReadout | null
  /**
   * Short warning under the title — set while the globe shows the
   * placeholder Earth because the dataset failed to load or the
   * loading scene gave up waiting, so the grey globe isn't mistaken
   * for the data. The readout takes the slot when both are set.
   * While it is set, the data notice bar is hidden: a placeholder globe
   * is not the data the notice describes.
   */
  notice?: string | null
  /**
   * The operators' data notices on the globes (`vrNoticeEntries`), the
   * primary's first: drawn on a bar under the HUD whose press opens
   * the full text above it. Empty or absent draws no bar.
   */
  dataNotices?: readonly VrNoticeEntry[]
  /**
   * The primary globe's 3D volume: its disclosure, the flat globe's
   * chip ("Heights ×50 · 0–12 km"), and its stepped Heights and Opacity
   * buttons, on a strip just above the HUD (`vrVolumeStrip.ts`). Absent
   * or null while no volume shows.
   */
  volume?: VrVolumeStripState | null
}

export interface VrHudHandle {
  /** The Three.js mesh — add to the scene, no further handling needed. */
  readonly mesh: THREE.Mesh
  /** Update visible state. Triggers a canvas redraw. */
  setState(state: VrHudState): void
  /**
   * Map a UV-space intersection (from a controller raycast) to an
   * action. Returns null if the ray hit the panel but not a button.
   * The caller (vrInteraction) supplies the UV directly from the
   * `Raycaster.intersectObject(mesh)` result.
   */
  hitTest(uv: { x: number; y: number }): VrHudAction | null
  /**
   * The data notice bar while it shows, and its text panel while open,
   * none while the HUD itself is hidden (the loading scene). Children
   * of `mesh`, so they follow it; raycast them as well as `mesh`, and
   * map a hit with `hitTestNotice`.
   */
  noticeTargets(): THREE.Mesh[]
  /** The action for a press on one of `noticeTargets`: `notice` for the
   *  bar, `notice-next` for the panel. */
  hitTestNotice(object: THREE.Object3D): VrHudAction | null
  /** The volume strip while it shows, none while the HUD itself is
   *  hidden. A child of `mesh`; raycast it and map a hit with
   *  `hitTestVolume`. */
  volumeTargets(): THREE.Mesh[]
  /** The action for a point (UV) of the volume strip: a step of the
   *  heights or opacity, or null off a button or on a dimmed one. */
  hitTestVolume(uv: { x: number; y: number }): VrHudAction | null
  /** The half of the volume strip nearer a point (UV), which the
   *  thumbstick steps while the ray is on it. */
  volumeGroupAt(uv: { x: number; y: number }): VrVolumeControlGroup | null
  /** Light the volume strip's buttons under these points (UV), one per
   *  ray on the strip. */
  hoverVolume(uvs: ReadonlyArray<{ x: number; y: number }>): void
  /** Opens or closes the data notice's text panel. */
  toggleNotice(): void
  /** Turns the open text panel to its next page, or closes it. */
  advanceNotice(): void
  /** How far below the HUD's bottom edge the notice bar reaches, with a
   *  margin: move what sits under the HUD down by this. 0 with no bar. */
  noticeBarDrop(): number
  /** How far the volume strip rises above the HUD's top edge, with its
   *  gap: 0 while it is hidden. What the session puts above the HUD (the
   *  AR Place button) moves up by as much. */
  stripRise(): number
  /** Keeps the text panel's bottom edge at least `y` metres above the
   *  HUD's centre, clear of the AR Place button, measured with no volume
   *  strip: while the strip shows, the floor rises with it, as the
   *  button does (`stripRise`). */
  setNoticePanelFloor(y: number): void
  dispose(): void
}

/**
 * Draw the HUD contents into a 2D canvas. Called every time state
 * changes — cheap enough at this resolution (1024 × 256) that we
 * don't bother with partial redraws.
 */
function drawCanvas(
  ctx: CanvasRenderingContext2D,
  state: VrHudState,
): void {
  const w = CANVAS_WIDTH
  const h = CANVAS_HEIGHT

  // Clear + translucent dark background. Matches the glass-surface
  // look used by the 2D UI (see src/styles/tokens.css).
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = 'rgba(13, 13, 18, 0.85)'
  ctx.fillRect(0, 0, w, h)

  // Thin border
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)'
  ctx.lineWidth = 2
  ctx.strokeRect(1, 1, w - 2, h - 2)

  // --- Left: play/pause button (or spacer if no video) ---
  const ppMinX = BUTTON_LAYOUT.playPause.uMin * w
  const ppMaxX = BUTTON_LAYOUT.playPause.uMax * w
  const ppCenterX = (ppMinX + ppMaxX) / 2
  const ppCenterY = h / 2

  if (state.hasVideo) {
    ctx.fillStyle = 'rgba(77, 166, 255, 0.9)' // --color-accent
    if (state.isPlaying) {
      // Pause icon — two vertical bars
      const barW = 16
      const barH = 72
      ctx.fillRect(ppCenterX - barW - 6, ppCenterY - barH / 2, barW, barH)
      ctx.fillRect(ppCenterX + 6, ppCenterY - barH / 2, barW, barH)
    } else {
      // Play icon — right-pointing triangle
      const size = 40
      ctx.beginPath()
      ctx.moveTo(ppCenterX - size / 2, ppCenterY - size)
      ctx.lineTo(ppCenterX - size / 2, ppCenterY + size)
      ctx.lineTo(ppCenterX + size, ppCenterY)
      ctx.closePath()
      ctx.fill()
    }

    // --- Mute button (speaker glyph / speaker-with-slash when muted) ---
    const muMinX = BUTTON_LAYOUT.mute.uMin * w
    const muMaxX = BUTTON_LAYOUT.mute.uMax * w
    const muCenterX = (muMinX + muMaxX) / 2
    const muCenterY = h / 2
    ctx.fillStyle = state.isMuted
      ? 'rgba(232, 234, 240, 0.5)' // dimmed when muted
      : 'rgba(77, 166, 255, 0.9)' // accent when sound is on
    // Speaker body: rectangular base + triangular cone
    const bodyW = 16
    const bodyH = 32
    const coneW = 28
    const coneH = 60
    ctx.beginPath()
    // Rectangular part (left side of speaker)
    ctx.moveTo(muCenterX - coneW / 2 - bodyW, muCenterY - bodyH / 2)
    ctx.lineTo(muCenterX - coneW / 2, muCenterY - bodyH / 2)
    // Triangular cone tip (right side — points away)
    ctx.lineTo(muCenterX + coneW / 2, muCenterY - coneH / 2)
    ctx.lineTo(muCenterX + coneW / 2, muCenterY + coneH / 2)
    ctx.lineTo(muCenterX - coneW / 2, muCenterY + bodyH / 2)
    ctx.lineTo(muCenterX - coneW / 2 - bodyW, muCenterY + bodyH / 2)
    ctx.closePath()
    ctx.fill()
    if (state.isMuted) {
      // Slash through the speaker when muted.
      ctx.strokeStyle = 'rgba(232, 234, 240, 0.85)'
      ctx.lineWidth = 6
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(muCenterX - coneW / 2 - bodyW - 6, muCenterY - coneH / 2 - 6)
      ctx.lineTo(muCenterX + coneW / 2 + 6, muCenterY + coneH / 2 + 6)
      ctx.stroke()
    } else {
      // Two short arc "sound waves" emanating to the right.
      ctx.strokeStyle = 'rgba(77, 166, 255, 0.9)'
      ctx.lineWidth = 5
      ctx.lineCap = 'round'
      for (const r of [18, 32]) {
        ctx.beginPath()
        ctx.arc(muCenterX + coneW / 2 + 4, muCenterY, r, -Math.PI / 4, Math.PI / 4)
        ctx.stroke()
      }
    }
  }

  // --- Middle: dataset title ---
  // When no dataset is loaded the MVP has nothing to play, so steer
  // the user back to the 2D browse panel. Dataset switching inside
  // VR is Phase 3 work (see VR_INVESTIGATION_PLAN.md).
  //
  // Running date display lives on its own floating panel above the
  // globe (vrTimeLabel) — not here. Embedding it in the HUD
  // required the host to feed a per-frame string AND the HUD to
  // redraw its canvas every frame, which was both wasteful and
  // indirect. The session/host computes the label string (from
  // video.currentTime via `VrSessionContext.getDatasetTimeLabel`
  // in main.ts); vrTimeLabel just renders what it's given and
  // billboards to face the user.
  const titleText = state.datasetTitle || 'Load a dataset in 2D view first'
  ctx.fillStyle = '#e8eaf0' // --color-text
  ctx.font = '500 54px system-ui, -apple-system, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  // Title region grows left when there's no video (play/pause and
  // mute are hidden), so image datasets don't waste the left third
  // of the HUD on blank space. Right edge always stops before the
  // Browse button regardless.
  //
  // Crude ellipsis — if the title doesn't fit at full size, truncate
  // character-by-character until it does. Fine for typical dataset
  // names (< 40 chars); a longer implementation would binary-search.
  const titleUMin = state.hasVideo ? BUTTON_LAYOUT.mute.uMax : 0
  const titleUMax = BUTTON_LAYOUT.browse.uMin
  const titleMaxWidth = (titleUMax - titleUMin) * w * 0.92
  const titleCenterX = ((titleUMin + titleUMax) / 2) * w
  let title = titleText
  while (ctx.measureText(title).width > titleMaxWidth && title.length > 4) {
    title = title.slice(0, -2) + '…'
  }
  // The readout shares the title's column: title lifts, value sits
  // under it in the accent colour. Only a data-encoded dataset ever
  // supplies one, so every existing dataset keeps the centred
  // full-height title it has today.
  // A volume reading takes the slot over the surface's and the notice,
  // as the flat globe's readout tries the volume first; with its level
  // it is two lines, so the title lifts further.
  const volumeReadout = state.volumeReadout ?? null
  const readout = volumeReadout ? null : state.probeReadout
  const notice = readout || volumeReadout ? null : state.notice
  const volumeLines = volumeReadout && !('unavailable' in volumeReadout) ? volumeReadout : null
  ctx.fillText(title, titleCenterX, volumeLines ? h / 2 - 56 : readout || notice || volumeReadout ? h / 2 - 26 : h / 2)
  const fit = (text: string, sizes: readonly number[], face: string) =>
    fitLine((t, px) => {
      ctx.font = `500 ${px}px ${face}`
      return ctx.measureText(t).width
    }, text, titleMaxWidth, sizes)
  const drawFitted = (line: { text: string; px: number }, face: string, y: number) => {
    ctx.font = `500 ${line.px}px ${face}`
    ctx.fillText(line.text, titleCenterX, y)
  }
  if (volumeLines) {
    ctx.fillStyle = '#4da6ff' // --color-accent, as the surface's readout
    drawFitted(fit(volumeLines.value, VOLUME_VALUE_SIZES, MONO_FACE), MONO_FACE, h / 2 + 4)
    ctx.fillStyle = '#e8eaf0' // --color-text: the value is the number, its level says where
    drawFitted(fit(volumeLines.level, VOLUME_LEVEL_SIZES, PROSE_FACE), PROSE_FACE, h / 2 + 58)
  } else if (volumeReadout && 'unavailable' in volumeReadout) {
    // Prose in the readout's colour: it stands where a value would.
    ctx.fillStyle = '#4da6ff'
    drawFitted(fit(volumeReadout.unavailable, VOLUME_UNREAD_SIZES, PROSE_FACE), PROSE_FACE, h / 2 + 30)
  } else if (readout) {
    ctx.fillStyle = '#4da6ff' // --color-accent
    ctx.font = '500 40px ui-monospace, SFMono-Regular, Menlo, monospace'
    let value = readout
    while (ctx.measureText(value).width > titleMaxWidth && value.length > 4) {
      value = value.slice(0, -2) + '…'
    }
    ctx.fillText(value, titleCenterX, h / 2 + 30)
  } else if (notice) {
    // Same slot as the readout, in the warning colour and the title's
    // proportional face — it's prose, not a number.
    ctx.fillStyle = '#e0a23c' // --color-warning fallback
    ctx.font = '500 38px system-ui, -apple-system, sans-serif'
    let text = notice
    while (ctx.measureText(text).width > titleMaxWidth && text.length > 4) {
      text = text.slice(0, -2) + '…'
    }
    ctx.fillText(text, titleCenterX, h / 2 + 30)
  }

  // --- Browse button (three horizontal bars, "list" glyph) ---
  // Highlights in accent when the panel is currently open so the
  // user sees the toggle state; otherwise renders in the default
  // text color to match the exit button's weight.
  const brMinX = BUTTON_LAYOUT.browse.uMin * w
  const brMaxX = BUTTON_LAYOUT.browse.uMax * w
  const brCenterX = (brMinX + brMaxX) / 2
  const brCenterY = h / 2
  ctx.fillStyle = state.browseOpen
    ? 'rgba(77, 166, 255, 0.95)' // --color-accent
    : 'rgba(232, 234, 240, 0.85)'
  const barW = 64
  const barH = 8
  const barGap = 16
  const totalH = barH * 3 + barGap * 2
  const topY = brCenterY - totalH / 2
  for (let i = 0; i < 3; i++) {
    const y = topY + i * (barH + barGap)
    ctx.fillRect(brCenterX - barW / 2, y, barW, barH)
  }

  // --- Right: exit VR button (×) ---
  const exMinX = BUTTON_LAYOUT.exit.uMin * w
  const exMaxX = BUTTON_LAYOUT.exit.uMax * w
  const exCenterX = (exMinX + exMaxX) / 2
  const exCenterY = h / 2
  ctx.strokeStyle = 'rgba(232, 234, 240, 0.85)'
  ctx.lineWidth = 7
  ctx.lineCap = 'round'
  const armLength = 32
  ctx.beginPath()
  ctx.moveTo(exCenterX - armLength, exCenterY - armLength)
  ctx.lineTo(exCenterX + armLength, exCenterY + armLength)
  ctx.moveTo(exCenterX + armLength, exCenterY - armLength)
  ctx.lineTo(exCenterX - armLength, exCenterY + armLength)
  ctx.stroke()

  // --- Top-center: multi-panel indicator strip ---
  // Tiny dots near the top edge of the HUD, one per panel in the 2D
  // layout, with the primary drawn in the accent colour and others
  // dimmed. Omitted entirely when there's only one panel — single-
  // globe sessions have no use for this affordance.
  if (state.panelCount > 1) {
    const dotRadius = 6
    const dotSpacing = 24
    const totalWidth = (state.panelCount - 1) * dotSpacing
    const startX = w / 2 - totalWidth / 2
    const y = 22
    for (let i = 0; i < state.panelCount; i++) {
      const cx = startX + i * dotSpacing
      ctx.beginPath()
      ctx.arc(cx, y, dotRadius, 0, Math.PI * 2)
      ctx.fillStyle = i === state.primaryIndex
        ? 'rgba(77, 166, 255, 0.95)'
        : 'rgba(232, 234, 240, 0.35)'
      ctx.fill()
    }
  }
}

/**
 * Build the HUD. Caller is responsible for adding `handle.mesh` to
 * the scene, calling `setState()` when dataset or play state changes,
 * and calling `dispose()` on session end.
 */
export interface VrHudOptions {
  /** The memory of data notice wordings already met in VR, which opens
   *  the notice's panel on a wording's first sight; `localStorage`'s by
   *  default, null for a panel that opens only when pressed. */
  seenNotices?: SeenMemory | null
}

export function createVrHud(THREE_: typeof THREE, options: VrHudOptions = {}): VrHudHandle {
  const canvas = document.createElement('canvas')
  canvas.width = CANVAS_WIDTH
  canvas.height = CANVAS_HEIGHT
  const ctx2d = canvas.getContext('2d')
  if (!ctx2d) throw new Error('[VR HUD] 2D canvas context unavailable')

  const texture = new THREE_.CanvasTexture(canvas)
  texture.colorSpace = THREE_.SRGBColorSpace
  texture.minFilter = THREE_.LinearFilter
  texture.magFilter = THREE_.LinearFilter

  const material = new THREE_.MeshBasicMaterial({
    map: texture,
    transparent: true,
    // Render on top of the globe even when the HUD is visually
    // beyond the globe's bottom edge — avoids z-fighting fussiness
    // and is the expected UI behaviour anyway.
    depthTest: false,
    depthWrite: false,
  })
  // `renderOrder` > 0 + depthTest:false guarantees the HUD draws
  // after the scene geometry so it's always visible.
  const geometry = new THREE_.PlaneGeometry(HUD_WIDTH, HUD_HEIGHT)
  const mesh = new THREE_.Mesh(geometry, material)
  mesh.position.set(HUD_POSITION.x, HUD_POSITION.y, HUD_POSITION.z)
  mesh.renderOrder = 10

  // The data notice's bar and panel ride on the HUD, so they follow it
  // wherever the session places it and face the visitor with it.
  const seenNotices = options.seenNotices === undefined
    ? createSeenMemory(defaultSeenStorage(), DATA_NOTICE_VR_SEEN_STORAGE_KEY)
    : options.seenNotices
  const dataNotice = createVrDataNotice(THREE_, HUD_HEIGHT, seenNotices)
  mesh.add(dataNotice.bar, dataNotice.panel)
  // The volume's disclosure rides on the HUD's top edge. The notice's
  // text panel, which opens over the HUD, starts above it.
  const volumeStrip = createVrVolumeStrip(THREE_, HUD_HEIGHT)
  const volumeTargetList: THREE.Mesh[] = []
  mesh.add(volumeStrip.mesh)
  /** The floor the session asked for (`setNoticePanelFloor`), before the
   *  strip raises it. */
  let askedPanelFloor = 0
  const placeNoticePanel = () => {
    const strip = volumeStrip.heightAboveHud()
    // Above the strip, and above whatever the session keeps above the
    // HUD, which rises with the strip.
    const overStrip = strip > 0 ? HUD_HEIGHT / 2 + strip + STRIP_PANEL_GAP : 0
    dataNotice.setPanelFloor(Math.max(askedPanelFloor > 0 ? askedPanelFloor + strip : 0, overStrip))
  }

  // Mutable state; the canvas redraw is idempotent, so tracking the
  // current state here means setState() can skip redraws when nothing
  // changed (cheap but a nice win during typical playback).
  let currentState: VrHudState = {
    datasetTitle: null,
    isPlaying: false,
    hasVideo: false,
    isMuted: true,
    panelCount: 1,
    primaryIndex: 0,
    browseOpen: false,
  }

  function redraw() {
    drawCanvas(ctx2d!, currentState)
    texture.needsUpdate = true
  }

  // Initial paint so the HUD isn't blank for the first frame.
  redraw()

  return {
    mesh,

    setState(state) {
      // Before the HUD's own check: the bar keeps its own, and has to
      // follow the data-missing warning even when nothing else changed,
      // and the HUD's own visibility, so a notice met under the loading
      // scene opens its panel when the scene lifts, not unseen before.
      dataNotice.setEntries(state.dataNotices ?? [], Boolean(state.notice), mesh.visible)
      const stripWas = volumeStrip.heightAboveHud()
      volumeStrip.setState(state.volume ?? null)
      if (volumeStrip.heightAboveHud() !== stripWas) placeNoticePanel()
      const changed =
        state.datasetTitle !== currentState.datasetTitle ||
        state.isPlaying !== currentState.isPlaying ||
        state.hasVideo !== currentState.hasVideo ||
        state.isMuted !== currentState.isMuted ||
        state.panelCount !== currentState.panelCount ||
        state.primaryIndex !== currentState.primaryIndex ||
        state.browseOpen !== currentState.browseOpen ||
        (state.probeReadout ?? null) !== (currentState.probeReadout ?? null) ||
        !sameVolumeReadout(state.volumeReadout, currentState.volumeReadout) ||
        (state.notice ?? null) !== (currentState.notice ?? null)
      if (!changed) return
      currentState = state
      redraw()
    },

    hitTest(uv) {
      const { x: u, y: v } = uv
      if (v < 0 || v > 1) return null
      if (
        currentState.hasVideo &&
        u >= BUTTON_LAYOUT.playPause.uMin &&
        u <= BUTTON_LAYOUT.playPause.uMax
      ) {
        return 'play-pause'
      }
      if (
        currentState.hasVideo &&
        u >= BUTTON_LAYOUT.mute.uMin &&
        u <= BUTTON_LAYOUT.mute.uMax
      ) {
        return 'mute'
      }
      if (u >= BUTTON_LAYOUT.browse.uMin && u <= BUTTON_LAYOUT.browse.uMax) {
        return 'browse'
      }
      if (u >= BUTTON_LAYOUT.exit.uMin && u <= BUTTON_LAYOUT.exit.uMax) {
        return 'exit-vr'
      }
      return null
    },

    noticeTargets: () => (mesh.visible ? dataNotice.targets() : []),

    hitTestNotice(object) {
      if (object === dataNotice.bar) return 'notice'
      if (object === dataNotice.panel) return 'notice-next'
      return null
    },

    volumeTargets() {
      // One array, refilled: the ray reads this every XR frame.
      volumeTargetList.length = 0
      if (mesh.visible && volumeStrip.mesh.visible) volumeTargetList.push(volumeStrip.mesh)
      return volumeTargetList
    },

    hitTestVolume(uv) {
      const control = volumeStrip.hitTest(uv)
      return control ? `volume-${control}` : null
    },

    volumeGroupAt: (uv) => volumeStrip.groupAt(uv),

    hoverVolume: (uvs) => volumeStrip.setHover(uvs),

    toggleNotice() {
      dataNotice.toggle()
    },

    advanceNotice() {
      dataNotice.advance()
    },

    noticeBarDrop: () => (mesh.visible ? dataNotice.dropBelowHud() : 0),

    stripRise: () => volumeStrip.heightAboveHud(),

    setNoticePanelFloor(y) {
      askedPanelFloor = y
      placeNoticePanel()
    },

    dispose() {
      dataNotice.dispose()
      volumeStrip.dispose()
      texture.dispose()
      material.dispose()
      geometry.dispose()
    },
  }
}

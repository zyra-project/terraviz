// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * ViewportManager — orchestrates one or more synchronised MapRenderer
 * instances inside a CSS grid container.
 *
 * **Scope** — creates/destroys MapRenderer instances to match a target
 * layout (1, 2h, 2v, or 4 panels), wires each one's `move` event to
 * mirror camera state to every sibling, and tracks a "primary" index
 * that drives playback, screenshots, and the info panel.
 *
 * **Dataset-agnostic.** ViewportManager does not load or own datasets.
 * It exposes renderers via `getPrimary()` / `getRendererAt()`; callers
 * (main.ts) keep a parallel per-panel dataset state array and load
 * into the right renderer. ViewportManager fires `onPrimaryChange` and
 * `onLayoutChange` callbacks so callers can react.
 *
 * **Primary affordance.** Each non-primary panel gets a small pill
 * button ("1" / "2" / "3" / "4") in the top-left that, when clicked,
 * promotes that panel to primary. The primary panel's button is
 * styled differently and does nothing on click. The primary panel
 * also gets a subtle accent border.
 *
 * **Camera sync** uses `jumpTo` (not `easeTo`) on siblings so motion is
 * instantaneous and doesn't compound across panels. A `syncLock` flag
 * prevents the move event we dispatch on siblings from re-entering
 * the sync path — without it, every `jumpTo` would fire another
 * `move` and we'd recurse forever.
 *
 * The module-level `activeRenderer` singleton in mapRenderer.ts is
 * kept in sync via `setActiveMapRenderer()` so screenshotService
 * (which can't easily take a renderer argument) always captures the
 * primary.
 */

import { CAMERA_SYNC_EVENT, MapRenderer, cameraSyncEventFor, setActiveMapRenderer } from './mapRenderer'
import type { ColorScaleDisplay } from './colorScaleDisplay'
import { logger } from '../utils/logger'
import { emit } from '../analytics'
import { t } from '../i18n'
import { announcePolite } from '../ui/domUtils'
import { noticeIcon } from '../ui/dataNoticeUI'
import type { DataNoticeIcon } from '../types/data-notice'
import { maxVideoPanels } from '../utils/deviceCapability'

/** Map the internal ViewLayout string into the bucket the analytics
 * schema understands ('1globe' / '2globes' / '4globes'). */
function layoutForEvent(layout: ViewLayout): '1globe' | '2globes' | '4globes' {
  if (layout === '1') return '1globe'
  if (layout === '4') return '4globes'
  return '2globes'
}

/** Viewport layout identifier. */
export type ViewLayout = '1' | '2h' | '2v' | '4'

/** How many panels a given layout renders. */
const PANEL_COUNT: Record<ViewLayout, number> = {
  '1': 1,
  '2h': 2,
  '2v': 2,
  '4': 4,
}

/**
 * Reduce a requested layout to one the device can actually hold.
 *
 * A phone cannot keep more than {@link MAX_VIDEO_PANELS_PHONE} video
 * decoders alive; the third one crashes the tab while it is still
 * loading (terraviz#230). Nothing downstream can recover from that, and
 * a tour asks for four panels without knowing what device it is on, so
 * the request is reduced here rather than honoured and then survived.
 *
 * Orientation picks the two-panel variant, because it decides whether
 * the result is usable: stacked on a portrait phone gives each globe
 * the full width, where side-by-side would give it under 200px.
 *
 * Pure and exported for tests. `maxPanels` is the caller's cap so the
 * policy stays in `deviceCapability`.
 */
export function clampLayoutToPanelBudget(
  layout: ViewLayout,
  maxPanels: number,
  portrait: boolean,
): ViewLayout {
  if (PANEL_COUNT[layout] <= maxPanels) return layout
  if (maxPanels <= 1) return '1'
  return portrait ? '2v' : '2h'
}

/**
 * CSS `grid-template` shorthand for each layout. The number of columns
 * in the area strings MUST match the number of column sizes after `/`
 * or CSS grid falls back to implicit tracks and the visible area
 * shrinks (bug seen in Phase 2: `2v` was written as `"a" "b" / 1fr 1fr`
 * which only populated the left half of the container).
 */
const GRID_TEMPLATE: Record<ViewLayout, string> = {
  '1': '"a" / 1fr',
  '2h': '"a b" / 1fr 1fr',
  '2v': '"a" "b" / 1fr',
  '4': '"a b" "c d" / 1fr 1fr',
}

/** Callbacks fired by the manager so callers can keep parallel state. */
export interface ViewportManagerCallbacks {
  /**
   * Fired after a `setLayout` call that changed the panel count, with
   * the new count. Callers should resize their parallel per-panel
   * state arrays. Not fired on init — callers know the starting count.
   */
  onLayoutChange?(newCount: number, oldCount: number): void
  /**
   * Fired when `promoteToPrimary` changes the primary index, with
   * the new and previous indices. Callers should rewire UI bound to
   * "the current dataset" (info panel, playback controls, URL, etc.).
   */
  onPrimaryChange?(newIndex: number, oldIndex: number): void
  /**
   * Telemetry-only — return the dataset id currently loaded in
   * the given slot (or null when the panel shows the default
   * Earth). Forwarded into each MapRenderer at init so
   * `camera_settled` events can carry `layer_id`. Optional;
   * absent → MapRenderer reports null layer_id.
   */
  getLayerIdForSlot?(slot: number): string | null
  /**
   * A person's move stopped auto-rotate on some panel's globe, so a
   * control showing it on should say it is off.
   */
  onAutoRotateStopped?(): void
  /** A panel's globe turned its 3D terrain on or off, so a disclosure
   *  giving the terrain's factor should be redrawn. */
  onTerrainChange?(slot: number): void
}

/** What one panel shows, for its accessible name. Titles, not ids:
 *  `null` is the bare Earth, or no 3D layer. */
export interface PanelSubject {
  surface: string | null
  volume: string | null
  /** The data notice the surface dataset carries, by its label (the
   *  app's default for one without), and its icon, which the panel's
   *  indicator shows (`docs/DATA_DISCLAIMER_PLAN.md`, multi-globe). */
  notice?: { label: string; icon: DataNoticeIcon } | null
}

/**
 * A globe's accessible name: what it shows, the 3D layer above it if
 * there is one, and which panel it is when there are several. The key
 * hint and the role description are read after it, so the name says
 * only what differs between globes.
 */
export function globeLabel(subject: PanelSubject, index: number, count: number): string {
  const title = subject.surface || t('viewport.globe.earth')
  const surface = subject.notice
    ? t('viewport.globe.withNotice', { surface: title, label: subject.notice.label })
    : title
  const shown = subject.volume
    ? t('viewport.globe.withVolume', { surface, volume: subject.volume })
    : surface
  return count > 1
    ? t('viewport.globe.panel', { index: index + 1, count, subject: shown })
    : shown
}

/** The notices a panel can show, most explanatory first. */
type NoticeKind = 'displayLost' | 'streamFailed' | 'outOfRange' | 'timeMismatch' | 'volumeFallback'

/**
 * What each notice says on screen, and what is read aloud (`null`: not
 * read when it appears). Out of range is not read as it appears: it
 * comes and goes as an animation plays. It is read by `sayOutOfRange`,
 * from the check made when playback is paused and settled, the same
 * check that finds a time mismatch, when someone is listening. A table
 * rather than two chains of conditions, so a kind added to the union
 * cannot be left without either.
 */
const NOTICE_TEXT = {
  displayLost: () => ({ shown: t('viewport.panel.displayLost'), spoken: t('viewport.panel.displayLost') }),
  streamFailed: () => ({ shown: t('viewport.panel.streamFailed'), spoken: t('viewport.panel.streamFailed') }),
  outOfRange: () => ({ shown: t('viewport.panel.outOfRange'), spoken: null }),
  timeMismatch: (date: string) => ({
    shown: t('viewport.panel.timeMismatch', { date }),
    // On screen it sits beside the time label it contradicts; spoken,
    // "Showing <date>" would sound like ordinary status.
    spoken: t('viewport.panel.timeMismatchSpoken', { date }),
  }),
  volumeFallback: () => ({ shown: t('viewport.panel.volumeFallback'), spoken: t('viewport.panel.volumeFallbackSpoken') }),
} satisfies Record<NoticeKind, (date: string) => { shown: string; spoken: string | null }>

/**
 * Put a notice's icon on a panel's indicator, or take it off. The icon
 * is decoration (`aria-hidden`): the globe's own name carries the
 * label, and the strip names the panels each notice is on. It matches
 * the strip's icon, so a sighted visitor can tell which panels carry
 * which notice at a glance. Rewritten only when the icon changes.
 */
export function markIndicatorNotice(
  indicator: HTMLElement,
  notice: { icon: DataNoticeIcon } | null,
): void {
  const current = indicator.querySelector<SVGSVGElement>('svg.data-notice-icon')
  const want = notice ? `data-notice-icon--${notice.icon}` : null
  if (current && want && current.classList.contains(want)) return
  current?.remove()
  indicator.classList.toggle('viewport-indicator--noticed', notice !== null)
  if (notice) indicator.append(noticeIcon(notice.icon, indicator.ownerDocument))
}

/** What a screen reader hears when a panel becomes the active one. */
export function activePanelAnnouncement(index: number, title: string | null): string {
  return title
    ? t('viewport.panel.nowActiveShowing', { index: index + 1, title })
    : t('viewport.panel.nowActive', { index: index + 1 })
}

/** One panel in the grid. */
interface Viewport {
  index: number
  container: HTMLDivElement
  renderer: MapRenderer
  indicator: HTMLButtonElement
  /** Floating per-panel legend element — lazily created the first
   *  time the panel needs one, and toggled via classList thereafter. */
  legend: HTMLButtonElement | null
  /** Floating "this panel is not on the labelled date" notice —
   *  lazily created the first time a panel needs one. */
  timeNotice: HTMLDivElement | null
  /** Date this panel is actually showing, when it contradicts the label. */
  noticeDate: string | null
  /** True once this panel's stream has failed terminally. */
  streamFailed: boolean
  /** True once this panel's WebGL context has been lost. Never unset
   *  while there is no repair — see `markPanelDisplayLost`. */
  displayLost: boolean
  /** True while this panel's dataset offers a 3D volume it shows as
   *  the 2D companion instead (`setPanelVolumeNotice`). */
  volumeFallback: boolean
  /** True while this panel's dataset does not cover the labelled date. */
  outOfRange: boolean
  /** The notice text last read aloud, so the same notice found again
   *  by a later check is not read twice. */
  announcedNotice: string | null
  /** What the panel shows, for the canvas's accessible name. */
  subject: PanelSubject
  /** Floating per-panel colorbar for data-encoded datasets. Replaced
   *  wholesale rather than mutated, because a display change alters the
   *  gradient, the ticks and the accessible name together. */
  colorbar: HTMLElement | null
  onMove: (e?: object) => void
  /** Removes the listeners that stop auto-rotate when a person moves
   *  this panel (`watchForPerson`). */
  unwatchPerson: () => void
}

export class ViewportManager {
  private grid: HTMLElement | null = null
  private viewports: Viewport[] = []
  private layout: ViewLayout = '1'
  private primaryIndex = 0
  /** Re-entrancy guard for mirrored camera moves. */
  private syncLock = false
  private callbacks: ViewportManagerCallbacks = {}

  /**
   * Initialize the manager with a grid element and the starting layout.
   * Creates the initial set of panels and their MapRenderers.
   */
  init(
    grid: HTMLElement,
    initialLayout: ViewLayout = '1',
    callbacks: ViewportManagerCallbacks = {},
  ): void {
    this.grid = grid
    this.callbacks = callbacks
    // Boot into what the device can hold. A deep link can name a layout
    // (`?layout=4`) as directly as a tour can, and `setLayout`'s clamp
    // is downstream of here.
    initialLayout = clampLayoutToPanelBudget(
      initialLayout,
      maxVideoPanels(),
      typeof window !== 'undefined' && window.innerHeight >= window.innerWidth,
    )
    this.applyGridTemplate(initialLayout)
    this.layout = initialLayout

    const count = PANEL_COUNT[initialLayout]
    for (let i = 0; i < count; i++) {
      this.addViewport(i)
    }
    this.refreshActiveRenderer()
    this.refreshPrimaryStyling()
    this.renderGlobeLabels()
  }

  /**
   * Change the layout. Adds or removes panels as needed, reusing
   * existing ones. Camera state is copied from the primary to any
   * newly-created panels so the visual transition is seamless.
   *
   * Fires `onLayoutChange` after the panels have been added/removed
   * so callers can resize their parallel per-panel state arrays.
   */
  setLayout(
    layout: ViewLayout,
    trigger: 'tools' | 'tour' | 'orbit' = 'tools',
  ): void {
    if (!this.grid) {
      logger.warn('[ViewportManager] setLayout called before init')
      return
    }
    // What the device can hold, not what was asked for. A tour asks for
    // four panels without knowing what it is running on, and on a phone
    // the third video decoder crashes the tab mid-load — see
    // `clampLayoutToPanelBudget`.
    const requested = layout
    layout = clampLayoutToPanelBudget(
      layout,
      maxVideoPanels(),
      typeof window !== 'undefined' && window.innerHeight >= window.innerWidth,
    )
    if (layout !== requested) {
      logger.info(`[ViewportManager] Layout ${requested} reduced to ${layout} for this device`)
    }

    if (layout === this.layout) return

    const targetCount = PANEL_COUNT[layout]
    const previousCount = this.viewports.length

    // Remove excess panels (back-to-front so indices stay stable)
    while (this.viewports.length > targetCount) {
      const vp = this.viewports.pop()!
      this.destroyViewport(vp)
    }

    this.applyGridTemplate(layout)
    this.layout = layout

    // Add new panels seeded from the primary's current camera state
    while (this.viewports.length < targetCount) {
      const idx = this.viewports.length
      this.addViewport(idx)
    }

    // Primary might have been removed — clamp
    const previousPrimary = this.primaryIndex
    if (this.primaryIndex >= this.viewports.length) {
      this.primaryIndex = 0
    }
    this.refreshActiveRenderer()
    this.refreshPrimaryStyling()
    // "Panel 2 of 4" is wrong on every panel once the count changes.
    this.renderGlobeLabels()
    this.resizeAll()

    emit({
      event_type: 'layout_changed',
      layout: layoutForEvent(layout),
      trigger,
    })

    if (previousCount !== targetCount) {
      this.callbacks.onLayoutChange?.(targetCount, previousCount)
    }
    if (previousPrimary !== this.primaryIndex) {
      this.callbacks.onPrimaryChange?.(this.primaryIndex, previousPrimary)
    }
  }

  /** Get the primary (drives playback/screenshots/info panel). */
  getPrimary(): MapRenderer | null {
    return this.viewports[this.primaryIndex]?.renderer ?? null
  }

  /** Get the renderer at a specific slot, or null if out of range. */
  getRendererAt(slot: number): MapRenderer | null {
    return this.viewports[slot]?.renderer ?? null
  }

  /** Get all current renderers in panel order. */
  getAll(): MapRenderer[] {
    return this.viewports.map(v => v.renderer)
  }

  /**
   * Apply a data-encoded viewing transform to every panel.
   *
   * Fanned out rather than applied to the primary alone: in a 2- or
   * 4-globe layout the panels are meant to be compared, and comparing
   * two fields through two different palettes is worse than useless.
   * Panels showing picture datasets ignore it.
   */
  setColorScaleDisplay(display: ColorScaleDisplay): void {
    for (const vp of this.viewports) vp.renderer.setColorScaleDisplay(display)
  }

  /** Current layout. */
  getLayout(): ViewLayout {
    return this.layout
  }

  /** Current primary index. */
  getPrimaryIndex(): number {
    return this.primaryIndex
  }

  /** Number of active panels. */
  getPanelCount(): number {
    return this.viewports.length
  }

  /**
   * Mark a panel as primary. Updates the active-renderer singleton so
   * screenshot consumers pick up the change and fires `onPrimaryChange`
   * so callers can rewire bound UI.
   */
  promoteToPrimary(index: number): void {
    if (index < 0 || index >= this.viewports.length) {
      logger.warn(`[ViewportManager] promoteToPrimary: index ${index} out of range`)
      return
    }
    if (index === this.primaryIndex) return
    const previous = this.primaryIndex
    this.primaryIndex = index
    this.refreshActiveRenderer()
    this.refreshPrimaryStyling()
    emit({
      event_type: 'viewport_focus',
      slot_index: String(index),
      layout: layoutForEvent(this.layout),
    })
    this.callbacks.onPrimaryChange?.(this.primaryIndex, previous)
  }

  /** Resize all MapLibre instances — call after CSS grid changes. */
  resizeAll(): void {
    for (const vp of this.viewports) {
      vp.renderer.getMap()?.resize()
    }
  }

  /**
   * Mark a panel as outside the current temporal range (i.e. the
   * primary's real-world date doesn't overlap with this panel's
   * dataset). Adds `.out-of-range` to the panel container so CSS can
   * apply a visual indicator (dim overlay + label). Clears on
   * `isOutOfRange=false` or when the panel's renderer is destroyed.
   */
  setOutOfRange(slot: number, isOutOfRange: boolean): void {
    const vp = this.viewports[slot]
    if (!vp || vp.outOfRange === isOutOfRange) return
    vp.outOfRange = isOutOfRange
    vp.container.classList.toggle('out-of-range', isOutOfRange)
    this.renderPanelNotice(slot)
  }

  /**
   * Read a panel's out-of-range notice aloud, once while it stays out
   * of range. Called from the paused-and-settled check, so a panel
   * with no data for the labelled date is not the one condition a
   * screen reader is never told, while one merely on another date is.
   * Nothing is read unless the notice on screen is the out-of-range
   * one. Takes the formatted date the panel holds instead, which the
   * dimmed picture shows and a listener cannot see.
   */
  sayOutOfRange(slot: number, shownDate: string): void {
    const vp = this.viewports[slot]
    if (!vp?.outOfRange || vp.displayLost || vp.streamFailed) return
    this.speakNotice(slot, t('viewport.panel.outOfRangeSpoken', { date: shownDate }))
  }

  /**
   * Say what a panel shows, for its globe's accessible name. Called on
   * every legend refresh; an unchanged name is not rewritten, so a
   * screen reader on the globe is not made to read it again.
   */
  setPanelSubject(slot: number, subject: PanelSubject): void {
    const vp = this.viewports[slot]
    if (!vp) return
    vp.subject = { surface: subject.surface, volume: subject.volume, notice: subject.notice ?? null }
    vp.renderer.setCanvasDescription(globeLabel(vp.subject, slot, this.viewports.length))
    markIndicatorNotice(vp.indicator, vp.subject.notice ?? null)
  }

  /** Name every globe again, after the count or the subjects change. */
  private renderGlobeLabels(): void {
    for (const vp of this.viewports) {
      vp.renderer.setCanvasDescription(globeLabel(vp.subject, vp.index, this.viewports.length))
    }
  }

  /**
   * Mount, update, or clear the "not on the labelled date" notice.
   *
   * The multi-globe layout shows one time label for every panel, derived
   * from the primary. When a sibling is verifiably somewhere else, this
   * is how the panel stops the label from speaking for it — it names the
   * date the panel is actually on rather than just marking it wrong.
   *
   * Mutually exclusive with the out-of-range treatment by construction:
   * a panel whose range does not cover the labelled date is reported as
   * `uncovered` and never reaches here, so the two never stack.
   *
   * Takes the already-formatted date the panel is actually showing —
   * the caller owns date formatting, this owns the sentence around it.
   * `null` hides the notice.
   */
  setPanelTimeNotice(slot: number, shownDate: string | null): void {
    const vp = this.viewports[slot]
    if (!vp) return
    vp.noticeDate = shownDate
    this.renderPanelNotice(slot)
  }

  /**
   * Mark a panel whose WebGL context has been lost. **One-way.**
   *
   * There is no clearing counterpart, and its absence is the point.
   * Restoring the context is not repairing the panel: MapLibre rebuilds
   * its own resources, `earthTileLayer`'s textures and programs stay
   * gone, and the globe comes back with tiles and no data. A setter
   * that took a boolean let the restore withdraw the only diagnosis the
   * user had, while the thing it diagnosed was still true — and where a
   * stream had also failed it handed them a notice naming the wrong
   * subsystem. The notice reads *"reload to restore"*; clearing it
   * without a reload contradicts it.
   *
   * The clear belongs with the repair half, which does not exist yet.
   * Whoever writes it adds a way to unset this, deliberately, at the
   * point where it becomes true.
   */
  markPanelDisplayLost(slot: number): void {
    const vp = this.viewports[slot]
    if (!vp) return
    vp.displayLost = true
    this.renderPanelNotice(slot)
  }

  /**
   * Mark a panel whose stream has failed terminally.
   *
   * Distinct from the time notice because the cause is knowable and
   * permanent: the panel is not merely behind the label, it has stopped
   * and will not catch up on its own.
   */
  setPanelStreamNotice(slot: number, failed: boolean): void {
    const vp = this.viewports[slot]
    if (!vp) return
    vp.streamFailed = failed
    this.renderPanelNotice(slot)
  }

  /**
   * Mark a panel whose dataset offers a 3D volume that is shown as its
   * 2D companion instead (`docs/VOLUMETRIC_DATA_PLAN.md` Part 7: "better
   * a correct 2D field than a slideshow", with a notice): the device
   * cannot decode the atlas, it would not load, or the pass could not
   * draw. Ranked last: it describes what the panel draws, correctly,
   * where every other notice says the panel is wrong.
   */
  setPanelVolumeNotice(slot: number, on: boolean): void {
    const vp = this.viewports[slot]
    if (!vp || vp.volumeFallback === on) return
    vp.volumeFallback = on
    this.renderPanelNotice(slot)
  }

  /**
   * Paint whichever notice this panel has earned.
   *
   * A failed stream outranks a time mismatch. Both describe the same
   * observable — this panel is not showing the moment the shared label
   * claims — but the failure says *why*, and unlike a mismatch it will
   * not resolve on the next frame. Showing the weaker one on top of it
   * would replace an explanation with a symptom.
   */
  private renderPanelNotice(slot: number): void {
    const vp = this.viewports[slot]
    if (!vp) return

    // Ordered by how much of the panel each explains. A dead context
    // takes the whole globe with it, so it outranks a dead stream,
    // which in turn outranks a frame that is merely behind the label.
    // Out of range and a time mismatch never stack (see
    // `setPanelTimeNotice`).
    const kind: NoticeKind | null = vp.displayLost
      ? 'displayLost'
      : vp.streamFailed
        ? 'streamFailed'
        : vp.outOfRange
          ? 'outOfRange'
          : vp.noticeDate
            ? 'timeMismatch'
            : vp.volumeFallback
              ? 'volumeFallback'
              : null

    if (!kind) {
      if (vp.timeNotice) vp.timeNotice.classList.add('hidden')
      vp.announcedNotice = null
      return
    }
    const { shown, spoken } = NOTICE_TEXT[kind](vp.noticeDate ?? '')

    if (!vp.timeNotice) {
      const el = document.createElement('div')
      el.className = 'panel-time-notice'
      vp.container.appendChild(el)
      vp.timeNotice = el
    }
    if (vp.timeNotice.textContent !== shown) vp.timeNotice.textContent = shown
    vp.timeNotice.classList.remove('hidden')

    // Spoken through the page's own live region rather than by making
    // the notice one: a region created with its text already in it is
    // not announced, and this one is created the moment it is needed.
    // Polite, since it corrects something already on screen. Once per
    // text, so the same notice found by a later check is not read
    // again, and named by panel when there are several. Several panels
    // in one pass are read together (`announcePolite` gathers a frame).
    if (spoken !== null) this.speakNotice(slot, spoken)
  }

  /** Read a notice once per text, named by panel when there are several. */
  private speakNotice(slot: number, spoken: string): void {
    const vp = this.viewports[slot]
    if (!vp || vp.announcedNotice === spoken) return
    vp.announcedNotice = spoken
    announcePolite(this.viewports.length > 1
      ? t('viewport.panel.notice', { index: slot + 1, notice: spoken })
      : spoken)
  }

  /**
   * Mount, update, or clear the floating legend inside a panel.
   *
   * - `legendLink` non-null → render an <img> button showing the
   *   legend; clicking it invokes `onClick` with the button so callers
   *   can open their full-size modal and return focus to it. The
   *   button is lazily created on first call and reused on subsequent
   *   calls.
   * - `legendLink` null → hide the legend element if it exists.
   *
   * The visible/hidden toggle is managed via a `.hidden` class so
   * the DOM + event listener persist across toggles — the caller
   * doesn't have to re-wire the click handler on every change.
   */
  setPanelLegend(
    slot: number,
    legendLink: string | null,
    /** `onClick` receives the button, so the legend modal can return
     *  focus to it. */
    options: { title?: string; onClick?: (button: HTMLButtonElement) => void } = {},
  ): void {
    const vp = this.viewports[slot]
    if (!vp) return

    if (!legendLink) {
      if (vp.legend) vp.legend.classList.add('hidden')
      return
    }

    if (!vp.legend) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'panel-legend'
      const img = document.createElement('img')
      // The button carries the name; the picture adds nothing to it.
      img.alt = ''
      btn.appendChild(img)
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        const handler = (btn as HTMLButtonElement & { _onClick?: (button: HTMLButtonElement) => void })._onClick
        handler?.(btn)
      })
      // The legend modal returns focus here when it closes, so a held
      // Enter that closed it repeats onto this button, and a native
      // button clicks on each repeated Enter: the modal would close and
      // open again. One open per press, as on the info panel's thumbnail.
      btn.addEventListener('keydown', (ev) => {
        if (ev.repeat && (ev.key === 'Enter' || ev.key === ' ')) ev.preventDefault()
      })
      vp.container.appendChild(btn)
      vp.legend = btn
    }

    const img = vp.legend.querySelector('img')
    if (img && img.src !== legendLink) {
      img.src = legendLink
    }
    const name = options.title
      ? t('viewport.legend.enlarge', { title: options.title })
      : t('viewport.legend.enlargeUntitled')
    vp.legend.title = name
    vp.legend.setAttribute('aria-label', name)
    // Stash the current click handler on the element so the single
    // stable click listener above can dispatch to the latest one.
    ;(vp.legend as HTMLButtonElement & { _onClick?: (button: HTMLButtonElement) => void })._onClick = options.onClick
    vp.legend.classList.remove('hidden')
  }

  /**
   * Mount (or clear) a rendered colorbar on a panel.
   *
   * A sibling of `setPanelLegend` rather than a mode inside it. The
   * legend path takes a URL and owns an `<img>`; a colorbar is built
   * from the row's `ColorScale` and rebuilt whenever the display
   * transform changes, so folding the two together would mean one
   * method with two disjoint halves. Callers show at most one — see
   * `refreshPanelLegends` in `main.ts`, which prefers the colorbar
   * whenever the dataset carries a scale, because for a data-encoded
   * row the uploaded legend image describes at best the same thing and
   * at worst an older encode.
   */
  setPanelColorbar(slot: number, element: HTMLElement | null): void {
    const vp = this.viewports[slot]
    if (!vp) return
    vp.colorbar?.remove()
    vp.colorbar = null
    if (!element) return
    vp.container.appendChild(element)
    vp.colorbar = element
  }

  /**
   * Show or hide a loading overlay on a specific panel. The overlay
   * is lazily created on first use and toggled via a `.hidden` class
   * thereafter. When `isLoading` is true, the panel shows a centered
   * spinner and "Loading <title>…" (or "Loading…" with no title),
   * and the globe content dims behind it.
   * When false, the overlay is hidden and the panel is fully visible.
   */
  setPanelLoading(slot: number, isLoading: boolean, title?: string): void {
    const vp = this.viewports[slot]
    if (!vp) return

    let overlay = vp.container.querySelector('.panel-loading') as HTMLDivElement | null
    if (!overlay) {
      overlay = document.createElement('div')
      overlay.className = 'panel-loading hidden'
      const spinner = document.createElement('div')
      spinner.className = 'panel-loading-spinner'
      const text = document.createElement('span')
      text.className = 'panel-loading-label'
      overlay.append(spinner, text)
      vp.container.appendChild(overlay)
    }

    const label = overlay.querySelector('.panel-loading-label')
    if (label) {
      label.textContent = title
        ? t('viewport.panel.loadingDataset', { title })
        : t('viewport.panel.loading')
    }

    overlay.classList.toggle('hidden', !isLoading)
  }

  /** Show/hide every panel's legend element without changing the
   *  underlying dataset binding. Used by the Legend toggle in Tools. */
  setAllLegendsVisible(visible: boolean): void {
    for (const vp of this.viewports) {
      if (!vp.legend) continue
      // Only show when the element has a loaded src — empty panels
      // shouldn't suddenly flash a legend frame.
      const img = vp.legend.querySelector('img') as HTMLImageElement | null
      const hasSrc = !!img?.src
      vp.legend.classList.toggle('hidden', !visible || !hasSrc)
    }
  }

  /** Dispose all viewports. */
  dispose(): void {
    for (const vp of this.viewports) {
      this.destroyViewport(vp)
    }
    this.viewports = []
    setActiveMapRenderer(null)
    this.grid = null
    this.callbacks = {}
  }

  // --- internals ---

  private applyGridTemplate(layout: ViewLayout): void {
    if (!this.grid) return
    this.grid.style.display = 'grid'
    // Explicit template with named areas so we can reliably assign
    // each panel to a grid cell via grid-area: a/b/c/d.
    this.grid.style.gridTemplate = GRID_TEMPLATE[layout]
    this.grid.setAttribute('data-layout', layout)
  }

  private addViewport(index: number): void {
    if (!this.grid) return

    const container = document.createElement('div')
    container.className = 'map-viewport'
    container.style.position = 'relative'
    container.style.width = '100%'
    container.style.height = '100%'
    container.style.background = '#000'
    container.style.overflow = 'hidden'
    container.setAttribute('data-viewport-index', String(index))
    // Assign to a named grid area — a/b/c/d in panel order.
    container.style.gridArea = String.fromCharCode('a'.charCodeAt(0) + index)
    this.grid.appendChild(container)

    const renderer = new MapRenderer()
    const canvasId = index === 0 ? 'globe-canvas' : `globe-canvas-${index}`
    const getLayerId = this.callbacks.getLayerIdForSlot
      ? () => this.callbacks.getLayerIdForSlot!(index)
      : undefined
    renderer.init(container, {
      canvasId,
      slotIndex: index,
      getLayerId,
      // The notice is DOM, not WebGL, so it still draws over a dead
      // canvas — which is the whole reason it can report this at all.
      onContextLost: () => this.markPanelDisplayLost(index),
      onAutoRotateStopped: () => this.callbacks.onAutoRotateStopped?.(),
      onTerrainChange: () => this.callbacks.onTerrainChange?.(index),
    })

    // Primary-indicator pill: shown on every panel, numbered 1-based.
    // Click on a non-primary pill promotes that panel to primary. The
    // primary pill is styled as "active" and does nothing on click.
    // Hidden entirely when there's only one panel — no need for a
    // picker when there's nothing to pick.
    const indicator = document.createElement('button')
    indicator.type = 'button'
    indicator.className = 'viewport-indicator'
    indicator.textContent = String(index + 1)
    // Named for what pressing it does; which panel is active now is
    // `aria-current` (`refreshPrimaryStyling`), since "pressed" on a
    // command that has already happened reads as nonsense.
    const makeActive = t('viewport.panel.makeActive', { index: index + 1 })
    indicator.title = makeActive
    indicator.setAttribute('aria-label', makeActive)
    indicator.addEventListener('click', (ev) => {
      ev.stopPropagation()
      this.promoteToPrimary(index)
    })
    container.appendChild(indicator)

    // If there's already a primary, copy its camera state so new panels
    // don't flash the default center before their first sync.
    const primary = this.viewports[this.primaryIndex]?.renderer.getMap()
    if (primary) {
      const map = renderer.getMap()
      if (map) {
        // Run after the new map's 'load' so the camera is definitely set
        map.once('load', () => {
          map.jumpTo({
            center: primary.getCenter(),
            zoom: primary.getZoom(),
            bearing: primary.getBearing(),
            pitch: primary.getPitch(),
          }, CAMERA_SYNC_EVENT)
        })
      }
    }

    const onMove = (e?: object) => this.syncCameras(index, e)
    renderer.getMap()?.on('move', onMove)
    const unwatchPerson = this.watchForPerson(index, renderer)

    this.viewports.push({
      index, container, renderer, indicator,
      legend: null, colorbar: null, timeNotice: null, noticeDate: null,
      streamFailed: false, displayLost: false, volumeFallback: false, outOfRange: false, announcedNotice: null,
      subject: { surface: null, volume: null },
      onMove, unwatchPerson,
    })
  }

  /**
   * Stop auto-rotate when a person moves this panel. Rotation runs on
   * one globe (usually the primary, from the Tools menu or a tour) and
   * reaches the others by camera sync, and that globe stops for a
   * person's move only on itself, so a drag, key or wheel on another
   * panel was pulled back into the spin within ten seconds. Listening
   * on every panel and stopping every other one covers whichever globe
   * rotates; a globe that is not rotating ignores it. A move made to
   * keep a panel in step carries no event of a person's and stops
   * nothing.
   *
   * The wheel is caught on its own event, not its `movestart`, which
   * scroll zoom fires on the panel's next frame: by then the rotating
   * globe's lockstep `jumpTo` may already have stopped this panel's
   * map, and a notch with it.
   */
  private watchForPerson(index: number, renderer: MapRenderer): () => void {
    const map = renderer.getMap()
    if (!map) return () => {}
    const stopOthers = () => {
      for (const vp of this.viewports) {
        if (vp.index !== index) vp.renderer.interruptAutoRotate()
      }
    }
    const onMoveStart = (e: { originalEvent?: unknown }) => {
      if (e.originalEvent) stopOthers()
    }
    map.on('mousedown', stopOthers)
    map.on('touchstart', stopOthers)
    map.on('wheel', stopOthers)
    map.on('movestart', onMoveStart)
    return () => {
      map.off('mousedown', stopOthers)
      map.off('touchstart', stopOthers)
      map.off('wheel', stopOthers)
      map.off('movestart', onMoveStart)
    }
  }

  private destroyViewport(vp: Viewport): void {
    // Remove the move listener before disposing so dispose() doesn't
    // trigger a cascading sync while the renderer is being torn down.
    vp.renderer.getMap()?.off('move', vp.onMove)
    vp.unwatchPerson()
    vp.renderer.dispose()
    vp.container.remove()
  }

  /**
   * Mirror the camera state from the source panel to every sibling.
   * Uses `jumpTo` (instantaneous) so siblings don't lag or animate,
   * and a re-entrancy guard so the mirrored `move` events don't
   * re-enter this function and recurse.
   */
  private syncCameras(sourceIdx: number, sourceEvent?: object): void {
    if (this.syncLock) return
    if (this.viewports.length <= 1) return

    const sourceMap = this.viewports[sourceIdx]?.renderer.getMap()
    if (!sourceMap) return

    const center = sourceMap.getCenter()
    const zoom = sourceMap.getZoom()
    const bearing = sourceMap.getBearing()
    const pitch = sourceMap.getPitch()
    // The source's auto-rotation stays marked as spin on its siblings.
    const eventData = cameraSyncEventFor(sourceEvent)

    this.syncLock = true
    try {
      for (let i = 0; i < this.viewports.length; i++) {
        if (i === sourceIdx) continue
        const siblingMap = this.viewports[i].renderer.getMap()
        if (!siblingMap) continue
        // Marked, so the sibling does not report this as a settle of
        // its own: the panel that moved reports once, when it rests.
        siblingMap.jumpTo({ center, zoom, bearing, pitch }, eventData)
      }
    } finally {
      this.syncLock = false
    }
  }

  /** Update the module-level active-renderer slot to point at primary. */
  private refreshActiveRenderer(): void {
    const primary = this.viewports[this.primaryIndex]?.renderer ?? null
    setActiveMapRenderer(primary)
  }

  /**
   * Update `.is-primary` class + indicator state on every panel.
   * Hides the indicator entirely in single-viewport mode — there's
   * nothing to switch to.
   */
  private refreshPrimaryStyling(): void {
    const singleView = this.viewports.length <= 1
    for (const vp of this.viewports) {
      const isPrimary = vp.index === this.primaryIndex
      vp.container.classList.toggle('is-primary', isPrimary)
      vp.indicator.classList.toggle('is-primary', isPrimary)
      if (isPrimary) vp.indicator.setAttribute('aria-current', 'true')
      else vp.indicator.removeAttribute('aria-current')
      vp.indicator.style.display = singleView ? 'none' : ''
    }
  }
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A volume's disclosure chip and its 3D view controls
 * (`docs/VOLUMETRIC_DATA_PLAN.md` Part 4, Phase 2d).
 *
 * **The chip is disclosure first.** Exaggeration is to a 3D view what
 * colour limits are to a 2D one, and a screenshot without it misleads,
 * so while a volume is visible the chip stays on screen whatever the
 * Legend toggle says, reading "Vertical ×50", and "Opacity ×2" beside it
 * whenever the opacity is not the volume's own. It is also the button
 * that opens the controls, the way the colorbar opens the colour ones.
 *
 * **Opacity, not "density".** The plan names the extinction gain
 * "density"; on screen that reads as more smoke, which is the claim the
 * march's true-length integration exists to avoid (exaggeration changes
 * the shape, not the amount). The gain changes how the smoke is drawn,
 * not what was measured, and its label says so.
 *
 * Both sliders are logarithmic: a factor of two costs the same travel at
 * 2× as at 100×. Values are rounded to two significant figures before
 * they reach the globe, so the number the chip shows is the number the
 * shader draws with. Every control writes through at once, as the colour
 * controls do: each is one uniform.
 */

import { t } from '../i18n'
import { formatNumber } from '../i18n/format'
import { VOLUME_EXAGGERATION_RANGE, type VolumeView } from '../services/volumeView'
import { closeDisplayControls } from './colorbarUI'

/** The opacity gain a viewer can choose, on the extinction the volume
 *  opened with: a tenth to ten times. */
export const VOLUME_OPACITY_RANGE = Object.freeze({ min: 0.1, max: 10 })

/** Two significant figures: the precision a chip can honestly print, and
 *  so the precision the globe is given. */
function twoFigures(x: number): number {
  if (!(x > 0)) return x
  const p = 10 ** (Math.floor(Math.log10(x)) - 1)
  return Math.round(x / p) * p
}

/** Repair the float noise `twoFigures` leaves (`0.30000000000000004`). */
const clean = (x: number) => Number(x.toPrecision(12))

function logAt(range: { min: number; max: number }, position: number): number {
  const p = Math.min(1, Math.max(0, position))
  const raw = range.min * (range.max / range.min) ** p
  return clean(Math.min(range.max, Math.max(range.min, twoFigures(raw))))
}

function positionOf(range: { min: number; max: number }, value: number): number {
  if (!(value > 0)) return 0
  const p = Math.log(value / range.min) / Math.log(range.max / range.min)
  return Math.min(1, Math.max(0, p))
}

/** The exaggeration at a slider position in [0, 1], and back. */
export const exaggerationAt = (position: number) => logAt(VOLUME_EXAGGERATION_RANGE, position)
export const exaggerationPosition = (exaggeration: number) => positionOf(VOLUME_EXAGGERATION_RANGE, exaggeration)

/** The opacity gain at a slider position in [0, 1], and back. */
export const opacityAt = (position: number) => logAt(VOLUME_OPACITY_RANGE, position)
export const opacityPosition = (gain: number) => positionOf(VOLUME_OPACITY_RANGE, gain)

/** A view's opacity gain on the extinction its volume opened with. */
export function opacityGain(view: VolumeView, baseDensityPerKm: number): number {
  return baseDensityPerKm > 0 ? clean(twoFigures(view.densityPerKm / baseDensityPerKm)) : 1
}

const factor = (x: number) => formatNumber(x, { maximumSignificantDigits: 2 })

/** The chip's visible words: always the exaggeration, and the opacity
 *  when it is not the volume's own. */
export function volumeChipLabel(view: VolumeView, baseDensityPerKm: number): string {
  const vertical = t('volume.chip.vertical', { factor: factor(view.exaggeration) })
  const gain = opacityGain(view, baseDensityPerKm)
  if (gain === 1) return vertical
  return t('volume.chip.both', { vertical, opacity: t('volume.chip.opacity', { factor: factor(gain) }) })
}

export interface VolumeChipOptions {
  view: VolumeView
  /** The extinction the volume opened with: opacity is a gain on it. */
  baseDensityPerKm: number
  /** Opens the controls. Omit to render a chip that only discloses. */
  onOpen?: () => void
}

/** The disclosure chip, a button when it can open the controls. */
export function renderVolumeChip(options: VolumeChipOptions): HTMLElement {
  const { view, baseDensityPerKm, onOpen } = options
  const el = document.createElement(onOpen ? 'button' : 'div')
  el.className = 'panel-volume-chip'
  const label = volumeChipLabel(view, baseDensityPerKm)
  el.textContent = label
  if (el instanceof HTMLButtonElement) {
    el.type = 'button'
    // The visible words lead the name, so a voice user can say them.
    el.setAttribute('aria-label', t('volume.chip.ariaAdjust', { label }))
    el.title = t('volume.chip.tapToAdjust')
    el.addEventListener('click', (ev) => {
      ev.stopPropagation()
      onOpen?.()
    })
  }
  return el
}

export interface VolumeLegendOptions extends VolumeChipOptions {
  /** The volume's colorbar, or `null` when the Legend toggle is off: the
   *  chip stays either way. */
  colorbar: HTMLElement | null
}

/** The chip over the volume's colorbar, placed where a colorbar goes. */
export function renderVolumeLegend(options: VolumeLegendOptions): HTMLElement {
  const group = document.createElement('div')
  group.className = 'panel-volume'
  group.appendChild(renderVolumeChip(options))
  if (options.colorbar) group.appendChild(options.colorbar)
  return group
}

// --- the controls popover --------------------------------------------

export interface VolumeControlsOptions {
  view: VolumeView
  /** The extinction the volume opened with: opacity is a gain on it. */
  baseDensityPerKm: number
  /** What Reset returns to: the view the volume opened at. */
  initialView: VolumeView
  /** Whether the globe is tilted now. */
  tilted: () => boolean
  onChange: (view: VolumeView) => void
  /** Ease the globe flat or tilted. */
  onTilt: (tilted: boolean) => void
  /** Where focus goes when the controls close: the chip, which the page
   *  may have rebuilt while they were open. */
  returnFocus?: () => HTMLElement | null
}

let openPopover: HTMLElement | null = null
let focusOnClose: (() => HTMLElement | null) | undefined

/** Close the 3D view controls, if open. Safe to call unconditionally. */
export function closeVolumeControls(): void {
  if (!openPopover) return
  const hadFocus = openPopover.contains(document.activeElement)
  openPopover.remove()
  openPopover = null
  document.removeEventListener('keydown', onEscape, true)
  if (hadFocus) focusOnClose?.()?.focus()
  focusOnClose = undefined
}

function onEscape(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') {
    ev.stopPropagation()
    closeVolumeControls()
  }
}

let nextId = 0

/** A log slider: a native range from 0 to 1, so it is keyboard-operable
 *  and announced for free, with the factor as its value text. */
function factorSlider(opts: {
  label: string
  hint: string
  position: number
  value: number
  onInput: (position: number) => number
}): HTMLElement {
  const id = `volume-control-${nextId++}`
  const group = document.createElement('div')
  group.className = 'colorbar-controls-group'
  const head = document.createElement('div')
  head.className = 'colorbar-controls-head'
  const label = document.createElement('label')
  label.className = 'colorbar-controls-label'
  label.htmlFor = id
  label.textContent = opts.label
  const readout = document.createElement('span')
  readout.className = 'colorbar-controls-readout'
  readout.setAttribute('aria-hidden', 'true')
  head.append(label, readout)

  const input = document.createElement('input')
  input.type = 'range'
  input.id = id
  input.min = '0'
  input.max = '1'
  input.step = '0.005'
  input.value = String(opts.position)
  input.className = 'colorbar-controls-slider'
  const hint = document.createElement('p')
  hint.className = 'volume-controls-hint'
  hint.id = `${id}-hint`
  hint.textContent = opts.hint
  input.setAttribute('aria-describedby', hint.id)

  const show = (value: number) => {
    readout.textContent = t('volume.controls.factor', { factor: factor(value) })
    input.setAttribute('aria-valuetext', t('volume.controls.factorValueText', { factor: factor(value) }))
  }
  show(opts.value)
  input.addEventListener('input', () => show(opts.onInput(Number(input.value))))
  group.append(head, input, hint)
  return group
}

/**
 * Open the 3D view controls: exaggeration, opacity, show voxels and a
 * tilted-view toggle (MapLibre's tilt gestures are not discoverable),
 * with a reset to the view the volume opened at. A non-modal dialog, as
 * the colour controls are, and it replaces them: both sit in the same
 * corner.
 */
export function openVolumeControls(options: VolumeControlsOptions): HTMLElement {
  closeVolumeControls()
  closeDisplayControls()
  const { baseDensityPerKm, initialView, onChange } = options
  let view = { ...options.view }

  const root = document.createElement('div')
  root.className = 'colorbar-controls volume-controls'
  root.setAttribute('role', 'dialog')
  root.setAttribute('aria-modal', 'false')
  const headingId = `volume-controls-heading-${nextId++}`
  root.setAttribute('aria-labelledby', headingId)

  const header = document.createElement('div')
  header.className = 'colorbar-controls-header'
  const heading = document.createElement('h2')
  heading.id = headingId
  heading.textContent = t('volume.controls.title')
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'colorbar-controls-close'
  close.setAttribute('aria-label', t('volume.controls.close'))
  close.textContent = '×' // i18n-exempt: a glyph, not a word
  close.addEventListener('click', closeVolumeControls)
  header.append(heading, close)
  root.appendChild(header)

  let resetBtn: HTMLButtonElement | null = null
  const sameAsInitial = (v: VolumeView) =>
    v.exaggeration === initialView.exaggeration &&
    v.densityPerKm === initialView.densityPerKm &&
    !!v.voxels === !!initialView.voxels
  const apply = (next: VolumeView) => {
    view = next
    onChange({ ...view })
    if (resetBtn) resetBtn.disabled = sameAsInitial(view)
  }

  let exaggerationGroup = factorSliderFor('exaggeration')
  let opacityGroup = factorSliderFor('opacity')
  function factorSliderFor(which: 'exaggeration' | 'opacity'): HTMLElement {
    if (which === 'exaggeration') {
      return factorSlider({
        label: t('volume.controls.exaggeration.label'),
        hint: t('volume.controls.exaggeration.hint'),
        position: exaggerationPosition(view.exaggeration),
        value: view.exaggeration,
        onInput: (p) => {
          const e = exaggerationAt(p)
          apply({ ...view, exaggeration: e })
          return e
        },
      })
    }
    const gain = opacityGain(view, baseDensityPerKm)
    return factorSlider({
      label: t('volume.controls.opacity.label'),
      hint: t('volume.controls.opacity.hint'),
      position: opacityPosition(gain),
      value: gain,
      onInput: (p) => {
        const g = opacityAt(p)
        apply({ ...view, densityPerKm: clean(baseDensityPerKm * g) })
        return g
      },
    })
  }
  root.append(exaggerationGroup, opacityGroup)

  // --- show voxels ---
  const voxelsId = `volume-control-${nextId++}`
  const voxelsGroup = document.createElement('div')
  voxelsGroup.className = 'colorbar-controls-group volume-controls-check'
  const voxels = document.createElement('input')
  voxels.type = 'checkbox'
  voxels.id = voxelsId
  voxels.checked = !!view.voxels
  const voxelsLabel = document.createElement('label')
  voxelsLabel.htmlFor = voxelsId
  voxelsLabel.className = 'colorbar-controls-label'
  voxelsLabel.textContent = t('volume.controls.voxels.label')
  const voxelsHint = document.createElement('p')
  voxelsHint.className = 'volume-controls-hint'
  voxelsHint.id = `${voxelsId}-hint`
  voxelsHint.textContent = t('volume.controls.voxels.hint')
  voxels.setAttribute('aria-describedby', voxelsHint.id)
  voxels.addEventListener('change', () => apply({ ...view, voxels: voxels.checked }))
  const voxelsRow = document.createElement('div')
  voxelsRow.className = 'volume-controls-row'
  voxelsRow.append(voxels, voxelsLabel)
  voxelsGroup.append(voxelsRow, voxelsHint)
  root.appendChild(voxelsGroup)

  // --- tilted view ---
  const tiltGroup = document.createElement('div')
  tiltGroup.className = 'colorbar-controls-group'
  const tilt = document.createElement('button')
  tilt.type = 'button'
  tilt.className = 'volume-controls-toggle'
  tilt.textContent = t('volume.controls.tilt.label')
  tilt.setAttribute('aria-pressed', String(options.tilted()))
  const tiltHint = document.createElement('p')
  tiltHint.className = 'volume-controls-hint'
  tiltHint.id = `volume-control-${nextId++}-hint`
  tiltHint.textContent = t('volume.controls.tilt.hint')
  tilt.setAttribute('aria-describedby', tiltHint.id)
  tilt.addEventListener('click', () => {
    const next = tilt.getAttribute('aria-pressed') !== 'true'
    tilt.setAttribute('aria-pressed', String(next))
    options.onTilt(next)
  })
  tiltGroup.append(tilt, tiltHint)
  root.appendChild(tiltGroup)

  // --- reset ---
  resetBtn = document.createElement('button')
  resetBtn.type = 'button'
  resetBtn.className = 'colorbar-controls-reset'
  resetBtn.textContent = t('volume.controls.reset')
  resetBtn.disabled = sameAsInitial(view)
  resetBtn.addEventListener('click', () => {
    apply({ ...initialView })
    voxels.checked = !!initialView.voxels
    // Rebuild the sliders at the reset values rather than nudging each
    // input, so the readouts and value texts cannot disagree with them.
    const e = factorSliderFor('exaggeration')
    const o = factorSliderFor('opacity')
    exaggerationGroup.replaceWith(e)
    opacityGroup.replaceWith(o)
    exaggerationGroup = e
    opacityGroup = o
    // Reset disabled itself, so focus would fall to the page.
    heading.tabIndex = -1
    heading.focus()
  })
  root.appendChild(resetBtn)

  document.body.appendChild(root)
  openPopover = root
  focusOnClose = options.returnFocus
  document.addEventListener('keydown', onEscape, true)
  // Into the dialog, so a keyboard user lands on what they opened.
  exaggerationGroup.querySelector('input')?.focus()
  return root
}

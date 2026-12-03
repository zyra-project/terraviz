// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_VOLUME_VIEW, VOLUME_EXAGGERATION_RANGE, type VolumeView } from '../services/volumeView'
import { closeDisplayControls, openDisplayControls } from './colorbarUI'
import { DEFAULT_DISPLAY } from '../services/colorScaleDisplay'
import {
  closeVolumeControls,
  exaggerationAt,
  exaggerationPosition,
  opacityAt,
  opacityGain,
  opacityPosition,
  openVolumeControls,
  renderVolumeChip,
  renderVolumeLegend,
  volumeChipLabel,
  VOLUME_OPACITY_RANGE,
} from './volumeControlsUI'

const BASE = DEFAULT_VOLUME_VIEW.densityPerKm
const view = (over: Partial<VolumeView> = {}): VolumeView => ({ ...DEFAULT_VOLUME_VIEW, ...over })

/** Whether `x` is exactly what two significant figures print. */
const twoFigures = (x: number) => Number(x.toPrecision(2)) === x

beforeEach(() => {
  closeVolumeControls()
  closeDisplayControls()
  document.body.innerHTML = ''
})

describe('the sliders', () => {
  it('span the ranges end to end', () => {
    expect(exaggerationAt(0)).toBe(VOLUME_EXAGGERATION_RANGE.min)
    expect(exaggerationAt(1)).toBe(VOLUME_EXAGGERATION_RANGE.max)
    expect(opacityAt(0)).toBe(VOLUME_OPACITY_RANGE.min)
    expect(opacityAt(1)).toBe(VOLUME_OPACITY_RANGE.max)
    expect(opacityAt(0.5)).toBe(1)
  })

  it('are logarithmic, monotone, and give two significant figures', () => {
    let last = 0
    for (let p = 0; p <= 1; p += 0.005) {
      const e = exaggerationAt(p)
      expect(e).toBeGreaterThanOrEqual(last)
      expect(twoFigures(e)).toBe(true)
      last = e
    }
    // A factor of two costs the same travel at 2× as at 100×.
    expect(exaggerationPosition(4) - exaggerationPosition(2)).toBeCloseTo(exaggerationPosition(100) - exaggerationPosition(50), 9)
    expect(twoFigures(opacityAt(0.37))).toBe(true)
  })

  it('find the position of a value, and clamp what is out of range', () => {
    for (const e of [1, 3.5, 50, 200]) expect(exaggerationAt(exaggerationPosition(e))).toBe(e)
    expect(exaggerationPosition(1000)).toBe(1)
    expect(exaggerationPosition(0)).toBe(0)
    expect(opacityPosition(1)).toBeCloseTo(0.5, 12)
  })

  it('read the opacity as a gain on the volume’s own extinction', () => {
    expect(opacityGain(view(), BASE)).toBe(1)
    expect(opacityGain(view({ densityPerKm: 0.2 }), BASE)).toBe(2)
    expect(opacityGain(view({ densityPerKm: 0.03 }), BASE)).toBe(0.3)
  })
})

describe('the chip', () => {
  it('always says the exaggeration, and the opacity only when it is not the volume’s own', () => {
    expect(volumeChipLabel(view(), BASE)).toBe('Vertical ×50')
    expect(volumeChipLabel(view({ exaggeration: 1 }), BASE)).toBe('Vertical ×1')
    expect(volumeChipLabel(view({ densityPerKm: 0.2 }), BASE)).toBe('Vertical ×50 · Opacity ×2')
  })

  it('is a button whose name starts with what it shows, and opens the controls', () => {
    const onOpen = vi.fn()
    const chip = renderVolumeChip({ view: view({ exaggeration: 40 }), baseDensityPerKm: BASE, onOpen })
    expect(chip.tagName).toBe('BUTTON')
    expect(chip.textContent).toBe('Vertical ×40')
    expect(chip.getAttribute('aria-label')?.startsWith('Vertical ×40')).toBe(true)
    chip.click()
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it('stays when the colorbar does not', () => {
    const bar = document.createElement('div')
    bar.className = 'panel-colorbar'
    const both = renderVolumeLegend({ view: view(), baseDensityPerKm: BASE, colorbar: bar })
    expect(both.querySelector('.panel-volume-chip')).not.toBeNull()
    expect(both.querySelector('.panel-colorbar')).toBe(bar)
    const chipOnly = renderVolumeLegend({ view: view(), baseDensityPerKm: BASE, colorbar: null })
    expect(chipOnly.querySelector('.panel-volume-chip')).not.toBeNull()
    expect(chipOnly.querySelector('.panel-colorbar')).toBeNull()
  })
})

describe('the controls', () => {
  function open(over: Partial<Parameters<typeof openVolumeControls>[0]> = {}) {
    const onChange = vi.fn()
    const onTilt = vi.fn()
    const root = openVolumeControls({
      view: view(),
      baseDensityPerKm: BASE,
      initialView: view(),
      tilted: () => false,
      onChange,
      onTilt,
      ...over,
    })
    const [exaggeration, opacity] = Array.from(root.querySelectorAll<HTMLInputElement>('input[type=range]'))
    const voxels = root.querySelector<HTMLInputElement>('input[type=checkbox]')!
    const tilt = root.querySelector<HTMLButtonElement>('.volume-controls-toggle')!
    const reset = root.querySelector<HTMLButtonElement>('.colorbar-controls-reset')!
    return { root, onChange, onTilt, exaggeration, opacity, voxels, tilt, reset }
  }
  const slide = (input: HTMLInputElement, value: number) => {
    input.value = String(value)
    input.dispatchEvent(new Event('input'))
  }

  it('write each change through as a whole view, rounded as the chip prints it', () => {
    const c = open()
    slide(c.exaggeration, 1)
    expect(c.onChange).toHaveBeenLastCalledWith({ ...view(), exaggeration: 200 })
    expect(c.exaggeration.getAttribute('aria-valuetext')).toBe('200 times')
    slide(c.opacity, 1)
    expect(c.onChange).toHaveBeenLastCalledWith({ ...view(), exaggeration: 200, densityPerKm: 1 })
    c.voxels.click()
    expect(c.onChange).toHaveBeenLastCalledWith({ ...view(), exaggeration: 200, densityPerKm: 1, voxels: true })
  })

  it('label every control and describe it', () => {
    const c = open()
    for (const input of [c.exaggeration, c.opacity, c.voxels]) {
      expect(c.root.querySelector(`label[for="${input.id}"]`)?.textContent).toBeTruthy()
      expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBeTruthy()
    }
    expect(c.exaggeration.getAttribute('aria-valuetext')).toBe('50 times')
    expect(c.root.getAttribute('role')).toBe('dialog')
    expect(document.getElementById(c.root.getAttribute('aria-labelledby')!)?.textContent).toBe('3D view')
  })

  it('toggle the tilt from where the globe is', () => {
    const c = open({ tilted: () => true })
    expect(c.tilt.getAttribute('aria-pressed')).toBe('true')
    c.tilt.click()
    expect(c.onTilt).toHaveBeenLastCalledWith(false)
    expect(c.tilt.getAttribute('aria-pressed')).toBe('false')
  })

  it('reset to the view the volume opened at', () => {
    const initial = view({ exaggeration: 40 })
    const c = open({ view: view({ exaggeration: 120, voxels: true }), initialView: initial })
    expect(c.reset.disabled).toBe(false)
    c.reset.click()
    expect(c.onChange).toHaveBeenLastCalledWith(initial)
    expect(c.reset.disabled).toBe(true)
    expect(c.voxels.checked).toBe(false)
    const [exaggeration] = Array.from(c.root.querySelectorAll<HTMLInputElement>('input[type=range]'))
    expect(exaggeration.getAttribute('aria-valuetext')).toBe('40 times')
    expect(Number(exaggeration.value)).toBeCloseTo(exaggerationPosition(40), 12)
  })

  it('focus the first slider, close on Escape and hand focus back', () => {
    const chip = document.createElement('button')
    document.body.appendChild(chip)
    const c = open({ returnFocus: () => chip })
    expect(document.activeElement).toBe(c.exaggeration)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(document.querySelector('.volume-controls')).toBeNull()
    expect(document.activeElement).toBe(chip)
  })

  it('replace the colour controls, which share the corner', () => {
    openDisplayControls({
      scale: { stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 1, rgba: [255, 255, 255, 255] }], vmin: 0, vmax: 1 },
      display: DEFAULT_DISPLAY,
      onChange: () => {},
    })
    open()
    expect(document.querySelectorAll('.colorbar-controls')).toHaveLength(1)
    expect(document.querySelector('.volume-controls')).not.toBeNull()
  })
})

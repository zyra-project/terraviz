// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_VOLUME_VIEW, VOLUME_EXAGGERATION_RANGE, type VolumeView } from '../services/volumeView'
import { closeDisplayControls, openDisplayControls } from './colorbarUI'
import { DEFAULT_DISPLAY } from '../services/colorScaleDisplay'
import { steppedVolumeView, VOLUME_HEIGHT_STOPS, VOLUME_OPACITY_STOPS } from '../services/vrVolumeStrip'
import {
  closeVolumeControls,
  formatReadout,
  formatVolumeLevel,
  formatVolumeReading,
  formatVolumeUnread,
  isVolumeControlsOpen,
  nextDistinctPosition,
  exaggerationAt,
  exaggerationPosition,
  opacityAt,
  opacityGain,
  opacityPosition,
  openVolumeControls,
  refreshVolumeControls,
  renderLegendImageButton,
  renderVolumeBar,
  renderVolumeChip,
  renderVolumeLegend,
  syncVolumeLegendOverflow,
  volumeChipDescription,
  volumeChipLabel,
  volumeChipSpokenLabel,
  volumeHeights,
  volumeHeightsLabel,
  volumeOpacityLabel,
  volumeTerrainComparison,
  volumeTerrainNote,
  VOLUME_OPACITY_RANGE,
} from './volumeControlsUI'

const BASE = DEFAULT_VOLUME_VIEW.densityPerKm
const HEIGHTS = { bottomM: 20, topM: 12000 }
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
    expect(opacityGain(view({ densityPerKm: BASE * 2 }), BASE)).toBe(2)
    expect(opacityGain(view({ densityPerKm: BASE * 0.3 }), BASE)).toBe(0.3)
  })
})

describe('the chip', () => {
  it('says the exaggeration and the span it applies to, and the opacity only when it is not the volume’s own', () => {
    expect(volumeChipLabel(view(), BASE, HEIGHTS)).toBe('Heights ×50 · 0–12 km')
    expect(volumeChipLabel(view({ exaggeration: 1 }), BASE, { bottomM: 500, topM: 3250 })).toBe('Heights ×1 · 0.5–3.3 km')
    expect(volumeChipLabel(view({ densityPerKm: BASE * 2 }), BASE, HEIGHTS)).toBe('Heights ×50 · 0–12 km · Opacity ×2')
  })

  it('describes the datum in words, with the plural the factor takes', () => {
    expect(volumeChipDescription(view(), HEIGHTS)).toBe('Heights above ground, drawn 50 times their true scale, from 0 to 12 km. Pointing reads one grid cell, the one most visible along your line of sight, and which cell that is can change with the Heights and Opacity settings.')
    expect(volumeChipDescription(view({ exaggeration: 1 }), HEIGHTS)).toBe('Heights above ground, drawn at true scale, from 0 to 12 km. Pointing reads one grid cell, the one most visible along your line of sight, and which cell that is can change with the Heights and Opacity settings.')
  })

  const LIFTED = (factor = 5) => ({ factor, lifted: true })

  it('gives the terrain’s factor beside the heights over 3D terrain, and what the two do together', () => {
    expect(volumeChipLabel(view(), BASE, HEIGHTS, LIFTED())).toBe('Heights ×50 · 0–12 km · Terrain ×5')
    expect(volumeChipLabel(view({ densityPerKm: BASE * 2 }), BASE, HEIGHTS, LIFTED())).toBe('Heights ×50 · 0–12 km · Terrain ×5 · Opacity ×2')
    expect(volumeChipLabel(view(), BASE, HEIGHTS, LIFTED(0))).toBe('Heights ×50 · 0–12 km')
    expect(volumeChipLabel(view(), BASE, HEIGHTS, LIFTED(Infinity))).toBe('Heights ×50 · 0–12 km')
    expect(volumeChipDescription(view(), HEIGHTS, LIFTED())).toBe(
      'Heights above ground, drawn 50 times their true scale, from 0 to 12 km. ' +
        'The 3D terrain is drawn 5 times its true scale. ' +
        'So compared with the terrain, the 3D layer is stretched 10 times as much, and can be drawn above a ridge it really sits below.' +
        ' Pointing reads one grid cell, the one most visible along your line of sight, and which cell that is can change with the Heights and Opacity settings.',
    )
    expect(volumeChipDescription(view({ exaggeration: 1 }), HEIGHTS, LIFTED())).toContain('stretched only 20% as much, and can be drawn below a ridge it really rises above')
    expect(volumeChipDescription(view(), HEIGHTS, LIFTED(1))).toContain('The 3D terrain is drawn at true scale.')
  })

  it('calls two factors the same scale exactly when the chip prints them alike', () => {
    const says = (exaggeration: number) => volumeTerrainComparison(view({ exaggeration }), LIFTED())
    // ×4.96 prints as ×5, so it is the same scale; ×5.2, ×5.1 and ×4.9
    // print otherwise and are not, with the ratio near 1 given exactly.
    expect(says(4.96)).toContain('stretched alike')
    expect(says(5)).toContain('stretched alike')
    expect(says(5.2)).toContain('stretched 1.04 times as much')
    expect(says(5.1)).toContain('stretched 1.02 times as much')
    expect(says(4.9)).toContain('stretched only 98% as much')
    expect(says(7)).toContain('stretched 1.4 times as much')
    expect(says(Number.NaN)).toBeNull()
  })

  it('says an unlifted volume over terrain starts at sea level, with no comparison', () => {
    // Open question 15, decided 12 December 2026: draw it, and say so
    // on the chip, so a screenshot carries it.
    const unlifted = { factor: 5, lifted: false }
    expect(volumeChipLabel(view(), BASE, HEIGHTS, unlifted)).toBe('Heights ×50 · 0–12 km · drawn from sea level · Terrain ×5')
    expect(volumeChipSpokenLabel(view(), BASE, HEIGHTS, unlifted)).toBe('Heights ×50, 0 to 12 km, drawn from sea level, Terrain ×5')
    expect(volumeTerrainComparison(view(), unlifted)).toBeNull()
    expect(volumeChipDescription(view(), HEIGHTS, unlifted)).toBe(
      'Heights above ground, drawn 50 times their true scale, from 0 to 12 km. The 3D terrain is drawn 5 times its true scale. '
        + "Its heights are measured from the ground, but this dataset does not carry the ground's elevation, so with 3D terrain on they are drawn from sea level. "
        + 'Near mountains that puts the 3D layer too low: its levels are drawn into the mountainsides, more of them the lower the Heights factor.'
        + ' Pointing reads one grid cell, the one most visible along your line of sight, and which cell that is can change with the Heights and Opacity settings.',
    )
    // The qualifier is a part of its own, so the chip wraps before it,
    // and the button's name carries it in the same order.
    const chip = renderVolumeChip({ view: view(), baseDensityPerKm: BASE, heights: HEIGHTS, terrain: unlifted, onOpen: () => {} })
    expect([...chip.querySelectorAll('.panel-volume-chip-part')].map((p) => p.textContent)).toEqual([
      'Heights ×50 · 0–12 km',
      'drawn from sea level',
      'Terrain ×5',
    ])
    expect(chip.getAttribute('aria-label')?.startsWith('Heights ×50, 0 to 12 km, drawn from sea level, Terrain ×5')).toBe(true)
    // With terrain off it is any other volume's chip.
    const off = { factor: 0, lifted: false }
    expect(volumeChipLabel(view(), BASE, HEIGHTS, off)).toBe('Heights ×50 · 0–12 km')
    expect(volumeTerrainNote(view(), off)).toBeNull()
  })

  it('writes the sea-level note in the controls for an unlifted volume', () => {
    const root = openVolumeControls({
      view: view(),
      baseDensityPerKm: BASE,
      initialView: view(),
      tilted: () => false,
      onChange: () => {},
      onTilt: () => {},
      terrain: () => ({ factor: 5, lifted: false }),
    })
    const note = root.querySelector<HTMLElement>('.volume-controls-terrain')!
    expect(note.hidden).toBe(false)
    expect(note.textContent).toContain('drawn from sea level')
    expect(root.getAttribute('aria-describedby')).toBe(note.id)
    closeVolumeControls()
  })

  it('names a chip over terrain with the terrain’s factor, after the visible words, and wraps only between parts', () => {
    const chip = renderVolumeChip({ view: view({ densityPerKm: BASE * 2 }), baseDensityPerKm: BASE, heights: HEIGHTS, terrain: LIFTED(), onOpen: () => {} })
    expect(chip.textContent).toBe('Heights ×50 · 0–12 km · Terrain ×5 · Opacity ×2')
    expect(chip.getAttribute('aria-label')?.startsWith('Heights ×50, 0 to 12 km, Terrain ×5, Opacity ×2')).toBe(true)
    expect(chip.title).toContain('10 times as much')
    expect([...chip.querySelectorAll('.panel-volume-chip-part')].map((p) => p.textContent)).toEqual([
      'Heights ×50 · 0–12 km',
      'Terrain ×5',
      'Opacity ×2',
    ])
  })

  it('shows the comparison in the controls, describing the dialog by it, and follows the terrain', () => {
    let terrain: { factor: number; lifted: boolean } = { factor: 0, lifted: true }
    const root = openVolumeControls({
      view: view(),
      baseDensityPerKm: BASE,
      initialView: view(),
      tilted: () => false,
      onChange: () => {},
      onTilt: () => {},
      terrain: () => terrain,
    })
    const note = root.querySelector<HTMLElement>('.volume-controls-terrain')!
    expect(note.hidden).toBe(true)
    expect(root.hasAttribute('aria-describedby')).toBe(false)
    terrain = LIFTED()
    refreshVolumeControls()
    expect(note.hidden).toBe(false)
    expect(note.textContent).toContain('stretched 10 times as much')
    expect(root.getAttribute('aria-describedby')).toBe(note.id)
    closeVolumeControls()
    // Closed controls are not written to.
    terrain = { factor: 0, lifted: true }
    refreshVolumeControls()
    expect(note.textContent).toContain('stretched 10 times as much')
  })

  it('says in the controls that heights are approximate, since touch and keyboard never see the chip\u2019s title', () => {
    let terrain: { factor: number; lifted: boolean } = { factor: 0, lifted: true }
    const root = openVolumeControls({
      view: view(), baseDensityPerKm: BASE, initialView: view(), tilted: () => false, onChange: () => {}, onTilt: () => {},
      terrain: () => terrain, approximate: true,
    })
    const heights = root.querySelector<HTMLElement>('.volume-controls-heights')!
    const note = root.querySelector<HTMLElement>('.volume-controls-terrain')!
    expect(heights.hidden).toBe(false)
    expect(heights.textContent).toBe('These heights are approximate: they are worked out from air pressure with a textbook average atmosphere, not taken from the weather model.')
    expect(root.getAttribute('aria-describedby')).toBe(heights.id)
    terrain = LIFTED()
    refreshVolumeControls()
    expect(root.getAttribute('aria-describedby')).toBe(`${heights.id} ${note.id}`)
    closeVolumeControls()
    const own = openVolumeControls({ view: view(), baseDensityPerKm: BASE, initialView: view(), tilted: () => false, onChange: () => {}, onTilt: () => {} })
    expect(own.querySelector<HTMLElement>('.volume-controls-heights')!.hidden).toBe(true)
    expect(own.hasAttribute('aria-describedby')).toBe(false)
    closeVolumeControls()
  })

  it('reads the span from the layout’s levels', () => {
    expect(volumeHeights({ levels: [{ heightM: 20, at: { frame: 0, slot: 0 } }, { heightM: 12000, at: { frame: 0, slot: 1 } }] }))
      .toEqual(HEIGHTS)
  })

  it('hedges a span from a standard atmosphere, as the strip hedges each height', () => {
    const levels = [{ heightM: 20, at: { frame: 0, slot: 0 } }, { heightM: 12000, at: { frame: 0, slot: 1 } }]
    const about = volumeHeights({ levels, heightSource: 'standard-atmosphere' })
    expect(about).toEqual({ ...HEIGHTS, approximate: true })
    expect(volumeHeights({ levels, heightSource: 'model-geopotential' }).approximate).toBeUndefined()
    expect(volumeHeights({ levels, heightSource: 'hypsometric' }).approximate).toBeUndefined()

    expect(volumeChipLabel(view(), BASE, about)).toBe('Heights ×50 · about 0–12 km')
    expect(volumeChipSpokenLabel(view(), BASE, about)).toBe('Heights ×50, about 0 to 12 km')
    // The headset's strip shows the chip's heights, hedge and all.
    expect(volumeHeightsLabel(view(), about)).toBe('Heights ×50 · about 0–12 km')
    // The rendered button: its name starts with its visible words, hedge
    // and all, so a voice user saying what they see matches it.
    const chip = renderVolumeChip({ view: view(), baseDensityPerKm: BASE, heights: about, onOpen: () => {} })
    expect(chip.textContent).toBe('Heights ×50 · about 0–12 km')
    expect(chip.getAttribute('aria-label')?.startsWith('Heights ×50, about 0 to 12 km')).toBe(true)
    expect(chip.title).toContain('approximate')
    expect(volumeChipDescription(view(), about)).toBe(
      'Heights above ground, drawn 50 times their true scale, from 0 to 12 km. '
        + "These heights are approximate: they are worked out from air pressure with a textbook average atmosphere, not taken from the weather model. "
        + 'Pointing reads one grid cell, the one most visible along your line of sight, and which cell that is can change with the Heights and Opacity settings.',
    )
  })

  it('is a button whose name starts with what it shows, and toggles the controls', () => {
    const onOpen = vi.fn(() => { openVolumeControls({ view: view(), baseDensityPerKm: BASE, initialView: view(), tilted: () => false, onChange: () => {}, onTilt: () => {} }) })
    const chip = renderVolumeChip({ view: view({ exaggeration: 40 }), baseDensityPerKm: BASE, heights: HEIGHTS, onOpen })
    document.body.appendChild(chip)
    expect(chip.tagName).toBe('BUTTON')
    expect(chip.textContent).toBe('Heights ×40 · 0–12 km')
    // The visible words lead it, the span spelled out for a screen reader.
    expect(chip.getAttribute('aria-label')?.startsWith('Heights ×40, 0 to 12 km')).toBe(true)
    // The description says what the name does not, without repeating it.
    expect(chip.title).toContain('above ground')
    expect(chip.getAttribute('aria-haspopup')).toBe('dialog')
    expect(chip.getAttribute('aria-expanded')).toBe('false')
    chip.click()
    expect(onOpen).toHaveBeenCalledOnce()
    expect(isVolumeControlsOpen()).toBe(true)
    expect(chip.getAttribute('aria-expanded')).toBe('true')
    chip.click()
    expect(onOpen).toHaveBeenCalledOnce()
    expect(isVolumeControlsOpen()).toBe(false)
    expect(chip.getAttribute('aria-expanded')).toBe('false')
  })

  it('stays when the colorbar does not', () => {
    const bar = document.createElement('div')
    bar.className = 'panel-colorbar'
    const both = renderVolumeLegend({ view: view(), baseDensityPerKm: BASE, heights: HEIGHTS, colorbar: bar })
    expect(both.querySelector('.panel-volume-chip')).not.toBeNull()
    expect(both.querySelector('.panel-colorbar')).toBe(bar)
    const chipOnly = renderVolumeLegend({ view: view(), baseDensityPerKm: BASE, heights: HEIGHTS, colorbar: null })
    expect(chipOnly.querySelector('.panel-volume-chip')).not.toBeNull()
    expect(chipOnly.querySelector('.panel-colorbar')).toBeNull()
  })

  it('is a named, focusable region that takes the pointer only while it scrolls', () => {
    const group = renderVolumeLegend({ view: view(), baseDensityPerKm: BASE, heights: HEIGHTS, colorbar: null })
    const size = { scroll: 100, client: 100 }
    Object.defineProperty(group, 'scrollHeight', { get: () => size.scroll })
    Object.defineProperty(group, 'clientHeight', { get: () => size.client })

    syncVolumeLegendOverflow(group)
    expect(group.classList.contains('panel-volume--scrolls')).toBe(false)
    expect(group.tabIndex).toBe(-1)
    expect(group.getAttribute('role')).toBeNull()

    size.scroll = 300
    syncVolumeLegendOverflow(group)
    expect(group.classList.contains('panel-volume--scrolls')).toBe(true)
    expect(group.tabIndex).toBe(0)
    expect(group.getAttribute('role')).toBe('region')
    expect(group.getAttribute('aria-label')).toBe('3D layer legend')

    size.scroll = 100
    syncVolumeLegendOverflow(group)
    expect(group.classList.contains('panel-volume--scrolls')).toBe(false)
    expect(group.tabIndex).toBe(-1)
    expect(group.hasAttribute('aria-label')).toBe(false)
  })

  it('names each bar on screen, and captions the volume’s', () => {
    const volume = renderVolumeBar('volume', 'Smoke', document.createElement('div'))
    expect(volume.querySelector('.panel-volume-bar-label')?.textContent).toBe('3D: Smoke')
    const captions = [...volume.querySelectorAll('.panel-volume-bar-caption')].map(p => p.textContent)
    // What opacity means under the volume's rule, then why a pixel need
    // not match the bar.
    expect(captions[0]).toContain('lies along each line of sight')
    expect(captions[1]).toContain('blend')
    const intensive = renderVolumeBar('volume', 'Temperature', document.createElement('div'), 'palette')
    expect(intensive.querySelector('.panel-volume-bar-caption')?.textContent).toContain('drawing choice')
    const surface = renderVolumeBar('surface', 'Temperature', document.createElement('button'))
    expect(surface.querySelector('.panel-volume-bar-label')?.textContent).toBe('Surface: Temperature')
    expect(surface.querySelector('.panel-volume-bar-caption')).toBeNull()
  })

  it('says under the bar of a held volume that its lowest levels repeat one value', () => {
    const captions = (nearSurface?: 'field' | 'held') =>
      [...renderVolumeBar('volume', 'Smoke', document.createElement('div'), 'value', nearSurface).querySelectorAll('.panel-volume-bar-caption')]
        .map(p => p.textContent)
    expect(captions('held')).toHaveLength(3)
    expect(captions('held')[2]).toBe("Below the lowest data level above the ground, that level's values are repeated down to the ground.")
    expect(captions('field')).toHaveLength(2)
    expect(captions()).toHaveLength(2)
    // A surface bar takes no captions, held or not.
    expect(renderVolumeBar('surface', 'Smoke', document.createElement('div'), 'value', 'held').querySelector('.panel-volume-bar-caption')).toBeNull()
  })
})

describe('a picture legend under a volume', () => {
  it('joins the stack as a button that enlarges it, named for what it does', () => {
    const onOpen = vi.fn()
    const btn = renderLegendImageButton('https://example.org/legend.png', 'Sea ice', onOpen)
    expect(btn.tagName).toBe('BUTTON')
    expect(btn.getAttribute('aria-label')).toBe('Enlarge the legend for Sea ice')
    expect(btn.querySelector('img')?.alt).toBe('')
    btn.click()
    expect(onOpen).toHaveBeenCalledOnce()
    // The button is handed over so the legend modal can return focus to
    // it: a mouse click does not focus a button in Safari.
    expect(onOpen).toHaveBeenCalledWith(btn)
  })

  it('cancels a held key\'s repeats, so closing the modal onto it cannot reopen it', () => {
    const btn = renderLegendImageButton('https://example.org/legend.png', 'Sea ice', vi.fn())
    const press = (key: string, repeat: boolean) => {
      const ev = new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true })
      btn.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    // A native button clicks on each repeated Enter; cancelling the
    // keydown is what stops it. The first press is left alone.
    expect(press('Enter', true)).toBe(true)
    expect(press(' ', true)).toBe(true)
    expect(press('Enter', false)).toBe(false)
    // A fresh Space keydown is what makes a button active for the click
    // on keyup, so cancelling it would lose the press.
    expect(press(' ', false)).toBe(false)
    expect(press('Tab', true)).toBe(false)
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
    expect(c.exaggeration.getAttribute('aria-valuetext')).toBe('200 times true scale')
    slide(c.opacity, 1)
    expect(c.onChange).toHaveBeenLastCalledWith({ ...view(), exaggeration: 200, densityPerKm: BASE * 10 })
    c.voxels.click()
    expect(c.onChange).toHaveBeenLastCalledWith({ ...view(), exaggeration: 200, densityPerKm: BASE * 10, voxels: true })
  })

  it('label every control and describe it', () => {
    const c = open()
    for (const input of [c.exaggeration, c.opacity, c.voxels]) {
      expect(c.root.querySelector(`label[for="${input.id}"]`)?.textContent).toBeTruthy()
      expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBeTruthy()
    }
    expect(c.exaggeration.getAttribute('aria-valuetext')).toBe('50 times true scale')
    expect(c.opacity.getAttribute('aria-valuetext')).toBe('As opened, 1')
    expect(c.root.getAttribute('role')).toBe('dialog')
    expect(document.getElementById(c.root.getAttribute('aria-labelledby')!)?.textContent).toBe('3D view')
  })

  it('toggle the tilt from where the globe is, not from what the button last said', () => {
    let tilted = true
    let settled: (() => void) | undefined
    const unsubscribe = vi.fn()
    const c = open({ tilted: () => tilted, onTiltChange: (l) => { settled = l; return unsubscribe } })
    expect(c.tilt.getAttribute('aria-pressed')).toBe('true')
    c.tilt.click()
    expect(c.onTilt).toHaveBeenLastCalledWith(false)
    expect(c.tilt.getAttribute('aria-pressed')).toBe('false')
    // Tilted again by a gesture while open: the button follows, and the
    // next press flattens rather than doing nothing.
    tilted = true
    settled?.()
    expect(c.tilt.getAttribute('aria-pressed')).toBe('true')
    c.tilt.click()
    expect(c.onTilt).toHaveBeenLastCalledWith(false)
    closeVolumeControls()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('offer no opacity slider for a volume that opened clear', () => {
    const c = open({ baseDensityPerKm: 0, view: view({ densityPerKm: 0 }), initialView: view({ densityPerKm: 0 }) })
    expect(c.opacity.disabled).toBe(true)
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
    expect(exaggeration.getAttribute('aria-valuetext')).toBe('40 times true scale')
    expect(Number(exaggeration.value)).toBeCloseTo(exaggerationPosition(40), 12)
  })

  it('focus the first slider, close on Escape and hand focus back', () => {
    const chip = document.createElement('button')
    document.body.appendChild(chip)
    const c = open({ returnFocus: () => chip })
    expect(document.activeElement).toBe(c.exaggeration)
    c.exaggeration.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(document.querySelector('.volume-controls')).toBeNull()
    expect(document.activeElement).toBe(chip)
  })

  it('leave an Escape pressed elsewhere to whoever it belongs to', () => {
    const other = document.createElement('button')
    document.body.appendChild(other)
    const seen = vi.fn()
    other.addEventListener('keydown', seen)
    open()
    other.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(seen).toHaveBeenCalledOnce()
    expect(isVolumeControlsOpen()).toBe(true)
  })

  it('close, without taking focus back, when focus moves on to another control, but not to the globe', () => {
    const canvasBox = document.createElement('div')
    canvasBox.className = 'maplibregl-canvas-container'
    const canvas = document.createElement('canvas')
    canvas.tabIndex = 0
    canvasBox.appendChild(canvas)
    const tools = document.createElement('button')
    document.body.append(canvasBox, tools)
    const c = open()
    c.exaggeration.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: canvas }))
    expect(isVolumeControlsOpen()).toBe(true)
    c.exaggeration.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: c.opacity }))
    expect(isVolumeControlsOpen()).toBe(true)
    tools.focus()
    c.exaggeration.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: tools }))
    expect(isVolumeControlsOpen()).toBe(false)
    expect(document.activeElement).toBe(tools)
  })

  it('stay open when a click on a fitting legend\'s caption moves focus to the legend', () => {
    // A caption takes no focus; the stack does (tabindex -1), so the
    // click lands focus inside `.panel-volume` rather than on the page.
    const group = renderVolumeLegend({ view: view(), baseDensityPerKm: BASE, heights: HEIGHTS, colorbar: null })
    document.body.append(group)
    syncVolumeLegendOverflow(group)
    const c = open()
    group.focus()
    expect(document.activeElement).toBe(group)
    c.exaggeration.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: group }))
    expect(isVolumeControlsOpen()).toBe(true)
    group.remove()
  })

  it('close and hand focus to the chip when Tab passes either end, as they sit at the end of the page', () => {
    const chip = document.createElement('button')
    document.body.appendChild(chip)
    const ends: Array<[boolean, (els: HTMLElement[]) => HTMLElement]> = [
      [false, els => els[els.length - 1]],
      [true, els => els[0]],
    ]
    for (const [shiftKey, pick] of ends) {
      const c = open({ returnFocus: () => chip })
      const els = [...c.root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')].filter(el => !el.disabled)
      const end = pick(els)
      end.focus()
      const ev = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
      end.dispatchEvent(ev)
      expect(ev.defaultPrevented).toBe(true)
      expect(isVolumeControlsOpen()).toBe(false)
      expect(document.activeElement).toBe(chip)
    }
    // Tab between them is the browser's.
    const c = open({ returnFocus: () => chip })
    const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    c.exaggeration.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(isVolumeControlsOpen()).toBe(true)
  })

  it('close when focus goes nowhere while the page keeps it, but not when the window loses it', async () => {
    const c = open()
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    c.exaggeration.blur()
    c.exaggeration.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
    await new Promise(r => setTimeout(r, 0))
    expect(isVolumeControlsOpen()).toBe(true)
    hasFocus.mockReturnValue(true)
    c.exaggeration.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
    await new Promise(r => setTimeout(r, 0))
    expect(isVolumeControlsOpen()).toBe(false)
    hasFocus.mockRestore()
  })

  it('open above the chip, else beside it, and follow it when the window is resized', () => {
    const chip = document.createElement('button')
    document.body.appendChild(chip)
    let rect = { top: 600, bottom: 630, left: 900, right: 1000 }
    chip.getBoundingClientRect = () => ({ ...rect, x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top, toJSON: () => ({}) })
    const { innerWidth: vw, innerHeight: vh } = window
    const c = open({ returnFocus: () => chip })
    // Above, its inline end on the chip's, stopping short of the top.
    expect(c.root.style.insetInlineEnd).toBe(`${vw - 1000}px`)
    expect(c.root.style.insetBlockEnd).toBe(`${vh - 600 + 8}px`)
    expect(c.root.style.maxBlockSize).toBe(`${600 - 16}px`)
    // Too little room above: beside it, bottoms aligned.
    rect = { top: 150, bottom: 180, left: 700, right: 800 }
    window.dispatchEvent(new Event('resize'))
    expect(c.root.style.insetInlineEnd).toBe(`${vw - 700 + 8}px`)
    expect(c.root.style.insetBlockEnd).toBe(`${vh - 180}px`)
    expect(c.root.style.maxBlockSize).toBe(`${180 - 8}px`)
    closeVolumeControls()
    // Closed, a resize places nothing.
    rect = { top: 600, bottom: 630, left: 900, right: 1000 }
    window.dispatchEvent(new Event('resize'))
    expect(c.root.style.insetBlockEnd).toBe(`${vh - 180}px`)
  })

  it('announce a reset, which moves focus to the heading', () => {
    const announcer = document.createElement('div')
    announcer.id = 'a11y-announcer'
    document.body.appendChild(announcer)
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { cb(0); return 0 })
    const c = open({ view: view({ exaggeration: 120 }) })
    c.reset.click()
    expect(announcer.textContent).toBe('3D settings reset: heights ×50, opacity as opened.')
    expect(document.activeElement?.tagName).toBe('H2')
    raf.mockRestore()
  })

  it('move an arrow key on to the next value that reads differently', () => {
    // At the low end two steps of travel can round to the same 1.1×.
    const from = exaggerationPosition(1.1)
    const to = from + 0.005
    expect(exaggerationAt(to)).toBe(1.1)
    const p = nextDistinctPosition(exaggerationAt, from, to)
    expect(exaggerationAt(p)).toBe(1.2)
    expect(nextDistinctPosition(exaggerationAt, p, p - 0.005)).toBeLessThan(p)
    expect(exaggerationAt(nextDistinctPosition(exaggerationAt, p, p - 0.005))).toBe(1.1)
    // At an end there is nowhere further to go.
    expect(nextDistinctPosition(exaggerationAt, 1, 1)).toBe(1)
    const c = open({ view: view({ exaggeration: 1.1 }) })
    c.exaggeration.value = String(from)
    c.exaggeration.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    slide(c.exaggeration, to)
    expect(c.onChange).toHaveBeenLastCalledWith({ ...view(), exaggeration: 1.2 })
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

describe('the readout over a volume', () => {
  const reading = { value: 42, units: 'ug m-3', noData: false, quantisationStep: 100 / 255 }
  const at = 'here'
  const read = (heightM: number, approximate = false) => formatVolumeReading({ heightM, approximate, reading }, at)

  it('gives the place, the height above ground, then the value', () => {
    expect(read(2500)).toBe('here · most visible grid cell, 2.5 km above ground · 42 ug m-3')
    expect(read(12000)).toBe('here · most visible grid cell, 12 km above ground · 42 ug m-3')
    // A tenth of a kilometre would make 250 m read as 300.
    expect(read(250)).toBe('here · most visible grid cell, 250 m above ground · 42 ug m-3')
  })

  it('names a level above a kilometre as itself, not its neighbour', () => {
    // One decimal would print 1.3 km for a level at 1,250 m.
    expect(read(1250)).toBe('here · most visible grid cell, 1.25 km above ground · 42 ug m-3')
  })

  it('rounds before choosing the unit', () => {
    // 999.6 m is 1 km, not "1,000 m".
    expect(read(999.6)).toBe('here · most visible grid cell, 1 km above ground · 42 ug m-3')
    expect(read(999.4)).toBe('here · most visible grid cell, 999 m above ground · 42 ug m-3')
  })

  it('says the lowest level is near the ground, without a hedge', () => {
    expect(read(0)).toBe('here · most visible grid cell, near the ground · 42 ug m-3')
    expect(read(0, true)).toBe('here · most visible grid cell, near the ground · 42 ug m-3')
    expect(read(0.4)).toBe('here · most visible grid cell, near the ground · 42 ug m-3')
  })

  it('says a height from a standard atmosphere is approximate', () => {
    expect(read(3100, true)).toBe('here · most visible grid cell, about 3.1 km above ground · 42 ug m-3')
    expect(read(500, true)).toBe('here · most visible grid cell, about 500 m above ground · 42 ug m-3')
  })

  it('words a voxel in the no-data band as the 2D readout does', () => {
    expect(formatVolumeReading({ heightM: 1000, approximate: false, reading: { ...reading, noData: true } }, at))
      .toBe('here · most visible grid cell, 1 km above ground · No data')
  })

  it('words a clipped or too-faint voxel as the 2D readout does', () => {
    const voxel = (over: Partial<typeof reading> & { faint?: { bound: number; side: 'below' | 'above' }; clipped?: 'atLeast' | 'atMost' }) =>
      formatVolumeReading({ heightM: 1000, approximate: false, reading: { ...reading, ...over } }, at)
    expect(voxel({ value: 100, clipped: 'atLeast' })).toBe('here · most visible grid cell, 1 km above ground · at least 99.8 ug m-3')
    expect(voxel({ noData: true, faint: { bound: 4.7, side: 'below' }, quantisationStep: 0.1 }))
      .toBe('here · most visible grid cell, 1 km above ground · less than 4.7 ug m-3, not colored')
  })

  it('says the level at the ground of a held volume takes its value from the lowest level above it', () => {
    const held = (heightM: number) => formatVolumeReading({ heightM, approximate: false, nearSurface: 'held', reading }, at)
    expect(held(0)).toBe("here · most visible grid cell, near the ground (value from the lowest data level above it) · 42 ug m-3")
    // Only the level at the ground: whether a higher one lies in the gap
    // differs by column, so the colorbar's caption says that instead.
    expect(held(250)).toBe('here · most visible grid cell, 250 m above ground · 42 ug m-3')
    expect(formatVolumeReading({ heightM: 0, approximate: false, nearSurface: 'field', reading }, at))
      .toBe('here · most visible grid cell, near the ground · 42 ug m-3')
  })

  it('says the held level aloud without the parentheses some screen readers speak', () => {
    const r = formatReadout(38.2, -97.5, { heightM: 0, approximate: false, nearSurface: 'held', reading }, 'center', () => null)
    expect(r.text.replace(/[\u2068\u2069]/g, '')).toBe("Center of the view: 38.2° N, 97.5° W · most visible grid cell, near the ground (value from the lowest data level above it) · 42 ug m-3")
    expect(r.spoken).toBe('Center of the view: 38.2 degrees north, 97.5 degrees west, most visible grid cell near the ground, with the value from the lowest data level above it, 42 ug m-3')
    expect(r.spoken).not.toMatch(/[()]/)
  })

  it('says when a volume is drawn but could not be read, with no place', () => {
    expect(formatVolumeUnread()).toBe('3D value not available here')
  })

  describe('the strip', () => {
    const none = () => null
    const voxel = { heightM: 2500, approximate: false, reading }
    /** The strip's text with its bidi isolates taken out. */
    const shown = (r: { text: string }) => r.text.replace(/[\u2068\u2069]/g, '')

    it('gives the pointer\u2019s place and, over a volume, the voxel', () => {
      expect(shown(formatReadout(38.2, -97.5, voxel, 'pointer', none))).toBe('38.2° N, 97.5° W · most visible grid cell, 2.5 km above ground · 42 ug m-3')
      expect(shown(formatReadout(-12.04, 140, null, undefined, () => '3 mm'))).toBe('12.0° S, 140.0° E · 3 mm')
      expect(shown(formatReadout(1, 2, null, 'pointer', none))).toBe('1.0° N, 2.0° E')
      expect(shown(formatReadout(NaN, NaN, 'unread', 'pointer', none))).toBe('3D value not available here')
    })

    it('isolates the place and the value, so a right-to-left sentence keeps their order', () => {
      expect(formatReadout(38.2, -97.5, voxel, 'pointer', none).text)
        .toBe('\u206838.2° N, 97.5° W\u2069 · most visible grid cell, 2.5 km above ground · \u206842 ug m-3\u2069')
      expect(formatReadout(1, 2, null, 'pointer', () => '3 mm').text).toBe('\u20681.0° N, 2.0° E\u2069 · \u20683 mm\u2069')
    })

    it('says which kind of reading it is, for the strip\u2019s tag', () => {
      expect(formatReadout(38.2, -97.5, voxel, 'pointer', none).kind).toBe('volume')
      expect(formatReadout(38.2, -97.5, voxel, 'center', none).kind).toBe('volume')
      expect(formatReadout(NaN, NaN, 'unread', 'pointer', none).kind).toBe('unread')
      expect(formatReadout(NaN, NaN, 'unread', 'center', none).kind).toBe('unread')
      expect(formatReadout(27.7, -97, null, 'center', none).kind).toBe('none-visible')
      expect(formatReadout(27.7, -97, null, 'pointer', none).kind).toBe('surface')
      expect(formatReadout(27.7, -97, null, undefined, () => '3 mm').kind).toBe('surface')
    })

    it('says a keyboard reading was taken at the center of the view', () => {
      expect(shown(formatReadout(38.2, -97.5, voxel, 'center', none)))
        .toBe('Center of the view: 38.2° N, 97.5° W · most visible grid cell, 2.5 km above ground · 42 ug m-3')
      expect(shown(formatReadout(NaN, NaN, 'unread', 'center', none))).toBe('Center of the view: 3D value not available here')
    })

    it('says nothing of the 3D layer shows at the center, and why it may not, not a value of the 2D map', () => {
      expect(shown(formatReadout(27.7, -97, null, 'center', () => '3 mm')))
        .toBe('Center of the view: 27.7° N, 97.0° W · 3D layer: nothing visible on this line of sight (too faint to show, or outside the layer)')
      // A pointer off the layer reads the surface as before, unremarked.
      expect(shown(formatReadout(27.7, -97, null, 'pointer', none))).toBe('27.7° N, 97.0° W')
    })

    it('words a keyboard reading for a screen reader: degrees and directions, commas, no isolates', () => {
      expect(formatReadout(38.2, -97.5, voxel, 'center', none).spoken)
        .toBe('Center of the view: 38.2 degrees north, 97.5 degrees west, most visible grid cell 2.5 km above ground, 42 ug m-3')
      expect(formatReadout(-12.04, 140, null, 'center', none).spoken)
        .toBe('Center of the view: 12.0 degrees south, 140.0 degrees east. 3D layer: nothing visible on this line of sight. Anything there is too faint to show, or the line misses the layer.')
      expect(formatReadout(NaN, NaN, 'unread', 'center', none).spoken).toBe('Center of the view: 3D value not available here')
      for (const r of [formatReadout(38.2, -97.5, voxel, 'center', none), formatReadout(1, 2, null, 'pointer', () => '3 mm')]) {
        expect(r.spoken).not.toMatch(/[\u2066-\u2069]/)
      }
    })
  })

  it('gives the height alone, as the headset shows it under the value', () => {
    expect(formatVolumeLevel({ heightM: 1250, approximate: false })).toBe('1.25 km above ground')
    expect(formatVolumeLevel({ heightM: 500, approximate: true })).toBe('about 500 m above ground')
    expect(formatVolumeLevel({ heightM: 0.4, approximate: true })).toBe('near the ground')
    expect(formatVolumeLevel({ heightM: 0.4, approximate: true, nearSurface: 'held' })).toBe("near the ground (value from the lowest data level above it)")
  })
})

describe('the VR strip\'s words', () => {
  it('are the chip\'s heights with no terrain, and the opacity at 1× too', () => {
    expect(volumeHeightsLabel(view(), HEIGHTS)).toBe(volumeChipLabel(view(), BASE, HEIGHTS))
    expect(volumeOpacityLabel(view(), BASE)).toBe('Opacity ×1')
    expect(volumeOpacityLabel(view({ densityPerKm: BASE * 0.5 }), BASE)).toBe('Opacity ×0.5')
  })

  it('change on every press, so a step is never invisible', () => {
    // Up the whole ladder from each end, as the + and − buttons do.
    for (const [control, start, label, stops] of [
      ['heights-up', view({ exaggeration: 1 }), (v: VolumeView) => volumeHeightsLabel(v, HEIGHTS), VOLUME_HEIGHT_STOPS],
      ['heights-down', view({ exaggeration: 200 }), (v: VolumeView) => volumeHeightsLabel(v, HEIGHTS), VOLUME_HEIGHT_STOPS],
      ['opacity-up', view({ densityPerKm: BASE * 0.1 }), (v: VolumeView) => volumeOpacityLabel(v, BASE), VOLUME_OPACITY_STOPS],
      ['opacity-down', view({ densityPerKm: BASE * 10 }), (v: VolumeView) => volumeOpacityLabel(v, BASE), VOLUME_OPACITY_STOPS],
    ] as const) {
      const seen = [label(start)]
      let v: VolumeView | null = start
      while ((v = steppedVolumeView(v, BASE, control))) seen.push(label(v))
      expect(seen).toHaveLength(stops.length)
      expect(new Set(seen).size).toBe(stops.length)
    }
  })
})


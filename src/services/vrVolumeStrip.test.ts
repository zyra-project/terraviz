// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  createVrVolumeStrip,
  fitReadingLine,
  layoutVolumeStrip,
  sameVolumeReadout,
  nextStop,
  steppedVolumeView,
  VOLUME_HEIGHT_STOPS,
  VOLUME_OPACITY_STOPS,
  volumeStripState,
  type VrVolumeControl,
  type VrVolumeReadout,
} from './vrVolumeStrip'
import { DEFAULT_VOLUME_VIEW, VOLUME_EXAGGERATION_RANGE, type VolumeView } from './volumeView'
import { opacityGain, VOLUME_OPACITY_RANGE } from '../ui/volumeControlsUI'

const BASE = 0.4
const view = (over: Partial<VolumeView> = {}): VolumeView => ({ ...DEFAULT_VOLUME_VIEW, ...over })
const WORDS = { heights: 'Heights ×50 · 0–12 km', opacity: 'Opacity ×1' }

describe('volume strip stops', () => {
  it('end where the flat controls end, so the headset reaches what the sliders reach', () => {
    expect(VOLUME_HEIGHT_STOPS[0]).toBe(VOLUME_EXAGGERATION_RANGE.min)
    expect(VOLUME_HEIGHT_STOPS[VOLUME_HEIGHT_STOPS.length - 1]).toBe(VOLUME_EXAGGERATION_RANGE.max)
    expect(VOLUME_OPACITY_STOPS[0]).toBe(VOLUME_OPACITY_RANGE.min)
    expect(VOLUME_OPACITY_STOPS[VOLUME_OPACITY_STOPS.length - 1]).toBe(VOLUME_OPACITY_RANGE.max)
  })

  it('step to the neighbouring stop, and to none past the ends', () => {
    expect(nextStop(VOLUME_HEIGHT_STOPS, 50, 1)).toBe(100)
    expect(nextStop(VOLUME_HEIGHT_STOPS, 50, -1)).toBe(20)
    expect(nextStop(VOLUME_HEIGHT_STOPS, 200, 1)).toBeNull()
    expect(nextStop(VOLUME_HEIGHT_STOPS, 1, -1)).toBeNull()
  })

  it('take a value between stops to the nearer stop that way, never past one', () => {
    // 37× set on a flat slider: up to 50, down to 20.
    expect(nextStop(VOLUME_HEIGHT_STOPS, 37, 1)).toBe(50)
    expect(nextStop(VOLUME_HEIGHT_STOPS, 37, -1)).toBe(20)
    expect(nextStop(VOLUME_OPACITY_STOPS, 0.15, 1)).toBe(0.2)
    expect(nextStop(VOLUME_OPACITY_STOPS, 0.15, -1)).toBe(0.1)
  })
})

describe('steppedVolumeView', () => {
  it('steps the exaggeration and leaves the rest of the view alone', () => {
    const v = view({ steps: 48, voxels: true })
    expect(steppedVolumeView(v, BASE, 'heights-up')).toEqual({ ...v, exaggeration: 100 })
    expect(steppedVolumeView(v, BASE, 'heights-down')).toEqual({ ...v, exaggeration: 20 })
  })

  it('steps the opacity as a gain on the extinction the volume opened with', () => {
    const up = steppedVolumeView(view(), BASE, 'opacity-up')!
    expect(up.densityPerKm).toBe(0.8)
    expect(opacityGain(up, BASE)).toBe(2)
    const down = steppedVolumeView(view(), BASE, 'opacity-down')!
    expect(down.densityPerKm).toBe(0.2)
    // 1× to 0.5× to 0.2×, with no float drift for the disclosure.
    expect(opacityGain(down, BASE)).toBe(0.5)
    const again = steppedVolumeView(down, BASE, 'opacity-down')!
    expect(again.densityPerKm).toBe(0.08)
    expect(opacityGain(again, BASE)).toBe(0.2)
  })

  it('reads a gain the flat slider left between stops as the flat controls read it', () => {
    // 1.04× reads 1× on the chip (two figures), so up is 2×, not 1×.
    const v = view({ densityPerKm: BASE * 1.04 })
    expect(opacityGain(v, BASE)).toBe(1)
    expect(steppedVolumeView(v, BASE, 'opacity-up')!.densityPerKm).toBe(0.8)
  })

  it('is null at the end of each range', () => {
    expect(steppedVolumeView(view({ exaggeration: 200 }), BASE, 'heights-up')).toBeNull()
    expect(steppedVolumeView(view({ exaggeration: 1 }), BASE, 'heights-down')).toBeNull()
    expect(steppedVolumeView(view({ densityPerKm: BASE * 10 }), BASE, 'opacity-up')).toBeNull()
    expect(steppedVolumeView(view({ densityPerKm: BASE * 0.1 }), BASE, 'opacity-down')).toBeNull()
  })

  it('cannot step the opacity of a volume with no extinction to scale', () => {
    expect(steppedVolumeView(view(), 0, 'opacity-up')).toBeNull()
  })
})

describe('volumeStripState', () => {
  it('dims exactly the buttons at the end of their range', () => {
    const s = volumeStripState(view({ exaggeration: 200, densityPerKm: BASE * 0.1 }), BASE, WORDS)
    expect(s.enabled).toEqual({ 'heights-down': true, 'heights-up': false, 'opacity-down': false, 'opacity-up': true })
    expect(s.heights).toBe(WORDS.heights)
    expect(s.opacity).toBe(WORDS.opacity)
  })
})

describe('layoutVolumeStrip', () => {
  /** A measure at `perChar` pixels a character at 34 px, scaled. */
  const measureAt = (perChar: number) => (text: string, px: number) => text.length * perChar * (px / 34)
  const inside = (a: { x: number; w: number }, b: { x: number; w: number }) => a.x >= b.x && a.x + a.w <= b.x + b.w
  const CONTROLS: VrVolumeControl[] = ['heights-down', 'heights-up', 'opacity-down', 'opacity-up']

  it('puts each half’s − left of its words and its + right, inside the half, heights first', () => {
    const l = layoutVolumeStrip(measureAt(16), WORDS)
    expect(l.font).toBe(34)
    expect(l.text.heights.lines).toEqual([WORDS.heights])
    expect(l.text.opacity.lines).toEqual([WORDS.opacity])
    for (const g of ['heights', 'opacity'] as const) {
      expect(l.buttons[`${g}-down`].x).toBeLessThan(l.text[g].x)
      expect(l.buttons[`${g}-up`].x).toBeGreaterThan(l.text[g].x + l.text[g].width)
      expect(inside(l.buttons[`${g}-down`], l.groups[g])).toBe(true)
      expect(inside(l.buttons[`${g}-up`], l.groups[g])).toBe(true)
    }
    expect(l.groups.heights.x).toBeLessThan(l.groups.opacity.x)
    expect(l.groups.heights.x + l.groups.heights.w).toBeLessThanOrEqual(l.groups.opacity.x)
  })

  it('gives each button a collider of the strip’s full height, wider than drawn, that meets no other', () => {
    for (const perChar of [6, 16, 30]) {
      const l = layoutVolumeStrip(measureAt(perChar), WORDS)
      for (const c of CONTROLS) {
        const hit = l.hits[c]
        expect(hit.y).toBe(0)
        // 2.5 degrees from a standing eye 1.71 m away is 7.46 cm, 127 px
        // of the 1024 px, 0.6 m canvas, each way.
        expect(hit.h).toBeGreaterThanOrEqual(127)
        expect(inside(l.buttons[c], hit)).toBe(true)
        expect(hit.w).toBeGreaterThanOrEqual(127)
        for (const d of CONTROLS) {
          if (d === c) continue
          const other = l.hits[d]
          expect(hit.x + hit.w <= other.x || other.x + other.w <= hit.x).toBe(true)
        }
      }
      // 1.2 cm (20 px) between the halves' colliders.
      expect(l.hits['opacity-down'].x - (l.hits['heights-up'].x + l.hits['heights-up'].w)).toBeGreaterThanOrEqual(20)
    }
  })

  it('swaps the halves right to left and keeps each − left of its +', () => {
    const l = layoutVolumeStrip(measureAt(16), WORDS, true)
    expect(l.groups.heights.x).toBeGreaterThan(l.groups.opacity.x)
    expect(l.buttons['heights-down'].x).toBeLessThan(l.buttons['heights-up'].x)
    expect(l.hits['heights-up'].x + l.hits['heights-up'].w).toBe(1024)
    expect(l.hits['opacity-down'].x).toBe(0)
  })

  it('shrinks long words to 30 px, then wraps them, never cutting the disclosure', () => {
    const long = { heights: 'Höhen ×50 · 0–12 km über dem Boden, überhöht', opacity: 'Deckkraft ×1' }
    const shrunk = layoutVolumeStrip(measureAt(12), long)
    expect(shrunk.font).toBeLessThan(34)
    expect(shrunk.font).toBeGreaterThanOrEqual(30)
    expect(shrunk.text.heights.lines).toEqual([long.heights])
    const wrapped = layoutVolumeStrip(measureAt(16), long)
    expect(wrapped.font).toBe(30)
    expect(wrapped.text.heights.lines.length).toBeGreaterThan(1)
    expect(wrapped.text.heights.lines.join(' ')).toBe(long.heights)
    expect(wrapped.text.opacity.lines.join(' ')).toBe(long.opacity)
    for (const r of [...Object.values(wrapped.buttons), ...Object.values(wrapped.hits)]) {
      expect(r.x).toBeGreaterThanOrEqual(0)
      expect(r.x + r.w).toBeLessThanOrEqual(1024)
    }
  })

  it('shrinks wrapped words further only while their lines would run off the strip', () => {
    const huge = { heights: Array.from({ length: 12 }, (_, i) => `Wort${i}`).join(' '), opacity: 'Deckkraft ×1' }
    const l = layoutVolumeStrip(measureAt(40), huge)
    expect(l.font).toBeLessThan(30)
    const tallest = Math.max(l.text.heights.lines.length, l.text.opacity.lines.length)
    if (l.font > 22) expect(tallest * l.font * 1.15).toBeLessThanOrEqual(128 - 24)
    expect(l.text.heights.lines.join(' ')).toBe(huge.heights)
  })
})

describe('createVrVolumeStrip', () => {
  let clears = 0
  /** Every `fillRect` of the last draw. */
  let fills: number[][] = []
  beforeEach(() => {
    clears = 0
    const ctx = new Proxy({} as Record<PropertyKey, unknown>, {
      get(target, prop) {
        if (prop in target) return target[prop]
        if (prop === 'measureText') return (text: string) => ({ width: text.length * 16 })
        if (prop === 'clearRect') return () => { clears++; fills = [] }
        if (prop === 'fillRect') return (...args: number[]) => { fills.push(args) }
        return () => {}
      },
      set(target, prop, value) {
        target[prop] = value
        return true
      },
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as never)
  })
  afterEach(() => vi.restoreAllMocks())

  const ALL_ON: Record<VrVolumeControl, boolean> = { 'heights-down': true, 'heights-up': true, 'opacity-down': true, 'opacity-up': true }
  /** The layout the strip draws with the stub canvas's measure (16 px
   *  a character at any size). */
  const LAYOUT = layoutVolumeStrip((text) => text.length * 16, WORDS)
  /** The UV of a canvas point. */
  const uvAt = (x: number, y: number) => ({ x: x / 1024, y: 1 - y / 128 })
  /** The UV of a button's centre. */
  function uvOf(control: VrVolumeControl) {
    const r = LAYOUT.buttons[control]
    return uvAt(r.x + r.w / 2, r.y + r.h / 2)
  }

  it('maps each button’s centre to its control, and the middle of the words to none', () => {
    const strip = createVrVolumeStrip(THREE, 0.15)
    strip.setState({ ...WORDS, enabled: ALL_ON })
    for (const c of Object.keys(ALL_ON) as VrVolumeControl[]) expect(strip.hitTest(uvOf(c))).toBe(c)
    const words = LAYOUT.text.heights
    expect(strip.hitTest(uvAt(words.x + words.width / 2, 60))).toBeNull()
  })

  it('takes a press at the strip’s top and bottom edges and past a button’s box', () => {
    const strip = createVrVolumeStrip(THREE, 0.15)
    strip.setState({ ...WORDS, enabled: ALL_ON })
    const r = LAYOUT.buttons['heights-up']
    expect(strip.hitTest(uvAt(r.x + r.w / 2, 1))).toBe('heights-up')
    expect(strip.hitTest(uvAt(r.x + r.w / 2, 127))).toBe('heights-up')
    expect(strip.hitTest(uvAt(r.x - 20, 60))).toBe('heights-up')
    expect(strip.hitTest(uvAt(r.x + r.w + 8, 60))).toBe('heights-up')
  })

  it('names a half anywhere on the strip, its empty ends included', () => {
    const strip = createVrVolumeStrip(THREE, 0.15)
    strip.setState({ ...WORDS, enabled: ALL_ON })
    expect(strip.groupAt(uvAt(2, 60))).toBe('heights')
    expect(strip.groupAt(uvOf('heights-up'))).toBe('heights')
    expect(strip.groupAt(uvOf('opacity-down'))).toBe('opacity')
    expect(strip.groupAt(uvAt(1022, 60))).toBe('opacity')
  })

  it('draws a dimmed button with no box, a shape apart from a live one', () => {
    const strip = createVrVolumeStrip(THREE, 0.15)
    const boxOf = (c: VrVolumeControl) => {
      const r = LAYOUT.buttons[c]
      return fills.some(f => f[0] === r.x && f[1] === r.y && f[2] === r.w && f[3] === r.h)
    }
    strip.setState({ ...WORDS, enabled: { ...ALL_ON, 'heights-up': false } })
    expect(boxOf('heights-down')).toBe(true)
    expect(boxOf('heights-up')).toBe(false)
  })

  it('lights the button under the ray, and redraws only when that changes', () => {
    const strip = createVrVolumeStrip(THREE, 0.15)
    strip.setState({ ...WORDS, enabled: { ...ALL_ON, 'opacity-up': false } })
    const before = clears
    strip.setHover([uvOf('heights-up')])
    expect(clears).toBe(before + 1)
    strip.setHover([uvOf('heights-up')])
    strip.setHover([uvAt(LAYOUT.text.heights.x + LAYOUT.text.heights.width / 2, 60)])
    expect(clears).toBe(before + 2)
    // A dimmed button is not a target, so nothing lights.
    strip.setHover([uvOf('opacity-up')])
    expect(clears).toBe(before + 2)
    // Two rays, two buttons, in either order.
    strip.setHover([uvOf('heights-up'), uvOf('opacity-down')])
    expect(clears).toBe(before + 3)
    strip.setHover([uvOf('opacity-down'), uvOf('heights-up')])
    expect(clears).toBe(before + 3)
  })

  it('takes no press on a dimmed button', () => {
    const strip = createVrVolumeStrip(THREE, 0.15)
    strip.setState({ ...WORDS, enabled: { ...ALL_ON, 'heights-up': false } })
    expect(strip.hitTest(uvOf('heights-up'))).toBeNull()
    expect(strip.hitTest(uvOf('heights-down'))).toBe('heights-down')
  })

  it('hides with no state, and takes nothing while hidden', () => {
    const strip = createVrVolumeStrip(THREE, 0.15)
    expect(strip.mesh.visible).toBe(false)
    expect(strip.heightAboveHud()).toBe(0)
    strip.setState({ ...WORDS, enabled: ALL_ON })
    expect(strip.mesh.visible).toBe(true)
    expect(strip.heightAboveHud()).toBeGreaterThan(0)
    strip.setState(null)
    expect(strip.hitTest(uvOf('heights-up'))).toBeNull()
    expect(strip.groupAt(uvOf('heights-up'))).toBeNull()
  })

  it('redraws when a button dims, not when nothing changed', () => {
    const strip = createVrVolumeStrip(THREE, 0.15)
    strip.setState({ ...WORDS, enabled: ALL_ON })
    const before = clears
    strip.setState({ ...WORDS, enabled: { ...ALL_ON } })
    expect(clears).toBe(before)
    strip.setState({ ...WORDS, enabled: { ...ALL_ON, 'opacity-up': false } })
    expect(clears).toBe(before + 1)
  })
})

describe('the reading bar (Phase 3d)', () => {
  const READING: VrVolumeReadout = { value: '42 ug m-3', level: '2.5 km above ground' }
  const ALL_ON: Record<VrVolumeControl, boolean> = { 'heights-down': true, 'heights-up': true, 'opacity-down': true, 'opacity-up': true }
  /** Every canvas's text, as drawn: the words, the font, the colour, and
   *  a width the canvas was told to narrow them to. */
  let text: Array<{ text: string; y: number; font: string; style: string; maxWidth?: number }> = []
  let clears = 0
  /** How wide the stub canvas measures a character at 44 px; in
   *  proportion at other sizes. */
  let perChar = 16
  beforeEach(() => {
    text = []
    clears = 0
    perChar = 16
    const ctx = new Proxy({} as Record<PropertyKey, unknown>, {
      get(target, prop) {
        if (prop in target) return target[prop]
        if (prop === 'measureText') {
          return (t: string) => ({ width: (t.length * perChar * Number(/(\d+)px/.exec(String(target.font))?.[1] ?? 44)) / 44 })
        }
        if (prop === 'clearRect') return () => { clears++ }
        if (prop === 'fillText') {
          return (t: string, _x: number, y: number, maxWidth?: number) => {
            text.push({ text: t, y, font: String(target.font), style: String(target.fillStyle), maxWidth })
          }
        }
        return () => {}
      },
      set(target, prop, value) {
        target[prop] = value
        return true
      },
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as never)
  })
  afterEach(() => vi.restoreAllMocks())

  function shown() {
    const strip = createVrVolumeStrip(THREE, 0.15)
    strip.setState({ ...WORDS, enabled: ALL_ON })
    text = []
    return strip
  }

  it('draws the value over its level, both well over Meta\'s minimum', () => {
    const strip = shown()
    strip.setReading(READING)
    const value = text.find(t => t.text === '42 ug m-3')!
    const level = text.find(t => t.text === '2.5 km above ground')!
    expect(value.y).toBeLessThan(level.y)
    expect(value.font).toBe('600 56px ui-monospace, SFMono-Regular, Menlo, monospace')
    expect(level.font).toContain('600 52px')
    // Neither narrowed: both fit the bar.
    expect(value.maxWidth).toBeUndefined()
    expect(level.maxWidth).toBeUndefined()
  })

  it('narrows a line too long for the bar rather than cut it', () => {
    const strip = shown()
    perChar = 40
    const long = 'about 2,500 m above ground level, roughly'
    strip.setReading({ value: '42 ug m-3', level: long })
    const level = text.find(t => t.text.startsWith('about'))!
    // The whole line, at the smallest size, squeezed to the bar's width.
    expect(level.text).toBe(long)
    expect(level.font).toContain('48px')
    expect(level.maxWidth).toBe(996)
  })

  it('wraps long words for a value not read, or the hint, onto a second line before narrowing them', () => {
    const strip = shown()
    const hint = 'Point at the 3D layer to read its value'
    perChar = 30
    strip.setReading({ hint })
    expect(text).toHaveLength(2)
    expect(text.map(t => t.text).join(' ')).toBe(hint)
    for (const line of text) {
      expect(line.font).toContain('48px')
      expect(line.maxWidth).toBeUndefined()
    }
    expect(text[0].y).toBeLessThan(text[1].y)
    // Far too long even for two: still two lines, still all of it,
    // narrowed rather than cut.
    text = []
    perChar = 80
    strip.setReading({ unavailable: hint })
    expect(text).toHaveLength(2)
    expect(text.map(t => t.text).join(' ')).toBe(hint)
    expect(text.every(t => t.maxWidth === 996)).toBe(true)
  })

  it('draws the hint dimmed and the words for a value not read in the readout colour, one line each', () => {
    const strip = shown()
    strip.setReading({ hint: 'Point at the 3D layer to read its value' })
    expect(text).toHaveLength(1)
    const hint = text[0]
    strip.setReading({ unavailable: '3D value not available here' })
    expect(text).toHaveLength(2)
    const unread = text[1]
    expect(hint.y).toBe(unread.y)
    expect(hint.style).not.toBe(unread.style)
    expect(hint.font).toContain('600 52px')
    expect(unread.font).toContain('600 52px')
  })

  it('redraws only when the reading changes, and the controls not at all', () => {
    const strip = shown()
    const before = clears
    strip.setReading(READING)
    expect(clears).toBe(before + 1)
    strip.setReading({ ...READING })
    expect(clears).toBe(before + 1)
    strip.setReading({ unavailable: 'x' })
    strip.setReading({ hint: 'y' })
    strip.setReading(null)
    expect(clears).toBe(before + 4)
  })

  it('reaches above the controls, so what stands above the strip moves up by it', () => {
    const strip = shown()
    const controlsH = ((strip.mesh.geometry as THREE.PlaneGeometry).parameters.height)
    const barH = ((strip.readingMesh.geometry as THREE.PlaneGeometry).parameters.height)
    expect(strip.readingMesh.parent).toBe(strip.mesh)
    expect(strip.heightAboveHud()).toBeCloseTo(0.008 + controlsH + 0.008 + barH, 9)
    strip.setState(null)
    expect(strip.heightAboveHud()).toBe(0)
  })
})

describe('sameVolumeReadout', () => {
  it('compares readings by what they draw', () => {
    const r: VrVolumeReadout = { value: '42', level: '2 km' }
    expect(sameVolumeReadout(null, undefined)).toBe(true)
    expect(sameVolumeReadout(r, null)).toBe(false)
    expect(sameVolumeReadout(r, { ...r })).toBe(true)
    expect(sameVolumeReadout(r, { ...r, level: '3 km' })).toBe(false)
    expect(sameVolumeReadout({ unavailable: 'x' }, { unavailable: 'x' })).toBe(true)
    expect(sameVolumeReadout({ unavailable: 'x' }, { hint: 'x' })).toBe(false)
    expect(sameVolumeReadout({ hint: 'x' }, { hint: 'x' })).toBe(true)
    expect(sameVolumeReadout({ hint: 'x' }, r)).toBe(false)
  })
})

describe('fitReadingLine', () => {
  /** Ten pixels a character at 40 px, in proportion at other sizes. */
  const measure = (t: string, px: number) => (t.length * 10 * px) / 40

  it('keeps the largest size that fits, and shrinks before it narrows', () => {
    expect(fitReadingLine(measure, 'abcdefghij', 100, [40, 36, 32])).toEqual({ px: 40, fits: true })
    // 12 characters: 120 px at 40, 108 at 36, 96 at 32.
    expect(fitReadingLine(measure, 'abcdefghijkl', 100, [40, 36, 32])).toEqual({ px: 32, fits: true })
    expect(fitReadingLine(measure, 'about 2.5 km above ground', 100, [40, 36, 32])).toEqual({ px: 32, fits: false })
  })
})

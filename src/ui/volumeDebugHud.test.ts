// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the `?volumeDebug` readout: the parameter, the lines it
 * prints from a stream's counts and two elements, and that the element
 * stays out of the way (hidden from assistive technology, no taps).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { formatVolumeDebug, VolumeDebugHud, volumeDebugRequested, type ElementReading, type VolumeDebugSnapshot } from './volumeDebugHud'
import type { VolumeStreamDiagnostics } from '../services/volumeStream'

function diagnostics(over: Partial<VolumeStreamDiagnostics> = {}): VolumeStreamDiagnostics {
  return {
    callbacks: 0,
    offers: 0,
    completions: 0,
    seeks: 0,
    lastResult: null,
    readsAtAnimationFrame: false,
    silentS: 0,
    pollingAfterS: null,
    stalledS: 0,
    stallLimitS: 4,
    shownStep: null,
    clockStep: null,
    lastSeekCostS: 0,
    failed: false,
    ...over,
  }
}

function element(over: Partial<ElementReading> = {}): ElementReading {
  return { time: 0, rate: 1, paused: false, seeking: false, readyState: 4, decoded: 0, dropped: 0, ...over }
}

function snapshot(over: Partial<VolumeDebugSnapshot> = {}): VolumeDebugSnapshot {
  return { atS: 0, clock: element(), atlas: element(), stream: diagnostics(), failure: null, ...over }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('volumeDebugRequested', () => {
  it('is asked for by the parameter, with or without a value', () => {
    expect(volumeDebugRequested('?dataset=X&volumeDebug')).toBe(true)
    expect(volumeDebugRequested('?volumeDebug=1')).toBe(true)
    expect(volumeDebugRequested('?dataset=X')).toBe(false)
    expect(volumeDebugRequested('')).toBe(false)
  })
})

describe('formatVolumeDebug', () => {
  it('prints rates from the counts since the last reading', () => {
    const before = snapshot({
      atS: 10,
      clock: element({ time: 1, decoded: 100 }),
      atlas: element({ time: 1, decoded: 90 }),
      stream: diagnostics({ callbacks: 10, offers: 2, completions: 2 }),
    })
    const now = snapshot({
      atS: 10.5,
      clock: element({ time: 1.5, decoded: 115 }),
      atlas: element({ time: 1.52, rate: 1.01, decoded: 100, dropped: 3 }),
      stream: diagnostics({ callbacks: 25, offers: 5, completions: 4, shownStep: 7, clockStep: 7, lastResult: 'copy+' }),
    })
    expect(formatVolumeDebug(now, before)).toEqual([
      '3D volume debug',
      'clock t 1.50 x1.00 play rs4 30.0 fr/s drop 0',
      'atlas t 1.52 x1.01 play rs4 20.0 fr/s drop 3',
      'callbacks 30.0/s offers 6.0/s steps 4.0/s',
      'reads frame callback (silent 0.00 s)',
      'shown 7 clock 7 stall 0.0/4.0 s',
      'seeks 0 last 0.00 s, offer copy+',
      'failure none',
    ])
  })

  it('says when the atlas is read at the animation frame, and why the volume went', () => {
    const lines = formatVolumeDebug(snapshot({
      atlas: null,
      clock: element({ paused: true, decoded: null, dropped: null }),
      stream: diagnostics({ readsAtAnimationFrame: true, pollingAfterS: 0.51, failed: true }),
      failure: 'stalled: 4.1 s of playback without the clock\'s timestep',
    }), null)
    expect(lines[1]).toBe('clock t 0.00 x1.00 pause rs4 no quality')
    expect(lines[2]).toBe('atlas none')
    expect(lines[3]).toBe('callbacks –/s offers –/s steps –/s')
    expect(lines[4]).toBe('reads animation frame (after 0.51 s silent)')
    expect(lines[7]).toBe('failure stalled: 4.1 s of playback without the clock\'s timestep')
  })
})

describe('VolumeDebugHud', () => {
  it('stays out of assistive technology and out of the way, and goes when disposed', () => {
    const hud = new VolumeDebugHud()
    const pre = document.querySelector('.volume-debug-hud') as HTMLPreElement
    expect(pre.getAttribute('aria-hidden')).toBe('true')
    expect(pre.style.pointerEvents).toBe('none')
    hud.note('2D: decoder budget (2)')
    expect(pre.textContent).toContain('2D: decoder budget (2)')
    hud.dispose()
    expect(document.querySelector('.volume-debug-hud')).toBeNull()
  })

  it('reads the stream it watches', () => {
    let t = 0
    const hud = new VolumeDebugHud({ now: () => t })
    const clock = document.createElement('video')
    const stream = { diagnostics: () => diagnostics({ shownStep: 3, clockStep: 4 }), element: null }
    hud.watch({ stream, clock })
    t = 500
    hud.refresh()
    const pre = document.querySelector('.volume-debug-hud') as HTMLPreElement
    expect(pre.textContent).toContain('shown 3 clock 4')
    expect(pre.textContent).toContain('atlas none')
    hud.dispose()
  })
})

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the `?volumeDebug` readout: the parameter, the lines it
 * prints from a stream's counts and two elements, that the element
 * stays out of the way (hidden from assistive technology, no taps, long
 * lines wrapped), and that a stream that goes leaves its last reading,
 * marked, rather than counts that look live.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  describeVolumeFailure,
  formatVolumeDebug,
  pictureLine,
  samplePicture,
  VolumeDebugHud,
  volumeDebugRequested,
  type ElementReading,
  type VolumeDebugSnapshot,
} from './volumeDebugHud'
import type { VolumeStreamDiagnostics } from '../services/volumeStream'

function diagnostics(over: Partial<VolumeStreamDiagnostics> = {}): VolumeStreamDiagnostics {
  return {
    callbacks: 0,
    animationFrames: 0,
    offers: 0,
    completions: 0,
    seeks: 0,
    lastResult: null,
    readsAtAnimationFrame: false,
    pollingReason: null,
    loadCallback: null,
    silentS: 0,
    pollingAfterS: null,
    stalledS: 0,
    stallLimitS: 4,
    shownStep: null,
    clockStep: null,
    lastSeekCostS: 0,
    failed: false,
    disposed: false,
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
      stream: diagnostics({ callbacks: 10, animationFrames: 100, offers: 2, completions: 2 }),
    })
    const now = snapshot({
      atS: 10.5,
      clock: element({ time: 1.5, decoded: 115 }),
      atlas: element({ time: 1.52, rate: 1.01, decoded: 100, dropped: 3 }),
      stream: diagnostics({ callbacks: 25, animationFrames: 130, offers: 5, completions: 4, shownStep: 7, clockStep: 7, lastResult: 'copy+' }),
      slot: 0,
    })
    expect(formatVolumeDebug(now, before)).toEqual([
      '3D volume debug, panel 1',
      'clock t 1.50 x1.00 play rs4 30.0 fr/s drop 0',
      'atlas t 1.52 x1.01 play rs4 20.0 fr/s drop 3',
      'callbacks 25 (30.0/s) offers 6.0/s steps 4.0/s',
      'reads frame callback (silent 0.00 s), refresh 60.0/s',
      'shown 7 clock 7 stall 0.0/4.0 s',
      'seeks 0 last 0.00 s, offer copy+',
      'failure none',
    ])
  })

  it('says when the atlas is read at the animation frame, and why the volume went', () => {
    const lines = formatVolumeDebug(snapshot({
      atlas: null,
      clock: element({ paused: true, decoded: null, dropped: null }),
      stream: diagnostics({ callbacks: 4, readsAtAnimationFrame: true, pollingReason: 'silence', pollingAfterS: 0.51, failed: true }),
      failure: 'stalled: 4.1 s of playback without the clock\'s timestep',
    }), null)
    expect(lines[0]).toBe('3D volume debug')
    expect(lines[1]).toBe('clock t 0.00 x1.00 pause rs4 no quality')
    expect(lines[2]).toBe('atlas none')
    // The total, since the rate reads nothing once the callback is cancelled.
    expect(lines[3]).toBe('callbacks 4 (–/s) offers –/s steps –/s')
    expect(lines[4]).toBe('reads animation frame (after 0.51 s silent), refresh –/s')
    expect(lines[7]).toBe('failure stalled: 4.1 s of playback without the clock\'s timestep')
  })

  it('says the atlas is read at the animation frame from the start on WebKit', () => {
    const lines = formatVolumeDebug(snapshot({
      stream: diagnostics({ readsAtAnimationFrame: true, pollingReason: 'webkit', loadCallback: 'fired' }),
    }), null)
    expect(lines[4]).toBe('reads animation frame (WebKit, load callback fired), refresh –/s')
  })

  it('prints the picture line before the failure, only when the picture was sampled', () => {
    expect(formatVolumeDebug(snapshot(), null)).toHaveLength(8)
    const lines = formatVolumeDebug(snapshot({ pictures: [{ hash: 'aaaaaa' }, { hash: 'bbbbbb' }] }), null)
    expect(lines).toHaveLength(9)
    expect(lines[7]).toBe('picture bbbbbb, new in 1 of 1 looks')
    expect(lines[8]).toBe('failure none')
  })

  it('says a stream that was disposed with no failure stopped', () => {
    expect(formatVolumeDebug(snapshot({ stream: diagnostics({ disposed: true }) }), null)[7]).toBe('failure stopped')
  })
})

describe('pictureLine', () => {
  it('counts the looks that saw a new picture, among those with one', () => {
    expect(pictureLine([])).toBe('picture –')
    expect(pictureLine([{ hash: 'aaaaaa' }])).toBe('picture aaaaaa, new in 0 of 0 looks')
    expect(pictureLine([{ hash: 'a' }, { hash: 'a' }, { hash: 'b' }, { hash: 'c' }])).toBe('picture c, new in 2 of 3 looks')
    // A look with no picture breaks the pairs either side of it.
    expect(pictureLine([{ hash: 'a' }, { why: 'no frame' }, { hash: 'b' }, { hash: 'b' }])).toBe('picture b, new in 0 of 1 looks')
    expect(pictureLine([{ hash: 'a' }, { why: 'tainted' }])).toBe('picture tainted')
  })
})

describe('samplePicture', () => {
  function video(readyState = 4): HTMLVideoElement {
    return { readyState } as unknown as HTMLVideoElement
  }
  function canvasWith(context: Partial<CanvasRenderingContext2D> | null): HTMLCanvasElement {
    const canvas = document.createElement('canvas')
    canvas.getContext = vi.fn(() => context) as unknown as HTMLCanvasElement['getContext']
    return canvas
  }
  function pixels(fill: (i: number) => number) {
    const data = new Uint8ClampedArray(32 * 16 * 4)
    for (let i = 0; i < data.length; i++) data[i] = fill(i)
    return { data } as ImageData
  }

  it('hashes the picture drawn small, and a different picture differently', () => {
    const draw = vi.fn()
    let image = pixels((i) => i % 251)
    const canvas = canvasWith({ drawImage: draw, getImageData: () => image })
    const first = samplePicture(video(), canvas)
    expect(first).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{6}$/) })
    expect(samplePicture(video(), canvas)).toEqual(first)
    expect(draw).toHaveBeenLastCalledWith(expect.anything(), 0, 0, 32, 16)
    expect([canvas.width, canvas.height]).toEqual([32, 16])
    // One pixel's red byte one level brighter.
    image = pixels((i) => (i === 400 ? 1 : 0) + (i % 251))
    expect(samplePicture(video(), canvas)).not.toEqual(first)
  })

  it('says why there is no hash', () => {
    const fine = canvasWith({ drawImage: vi.fn(), getImageData: () => pixels(() => 0) })
    expect(samplePicture(video(1), fine)).toEqual({ why: 'no frame' })
    expect(samplePicture(video(), canvasWith(null))).toEqual({ why: 'no 2D canvas' })
    const tainted = canvasWith({
      drawImage: vi.fn(),
      getImageData: () => {
        throw Object.assign(new Error('The operation is insecure.'), { name: 'SecurityError' })
      },
    })
    expect(samplePicture(video(), tainted)).toEqual({ why: 'tainted' })
    const broken = canvasWith({
      drawImage: () => {
        throw new TypeError('bad source')
      },
    })
    expect(samplePicture(video(), broken)).toEqual({ why: 'unreadable' })
  })
})

describe('describeVolumeFailure', () => {
  it('names an hls.js error by its type and details, not as an object', () => {
    expect(describeVolumeFailure({ type: 'networkError', details: 'manifestLoadError', fatal: true })).toBe('networkError/manifestLoadError')
    expect(describeVolumeFailure({ details: 'bufferStalledError' })).toBe('bufferStalledError')
    expect(describeVolumeFailure(new Error('the atlas did not load in time'))).toBe('the atlas did not load in time')
    expect(describeVolumeFailure('avc1.4d4033')).toBe('avc1.4d4033')
    expect(describeVolumeFailure({ step: 3 })).toBe('{"step":3}')
    expect(describeVolumeFailure(7)).toBe('7')
  })
})

describe('VolumeDebugHud', () => {
  it('stays out of assistive technology and out of the way, and goes when disposed', () => {
    const hud = new VolumeDebugHud()
    const pre = document.querySelector('.volume-debug-hud') as HTMLPreElement
    expect(pre.getAttribute('aria-hidden')).toBe('true')
    expect(pre.style.pointerEvents).toBe('none')
    // Under every dialog (the legend's is 10000), and wrapped, not cut.
    expect(Number(pre.style.zIndex)).toBeLessThan(500)
    expect(pre.style.whiteSpace).toBe('pre-wrap')
    expect(pre.style.overflow).toBe('')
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

  it('keeps a stream’s last reading and its failure once it goes, marked stopped, and reads it no more', () => {
    vi.useFakeTimers()
    try {
      const hud = new VolumeDebugHud({ now: () => 0 })
      const clock = document.createElement('video')
      const read = vi.fn(() => diagnostics({ shownStep: 3, clockStep: 9 }))
      const stream = { diagnostics: read, element: null }
      hud.watch({ stream, clock, slot: 1 })
      hud.note('stalled: 4.1 s of playback without the clock\'s timestep', 1)
      // Another stream going changes nothing.
      hud.unwatch({ diagnostics: read, element: null })
      hud.unwatch(stream)
      const pre = document.querySelector('.volume-debug-hud') as HTMLPreElement
      const lines = (pre.textContent ?? '').split('\n')
      expect(lines[0]).toBe('3D volume debug, panel 2 (stopped)')
      expect(lines).toContain('shown 3 clock 9 stall 0.0/4.0 s')
      expect(lines.at(-1)).toBe('failure stalled: 4.1 s of playback without the clock\'s timestep')
      const reads = read.mock.calls.length
      vi.advanceTimersByTime(5000)
      expect(read.mock.calls.length).toBe(reads)
      // A later note with nothing watched is all the readout says.
      hud.note('2D: decoder budget (2)', 0)
      expect(pre.textContent).toBe('3D volume debug, panel 1\n2D: decoder budget (2)')
      hud.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('samples the atlas’s picture at each refresh and counts the last eight looks', () => {
    let n = 0
    const hashes = ['a', 'a', 'b', 'c', 'c', 'd', 'e', 'f', 'g', 'g', 'h']
    const hud = new VolumeDebugHud({ now: () => 0, samplePicture: () => ({ hash: hashes[n++] }) })
    const atlas = document.createElement('video')
    hud.watch({ stream: { diagnostics: () => diagnostics(), element: atlas }, clock: document.createElement('video') })
    for (let i = 1; i < 10; i++) hud.refresh()
    const pre = document.querySelector('.volume-debug-hud') as HTMLPreElement
    // b c c d e f g g: the last eight of ten, seven pairs, five of them new.
    expect(pre.textContent).toContain('picture g, new in 5 of 7 looks')
    // A new stream starts the looks again.
    hud.watch({ stream: { diagnostics: () => diagnostics(), element: atlas }, clock: document.createElement('video') })
    expect(pre.textContent).toContain('picture h, new in 0 of 0 looks')
    hud.dispose()
  })

  it('draws on a new canvas after a tainted one, which would stay tainted', () => {
    const canvases: HTMLCanvasElement[] = []
    const make = document.createElement.bind(document)
    const create = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = make(tag)
      if (tag === 'canvas') {
        canvases.push(el as HTMLCanvasElement)
        ;(el as HTMLCanvasElement).getContext = (() => ({
          drawImage: vi.fn(),
          getImageData: () => {
            throw Object.assign(new Error('insecure'), { name: 'SecurityError' })
          },
        })) as unknown as HTMLCanvasElement['getContext']
      }
      return el
    }) as typeof document.createElement)
    try {
      const hud = new VolumeDebugHud({ now: () => 0 })
      const atlas = make('video') as HTMLVideoElement
      Object.defineProperty(atlas, 'readyState', { value: 4 })
      hud.watch({ stream: { diagnostics: () => diagnostics(), element: atlas }, clock: make('video') as HTMLVideoElement })
      hud.refresh()
      expect(document.querySelector('.volume-debug-hud')?.textContent).toContain('picture tainted')
      expect(canvases).toHaveLength(2)
      hud.dispose()
    } finally {
      create.mockRestore()
    }
  })

  it('names the panel of a note about another panel than the one watched', () => {
    const hud = new VolumeDebugHud({ now: () => 0 })
    const stream = { diagnostics: () => diagnostics(), element: null }
    hud.watch({ stream, clock: document.createElement('video'), slot: 0 })
    hud.note('load: networkError/fragLoadError', 2)
    const pre = document.querySelector('.volume-debug-hud') as HTMLPreElement
    expect(pre.textContent).toContain('failure panel 3: load: networkError/fragLoadError')
    hud.dispose()
  })
})

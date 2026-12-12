// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { TourFile, TourCallbacks, GlobeRenderer } from '../types'

// Mock the tourUI module — no DOM in test environment. The two text
// helpers stay real: they are pure, and the announcement tests assert
// on the words they produce.
vi.mock('../ui/tourUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ui/tourUI')>()
  return {
    tourCaptionText: actual.tourCaptionText,
    tourStepCounterText: actual.tourStepCounterText,
    showTourTextBox: vi.fn(),
    hideTourTextBox: vi.fn(),
    hideAllTourTextBoxes: vi.fn(),
    updateTourProgress: vi.fn(),
    showTourImage: vi.fn(),
    hideTourImage: vi.fn(),
    hideAllTourImages: vi.fn(),
    showTourVideo: vi.fn(),
    hideTourVideo: vi.fn(),
    hideAllTourVideos: vi.fn(),
    showTourPopup: vi.fn(),
    hideTourPopup: vi.fn(),
    hideAllTourPopups: vi.fn(),
    showTourQuestion: vi.fn(),
    hideAllTourQuestions: vi.fn(),
    showTourControls: vi.fn(),
    hideTourControls: vi.fn(),
    updateTourPlayState: vi.fn(),
    showTourLegend: vi.fn(),
    hideTourLegend: vi.fn(),
  }
})

// Mock logger to suppress output
vi.mock('../utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

// Mock device capability
vi.mock('../utils/deviceCapability', () => ({
  getCloudTextureUrl: () => 'https://example.com/clouds.jpg',
}))

import { TourEngine } from './tourEngine'
import { updateTourProgress } from '../ui/tourUI'
import { __installMessagesForTests, __resetI18nForTests, t } from '../i18n'
import { until } from '../test-utils'

// --- Helpers ---

function makeRenderer(): GlobeRenderer {
  return {
    flyTo: vi.fn(() => Promise.resolve()),
    toggleAutoRotate: vi.fn(() => true),
    updateTexture: vi.fn(),
    setVideoTexture: vi.fn(() => ({ needsUpdate: false, dispose: vi.fn() })),
    setLatLngCallbacks: vi.fn(),
    setCanvasDescription: vi.fn(),
    loadDefaultEarthMaterials: vi.fn(() => Promise.resolve()),
    removeNightLights: vi.fn(),
    enableSunLighting: vi.fn(),
    disableSunLighting: vi.fn(),
    loadCloudOverlay: vi.fn(() => Promise.resolve()),
    removeCloudOverlay: vi.fn(),
    dispose: vi.fn(),
    toggleLabels: vi.fn(() => true),
    toggleBoundaries: vi.fn(() => true),
    addMarker: vi.fn(() => null),
    clearMarkers: vi.fn(),
    setRotationRate: vi.fn(),
  }
}

function makeCallbacks(overrides: Partial<TourCallbacks> = {}): TourCallbacks {
  const renderer = makeRenderer()
  // If the caller overrides getRenderer with a custom renderer, we
  // need getAllRenderers to return the same one — otherwise the
  // environment executors (worldBorder, dayNight, clouds) that fan
  // out across getAllRenderers() would operate on a different mock
  // than the test is asserting against.
  const customRenderer = overrides.getRenderer?.()
  const rendererForAll = customRenderer ?? renderer
  // Return 4 renderers so worldIndex routing tests (up to 4 panels)
  // don't get clamped. Environment-executor tests assert on the
  // first element which is `rendererForAll`.
  const fourRenderers = [rendererForAll, makeRenderer(), makeRenderer(), makeRenderer()]
  return {
    loadDataset: vi.fn(() => Promise.resolve()),
    unloadAllDatasets: vi.fn(() => Promise.resolve()),
    unloadDatasetAt: vi.fn(() => Promise.resolve()),
    setEnvView: vi.fn(() => Promise.resolve()),
    getRenderer: vi.fn(() => renderer),
    getAllRenderers: vi.fn(() => fourRenderers),
    getPrimarySlot: vi.fn(() => 0),
    togglePlayPause: vi.fn(),
    isPlaying: vi.fn(() => false),
    setPlaybackRate: vi.fn(),
    onTourEnd: vi.fn(),
    onStop: vi.fn(),
    announce: vi.fn(),
    resolveMediaUrl: vi.fn((f: string) => `https://base/${f}`),
    ...overrides,
  }
}

function makeTour(tasks: any[]): TourFile {
  return { tourTasks: tasks }
}

/**
 * Flush the microtask queue so the async engine loop can advance.
 * Uses Promise.resolve() chains (not setTimeout) to avoid
 * interference with vi.useFakeTimers().
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve()
  }
}

// --- Tests ---

describe('TourEngine', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('basic lifecycle', () => {
    it('starts in stopped state', () => {
      const engine = new TourEngine(makeTour([]), makeCallbacks())
      expect(engine.state).toBe('stopped')
      expect(engine.currentIndex).toBe(0)
      expect(engine.totalSteps).toBe(0)
    })

    it('completes an empty tour immediately', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([]), cb)
      await engine.play()
      expect(engine.state).toBe('stopped')
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
    })

    it('plays through instant tasks sequentially', async () => {
      const renderer = makeRenderer()
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { envShowDayNightLighting: 'on' },
        { setGlobeRotationRate: 0.5 },
      ]), cb)

      await engine.play()
      expect(engine.state).toBe('stopped')
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
      expect(renderer.enableSunLighting).toHaveBeenCalled()
      expect(renderer.setRotationRate).toHaveBeenCalledWith(0.5)
    })
  })

  describe('pauseForInput', () => {
    it('pauses the tour and resumes on play()', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { envShowDayNightLighting: 'on' },
        { pauseForInput: '' },
        { setGlobeRotationRate: 0.5 },
      ]), cb)

      // Start — should pause at step 1
      const playPromise = engine.play()
      await flush()

      expect(engine.state).toBe('paused')
      expect(engine.currentIndex).toBe(1)
      expect(cb.announce).toHaveBeenCalledWith(
        t('tour.announce.paused', { step: 'Step 2 of 3' }),
      )

      // Resume
      await engine.play()
      await playPromise

      expect(engine.state).toBe('stopped')
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
    })
  })

  describe('pauseSeconds / pauseSec', () => {
    it('resumes after timeout', async () => {
      vi.useFakeTimers()
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { pauseSec: 2 },
      ]), cb)

      const playPromise = engine.play()
      await vi.advanceTimersByTimeAsync(2000)
      await playPromise

      expect(engine.state).toBe('stopped')
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
    })

    it('can be skipped via next()', async () => {
      vi.useFakeTimers()
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { pauseSec: 10 },
        { setGlobeRotationRate: 1.0 },
      ]), cb)

      const playPromise = engine.play()
      // Let the engine reach the pauseSec task
      await vi.advanceTimersByTimeAsync(0)

      // Skip the 10-second pause
      engine.next()
      await vi.advanceTimersByTimeAsync(0)
      await playPromise

      expect(engine.state).toBe('stopped')
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
    })
  })

  describe('next()', () => {
    it('advances past a pauseForInput', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        { envShowDayNightLighting: 'on' },
        { pauseForInput: '' },
      ]), cb)

      const playPromise = engine.play()
      await flush()
      expect(engine.state).toBe('paused')
      expect(engine.currentIndex).toBe(0)

      // Skip to next
      engine.next()
      await flush()

      // Should now be paused at step 2
      expect(engine.state).toBe('paused')
      expect(engine.currentIndex).toBe(2)

      // Finish
      await engine.play()
      await playPromise
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
    })
  })

  describe('prev()', () => {
    it('replays from the previous segment start', async () => {
      const renderer = makeRenderer()
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { envShowDayNightLighting: 'on' },
        { pauseForInput: '' },
        { envShowClouds: 'on' },
        { pauseForInput: '' },
      ]), cb)

      const playPromise = engine.play()
      await flush()
      // Paused at step 1
      expect(engine.currentIndex).toBe(1)

      // Resume to second pause
      engine.play()
      await flush()
      // Paused at step 3
      expect(engine.currentIndex).toBe(3)

      // Go back — should replay from step 0 (segment before first pause)
      engine.prev()
      await flush()
      // Should be paused at step 1 again
      expect(engine.currentIndex).toBe(1)
      expect(engine.state).toBe('paused')

      // Finish the tour — resume past the second pause, then let it
      // run to completion.
      engine.play()
      await flush()
      engine.play()
      await playPromise
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
    })
  })

  describe('screen-reader announcements', () => {
    afterEach(() => {
      __resetI18nForTests()
    })

    /** Everything the engine has said, in order. */
    function said(cb: TourCallbacks): string[] {
      return vi.mocked(cb.announce).mock.calls.map(([message]) => message)
    }

    function rect(rectID: string, caption: string): { showRect: object } {
      return { showRect: { rectID, caption, xPct: 50, yPct: 50, widthPct: 30, heightPct: 20 } }
    }

    it('says each caption as it appears, as plain words', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        rect('a', 'Sea ice\\n<i>thins</i> in <color=#4da6ff>summer</color>'),
        rect('b', 'Then <b>refreezes</b>'),
        rect('c', '  \\n  '),
      ]), cb)

      await engine.play()

      // The SOS markup the box renders is gone; the `<b>` it shows
      // literally is said literally; a caption with no words says
      // nothing at all.
      expect(said(cb)).toEqual(['Sea ice thins in summer', 'Then <b>refreezes</b>'])
    })

    it('never says the position as the tour moves from task to task', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { envShowDayNightLighting: 'on' },
        { setGlobeRotationRate: 0.5 },
        { envShowClouds: 'off' },
        { setTime: '2020-01-01T00:00:00Z' },
      ]), cb)

      await engine.play()

      // Four tasks, four counter updates, not one announcement.
      expect(engine.state).toBe('stopped')
      expect(updateTourProgress).toHaveBeenCalledTimes(4)
      expect(cb.announce).not.toHaveBeenCalled()
    })

    it('says the caption, then the position and the pause on one line', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { envShowDayNightLighting: 'on' },
        rect('a', 'Arctic sea ice'),
        { pauseForInput: '' },
        { hideRect: 'a' },
      ]), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the pause')

      expect(said(cb)).toEqual([
        'Arctic sea ice',
        t('tour.announce.paused', { step: 'Step 3 of 4' }),
      ])
      // The position is the one the visible counter shows at the
      // pause, and the English carries it.
      expect(said(cb)[1]).toContain('Step 3 of 4')

      await engine.play()
      await playPromise
      expect(said(cb)).toHaveLength(2)
    })

    it('answers Next with the section, not a second number, when the section speaks at once', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        { envShowClouds: 'on' },
        rect('b', 'Second section'),
        { pauseForInput: '' },
      ]), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the first pause')
      vi.mocked(cb.announce).mockClear()

      engine.next()
      // Owed, not said at the press.
      expect(cb.announce).not.toHaveBeenCalled()

      // `until` polls on a timer queued after the one the press owes,
      // so by the time the second pause is seen, that one has run or
      // been dropped.
      await until(() => engine.state === 'paused' && engine.currentIndex === 3, 'the second pause')
      expect(said(cb)).toEqual([
        'Second section',
        t('tour.announce.paused', { step: 'Step 4 of 4' }),
      ])

      await engine.play()
      await playPromise
    })

    it('says the position after Next when the section opens with a camera move', async () => {
      let land: () => void = () => {}
      const renderer = makeRenderer()
      renderer.flyTo = vi.fn(() => new Promise<void>(resolve => { land = resolve }))
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        { flyTo: { lat: 10, lon: 20, altmi: 4000, animated: true } },
        rect('b', 'Second section'),
        { pauseForInput: '' },
      ]), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the first pause')
      vi.mocked(cb.announce).mockClear()

      engine.next()
      await until(() => vi.mocked(cb.announce).mock.calls.length > 0, 'the owed position')
      // The counter shows the flight, and that is what is said.
      expect(said(cb)).toEqual(['Step 2 of 4'])

      land()
      await until(() => engine.state === 'paused' && engine.currentIndex === 3, 'the second pause')
      expect(said(cb)).toEqual([
        'Step 2 of 4',
        'Second section',
        t('tour.announce.paused', { step: 'Step 4 of 4' }),
      ])

      engine.stop()
      await playPromise
    })

    it('drops the owed position when the tour ends', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        { envShowClouds: 'on' },
      ]), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the pause')
      vi.mocked(cb.announce).mockClear()
      // Counted, not waited out, so the check holds whatever delay
      // the owed position uses.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      engine.next()
      expect(vi.getTimerCount()).toBe(1)
      await playPromise
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
      // The host says "Tour ended"; a step after it would be stale.
      expect(vi.getTimerCount()).toBe(0)
      expect(cb.announce).not.toHaveBeenCalled()
    })

    it('drops the owed position for a caption alone', async () => {
      let land: () => void = () => {}
      const renderer = makeRenderer()
      renderer.flyTo = vi.fn(() => new Promise<void>(resolve => { land = resolve }))
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        rect('a', 'Caption first'),
        { flyTo: { lat: 10, lon: 20, altmi: 4000, animated: true } },
        { pauseForInput: '' },
      ]), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the first pause')
      vi.mocked(cb.announce).mockClear()

      engine.next()
      // The flight holds the section open past the owed position's turn.
      await until(() => vi.mocked(renderer.flyTo).mock.calls.length === 1, 'the flight')
      await until(() => said(cb).length > 0, 'the caption')
      expect(said(cb)).toEqual(['Caption first'])

      land()
      await until(() => engine.state === 'paused' && engine.currentIndex === 3, 'the second pause')
      expect(said(cb)).toEqual([
        'Caption first',
        t('tour.announce.paused', { step: 'Step 4 of 4' }),
      ])

      engine.stop()
      await playPromise
    })

    it('drops the owed position for a pause line alone', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        { pauseForInput: '' },
      ]), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the first pause')
      vi.mocked(cb.announce).mockClear()
      // Waits on the announcement itself: `until` polls on a timer,
      // and timers are faked here so they can be counted.
      let heard: () => void = () => {}
      const somethingSaid = new Promise<void>(resolve => { heard = resolve })
      vi.mocked(cb.announce).mockImplementation(() => heard())
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      engine.next()
      expect(vi.getTimerCount()).toBe(1)
      await somethingSaid
      expect(engine.currentIndex).toBe(1)
      expect(vi.getTimerCount()).toBe(0)
      expect(said(cb)).toEqual([t('tour.announce.paused', { step: 'Step 2 of 2' })])

      engine.stop()
      await playPromise
    })

    it('owes one position for presses in quick succession', async () => {
      const renderer = makeRenderer()
      renderer.flyTo = vi.fn(() => new Promise<void>(() => {}))
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        { flyTo: { lat: 10, lon: 20, altmi: 4000, animated: true } },
        { envShowClouds: 'on' },
        { envShowClouds: 'off' },
      ]), cb)

      void engine.play()
      await until(() => engine.state === 'paused', 'the pause')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      engine.next()
      engine.next()
      expect(engine.currentIndex).toBe(2)
      // The second press replaces the first's, so one line is said.
      expect(vi.getTimerCount()).toBe(1)

      engine.stop()
    })

    it('drops the owed position when the tour is stopped mid-flight', async () => {
      const renderer = makeRenderer()
      renderer.flyTo = vi.fn(() => new Promise<void>(() => {}))
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        { flyTo: { lat: 10, lon: 20, altmi: 4000, animated: true } },
      ]), cb)

      void engine.play()
      await until(() => engine.state === 'paused', 'the pause')
      vi.mocked(cb.announce).mockClear()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      engine.next()
      expect(vi.getTimerCount()).toBe(1)
      engine.stop()
      expect(vi.getTimerCount()).toBe(0)
      expect(cb.announce).not.toHaveBeenCalled()
    })

    it('answers Previous with the replayed section', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        rect('a', 'First section'),
        { pauseForInput: '' },
        { envShowClouds: 'on' },
        { pauseForInput: '' },
      ]), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the first pause')
      void engine.play()
      await until(() => engine.state === 'paused' && engine.currentIndex === 3, 'the second pause')
      vi.mocked(cb.announce).mockClear()

      engine.prev()
      expect(cb.announce).not.toHaveBeenCalled()

      await until(() => engine.state === 'paused' && engine.currentIndex === 1, 'the replayed pause')
      // The replayed caption answers the press; the pause line then
      // carries the position.
      expect(said(cb)).toEqual([
        'First section',
        t('tour.announce.paused', { step: 'Step 2 of 4' }),
      ])

      engine.stop()
      await playPromise
    })

    it('says nothing when Previous or Next has nowhere to go', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([{ pauseForInput: '' }]), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the pause')
      vi.mocked(cb.announce).mockClear()

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      engine.prev()
      engine.next()
      expect(engine.currentIndex).toBe(0)
      // Neither press owes anything, so nothing is waiting to be said.
      expect(vi.getTimerCount()).toBe(0)
      expect(cb.announce).not.toHaveBeenCalled()
      vi.useRealTimers()

      engine.stop()
      await playPromise
    })

    it('says why it paused when the browser blocks the audio', async () => {
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play')
        .mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'))
      try {
        const cb = makeCallbacks()
        const engine = new TourEngine(makeTour([
          { envShowClouds: 'on' },
          { playAudio: { filename: 'narration.mp3' } },
        ]), cb)

        const playPromise = engine.play()
        await until(() => engine.state === 'paused', 'the audio-blocked pause')

        expect(said(cb)).toEqual([
          t('tour.announce.audioBlocked', { step: 'Step 2 of 2' }),
        ])
        expect(said(cb)[0]).toContain('Step 2 of 2')

        engine.stop()
        await playPromise
      } finally {
        play.mockRestore()
      }
    })

    it('keeps its promise for audio that plays alongside the tour', async () => {
      // An `asynchronous` playAudio is not awaited, so its blocked
      // pause and the run loop's own wait both stand at once. Continue
      // has to release both, or the sound the line promised never
      // starts.
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play')
        .mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'))
        .mockResolvedValue(undefined)
      try {
        const cb = makeCallbacks()
        const engine = new TourEngine(makeTour([
          { playAudio: { filename: 'narration.mp3', asynchronous: true } },
          { envShowClouds: 'on' },
          rect('a', 'After the sound'),
          { pauseForInput: '' },
        ]), cb)

        // Where the loop has got to when the refusal lands is the
        // browser's timing, so any step will do.
        const blocked = [1, 2, 3, 4].map(n => t('tour.announce.audioBlocked', { step: `Step ${n} of 4` }))
        const playPromise = engine.play()
        await until(() => said(cb).some(m => blocked.includes(m)), 'the audio-blocked pause')

        await engine.play()
        await until(() => play.mock.calls.length === 2, 'the retried audio')
        await until(() => engine.state === 'paused' && engine.currentIndex === 3, 'the next pause')
        expect(said(cb).at(-2)).toBe('After the sound')

        engine.stop()
        await playPromise
      } finally {
        play.mockRestore()
      }
    })

    it('ignores an audio refusal that lands after the tour stopped', async () => {
      let refuse: (err: unknown) => void = () => {}
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play')
        .mockImplementationOnce(() => new Promise<void>((_, reject) => { refuse = reject }))
      try {
        const cb = makeCallbacks()
        const engine = new TourEngine(makeTour([
          { playAudio: { filename: 'narration.mp3', asynchronous: true } },
          { pauseForInput: '' },
        ]), cb)

        const playPromise = engine.play()
        await until(() => engine.state === 'paused' && engine.currentIndex === 1, 'the pause')
        engine.stop()
        await playPromise
        vi.mocked(cb.announce).mockClear()

        refuse(new DOMException('blocked', 'NotAllowedError'))
        // The refusal's handlers are promise turns, all run before a timer.
        await new Promise(r => setTimeout(r, 0))
        expect(engine.state).toBe('stopped')
        expect(cb.announce).not.toHaveBeenCalled()
      } finally {
        play.mockRestore()
      }
    })

    it("speaks the visitor's language", async () => {
      __installMessagesForTests('es', {
        'tour.announce.paused': 'Recorrido en pausa. {step}.',
        'tour.stepCounter.aria': 'Paso {current} de {total}',
      })
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        { envShowClouds: 'on' },
      ]), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the pause')

      expect(said(cb)).toEqual(['Recorrido en pausa. Paso 1 de 2.'])

      engine.stop()
      await playPromise
    })
  })

  describe('stop()', () => {
    it('stops a playing tour', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
        { envShowDayNightLighting: 'on' },
      ]), cb)

      engine.play()
      await flush()
      expect(engine.state).toBe('paused')

      engine.stop()
      expect(engine.state).toBe('stopped')
      // stop() does NOT call onTourEnd — caller handles cleanup
      expect(cb.onTourEnd).not.toHaveBeenCalled()
    })

    it('resets rotation rate to 0 when the tour modified it', async () => {
      const renderer = makeRenderer()
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { setGlobeRotationRate: 0.5 },
        { pauseForInput: '' },
      ]), cb)

      engine.play()
      await flush()
      expect(engine.state).toBe('paused')
      expect(renderer.setRotationRate).toHaveBeenCalledWith(0.5)

      engine.stop()
      expect(renderer.setRotationRate).toHaveBeenLastCalledWith(0)
    })

    it('leaves rotation rate alone when the tour never touched it', async () => {
      const renderer = makeRenderer()
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
      ]), cb)

      engine.play()
      await flush()
      engine.stop()
      expect(renderer.setRotationRate).not.toHaveBeenCalled()
    })

    it('resets rotation rate after a natural tour completion too', async () => {
      const renderer = makeRenderer()
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { setGlobeRotationRate: 0.5 },
      ]), cb)

      await engine.play()
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
      expect(renderer.setRotationRate).toHaveBeenLastCalledWith(0)
    })
  })

  describe('task dispatch', () => {
    it('dispatches flyTo to renderer', async () => {
      const renderer = makeRenderer()
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { flyTo: { lat: 40, lon: -105, altmi: 500, animated: true } },
      ]), cb)

      await engine.play()
      expect(renderer.flyTo).toHaveBeenCalledWith(40, -105, 500 * 1.60934 * 0.2)
    })

    it('dispatches setTime to the callback, and skips it when unwired', async () => {
      const setTime = vi.fn()
      const cb = makeCallbacks({ setTime })
      const engine = new TourEngine(makeTour([
        { setTime: { time: '2026-06-25T00:00:00.000Z' } },
      ]), cb)
      await engine.play()
      expect(setTime).toHaveBeenCalledWith('2026-06-25T00:00:00.000Z')

      // A host without the callback (older wiring) must not throw.
      const bare = makeCallbacks()
      delete (bare as Partial<TourCallbacks>).setTime
      const engine2 = new TourEngine(makeTour([
        { setTime: { time: '2026-06-25T00:00:00.000Z' } },
        { pauseSeconds: 0 },
      ]), bare)
      await expect(engine2.play()).resolves.toBeUndefined()
    })

    it('dispatches loadDataset to callback', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'TEST_123' } },
      ]), cb)

      await engine.play()
      // Phase 3 extended loadDataset to pass an options object with
      // the routed slot (defaulting to 0 when no worldIndex).
      expect(cb.loadDataset).toHaveBeenCalledWith('TEST_123', { slot: 0 })
    })

    it('dispatches unloadAllDatasets to callback', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { unloadAllDatasets: '' },
      ]), cb)

      await engine.play()
      expect(cb.unloadAllDatasets).toHaveBeenCalledOnce()
    })

    it('dispatches datasetAnimation with frameRate', async () => {
      const cb = makeCallbacks({ isPlaying: vi.fn(() => false) })
      const engine = new TourEngine(makeTour([
        { datasetAnimation: { animation: 'on', frameRate: '5 fps' } },
      ]), cb)

      await engine.play()
      expect(cb.setPlaybackRate).toHaveBeenCalledWith(expect.closeTo(5 / 30, 3))
      expect(cb.togglePlayPause).toHaveBeenCalledOnce()
    })

    it('divides by the dataset rate, not by the container rate', () => {
      // A dataset published at 2 fps is already advancing at 2, so "5
      // fps" is two and a half times its own rate. Dividing by 30 —
      // which is what this did until `playback_fps` was served to the
      // player — asked for 0.167x and delivered 0.33 fps, wrong by a
      // factor of fifteen and worst on exactly the slow datasets the
      // field exists for.
      const cb = makeCallbacks({
        isPlaying: vi.fn(() => false),
        getPlaybackFps: vi.fn(() => 2),
      })
      const engine = new TourEngine(makeTour([
        { datasetAnimation: { animation: 'on', frameRate: '5 fps' } },
      ]), cb)

      return engine.play().then(() => {
        expect(cb.setPlaybackRate).toHaveBeenCalledWith(expect.closeTo(2.5, 3))
      })
    })

    it.each([
      // zero would divide to Infinity and clamp to 4x; a negative would
      // clamp to 0.03x; both read as an oddly-authored tour rather than
      // as a value that should have been rejected.
      ['zero', 0],
      ['negative', -2],
      ['above the (0, 30] contract', 45],
      ['non-finite', Number.NaN],
    ])('ignores a %s playback_fps (%s)', (_label, bad) => {
      // `playback_fps` arrives from a catalog response — possibly a
      // static snapshot, a federated peer, or a node on an older
      // validator — so it is data rather than a promise, and it lands in
      // a divisor, where a bad value does not announce itself.
      const cb = makeCallbacks({
        isPlaying: vi.fn(() => false),
        getPlaybackFps: vi.fn(() => bad as number),
      })
      const engine = new TourEngine(makeTour([
        { datasetAnimation: { animation: 'on', frameRate: '15 fps' } },
      ]), cb)

      return engine.play().then(() => {
        // Falls back to 30, exactly as a dataset that never set it.
        expect(cb.setPlaybackRate).toHaveBeenCalledWith(expect.closeTo(0.5, 3))
      })
    })

    it('falls back to 30 when the host cannot say', () => {
      // Every dataset published before `playback_fps` existed, and any
      // host that never wired the callback. The optional-callback shape
      // is what keeps this a fix rather than a breaking change.
      const cb = makeCallbacks({
        isPlaying: vi.fn(() => false),
        getPlaybackFps: vi.fn(() => undefined),
      })
      const engine = new TourEngine(makeTour([
        { datasetAnimation: { animation: 'on', frameRate: '15 fps' } },
      ]), cb)

      return engine.play().then(() => {
        expect(cb.setPlaybackRate).toHaveBeenCalledWith(expect.closeTo(0.5, 3))
      })
    })

    it('dispatches worldBorder object format', async () => {
      const renderer = makeRenderer()
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { worldBorder: { worldBorders: 'on', worldBorderColor: 'black' } },
      ]), cb)

      await engine.play()
      expect(renderer.toggleBoundaries).toHaveBeenCalledWith(true)
      // worldBorder no longer toggles labels — labels are a separate
      // user-controlled toggle (fixed in 0ad1146).
      expect(renderer.toggleLabels).not.toHaveBeenCalled()
    })

    it('dispatches envShowWorldBorder string format', async () => {
      const renderer = makeRenderer()
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { envShowWorldBorder: 'off' },
      ]), cb)

      await engine.play()
      expect(renderer.toggleBoundaries).toHaveBeenCalledWith(false)
    })

    it('handles resetCameraAndZoomOut alias', async () => {
      const renderer = makeRenderer()
      // The renderer needs a getMap method for resetCameraZoomOut
      ;(renderer as any).getMap = vi.fn(() => ({
        once: (_: string, cb: () => void) => cb(),
        flyTo: vi.fn(),
      }))
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { resetCameraAndZoomOut: '' },
      ]), cb)

      await engine.play()
      expect((renderer as any).getMap).toHaveBeenCalled()
    })

    it('handles tourPlayerWindow alias', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { tourPlayerWindow: 'off' },
      ]), cb)

      await engine.play()
      // Should not throw — tourPlayerWindow is a valid task
      expect(engine.state).toBe('stopped')
    })

    it('skips unknown tasks gracefully', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { unknownTask: 'whatever' } as any,
      ]), cb)

      await engine.play()
      expect(engine.state).toBe('stopped')
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
    })
  })

  describe('loopToBeginning', () => {
    it('restarts the tour from the beginning', async () => {
      const renderer = makeRenderer()
      const cb = makeCallbacks({ getRenderer: () => renderer })
      // Use a counter to break out of the loop on second pass
      let passCount = 0
      const originalEnableSun = renderer.enableSunLighting as ReturnType<typeof vi.fn>
      originalEnableSun.mockImplementation(() => {
        passCount++
        if (passCount >= 2) {
          // Stop the engine on second pass to avoid infinite loop
          engine.stop()
        }
      })

      const engine = new TourEngine(makeTour([
        { envShowDayNightLighting: 'on' },
        { loopToBeginning: '' },
      ]), cb)

      await engine.play()
      expect(passCount).toBe(2)
    })
  })

  describe('addPlacemark / hidePlacemark', () => {
    it('adds and removes placemarks via renderer', async () => {
      const marker = { remove: vi.fn() }
      const renderer = makeRenderer()
      ;(renderer.addMarker as ReturnType<typeof vi.fn>).mockReturnValue(marker)
      const cb = makeCallbacks({ getRenderer: () => renderer })

      const engine = new TourEngine(makeTour([
        { addPlacemark: { placemarkID: 'p1', lat: 10, lon: 20, name: 'Test' } },
        { hidePlacemark: 'p1' },
      ]), cb)

      await engine.play()
      expect(renderer.addMarker).toHaveBeenCalledWith(10, 20, 'Test')
      expect(marker.remove).toHaveBeenCalledOnce()
    })

    it('clears all placemarks on stop', async () => {
      const marker = { remove: vi.fn() }
      const renderer = makeRenderer()
      ;(renderer.addMarker as ReturnType<typeof vi.fn>).mockReturnValue(marker)
      const cb = makeCallbacks({ getRenderer: () => renderer })

      const engine = new TourEngine(makeTour([
        { addPlacemark: { placemarkID: 'p1', lat: 10, lon: 20 } },
        { pauseForInput: '' },
      ]), cb)

      engine.play()
      await flush()
      engine.stop()
      expect(marker.remove).toHaveBeenCalledOnce()
    })
  })

  describe('concurrent safety', () => {
    it('play() is idempotent when already playing', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { pauseForInput: '' },
      ]), cb)

      engine.play()
      await flush()
      expect(engine.state).toBe('paused')

      // Resume
      engine.play()
      // Call play again while already playing — should be a no-op
      engine.play()
      await flush()

      // Should still complete normally
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
    })

    it('resumes the one run loop after a pause during a camera move', async () => {
      let land: () => void = () => {}
      const renderer = makeRenderer()
      renderer.flyTo = vi.fn(() => new Promise<void>(resolve => { land = resolve }))
      const cb = makeCallbacks({ getRenderer: () => renderer })
      const engine = new TourEngine(makeTour([
        { flyTo: { lat: 10, lon: 20, altmi: 4000, animated: true } },
        { showRect: { rectID: 'a', caption: 'A', xPct: 50, yPct: 50, widthPct: 30, heightPct: 20 } },
        { pauseForInput: '' },
        { showRect: { rectID: 'b', caption: 'B', xPct: 50, yPct: 50, widthPct: 30, heightPct: 20 } },
        { pauseForInput: '' },
      ]), cb)

      const playPromise = engine.play()
      await until(() => vi.mocked(renderer.flyTo).mock.calls.length === 1, 'the flight')

      // Pause mid-flight, then Next, which plays a paused tour
      // (`tourUI.onNext`, the VR strip's `tourNext`). That once started
      // a second run loop beside the one awaiting the flight.
      engine.pause()
      engine.next()
      void engine.play()
      land()

      const captions = (): unknown[] =>
        vi.mocked(cb.announce).mock.calls.map(([m]) => m).filter(m => m === 'A' || m === 'B')
      await until(() => engine.state === 'paused' && engine.currentIndex === 2, 'the first pause')
      expect(captions()).toEqual(['A'])

      void engine.play()
      await until(() => engine.state === 'paused' && engine.currentIndex === 4, 'the second pause')
      expect(captions()).toEqual(['A', 'B'])

      await engine.play()
      await playPromise
      expect(cb.onTourEnd).toHaveBeenCalledOnce()
      expect(captions()).toEqual(['A', 'B'])
    })

    /** A question nobody answers: the mocked overlay never calls back. */
    const QUESTION = {
      question: {
        id: 'q', imgQuestionFilename: 'q.png', imgAnswerFilename: 'a.png',
        numberOfAnswers: 3, correctAnswerIndex: 1,
      },
    }

    function questionTour(): TourFile {
      return makeTour([
        { showRect: { rectID: 'a', caption: 'A', xPct: 50, yPct: 50, widthPct: 30, heightPct: 20 } },
        { pauseForInput: '' },
        QUESTION,
        { pauseForInput: '' },
      ])
    }

    it.each([
      ['paused first, as the VR strip resumes after Previous', true],
      ['still playing', false],
    ])('replays the section when Previous leaves a question (%s)', async (_name, pausedFirst) => {
      const cb = makeCallbacks()
      const engine = new TourEngine(questionTour(), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the first pause')
      void engine.play()
      await until(() => engine.currentIndex === 2, 'the question')

      // Previous takes the question's overlay away, so it can no
      // longer be answered; the run loop must not keep waiting on it.
      if (pausedFirst) engine.pause()
      engine.prev()
      if (engine.state === 'paused') void engine.play()

      await until(() => engine.state === 'paused' && engine.currentIndex === 1, 'the replayed pause')
      expect(vi.mocked(cb.announce).mock.calls.filter(([m]) => m === 'A')).toHaveLength(2)

      engine.stop()
      await playPromise
    })

    it('lets the run loop end when the tour stops at a question', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(questionTour(), cb)

      const playPromise = engine.play()
      await until(() => engine.state === 'paused', 'the first pause')
      void engine.play()
      await until(() => engine.currentIndex === 2, 'the question')

      engine.stop()
      // Resolves only if the loop stopped waiting on the question.
      await playPromise
      expect(engine.state).toBe('stopped')
    })
  })

  // ────────────────────────────────────────────────────────────
  // Phase 3 — setEnvView, worldIndex routing, unloadDataset
  // ────────────────────────────────────────────────────────────

  describe('setEnvView', () => {
    it('parses "1globe" and calls setEnvView callback with layout 1', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { setEnvView: '1globe' },
      ]), cb)
      await engine.play()

      expect(cb.setEnvView).toHaveBeenCalledWith({ layout: '1' })
    })

    it('parses "2globes" to layout "2h"', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { setEnvView: '2globes' },
      ]), cb)
      await engine.play()

      expect(cb.setEnvView).toHaveBeenCalledWith({ layout: '2h' })
    })

    it('parses "4globes" to layout "4"', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { setEnvView: '4globes' },
      ]), cb)
      await engine.play()

      expect(cb.setEnvView).toHaveBeenCalledWith({ layout: '4' })
    })

    it('parses GLOBE / SPHERE aliases case-insensitively', async () => {
      const cb1 = makeCallbacks()
      await new TourEngine(makeTour([{ setEnvView: 'GLOBE' }]), cb1).play()
      expect(cb1.setEnvView).toHaveBeenCalledWith({ layout: '1' })

      const cb2 = makeCallbacks()
      await new TourEngine(makeTour([{ setEnvView: 'sphere' }]), cb2).play()
      expect(cb2.setEnvView).toHaveBeenCalledWith({ layout: '1' })
    })

    it('remaps legacy flat view names to single-globe', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { setEnvView: 'FLAT_4' },
      ]), cb)
      await engine.play()

      expect(cb.setEnvView).toHaveBeenCalledWith({ layout: '1' })
    })

    it('defaults to single-globe on unknown view names', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { setEnvView: 'bogus_view_value' },
      ]), cb)
      await engine.play()

      expect(cb.setEnvView).toHaveBeenCalledWith({ layout: '1' })
    })
  })

  describe('loadDataset with worldIndex routing', () => {
    it('translates worldIndex 1 to slot 0', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_A', datasetID: 'a', worldIndex: 1 } },
      ]), cb)
      await engine.play()

      expect(cb.loadDataset).toHaveBeenCalledWith('ID_A', { slot: 0 })
    })

    it('translates worldIndex 2 to slot 1', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_B', datasetID: 'b', worldIndex: 2 } },
      ]), cb)
      await engine.play()

      expect(cb.loadDataset).toHaveBeenCalledWith('ID_B', { slot: 1 })
    })

    it('defaults to the current primary slot when worldIndex is omitted', async () => {
      // Simulate the runTourOnLoad case: the user promoted panel 2
      // and loaded a dataset whose runTourOnLoad chains back into
      // a tour. The chained loadDataset must stay on the promoted
      // panel, not silently clobber slot 0.
      const cb = makeCallbacks({ getPrimarySlot: vi.fn(() => 1) })
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_C' } },
      ]), cb)
      await engine.play()

      expect(cb.loadDataset).toHaveBeenCalledWith('ID_C', { slot: 1 })
    })

    it('still defaults to slot 0 when primary is slot 0', async () => {
      const cb = makeCallbacks({ getPrimarySlot: vi.fn(() => 0) })
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_C2' } },
      ]), cb)
      await engine.play()

      expect(cb.loadDataset).toHaveBeenCalledWith('ID_C2', { slot: 0 })
    })

    it('clamps negative or zero worldIndex to slot 0', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_D', worldIndex: 0 } },
        { loadDataset: { id: 'ID_E', worldIndex: -3 } },
      ]), cb)
      await engine.play()

      expect(cb.loadDataset).toHaveBeenNthCalledWith(1, 'ID_D', { slot: 0 })
      expect(cb.loadDataset).toHaveBeenNthCalledWith(2, 'ID_E', { slot: 0 })
    })

    it('routes to the anchor slot for runTourOnLoad, ignoring explicit worldIndex', async () => {
      // Legacy SOS tour JSON uses `worldIndex: 1` as "the current
      // globe". In a two-globe layout with the user on panel 2,
      // that convention would otherwise clobber panel 1.
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_ANCHORED', worldIndex: 1 } },
      ]), cb, { anchorSlot: 1 })
      await engine.play()

      expect(cb.loadDataset).toHaveBeenCalledWith('ID_ANCHORED', { slot: 1 })
    })

    it('clamps the anchor slot to the active panel range', async () => {
      // makeCallbacks returns 4 renderers, so anchorSlot=10 should clamp to 3.
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_CLAMP', worldIndex: 1 } },
      ]), cb, { anchorSlot: 10 })
      await engine.play()

      expect(cb.loadDataset).toHaveBeenCalledWith('ID_CLAMP', { slot: 3 })
    })
  })

  describe('unloadDataset by handle', () => {
    it('looks up a datasetID handle and calls unloadDatasetAt with the recorded slot', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_F', datasetID: 'foo', worldIndex: 2 } },
        { unloadDataset: 'foo' },
      ]), cb)
      await engine.play()

      expect(cb.unloadDatasetAt).toHaveBeenCalledWith(1)
    })

    it('is a no-op on unknown handles (warns and skips)', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { unloadDataset: 'never_loaded' },
      ]), cb)
      await engine.play()

      expect(cb.unloadDatasetAt).not.toHaveBeenCalled()
    })

    it('removes the handle from the map after unload so subsequent lookups miss', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_G', datasetID: 'bar', worldIndex: 1 } },
        { unloadDataset: 'bar' },
        { unloadDataset: 'bar' }, // second call should be a no-op
      ]), cb)
      await engine.play()

      expect(cb.unloadDatasetAt).toHaveBeenCalledTimes(1)
    })

    it('unloadAllDatasets clears the handle map', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_H', datasetID: 'baz', worldIndex: 1 } },
        { unloadAllDatasets: '' },
        { unloadDataset: 'baz' }, // should miss — map was cleared
      ]), cb)
      await engine.play()

      expect(cb.unloadAllDatasets).toHaveBeenCalledTimes(1)
      expect(cb.unloadDatasetAt).not.toHaveBeenCalled()
    })
  })

  describe('full setEnvView round-trip sequence', () => {
    it('exercises the reference tour flow: load → setEnvView 2globes → load into slot 2 → unloadAll → setEnvView 1globe', async () => {
      const cb = makeCallbacks()
      const engine = new TourEngine(makeTour([
        { loadDataset: { id: 'ID_I', datasetID: 'd1', worldIndex: 1 } },
        { setEnvView: '2globes' },
        { loadDataset: { id: 'ID_J', datasetID: 'd2', worldIndex: 2 } },
        { unloadAllDatasets: '' },
        { setEnvView: '1globe' },
      ]), cb)
      await engine.play()

      expect(cb.loadDataset).toHaveBeenNthCalledWith(1, 'ID_I', { slot: 0 })
      expect(cb.setEnvView).toHaveBeenNthCalledWith(1, { layout: '2h' })
      expect(cb.loadDataset).toHaveBeenNthCalledWith(2, 'ID_J', { slot: 1 })
      expect(cb.unloadAllDatasets).toHaveBeenCalledTimes(1)
      expect(cb.setEnvView).toHaveBeenNthCalledWith(2, { layout: '1' })
    })
  })
})

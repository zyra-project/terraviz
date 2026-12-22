// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { until } from './test-utils'
import { VideoWaitError } from './utils/mediaReadiness'

/**
 * What `main.ts` does when a dataset load ends after the visitor has
 * moved on, what "Try again" loads, and what a tour says it unloaded.
 *
 * `InteractiveSphere` is not exported, so the app is booted the way the
 * page boots it. jsdom has no WebGL, so boot stops at the WebGL check;
 * the globes are then stood in for, and a load is a promise the test
 * settles.
 */

vi.mock('./services/dataService', () => ({
  dataService: {
    fetchDatasets: vi.fn().mockResolvedValue([]),
    getDatasetById: (id: string) => ({ id, title: `Title ${id}` }),
    isImageDataset: () => false,
    isVideoDataset: () => true,
  },
}))

const emit = vi.hoisted(() => vi.fn())
vi.mock('./analytics', async (original) => ({ ...(await original<object>()), emit }))

/** The loads the real `displayDataset` and the tour path start, each
 *  settled by its test. */
interface MediaLoad {
  id: string
  isWanted: () => boolean
  isPrimary: () => boolean
  finish: () => void
  fail: (e: unknown) => void
}
const media = vi.hoisted(() => [] as MediaLoad[])
vi.mock('./services/datasetLoader', async (original) => ({
  ...(await original<object>()),
  loadVideoDataset: (...args: unknown[]) => new Promise((resolve, reject) => {
    const { isWanted, isPrimary } = args[6] as { isWanted: () => boolean; isPrimary: boolean | (() => boolean) }
    media.push({
      id: (args[0] as { id: string }).id,
      isWanted,
      isPrimary: () => (typeof isPrimary === 'function' ? isPrimary() : isPrimary),
      finish: () => resolve({
        hlsService: {
          destroy: () => {}, getVideo: () => null, getSourceUrl: () => null, onFatalError: () => {}, paused: true,
        },
        videoTexture: { dispose: () => {}, needsUpdate: false },
      }),
      fail: reject,
    })
  }),
}))

interface Panel {
  dataset: { id: string } | null
  loadedAt: number | null
  hlsService: { destroy: () => void } | null
  load: object | null
  [key: string]: unknown
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let app: any
let primary: number
let panels: Panel[]
let load: { reject: (e: unknown) => void; resolve: () => void }
/** The globes with "Loading…" on them. */
let overlays: Set<number>

const $ = (id: string): HTMLElement => document.getElementById(id)!
const bannerUp = (): boolean => !$('error-message').classList.contains('hidden')
const player = () => ({ destroy: vi.fn(), getVideo: () => null })
const unloaded = (): Array<{ layer_id: string; reason: string }> =>
  emit.mock.calls.map(([e]) => e).filter(e => e.event_type === 'layer_unloaded')
/** Stands in for anything whose methods only mark something on a globe. */
const inert = (own: Record<string, unknown> = {}): object =>
  new Proxy(own, { get: (o, name: string) => o[name] ?? (() => undefined) })

beforeAll(async () => {
  // Boot reads the node's profile.
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}')))
  document.body.innerHTML = '<div id="container"></div><div id="map-grid"></div>'
  await import('./main.ts')
  document.dispatchEvent(new Event('DOMContentLoaded'))
  await until(() => (window as unknown as { app?: unknown }).app !== undefined, 'the app to boot')
  app = (window as unknown as { app: unknown }).app
}, 20_000)

beforeEach(() => {
  document.body.innerHTML = `
    <div id="loading-screen" style="display: none"></div>
    <div id="error-message" class="hidden">
      <span id="error-text"></span>
      <button id="error-retry" class="hidden"></button>
      <button id="error-dismiss"></button>
    </div>
    <div id="playback-controls" class="hidden"><button id="play-btn"></button></div>
    <div id="info-panel"><button id="info-header"></button></div>
    <input id="elsewhere">`
  emit.mockClear()
  media.length = 0
  overlays = new Set()
  primary = 0
  panels = [0, 1].map(() => ({
    dataset: null, loadedAt: null, hlsService: null, videoTexture: null, image: null, mediaDatasetId: null, load: null,
  }))
  app.panelStates = panels
  const viewports: Record<string, unknown> = {
    getPrimaryIndex: () => primary,
    getPanelCount: () => panels.length,
    getRendererAt: () => null,
    getPrimary: () => null,
    getAll: () => [],
    promoteToPrimary: (slot: number) => { if (slot < panels.length) primary = slot },
    setPanelLoading: (slot: number, on: boolean) => { if (on) overlays.add(slot); else overlays.delete(slot) },
  }
  app.viewports = inert(viewports)
  // The load itself, up to the point where it holds its panel.
  app.displayDataset = vi.fn((id: string) => new Promise<void>((resolve, reject) => {
    panels[primary].dataset = { id }
    load = { resolve, reject }
  }))
})

afterEach(() => { vi.restoreAllMocks() })

describe('a load that ends after the visitor has moved on', () => {
  it('leaves the player of the dataset that replaced it alone', async () => {
    const retried = app.loadDataset('A')
    const abandoned = load
    app.loadGeneration++
    void app.loadDataset('B')
    const playing = player()
    panels[0].hlsService = playing

    abandoned.reject(new VideoWaitError('slow'))
    await retried
    expect(playing.destroy).not.toHaveBeenCalled()
    expect(bannerUp()).toBe(false)
  })

  it('puts no error over the Earth when the visitor went home', async () => {
    const loading = app.loadDataset('A')
    void app.goHome().catch(() => {})
    load.reject(new VideoWaitError('stuck'))
    await loading
    expect(bannerUp()).toBe(false)
  })

  it('cleans up the globe it was for, not the one made active since', async () => {
    const loading = app.loadDataset('A')
    primary = 1
    const playing = player()
    panels[1].hlsService = playing
    load.reject(new VideoWaitError('slow'))
    await loading
    expect(bannerUp()).toBe(true)
    expect(playing.destroy).not.toHaveBeenCalled()
  })
})

describe('a load on its way to a globe', () => {
  beforeEach(() => {
    // The real one, up to the media.
    delete app.displayDataset
    const globes = [inert(), inert()]
    app.viewports = inert({
      ...app.viewports,
      getPrimaryIndex: () => primary,
      getPanelCount: () => panels.length,
      getRendererAt: (slot: number) => globes[slot],
      getAll: () => globes,
      setPanelLoading: (slot: number, on: boolean) => { if (on) overlays.add(slot); else overlays.delete(slot) },
    })
    vi.spyOn(app, 'doStartPlaybackLoop').mockImplementation(() => {})
  })

  it('is let go at once when the visitor goes home, on every globe', async () => {
    void app.loadDataset('A')
    primary = 1
    void app.loadDataset('B')
    expect(media.map(m => m.isWanted())).toEqual([true, true])
    expect(overlays).toEqual(new Set([0, 1]))
    // Emptying the globes takes Home a while, one after the other.
    void app.goHome().catch(() => {})
    expect(media.map(m => m.isWanted())).toEqual([false, false])
    expect(overlays).toEqual(new Set())
  })

  // A playlist starts its next entry without a new generation.
  it('gives way to the next load on the same globe, and says nothing if it then fails', async () => {
    const skipped = app.loadDataset('A')
    void app.loadDataset('B')
    expect(media.map(m => m.isWanted())).toEqual([false, true])
    const playing = player()
    panels[0].hlsService = playing
    media[0].fail(new Error('404'))
    await skipped
    expect(playing.destroy).not.toHaveBeenCalled()
    expect(bannerUp()).toBe(false)
    expect(overlays).toEqual(new Set([0]))
  })

  it('still lands when a dataset is opened on another globe, whose transport it leaves alone', async () => {
    const first = app.loadDataset('A')
    primary = 1
    app.loadGeneration++
    void app.loadDataset('B')
    expect(media[0].isWanted()).toBe(true)
    expect(media.map(m => m.isPrimary())).toEqual([false, true])
    media[0].finish()
    await first
    expect(panels[0]).toMatchObject({ mediaDatasetId: 'A', loadedAt: expect.any(Number) })
    expect(overlays).toEqual(new Set([1]))
    expect(app.doStartPlaybackLoop).not.toHaveBeenCalled()
  })

  it('leaves no "Loading…" on the globe when a tour\'s dataset fails', async () => {
    const step = app.loadDatasetForTour('A')
    expect(overlays).toEqual(new Set([0]))
    media[0].fail(new Error('404'))
    await expect(step).rejects.toThrow('404')
    expect(overlays).toEqual(new Set())
  })

  it('is reported unloaded under its own name when a tour moves on, or clears the globe', async () => {
    const show = async (id: string): Promise<void> => {
      const step = app.loadDatasetForTour(id)
      media.at(-1)!.finish()
      await step
    }
    await show('A')
    await show('B')
    expect(unloaded()).toMatchObject([{ layer_id: 'A', reason: 'tour' }])
    await app.unloadPanelDataset(0)
    expect(unloaded()).toMatchObject([{ layer_id: 'A' }, { layer_id: 'B', reason: 'tour' }])
    // And once only, when the next one loads there.
    await show('C')
    expect(unloaded()).toHaveLength(2)
  })
})

describe('"Try again"', () => {
  async function failThenClick(): Promise<void> {
    const loading = app.loadDataset('A')
    load.reject(new VideoWaitError('slow'))
    await loading
    $('error-retry').focus()
    $('error-retry').click()
  }

  it('says what went wrong, and loads the same dataset with the banner down', async () => {
    const loading = app.loadDataset('A')
    load.reject(new VideoWaitError('slow'))
    await loading
    expect($('error-text').textContent).toContain('too long to load')
    expect($('error-retry').classList.contains('hidden')).toBe(false)
    $('error-retry').click()
    expect(app.displayDataset).toHaveBeenCalledTimes(2)
    expect(app.displayDataset.mock.lastCall[0]).toBe('A')
    expect(bannerUp()).toBe(false)
  })

  it('loads onto the globe that failed, not the one made active since', async () => {
    const loading = app.loadDataset('A')
    load.reject(new VideoWaitError('slow'))
    await loading
    primary = 1
    $('error-retry').click()
    expect(primary).toBe(0)
  })

  it('loads nothing when a smaller layout has taken that globe away', async () => {
    primary = 1
    const loading = app.loadDataset('A')
    load.reject(new VideoWaitError('slow'))
    await loading
    panels.pop()
    primary = 0
    $('error-retry').click()
    expect(app.displayDataset).toHaveBeenCalledTimes(1)
    expect(bannerUp()).toBe(false)
  })

  it('returns focus to the button when it fails again', async () => {
    await failThenClick()
    $('error-retry').blur()
    load.reject(new VideoWaitError('slow'))
    await until(bannerUp, 'the banner')
    await until(() => document.activeElement === $('error-retry'), 'focus on the button')
  })

  it('leaves focus alone for someone who has gone elsewhere meanwhile', async () => {
    await failThenClick()
    $('elsewhere').focus()
    const spoken = vi.spyOn(app, 'announce')
    load.resolve()
    // Said after the load and just before focus would move.
    await until(() => spoken.mock.calls.some(([m]) => m === 'Loaded dataset: Title A'), 'the announcement')
    expect(document.activeElement).toBe($('elsewhere'))
  })
})

describe('layer_unloaded', () => {
  it('is sent for a dataset that loaded, and not for one that failed', async () => {
    const failing = app.loadDataset('failed')
    load.reject(new VideoWaitError('slow'))
    await failing

    const loading = app.loadDataset('loaded')
    panels[0].loadedAt = Date.now()
    load.resolve()
    await loading
    expect(unloaded()).toEqual([])

    void app.loadDataset('next')
    expect(unloaded()).toMatchObject([{ layer_id: 'loaded', reason: 'replaced' }])
  })
})

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { until } from './test-utils'
import { HLSService } from './services/hlsService'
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
    getDatasetById: (id: string) => ({
      id, title: `Title ${id}`, ...(id === 'tour' && { format: 'tour/json', dataLink: '/tour.json' }),
      ...(id === 'volume' && { volume: { layout: { framesPerStep: 1 } } }),
    }),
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
  takePlayer?: () => HLSService | null
  finish: (video?: HTMLVideoElement) => void
  fail: (e: unknown) => void
}
const media = vi.hoisted(() => [] as MediaLoad[])
vi.mock('./services/datasetLoader', async (original) => ({
  ...(await original<object>()),
  loadVideoDataset: (...args: unknown[]) => new Promise((resolve, reject) => {
    const { isWanted, isPrimary, takePlayer } = args[6] as
      Pick<MediaLoad, 'isWanted' | 'takePlayer'> & { isPrimary: boolean | (() => boolean) }
    media.push({
      id: (args[0] as { id: string }).id,
      isWanted,
      takePlayer,
      isPrimary: () => (typeof isPrimary === 'function' ? isPrimary() : isPrimary),
      finish: (video) => resolve({
        hlsService: {
          destroy: () => {}, getVideo: () => video ?? null, getSourceUrl: () => null, onFatalError: () => {}, paused: true,
        },
        videoTexture: { dispose: () => {}, needsUpdate: false },
      }),
      fail: reject,
    })
  }),
}))

/** What each 3D volume's own video was started with. */
const atlases = vi.hoisted(() => [] as Array<{ player?: unknown }>)
vi.mock('./services/volumeStream', async (original) => ({
  ...(await original<object>()),
  VolumeStream: class {
    constructor(options: { player?: unknown }) { atlases.push(options) }
    start(): void {}
    dispose(): void {}
  },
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
  atlases.length = 0
  overlays = new Set()
  primary = 0
  panels = [0, 1].map(() => ({
    dataset: null, loadedAt: null, hlsService: null, videoTexture: null, image: null, mediaDatasetId: null, load: null,
  }))
  app.panelStates = panels
  // Loads that other tests never settled still count as decoders.
  app.videoLoads.clear()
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

/** Load through the real `displayDataset`, up to the media. */
function loadForReal(): void {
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
}

describe('a load on its way to a globe', () => {
  beforeEach(loadForReal)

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

  // The tour's file, not a dataset in it.
  it('is a tour nobody is waiting for once another globe loads something', async () => {
    let answer = (_: Response): void => {}
    vi.stubGlobal('fetch', () => new Promise<Response>(r => { answer = r }))
    const opening = app.loadDataset('tour')
    primary = 1
    app.loadGeneration++
    void app.loadDataset('B')
    answer(new Response('', { status: 404 }))
    await opening
    expect(bannerUp()).toBe(false)
    // Or the next tour to end would go home for this one.
    expect(app.tourIsStandalone).toBe(false)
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

describe('a video the browser wants a tap for', () => {
  let ended: unknown[]
  let played: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    ended = []
    played = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HLSService.prototype, 'destroy').mockImplementation(function (this: unknown) {
      ended.push(this)
    })
  })

  async function refused(id = 'A'): Promise<void> {
    const loading = app.loadDataset(id)
    load.reject(new VideoWaitError('refused', 'NotAllowedError'))
    await loading
  }
  /** What the retried load was given to take its players from. */
  const taker = (): (() => HLSService | null) => app.displayDataset.mock.lastCall[5]

  it('asks for the tap, and does not call it an error', async () => {
    await refused()
    expect($('error-text').textContent).toBe('Your browser is waiting for you to load this video.')
    expect($('error-retry').textContent).toBe('Load video')
    expect($('error-dismiss').getAttribute('aria-label')).toBe('Dismiss')
    expect($('error-message').classList.contains('asks')).toBe(true)
  })

  it('goes back to an error when the next load fails as one', async () => {
    await refused()
    $('error-retry').click()
    load.reject(new VideoWaitError('slow'))
    await until(bannerUp, 'the banner')
    expect($('error-retry').textContent).toBe('Try again')
    expect($('error-dismiss').getAttribute('aria-label')).toBe('Dismiss error')
    expect($('error-message').classList.contains('asks')).toBe(false)
  })

  it('makes the player inside the click, and ends it if the load never takes it', async () => {
    await refused()
    expect(played).not.toHaveBeenCalled()
    $('error-retry').click()
    // Before anything is awaited: the browser counts the tap only so long.
    expect(played).toHaveBeenCalledTimes(1)
    expect(ended).toHaveLength(0)
    load.resolve()
    await until(() => ended.length > 0, 'the unused player ending')
    expect(taker()()).toBeNull()
  })

  it('leaves a player the load took to the load', async () => {
    await refused()
    const spoken = vi.spyOn(app, 'announce')
    $('error-retry').click()
    expect(taker()()).toBeInstanceOf(HLSService)
    load.resolve()
    await until(() => spoken.mock.calls.some(([m]) => m === 'Loaded dataset: Title A'), 'the load ending')
    expect(ended).toHaveLength(0)
  })

  it('makes a second for a 3D volume\'s own video', async () => {
    await refused('volume')
    $('error-retry').click()
    expect(played).toHaveBeenCalledTimes(2)
    const [first, second] = [taker()(), taker()()]
    expect(first).toBeInstanceOf(HLSService)
    expect(second).toBeInstanceOf(HLSService)
    expect(second).not.toBe(first)
  })

  it('gives the video one and the 3D volume the other', async () => {
    loadForReal()
    const loading = app.loadDataset('volume')
    media[0].fail(new VideoWaitError('refused', 'NotAllowedError'))
    await loading
    $('error-retry').click()
    const forVideo = media[1].takePlayer?.()
    expect(forVideo).toBeInstanceOf(HLSService)
    media[1].finish(document.createElement('video'))
    await until(() => atlases.length > 0, 'the 3D volume starting')
    expect(atlases[0].player).toBeInstanceOf(HLSService)
    expect(atlases[0].player).not.toBe(forVideo)
    expect(ended).toHaveLength(0)
  })

  // A video that stuck, or was slow, may meet a browser that wants a tap.
  it.each(['stuck', 'slow'] as const)('makes one to try a %s video again too', async (kind) => {
    const loading = app.loadDataset('A')
    load.reject(new VideoWaitError(kind))
    await loading
    $('error-retry').click()
    expect(played).toHaveBeenCalledTimes(1)
    expect(taker()()).toBeInstanceOf(HLSService)
  })

  it('makes no player to try a picture again', async () => {
    const loading = app.loadDataset('A')
    load.reject(new Error('Failed to load image'))
    await loading
    $('error-retry').click()
    expect(played).not.toHaveBeenCalled()
  })
})

describe('two globes loading at once', () => {
  /** Globe 1 tries A again, and globe 2 opens B from the catalog. Each
   *  gets its own load, since the test settles them in turn. */
  async function retryThenBrowse(): Promise<{ again: typeof load; browsed: typeof load; browsing: Promise<void> }> {
    const failing = app.loadDataset('A')
    load.reject(new VideoWaitError('slow'))
    await failing
    $('error-retry').click()
    const again = load
    primary = 1
    app.appState.currentDataset = { id: 'B', title: 'Title B' }
    const browsing = app.selectDatasetFromBrowse('B')
    return { again, browsed: load, browsing }
  }
  const covered = (): boolean => $('loading-screen').style.display !== 'none'

  it('opens a dataset on one while a failure on the other is on screen', async () => {
    const spoken = vi.spyOn(app, 'announce')
    const { again, browsed, browsing } = await retryThenBrowse()
    again.reject(new VideoWaitError('slow'))
    await until(bannerUp, 'the banner for the first globe')
    browsed.resolve()
    await browsing
    expect(spoken.mock.calls.flat()).toContain('Loaded dataset: Title B')
  })

  // The banner is above the loading screen, so its button can be pressed
  // with another globe's load still under it.
  it('takes the loading screen down for a retry pressed over it', async () => {
    // Fades by a transition jsdom never ends.
    const takenDown = vi.spyOn(app, 'setLoading')
    const { again } = await retryThenBrowse()
    expect(covered()).toBe(true)
    again.reject(new VideoWaitError('slow'))
    await until(bannerUp, 'the banner for the first globe')
    expect(takenDown).not.toHaveBeenCalled()
    $('error-retry').click()
    expect(takenDown).toHaveBeenCalledWith(false)
  })

  it('says nothing for a retry that a playlist\'s next entry replaced', async () => {
    const failing = app.loadDataset('A')
    load.reject(new VideoWaitError('slow'))
    await failing
    const spoken = vi.spyOn(app, 'announce')
    const retried = vi.spyOn(app, 'loadDataset')
    $('error-retry').click()
    const again = load
    void app.loadDataset('B')
    again.reject(new Error('gone'))
    await retried.mock.results[0].value
    await Promise.resolve()
    expect(spoken.mock.calls.flat()).toEqual(['Loading Title A…'])
    expect(bannerUp()).toBe(false)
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

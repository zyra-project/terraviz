// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { askOrbit, BUILT_IN_MODEL, BUILT_IN_QUESTION_MAX, isBuiltInAi, modelInUse, type OrbitTurn } from './orbitService'
import { initLegendForDataset, processMessage, testConnection, type DocentStreamChunk } from './docentService'
import { registerAnalysisSource, type DocentAnalysisSource } from './docentAnalysisTools'
import { getDegradedReason, resetForTests as resetDegraded } from './docentDegradedState'
import { isOrbitWithdrawn, resetOrbitAvailabilityForTests } from './orbitAvailability'
import type { ChatMessage, Dataset, DocentConfig, MapViewContext } from '../types'

const dataset = (id: string, title: string, over: Partial<Dataset> = {}): Dataset => ({ id, title, format: 'image/jpg', dataLink: 'https://x.example/a.jpg', ...over }) as Dataset
const ICE = dataset('ICE', 'Arctic Sea Ice')
const SMOKE = dataset('SMOKE', 'Smoke Forecast')
const FRAMES = dataset('FRAMES', 'Ocean Color', { startTime: '2020-01-01T00:00:00Z', period: 'P1D', frames: { count: 10, urlTemplate: 'https://x.example/{index}.jpg' } } as unknown as Partial<Dataset>)
const DATASETS = [ICE, SMOKE, FRAMES]

const VIEW: MapViewContext = {
  center: { lat: 10, lng: -20 }, zoom: 2, bearing: 0, pitch: 0,
  bounds: { west: -180, south: -90, east: 180, north: 90 }, visibleCountries: [], visibleOceans: [],
}
const turn = (over: Partial<OrbitTurn> = {}): OrbitTurn => ({
  question: 'What is this?', history: [], datasets: DATASETS, current: null, level: 'general', view: null, timeLabel: () => null, ...over,
})
const message = (role: 'user' | 'docent', text: string, over: Partial<ChatMessage> = {}): ChatMessage => ({ id: text, role, text, timestamp: 0, ...over })

const reply = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  answer: 'The ocean is deep.', mood: 'plain', act: null, suggestions: [], fallback: null, fixed: null, ...over,
})
let post: ReturnType<typeof vi.fn>
function serve(body: unknown, status = 200): void {
  post = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', post)
}
const sent = (): Record<string, unknown> => JSON.parse((post.mock.calls[0]![1] as RequestInit).body as string) as Record<string, unknown>
async function actsFor(act: Record<string, unknown>, over: Partial<OrbitTurn> = {}, more: Record<string, unknown> = {}) {
  serve(reply({ act, ...more }))
  const outcome = await askOrbit(turn(over))
  if (outcome.kind !== 'answer') throw new Error(`no answer: ${outcome.kind}`)
  return outcome
}

/** A frame whose luma is its value, over North America, brightest at the
 *  top left and blank along the bottom. */
const SOURCE: DocentAnalysisSource = {
  frame: () => ({
    snapshot: { width: 8, height: 8, data: new Uint8Array(64).map((_, i) => (i === 0 ? 240 : i >= 56 ? 0 : 100)) },
    scale: { stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 1, rgba: [255, 255, 255, 255] }], vmin: 0, vmax: 255, units: 'mg m-2', transparentRange: 12 / 256 },
    options: { boundingBox: { n: 85, s: 5, w: -175, e: -20 } },
  }),
  datasetTitle: () => 'Smoke Forecast',
  visibleBounds: () => null,
}

beforeEach(() => {
  registerAnalysisSource(null)
  resetDegraded()
  resetOrbitAvailabilityForTests()
})
afterEach(() => vi.unstubAllGlobals())

describe('isBuiltInAi', () => {
  it('knows this site’s own address however it is written', () => {
    for (const url of ['/api', '/api/', `${window.location.origin}/api`]) expect(isBuiltInAi(url)).toBe(true)
    for (const url of ['', '/v1', 'http://localhost:11434/v1', 'https://other.example/api', 'http://[']) expect(isBuiltInAi(url)).toBe(false)
  })

  it('names the model that answers, not one saved for another AI', () => {
    expect(modelInUse({ apiUrl: '/api', model: 'gpt-x' })).toBe(BUILT_IN_MODEL)
    expect(modelInUse({ apiUrl: 'https://ai.example/v1', model: 'gpt-x' })).toBe('gpt-x')
  })
})

describe('what it sends', () => {
  it('sends the globe as facts, and no instructions', async () => {
    serve(reply())
    await askOrbit(turn({
      question: 'x'.repeat(BUILT_IN_QUESTION_MAX + 50),
      current: ICE,
      view: { ...VIEW, shownAt: '2005-08-28T12:00:00.000Z' },
      history: [
        message('user', 'one'), message('docent', 'first'),
        message('user', 'two'), message('docent', 'offline', { llmContext: { fallback: true } as ChatMessage['llmContext'] }),
        message('user', 'before a reload'), message('docent', 'offline', { offline: true }),
        message('user', 'three'), message('docent', 'See this. [[LOAD:SMOKE]]', { actions: [{ type: 'load-dataset', datasetId: 'SMOKE', datasetTitle: 'Smoke Forecast' }] }),
      ],
    }))
    expect(sent()).toEqual({
      question: 'x'.repeat(BUILT_IN_QUESTION_MAX),
      history: [{ question: 'one', answer: 'first' }, { question: 'three', answer: 'See this.' }],
      can: ['offer', 'place', 'time', 'labels', 'unlabel', 'event'],
      language: 'en',
      level: 'general',
      dataset: 'ICE',
      time: '2005-08-28T12:00:00.000Z',
      offered: 'SMOKE',
      view: { latitude: 10, longitude: -20, zoom: 2 },
    })
  })

  it('says it can measure only while there are values to read', async () => {
    registerAnalysisSource(SOURCE)
    serve(reply())
    await askOrbit(turn())
    expect(sent().can).toContain('measure')
  })
})

describe('what comes back', () => {
  it('turns an offer into a button, and one with a date into a seek held behind it', async () => {
    const load = { type: 'load-dataset', datasetId: 'ICE', datasetTitle: 'Arctic Sea Ice' }
    expect((await actsFor({ type: 'offer', dataset: { id: 'ICE' } }, {}, { suggestions: [{ id: 'SMOKE' }, { id: 'NOT-HERE' }] })).actions)
      .toEqual([load, { type: 'load-dataset', datasetId: 'SMOKE', datasetTitle: 'Smoke Forecast' }])
    // No second button: pressing it would seek the wrong dataset.
    expect((await actsFor({ type: 'offer', dataset: { id: 'ICE' }, time: '2012-10-29' }, {}, { suggestions: [{ id: 'SMOKE' }] })).actions)
      .toEqual([load, { type: 'set-time', isoDate: '2012-10-29' }])
    expect((await actsFor({ type: 'offer', dataset: { id: 'FRAMES' }, time: '2020-01-03' })).actions)
      .toMatchObject([{ type: 'load-frame', datasetId: 'FRAMES', frameQuery: '2020-01-03' }])
    expect((await actsFor({ type: 'offer', dataset: { id: 'NOT-HERE' } })).actions).toEqual([])
  })

  it('outlines a place it knows, and pins one it does not', async () => {
    expect((await actsFor({ type: 'place', name: 'Japan', latitude: 36, longitude: 138 })).actions)
      .toMatchObject([{ type: 'highlight-region', label: 'Japan' }, { type: 'fit-bounds', label: 'Japan' }])
    expect((await actsFor({ type: 'place', name: 'Boulder', latitude: 40, longitude: -105.3 })).actions)
      .toEqual([{ type: 'fly-to', lat: 40, lon: -105.3 }, { type: 'add-marker', lat: 40, lng: -105.3, label: 'Boulder' }])
  })

  it('goes by where the AI put a place when that is not the one it knows', async () => {
    const outlined = async (name: string, latitude: number, longitude: number): Promise<boolean> =>
      (await actsFor({ type: 'place', name, latitude, longitude })).actions[0]?.type === 'highlight-region'
    expect(await outlined('Georgia', 32.7, -83.4)).toBe(true)
    expect(await outlined('Georgia', 42.3, 43.4)).toBe(false)
    expect(await outlined('Georgia', 0, 0)).toBe(true)
    // Its box crosses the 180th meridian.
    expect(await outlined('Pacific Ocean', 0, -160)).toBe(true)
    expect(await outlined('Pacific Ocean', 0, 0.1)).toBe(false)
  })

  it('knows which dataset a single frame came from, and offers another frame for another date', async () => {
    const current = { ...DATASETS.find(d => d.id === 'FRAMES')!, id: 'FRAMES#frame=2', startTime: undefined, frames: undefined } as Dataset
    const { text, actions } = await actsFor({ type: 'time', time: '2020-01-02' }, { current, view: VIEW })
    expect(sent()).toMatchObject({ dataset: 'FRAMES', time: '2020-01-03T00:00:00.000Z' })
    expect(actions).toMatchObject([{ type: 'load-frame', datasetId: 'FRAMES', frameQuery: '2020-01-02' }])
    expect(text).toContain('I can show you')
  })

  it('moves the date and the labels, and ignores an act it does not know', async () => {
    expect((await actsFor({ type: 'time', time: '2012-10-29' })).actions).toEqual([{ type: 'set-time', isoDate: '2012-10-29' }])
    expect((await actsFor({ type: 'labels' })).actions).toEqual([{ type: 'toggle-labels', visible: true }])
    expect((await actsFor({ type: 'unlabel' })).actions).toEqual([{ type: 'toggle-labels', visible: false }])
    expect((await actsFor({ type: 'dance' })).actions).toEqual([])
  })

  it('never lets the words act on the globe', async () => {
    const { text } = await actsFor({ type: 'labels' }, {}, { answer: 'Look. <<LOAD:ICE>> <<FLY:1,2>> [[LOAD:ICE]]' })
    expect(text).toBe('Look.')
  })

  it('shows the node’s fixed lines in its own words, and a crisis line untouched', async () => {
    serve(reply({ answer: 'SERVER', fixed: 'off_topic' }))
    expect(await askOrbit(turn())).toMatchObject({ text: expect.stringContaining('outside what I can help with') as string })
    serve(reply({ answer: 'Call 988.', fixed: 'crisis' }))
    expect(await askOrbit(turn())).toMatchObject({ text: 'Call 988.' })
  })
})

describe('readings', () => {
  const measure = (how: string, name = '', latitude = 0, longitude = 0) =>
    actsFor({ type: 'measure', how, name, latitude, longitude }, { current: SMOKE, timeLabel: () => 'Jan 2, 2027' }, { answer: 'It is 9999.', fixed: 'reading' })
  beforeEach(() => registerAnalysisSource(SOURCE))

  it('finds the highest value itself, flies there and pins it', async () => {
    const { text, actions } = await measure('highest')
    expect(text).not.toContain('9999')
    // A voice says only the text.
    expect(text).toContain('240')
    expect(actions).toMatchObject([
      { type: 'measurement', valueText: expect.stringContaining('240') as string, frameTime: 'Jan 2, 2027' },
      { type: 'fly-to', fromMeasurement: true },
      { type: 'add-marker', fromMeasurement: true },
      { type: 'show-analysis', scope: 'dataset' },
    ])
  })

  it('averages a place whose borders it knows', async () => {
    const { text, actions } = await measure('average', 'Colorado', 39, -105.5)
    expect(text).toContain('rough box around Colorado')
    expect(actions).toMatchObject([{ type: 'measurement' }, { type: 'show-analysis', scope: 'named', regionName: 'Colorado' }])
  })

  it('reads nothing from a dataset put on the globe meanwhile', async () => {
    registerAnalysisSource({ ...SOURCE, frame: () => { const f = SOURCE.frame()!; return { ...f, options: { ...f.options, datasetId: 'OTHER' } } } })
    for (const how of ['highest', 'average', 'here']) {
      const { text, actions } = await measure(how, how === 'here' ? 'Boulder' : '', 40, -105.3)
      expect(text).toContain("couldn't do that")
      expect(actions).toEqual([])
    }
  })

  it('reads one point of a place it does not, and says so', async () => {
    const average = await measure('average', 'Boulder', 40, -105.3)
    expect(average.text).toContain('one point')
    expect(average.actions).toMatchObject([{ type: 'measurement', lat: 40 }])
    expect((await measure('here', 'Boulder', 40, -105.3)).actions).toHaveLength(1)
  })

  it('will not search everywhere for the highest value in a place it does not know', async () => {
    const { text, actions } = await measure('highest', 'Boulder', 40, -105.3)
    expect(text).toContain('Boulder')
    expect(actions).toEqual([])
  })

  it('says there is no value outside the data, or where it is blank', async () => {
    for (const [lat, lon] of [[-40, 100], [6, -100]]) {
      const { text, actions } = await measure('here', 'Somewhere', lat, lon)
      expect(text).toContain("can't read a value")
      expect(actions).toEqual([])
    }
  })
})

describe('the chat', () => {
  const config: DocentConfig = { apiUrl: '/api', apiKey: '', model: 'gpt-x', enabled: true, readingLevel: 'general', visionEnabled: true }
  const chat = async (question: string): Promise<DocentStreamChunk[]> => {
    const chunks: DocentStreamChunk[] = []
    for await (const chunk of processMessage(question, [], DATASETS, null, config, 'data:image/png;base64,AAAA')) chunks.push(chunk)
    return chunks
  }
  const done = (chunks: DocentStreamChunk[]) => chunks.at(-1)

  it('asks the service, sends no picture, and reports the model that answered', async () => {
    serve(reply({ act: { type: 'offer', dataset: { id: 'ICE' } } }))
    const chunks = await chat('ice')
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0]![0]).toBe('/api/v1/orbit/ask')
    expect((post.mock.calls[0]![1] as RequestInit).body).not.toContain('base64')
    expect(chunks.map(c => c.type)).toEqual(['delta', 'action', 'done'])
    expect(done(chunks)).toMatchObject({ fallback: false, llmContext: { model: BUILT_IN_MODEL, visionEnabled: false } })
  })

  it.each(['quota_exhausted', 'daily_limit'])('answers offline and says why after %s', async fallback => {
    serve(reply({ answer: null, fallback }))
    expect(done(await chat('hello'))).toMatchObject({ fallback: true })
    expect(getDegradedReason()).toBe('quota_exhausted')
  })

  it('answers offline, with no claim about the allowance, when the service fails', async () => {
    serve({ error: 'unavailable' }, 503)
    expect(done(await chat('hello'))).toMatchObject({ fallback: true })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))
    expect(done(await chat('hello'))).toMatchObject({ fallback: true })
    expect(getDegradedReason()).toBeNull()
  })

  it('withdraws Orbit when the node turned it off, and not on another 403', async () => {
    serve({ error: 'place_not_listed' }, 403)
    await chat('hello')
    expect(isOrbitWithdrawn()).toBe(false)
    serve({ error: 'feature_disabled', feature: 'orbit' }, 403)
    expect((await chat('hello')).map(c => c.type)).toEqual(['done'])
    expect(isOrbitWithdrawn()).toBe(true)
  })

  it('asks no model to read a legend, which the server has the words for', () => {
    serve(reply())
    initLegendForDataset({ ...ICE, legendLink: 'https://x.example/legend.png' } as Dataset, config)
    expect(post).not.toHaveBeenCalled()
  })

  it('tests the built-in connection against its own model', async () => {
    serve({ data: [{ id: BUILT_IN_MODEL }] })
    expect(await testConnection(config)).toEqual({ ok: true })
  })
})

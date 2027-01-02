// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import Hls from 'hls.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { __resetFormatterCacheForTests } from '../i18n/format'
import {
  dateDetail,
  earthWhen,
  fetchKioskDataset,
  globeLoopsOnPlaylist,
  imageAddress,
  KioskDataError,
  KIOSK_READ_TIMEOUT_MS,
  kioskDate,
  kioskDatasetFrom,
  kioskWhen,
  plainParagraphs,
  type KioskDataset,
} from './kioskModel'
import type { WebClock } from './webMode'

const BASE = 'https://node.example/'

// The node's real card and record are checked against this reader in
// scripts/second-life-exhibit/exhibit.test.ts, built by the producers.
const CARD = {
  id: 'DS1',
  page: '/dataset/ds1',
  kind: 'video',
  showable: true,
  title: 'Card title',
  startTime: '2024-01-01T00:00:00Z',
  endTime: '2024-01-11T00:00:00Z',
  period: 'P1D',
  exactDuration: 100,
  retry: 0,
  credit: 'NOAA',
  license: 'CC-BY-4.0',
  licenseText: 'Use freely https://example.org/l',
  abstract: 'cut to 500',
  truncated: true,
}

const RECORD = {
  id: 'DS1',
  title: 'Record title',
  abstractTxt: 'The whole abstract, however long.',
  thumbnailLink: '/assets/thumb.jpg',
  legendLink: 'https://cdn.example/legend.png',
  frames: { count: 11 },
}

const dataset = (over: Partial<KioskDataset> = {}): KioskDataset => ({
  ...kioskDatasetFrom(CARD, RECORD, BASE),
  ...over,
})

const clock = (over: Partial<WebClock> = {}): WebClock => ({ positionS: 0, atUnixS: null, rate: 1, paused: false, ...over })

/** `a – b` as Intl writes a range, whatever spaces it puts round the dash. */
const range = (a: string, b: string) => new RegExp(`^${a}\\s?–\\s?${b}$`)

describe('kioskDatasetFrom', () => {
  it('keeps the legend’s description with its picture', () => {
    expect(kioskDatasetFrom(CARD, { ...RECORD, legendDescription: ' Red: 5. ' }, BASE).legend).toEqual({ kind: 'image', url: RECORD.legendLink, description: 'Red: 5.' })
    expect(kioskDatasetFrom(CARD, { ...RECORD, legendDescription: 5 }, BASE).legend).toEqual({ kind: 'image', url: RECORD.legendLink })
  })

  it('takes the text and images from the record, and the times and length from the card', () => {
    const ds = kioskDatasetFrom(CARD, RECORD, BASE)
    expect(ds).toMatchObject({
      id: 'DS1',
      title: 'Record title',
      abstract: ['The whole abstract, however long.'],
      thumbnail: 'https://node.example/assets/thumb.jpg',
      legend: { kind: 'image', url: 'https://cdn.example/legend.png' },
      credit: 'NOAA',
      license: 'CC-BY-4.0',
      licenseText: 'Use freely https://example.org/l',
      kind: 'video',
      period: 'P1D',
      frameCount: 11,
      lengthS: 100,
      retryS: 0,
    })
    expect(ds.startTime?.toISOString()).toBe('2024-01-01T00:00:00.000Z')
    expect(ds.endTime?.toISOString()).toBe('2024-01-11T00:00:00.000Z')
  })

  it("credits as the card does, and reads a value the card cut in full from the record", () => {
    const long = 'Data: ' + 'NOAA Global Systems Laboratory, '.repeat(12) + 'and partners.'
    const record = {
      ...RECORD,
      attributionText: `<p>${long}</p>`,
      rightsHolder: 'Not this one',
      licenseSpdx: 'Not the card’s',
      licenseStatement: 'Free to use,\n  no rights reserved, ' + 'and so on, '.repeat(40) + 'the end.',
      licenseUrl: 'https:\\\\not.the.card\\l',
    }
    // A card that cut nothing is the screen's, word for word, whatever the
    // record holds: the in-world text and the screen agree.
    expect(kioskDatasetFrom(CARD, record, BASE)).toMatchObject({
      credit: 'NOAA',
      license: 'CC-BY-4.0',
      licenseText: 'Use freely https://example.org/l',
    })
    // A credit the card cut is read in full, by the card's order.
    const cut = kioskDatasetFrom({ ...CARD, credit: 'Data: NOAA Global Systems Laboratory, NOAA Global...' }, record, BASE)
    expect(cut.credit).toBe(long)
    expect(new TextEncoder().encode(cut.credit).length).toBeGreaterThan(200)
    expect(kioskDatasetFrom({ ...CARD, credit: 'Rights...' }, { ...RECORD, attributionText: '<br>', rightsHolder: 'NASA' }, BASE).credit).toBe('NASA')
    // A record with nothing better keeps the card's cut.
    expect(kioskDatasetFrom({ ...CARD, credit: 'Rights...' }, RECORD, BASE).credit).toBe('Rights...')
    // A statement the card cut is read in full, with the card's own address
    // after it; the id and the address are always the card's.
    const licence = kioskDatasetFrom({ ...CARD, licenseText: 'Free to use, no rights... https://example.org/l' }, record, BASE)
    expect(licence.licenseText).toMatch(/^Free to use, no rights reserved, and so on, .* the end\. https:\/\/example\.org\/l$/)
    expect(licence.license).toBe('CC-BY-4.0')
    // ... and a statement the address left no room for, which the card drops whole.
    expect(kioskDatasetFrom({ ...CARD, licenseText: 'https://example.org/l' }, { ...RECORD, licenseStatement: 'Terms' }, BASE).licenseText)
      .toBe('Terms https://example.org/l')
    // A cut statement with no address, and an address with no statement.
    expect(kioskDatasetFrom({ ...CARD, licenseText: 'Free to use...' }, { ...RECORD, licenseStatement: 'Free to use, always.' }, BASE).licenseText)
      .toBe('Free to use, always.')
    expect(kioskDatasetFrom({ ...CARD, licenseText: 'https://example.org/l' }, RECORD, BASE).licenseText).toBe('https://example.org/l')
  })

  it('draws a data-encoded dataset its colour bar, in readable units, rather than any image', () => {
    const ds = kioskDatasetFrom(CARD, {
      ...RECORD,
      renderEncoding: 'data-luma',
      colorScale: { stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 1, rgba: [255, 0, 0, 255] }], vmin: 0, vmax: 2e-7, units: 'kg m-3' },
    }, BASE)
    expect(ds.legend?.kind).toBe('scale')
    if (ds.legend?.kind !== 'scale') return
    expect(ds.legend.scale.units).toBe('µg m-3')
    expect(ds.legend.scale.sourceUnits).toBe('kg m-3')
  })

  it('falls back to the image when a declared colour scale does not parse', () => {
    const ds = kioskDatasetFrom(CARD, { ...RECORD, renderEncoding: 'data-luma', colorScale: { nonsense: true } }, BASE)
    expect(ds.legend).toEqual({ kind: 'image', url: 'https://cdn.example/legend.png' })
  })

  it('leaves out an image address that is not http(s)', () => {
    expect(imageAddress('javascript:alert(1)', BASE)).toBeNull()
    expect(imageAddress('data:image/png;base64,AAAA', BASE)).toBeNull()
    expect(imageAddress('', BASE)).toBeNull()
    expect(imageAddress(42, BASE)).toBeNull()
    expect(kioskDatasetFrom(CARD, { ...RECORD, legendLink: 'javascript:x', thumbnailLink: undefined }, BASE)).toMatchObject({
      legend: null,
      thumbnail: null,
    })
  })

  it('refuses a record with no id, and reads a missing length, retry or frame count as none', () => {
    expect(() => kioskDatasetFrom(CARD, { title: 'x' }, BASE)).toThrow(KioskDataError)
    const ds = kioskDatasetFrom({ ...CARD, exactDuration: -3, retry: 'soon' }, { id: 'DS1', frames: { count: 1 } }, BASE)
    expect(ds).toMatchObject({ lengthS: 0, retryS: 0, frameCount: null, title: 'Card title', abstract: [] })
  })

  it("refuses a dataset the card says the globe can't show, which the globe shows as the live Earth", () => {
    let caught: unknown
    try {
      kioskDatasetFrom({ ...CARD, kind: 'tour', showable: false }, RECORD, BASE)
    } catch (e) {
      caught = e
    }
    expect(caught).toMatchObject({ failure: 'not_playable' })
  })

  it('says when the only reason is the node keeping noticed datasets off its output page, which can lift', () => {
    let caught: unknown
    try {
      kioskDatasetFrom({ ...CARD, showable: false, noticeRefused: true, noticeLabel: 'RESEARCH PURPOSES ONLY' }, RECORD, BASE)
    } catch (e) {
      caught = e
    }
    expect(caught).toMatchObject({ failure: 'refused' })
    // `noticeRefused` beside a showable card means nothing to refuse.
    expect(() => kioskDatasetFrom({ ...CARD, noticeRefused: true }, RECORD, BASE)).not.toThrow()
  })

  it("takes the data notice whole from the record, as every reader of one does, or none", () => {
    expect(kioskDatasetFrom(CARD, RECORD, BASE).notice).toBeNull()
    const text = 'These forecasts are experimental. '.repeat(17).trim()
    const ds = kioskDatasetFrom(
      // The card's text may be left out for room; the record's never is.
      { ...CARD, noticeLabel: 'RESEARCH PURPOSES ONLY', noticeText: '' },
      { ...RECORD, dataNotice: { label: 'RESEARCH PURPOSES ONLY', text, lang: 'en', icon: 'research' } },
      BASE,
    )
    expect(ds.notice).toEqual({ label: 'RESEARCH PURPOSES ONLY', text, lang: 'en', icon: 'research' })
    // The reader's lenient rules: no label reads as none, an unknown icon
    // as the default, and a notice with no text is no notice.
    expect(kioskDatasetFrom(CARD, { ...RECORD, dataNotice: { text: 'Read this.', icon: 'sparkle' } }, BASE).notice)
      .toEqual({ label: null, text: 'Read this.', lang: null, icon: 'notice' })
    expect(kioskDatasetFrom(CARD, { ...RECORD, dataNotice: { label: 'X', text: '  ' } }, BASE).notice).toBeNull()
  })
})

describe('plainParagraphs', () => {
  it("reads an SOS abstract's HTML as plain paragraphs, its own line breaks as spaces", () => {
    const sos = '<p>Ocean currents carry heat\nand salt &amp; nutrients.</p>\n<p>See <a href="https://sos.noaa.gov/">Science\nOn a Sphere</a>.<br>Updated daily.</p>'
    expect(plainParagraphs(sos)).toEqual([
      'Ocean currents carry heat and salt & nutrients.',
      'See Science On a Sphere.',
      'Updated daily.',
    ])
  })

  it("leaves out what a document would hold out of its body, or never show", () => {
    expect(plainParagraphs('<title>Page</title><p>Words</p><noscript>Turn on scripts</noscript><style>p{}</style>')).toEqual(['Words'])
  })

  it('runs nothing in the HTML it reads', () => {
    expect(plainParagraphs('<p>Safe</p><script>window.ran = true</script><img src=x onerror="window.ran = true">')).toEqual(['Safe'])
    expect((window as unknown as { ran?: boolean }).ran).toBeUndefined()
  })

  it("reads a portal abstract's Markdown as its words", () => {
    const md = '## Overview\nSmoke from **wildfires** carries *fine* particles,\nsee [the forecast](https://x.example) and `PM2.5`.\n\n- hourly\n- two days ahead\n1. first\n![map](m.png)'
    expect(plainParagraphs(md)).toEqual([
      'Overview Smoke from wildfires carries fine particles, see the forecast and PM2.5.',
      '• hourly',
      '• two days ahead',
      '1. first',
    ])
  })

  it('keeps an underscore inside a word, and plain text as it is', () => {
    expect(plainParagraphs('The snake_case_name stays.\n\nA second paragraph.')).toEqual(['The snake_case_name stays.', 'A second paragraph.'])
    expect(plainParagraphs('   ')).toEqual([])
  })
})

describe('fetchKioskDataset', () => {
  const answer = (body: unknown, status = 200) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

  it('reads the card and the record for the id, both at once', async () => {
    const seen: string[] = []
    const fetchFn = vi.fn(async (url: string) => {
      seen.push(url)
      return url.includes('/exhibit/') ? answer(CARD) : answer(RECORD)
    })
    const ds = await fetchKioskDataset('a b', { fetchFn, base: BASE })
    expect(seen.sort()).toEqual(['/api/exhibit/v1/datasets/a%20b', '/api/v1/datasets/a%20b'])
    expect(ds.title).toBe('Record title')
  })

  it('reads both past the browser\'s cache when asked to, and through it otherwise', async () => {
    const caches: Array<RequestCache | undefined> = []
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      caches.push(init?.cache)
      return url.includes('/exhibit/') ? answer(CARD) : answer(RECORD)
    })
    await fetchKioskDataset('A', { fetchFn, base: BASE })
    expect(caches).toEqual([undefined, undefined])
    await fetchKioskDataset('A', { fetchFn, base: BASE, fresh: true })
    expect(caches.slice(2)).toEqual(['no-cache', 'no-cache'])
  })

  it('says why a read failed', async () => {
    const fail = (fetchFn: (url: string) => Promise<Response>) => fetchKioskDataset('X', { fetchFn, base: BASE }).catch((e: unknown) => e)
    expect(await fail(async () => answer({ error: 'not_found' }, 404))).toMatchObject({ failure: 'not_found' })
    expect(await fail(async () => answer('oops', 500))).toMatchObject({ failure: 'http' })
    expect(await fail(async () => answer('<html>'))).toMatchObject({ failure: 'bad_response' })
    expect(await fail(async () => { throw new TypeError('offline') })).toMatchObject({ failure: 'network' })
  })

  it("takes only the node's own 404 as no such dataset, and tries any other again", async () => {
    const fail = (fetchFn: (url: string) => Promise<Response>) => fetchKioskDataset('X', { fetchFn, base: BASE }).catch((e: unknown) => e)
    // A proxy's page, a route not deployed yet, another error's envelope.
    expect(await fail(async () => answer('<html>Not Found</html>', 404))).toMatchObject({ failure: 'http' })
    expect(await fail(async () => answer('', 404))).toMatchObject({ failure: 'http' })
    expect(await fail(async () => answer({ error: 'no_route' }, 404))).toMatchObject({ failure: 'http' })
  })

  describe('a read that stalls', () => {
    afterEach(() => vi.useRealTimers())

    it('is no answer once its deadline passes, and is aborted', async () => {
      vi.useFakeTimers()
      const signals: AbortSignal[] = []
      const fetchFn = vi.fn((_url: string, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal)
        return new Promise<Response>(() => {})
      })
      const read = fetchKioskDataset('X', { fetchFn, base: BASE, timeoutMs: 5_000 }).catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(signals.every((s) => !s.aborted)).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(await read).toMatchObject({ failure: 'network' })
      expect(signals).toHaveLength(2)
      expect(signals.every((s) => s.aborted)).toBe(true)
    })

    it('counts its body, and holds even against a fetch that ignores the signal', async () => {
      vi.useFakeTimers()
      // Headers come back; the body never finishes.
      const stalled = { status: 200, ok: true, json: () => new Promise(() => {}) } as unknown as Response
      const read = fetchKioskDataset('X', { fetchFn: async () => stalled, base: BASE, timeoutMs: 5_000 }).catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await read).toMatchObject({ failure: 'network' })
    })

    it('leaves no timer behind when the reads finish', async () => {
      vi.useFakeTimers()
      const fetchFn = async (url: string) => (url.includes('/exhibit/') ? answer(CARD) : answer(RECORD))
      await fetchKioskDataset('X', { fetchFn, base: BASE, timeoutMs: 5_000 })
      expect(vi.getTimerCount()).toBe(0)
    })

    it('aborts the other read when one fails, and waits on no error page', async () => {
      vi.useFakeTimers()
      const signals: AbortSignal[] = []
      const stalled = { status: 503, ok: false, json: () => new Promise(() => {}) } as unknown as Response
      const fetchFn = (url: string, init?: RequestInit): Promise<Response> => {
        if (init?.signal) signals.push(init.signal)
        // The card's route is down, its error page never finishing; the record never answers.
        return url.includes('/exhibit/') ? Promise.resolve(stalled) : new Promise<Response>(() => {})
      }
      const read = fetchKioskDataset('X', { fetchFn, base: BASE, timeoutMs: 5_000 }).catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(0)
      expect(await read).toMatchObject({ failure: 'http' })
      expect(signals).toHaveLength(2)
      expect(signals.every((s) => s.aborted)).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('is twenty seconds unless told otherwise', () => {
      expect(KIOSK_READ_TIMEOUT_MS).toBe(20_000)
    })
  })
})

describe('kioskWhen', () => {
  // A ten-day span over a 100 s clip: 10 s of clip a day.
  const T0 = Date.UTC(2026, 9, 28, 12, 0, 0)

  it('dates a paused clip at its position, at the cadence its frames step', () => {
    const when = kioskWhen(dataset(), clock({ positionS: 50, paused: true }), T0, T0)
    expect(when).toEqual({ state: 'paused', text: 'Jan 6, 2024', rate: 1 })
  })

  it("runs a playing clip on from its anchor at the globe's rate, wrapping round the loop", () => {
    const at = T0 / 1000
    const playing = kioskWhen(dataset(), clock({ positionS: 0, atUnixS: at, rate: 2 }), T0 + 25_000, T0)
    expect(playing).toEqual({ state: 'playing', text: 'Jan 6, 2024', rate: 2 })
    // 25 s at 2x past a start of 80 s is 130 s, which is 30 s round a 100 s loop.
    expect(kioskWhen(dataset(), clock({ positionS: 80, atUnixS: at, rate: 2 }), T0 + 25_000, T0).text).toBe('Jan 4, 2024')
  })

  it('times a clock with no anchor from when this copy read it', () => {
    const when = kioskWhen(dataset(), clock({ positionS: 0 }), T0 + 50_000, T0)
    expect(when.text).toBe('Jan 6, 2024')
  })

  it('gives the time, in UTC, snapped to the frame the globe shows, for a dataset stepping faster than a day', () => {
    // A day in six-hour frames: 30 s of 100 is 07:12, inside the 06:00 frame.
    const ds = dataset({ period: 'PT6H', endTime: new Date('2024-01-02T00:00:00Z'), frameCount: null })
    expect(kioskWhen(ds, clock({ positionS: 30, paused: true }), T0, T0).text).toBe('Jan 1, 2024, 06:00 UTC')
  })

  it("lets a stated period decide whether there is a time, as the app's label does", () => {
    // A day over the clip in hundred-odd frames: the cadence alone says hours.
    const day = { endTime: new Date('2024-01-02T00:00:00Z'), frameCount: 97 }
    expect(kioskWhen(dataset({ ...day, period: '' }), clock({ positionS: 30, paused: true }), T0, T0).text).toMatch(/UTC$/)
    expect(kioskWhen(dataset({ ...day, period: 'P1D' }), clock({ positionS: 30, paused: true }), T0, T0).text).toBe('Jan 1, 2024')
  })

  it('writes the date in UTC wherever the page runs', () => {
    const zone = process.env.TZ
    process.env.TZ = 'America/Denver'
    __resetFormatterCacheForTests()
    try {
      expect(kioskDate(new Date(Date.UTC(2024, 0, 1, 3)), 'time')).toBe('Jan 1, 2024, 03:00 UTC')
      expect(kioskDate(new Date(Date.UTC(2024, 0, 1, 3)), 'day')).toBe('Jan 1, 2024')
    } finally {
      process.env.TZ = zone
      __resetFormatterCacheForTests()
    }
  })

  it("shows a picture at its date, or its span, with a time only for a period under a day", () => {
    expect(kioskWhen(dataset({ kind: 'image', endTime: null }), clock(), T0, T0)).toEqual({ state: 'still', text: 'Jan 1, 2024', rate: 1 })
    expect(kioskWhen(dataset({ kind: 'image' }), clock(), T0, T0).text).toMatch(range('Jan 1', '11, 2024'))
    // No period: a date, not a time, as the app shows a picture.
    expect(kioskWhen(dataset({ kind: 'image', period: '', endTime: null }), clock(), T0, T0).text).toBe('Jan 1, 2024')
    expect(kioskWhen(dataset({ kind: 'image', period: 'PT1H', endTime: null }), clock(), T0, T0).text).toBe('Jan 1, 2024, 00:00 UTC')
  })

  it("shows a video's whole span until the node gives its length, rather than a guessed date", () => {
    const when = kioskWhen(dataset({ lengthS: 0 }), clock({ positionS: 50, paused: true }), T0, T0)
    expect(when.state).toBe('span')
    expect(when.text).toMatch(range('Jan 1', '11, 2024'))
  })

  it('says nothing for a dataset with no dates, or a video with only one end, as the app does', () => {
    expect(kioskWhen(dataset({ startTime: null, endTime: null }), clock(), T0, T0)).toEqual({ state: 'none', text: '', rate: 1 })
    expect(kioskWhen(dataset({ endTime: null }), clock({ positionS: 50, paused: true }), T0, T0).state).toBe('none')
  })

  it('writes a coarser date while a clip plays too fast for its own to be read, and the exact one when paused', () => {
    // Fifteen years over three minutes: a month a second at 1x, a year at 12x.
    const quakes = dataset({
      startTime: new Date('2001-01-01T00:00:00Z'), endTime: new Date('2015-12-31T00:00:00Z'), lengthS: 180, period: 'P1D', frameCount: null,
    })
    const at = T0 / 1000
    expect(kioskWhen(quakes, clock({ positionS: 90, atUnixS: at }), T0, T0).text).toBe('Jul 2008')
    expect(kioskWhen(quakes, clock({ positionS: 90, atUnixS: at, rate: 12 }), T0, T0).text).toBe('2008')
    expect(kioskWhen(quakes, clock({ positionS: 90, paused: true }), T0, T0).text).toMatch(/^Jul \d+, 2008$/)
  })

  it("dates the live Earth now, to the minute, in UTC", () => {
    expect(earthWhen(T0)).toEqual({ state: 'live', text: 'Oct 28, 2026, 12:00 UTC', rate: 1 })
  })

  it("shows a video's span where the globe can't loop on the node's length", () => {
    // A browser without Media Source Extensions plays the stream natively
    // and loops on its element's length, which can be a frame off the
    // playlists' total, and a frame a loop grows into a different date.
    const ds = dataset()
    const exact = kioskWhen(ds, clock({ positionS: 50, paused: true }), T0, T0, true)
    expect(exact.state).toBe('paused')
    const native = kioskWhen(ds, clock({ positionS: 50, paused: true }), T0, T0, false)
    expect(native).toEqual(kioskWhen(dataset({ lengthS: 0 }), clock({ positionS: 50, paused: true }), T0, T0))
    expect(native.state).toBe('span')
    // A picture has no loop, so its date stands either way.
    const still = dataset({ kind: 'image' })
    expect(kioskWhen(still, clock(), T0, T0, false)).toEqual(kioskWhen(still, clock(), T0, T0, true))
  })
})

describe('globeLoopsOnPlaylist', () => {
  // The globe page loops on the playlists' total exactly where
  // HLSService plays through hls.js, which is where `Hls.isSupported()`
  // says yes. The kiosk asks the same question without loading hls.js,
  // so it is held to hls.js's own answer, browser by browser.
  const NAMES = ['MediaSource', 'ManagedMediaSource', 'WebKitMediaSource', 'SourceBuffer', 'WebKitSourceBuffer'] as const

  const source = (accepts: (type: string) => boolean) =>
    Object.assign(function MediaSourceStub() {}, { isTypeSupported: accepts })
  const buffer = (complete: boolean) => {
    function SourceBufferStub() {}
    SourceBufferStub.prototype.appendBuffer = () => {}
    if (complete) SourceBufferStub.prototype.remove = () => {}
    return SourceBufferStub
  }
  // Exact strings, so a type written differently from hls.js's fails.
  const h264 = (type: string) => type === 'video/mp4;codecs=avc1.42E01E,mp4a.40.2'
  const aacOnly = (type: string) => type === 'audio/mp4;codecs=mp4a.40.2'

  const browsers: Array<[string, Partial<Record<(typeof NAMES)[number], unknown>>]> = [
    ['no Media Source at all (native HLS)', {}],
    ['Chromium: a Media Source taking H.264', { MediaSource: source(h264), SourceBuffer: buffer(true) }],
    ['a managed Media Source only', { ManagedMediaSource: source(h264) }],
    ['an old WebKit Media Source', { WebKitMediaSource: source(h264), WebKitSourceBuffer: buffer(true) }],
    ['a Media Source taking only AAC audio', { MediaSource: source(aacOnly), SourceBuffer: buffer(true) }],
    ['a Media Source taking nothing it plays', { MediaSource: source(() => false), SourceBuffer: buffer(true) }],
    ['a SourceBuffer that cannot remove', { MediaSource: source(h264), SourceBuffer: buffer(false) }],
    ['a Media Source with no isTypeSupported', { MediaSource: function NoCheck() {} }],
  ]

  afterEach(() => vi.unstubAllGlobals())

  it.each(browsers)('answers as hls.js does: %s', (_, globals) => {
    for (const name of NAMES) vi.stubGlobal(name, globals[name])
    expect(globeLoopsOnPlaylist()).toBe(Hls.isSupported())
  })

  it('says yes in a Chromium like the Second Life viewer\'s, and no without a Media Source', () => {
    for (const name of NAMES) vi.stubGlobal(name, undefined)
    expect(globeLoopsOnPlaylist()).toBe(false)
    vi.stubGlobal('MediaSource', source(h264))
    vi.stubGlobal('SourceBuffer', buffer(true))
    expect(globeLoopsOnPlaylist()).toBe(true)
    // And hls.js sees the stubs too, so the comparisons above aren't
    // two answers to an empty question.
    expect(Hls.isSupported()).toBe(true)
  })
})

describe('dateDetail', () => {
  afterEach(() => __resetFormatterCacheForTests())

  it('keeps the finest detail whose date changes at most once a second', () => {
    // An hour of data a second, in hourly frames: the time changes once a second.
    expect(dateDetail('time', 3600, 3600)).toBe('time')
    // Two hours a second: the day.
    expect(dateDetail('time', 7200, 3600)).toBe('day')
    // A day a second in daily frames: still the day.
    expect(dateDetail('day', 86_400, 86_400)).toBe('day')
    expect(dateDetail('day', 10 * 86_400, 86_400)).toBe('month')
    expect(dateDetail('day', 400 * 86_400, 86_400)).toBe('year')
    // Never finer than the dataset's own: a daily dataset never gains a time.
    expect(dateDetail('day', 1, 86_400)).toBe('day')
    // A slow clip in frames a week apart changes once a week of data, not once a day.
    expect(dateDetail('day', 3 * 86_400, 7 * 86_400)).toBe('day')
  })
})

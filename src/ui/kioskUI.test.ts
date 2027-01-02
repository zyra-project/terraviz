// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '../i18n'
import type { KioskDataset } from '../output/kioskModel'
import { ABSTRACT_FONT_PX, fitFontPx, KIOSK_STAGE, kioskLayout, mountKiosk, whenState } from './kioskUI'

const dataset = (over: Partial<KioskDataset> = {}): KioskDataset => ({
  id: 'DS1',
  title: 'Sea Surface Temperature',
  abstract: ['What the ocean is doing.', 'And why it matters.'],
  thumbnail: 'https://node.example/thumb.jpg',
  legend: { kind: 'image', url: 'https://node.example/legend.png' },
  credit: 'NOAA',
  license: 'CC-BY-4.0',
  licenseText: '',
  notice: null,
  kind: 'video',
  startTime: null,
  endTime: null,
  period: '',
  frameCount: null,
  lengthS: 100,
  retryS: 0,
  ...over,
})

const q = (sel: string): HTMLElement => document.querySelector(sel) as HTMLElement

/** Sets the window's size for `fit()`, which reads it. */
function windowSize(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
}

describe('kioskLayout', () => {
  it("is the stage at Second Life's largest media face, or larger, and a page that reflows below it", () => {
    expect(KIOSK_STAGE).toEqual({ width: 2048, height: 1024 })
    expect(kioskLayout(2048, 1024)).toBe('stage')
    expect(kioskLayout(3840, 2160)).toBe('stage')
    // A desktop browser, zoomed or not, and a phone.
    expect(kioskLayout(1920, 1080)).toBe('page')
    expect(kioskLayout(2048, 900)).toBe('page')
    expect(kioskLayout(390, 844)).toBe('page')
  })
})

describe('mountKiosk', () => {
  const size = { width: window.innerWidth, height: window.innerHeight }

  beforeEach(() => {
    document.body.innerHTML = '<div id="kiosk"></div>'
    document.body.className = 'kiosk-body-page'
  })

  afterEach(() => windowSize(size.width, size.height))

  it('lays out the stage at the media face, at its own scale, and a page in a smaller window', () => {
    windowSize(2048, 1024)
    const screen = mountKiosk(q('#kiosk'))
    expect(q('.kiosk-stage').dataset.layout).toBe('stage')
    expect(q('.kiosk-stage').style.transform).toBe('translate(0px, 0px) scale(1)')
    expect(document.body.classList.contains('kiosk-scroll')).toBe(false)
    // A browser at 1440 wide gets a page it can zoom and scroll.
    windowSize(1440, 900)
    screen.fit()
    expect(q('.kiosk-stage').dataset.layout).toBe('page')
    expect(q('.kiosk-stage').style.transform).toBe('')
    expect(document.body.classList.contains('kiosk-scroll')).toBe(true)
  })

  it('heads a dataset as chosen for the globe, never as showing on it', () => {
    // The screen knows which dataset the globe was asked to show, not
    // whether each visitor's copy of the globe loaded it.
    const screen = mountKiosk(q('#kiosk'))
    for (const view of [
      { kind: 'dataset', dataset: dataset() },
      { kind: 'loading' },
      { kind: 'unavailable' },
      { kind: 'notFound' },
    ] as const) {
      screen.show(view)
      expect(q('.kiosk-eyebrow').textContent).toBe(t('kiosk.chosen'))
    }
    screen.show({ kind: 'earth' })
    expect(q('.kiosk-eyebrow').textContent).toBe(t('kiosk.onGlobe'))
  })

  it('shows the live Earth, its credit, and no picture or legend', () => {
    const screen = mountKiosk(q('#kiosk'))
    screen.show({ kind: 'earth' })
    expect(q('.kiosk-title').textContent).toBe(t('kiosk.earth.title'))
    expect(q('.kiosk-abstract').textContent).toBe(t('kiosk.earth.about'))
    expect(q('.kiosk-credit').textContent).toBe(t('kiosk.credit') + t('kiosk.earth.credit'))
    expect(q('.kiosk-thumb').hidden).toBe(true)
    expect(q('.kiosk-legend').hidden).toBe(true)
    expect(q('.kiosk-license').hidden).toBe(true)
    expect(document.title).toBe(t('kiosk.pageTitle'))
  })

  it("shows a dataset's title, abstract, picture, legend image, credit and licence", () => {
    const screen = mountKiosk(q('#kiosk'))
    screen.show({ kind: 'dataset', dataset: dataset({ licenseText: 'Use freely' }) })
    expect(q('.kiosk-title').textContent).toBe('Sea Surface Temperature')
    const paragraphs = [...document.querySelectorAll('.kiosk-abstract p')].map((p) => p.textContent)
    expect(paragraphs).toEqual(['What the ocean is doing.', 'And why it matters.'])
    const thumb = q('.kiosk-thumb') as HTMLImageElement
    expect(thumb.hidden).toBe(false)
    expect(thumb.src).toBe('https://node.example/thumb.jpg')
    // Decorative: the title beside it already says what it is.
    expect(thumb.alt).toBe('')
    const legend = q('.kiosk-legend-image') as HTMLImageElement
    expect(legend.src).toBe('https://node.example/legend.png')
    expect(legend.alt).toBe(t('kiosk.legendAlt', { title: 'Sea Surface Temperature' }))
    screen.show({ kind: 'dataset', dataset: dataset({ legend: { kind: 'image', url: 'https://node.example/legend.png', description: 'Red: 5.' } }) })
    expect((q('.kiosk-legend-image') as HTMLImageElement).alt).toBe(t('kiosk.legendAlt', { title: 'Sea Surface Temperature' }) + '. Red: 5.')
    screen.show({ kind: 'dataset', dataset: dataset({ licenseText: 'Use freely' }) })
    expect(q('.kiosk-credit').textContent).toBe(t('kiosk.credit') + 'NOAA')
    expect(q('.kiosk-license').textContent).toBe(t('kiosk.license') + 'CC-BY-4.0 · Use freely')
    expect(document.title).toBe(t('kiosk.pageTitleDataset', { title: 'Sea Surface Temperature' }))
  })

  it("shows a dataset's data notice whole, as a note, in the operator's words and language", () => {
    const screen = mountKiosk(q('#kiosk'))
    const text = 'These forecasts are experimental and are not for decisions. '.repeat(10).trim()
    screen.show({
      kind: 'dataset',
      dataset: dataset({ notice: { label: 'RESEARCH PURPOSES ONLY', text, lang: 'en', icon: 'research' } }),
    })
    const notice = q('.kiosk-notice')
    expect(notice.hidden).toBe(false)
    expect(notice.getAttribute('role')).toBe('note')
    // Between the date and the abstract.
    expect(notice.previousElementSibling).toBe(q('.kiosk-when'))
    expect(notice.nextElementSibling).toBe(q('.kiosk-abstract'))
    expect(notice.querySelector('svg.data-notice-icon--research')).not.toBeNull()
    expect(q('.kiosk-notice-label').textContent).toBe('RESEARCH PURPOSES ONLY')
    expect(q('.kiosk-notice-label [lang]')?.getAttribute('lang')).toBe('en')
    // Whole: nothing on the screen cuts it.
    expect(q('.kiosk-notice-text').textContent).toBe(text)
    expect(q('.kiosk-notice-text').getAttribute('lang')).toBe('en')
  })

  it("labels a notice that came without one as the app does, and runs a right-to-left notice that way", () => {
    const screen = mountKiosk(q('#kiosk'))
    screen.show({ kind: 'dataset', dataset: dataset({ notice: { label: null, text: 'للبحث فقط', lang: 'ar', icon: 'notice' } }) })
    expect(q('.kiosk-notice-label').textContent).toBe(t('dataNotice.label.default'))
    // The app's own label is in the page's language, not the notice's.
    expect(q('.kiosk-notice-label').querySelector('[lang]')).toBeNull()
    expect(q('.kiosk-notice').getAttribute('dir')).toBe('rtl')
    expect(q('.kiosk-notice-text').getAttribute('dir')).toBe('rtl')
  })

  it("puts the icon on the side the notice's words resolved to, which a declared language doesn't always say", () => {
    // A notice saved without a language is stored as `en`, so Hebrew
    // words can arrive tagged `en`: the words resolve right to left, and
    // the box, whose own `auto` would skip them, takes that. The bidi
    // answer is the layout engine's, stood in for here.
    const real = window.getComputedStyle
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real.call(window, el, pseudo)
      if (!(el as Element).classList.contains('kiosk-notice-text')) return style
      return new Proxy(style, { get: (target, key) => (key === 'direction' ? 'rtl' : Reflect.get(target, key)) })
    })
    try {
      const screen = mountKiosk(q('#kiosk'))
      screen.show({ kind: 'dataset', dataset: dataset({ notice: { label: 'מחקר', text: 'לשימוש מחקרי בלבד', lang: 'en', icon: 'notice' } }) })
      expect(q('.kiosk-notice-text').getAttribute('dir')).toBe('auto')
      expect(q('.kiosk-notice').getAttribute('dir')).toBe('rtl')
    } finally {
      spy.mockRestore()
    }
  })

  it('reads a separator between the date and the state, and none when there is no state', () => {
    const screen = mountKiosk(q('#kiosk'))
    screen.show({ kind: 'dataset', dataset: dataset() })
    screen.setWhen({ state: 'paused', text: 'Jan 6, 2024', rate: 1 })
    const separator = q('.kiosk-separator')
    expect(separator.previousElementSibling).toBe(q('.kiosk-date'))
    expect(separator.nextElementSibling).toBe(q('.kiosk-state'))
    expect(q('.kiosk-when').textContent).toBe(`Jan 6, 2024, ${t('kiosk.when.paused')}`)
    expect(separator.hidden).toBe(false)
    screen.setWhen({ state: 'span', text: 'Jan 6 – 7, 2024', rate: 1 })
    expect(q('.kiosk-state').hidden).toBe(true)
    expect(separator.hidden).toBe(true)
  })

  it('shows no notice for a dataset without one, or for anything but a dataset', () => {
    const screen = mountKiosk(q('#kiosk'))
    screen.show({ kind: 'dataset', dataset: dataset({ notice: { label: 'X', text: 'Y', lang: 'en', icon: 'info' } }) })
    expect(q('.kiosk-notice').hidden).toBe(false)
    screen.show({ kind: 'dataset', dataset: dataset() })
    expect(q('.kiosk-notice').hidden).toBe(true)
    expect(q('.kiosk-notice').childElementCount).toBe(0)
    for (const kind of ['earth', 'loading', 'unavailable', 'notFound'] as const) {
      screen.show({ kind: 'dataset', dataset: dataset({ notice: { label: 'X', text: 'Y', lang: 'en', icon: 'info' } }) })
      screen.show({ kind })
      expect(q('.kiosk-notice').hidden, kind).toBe(true)
    }
  })

  it('keeps the notice to its budget on the stage by its type alone, and never below the floor', () => {
    windowSize(2048, 1024)
    const screen = mountKiosk(q('#kiosk'))
    const notice = () => q('.kiosk-notice')
    // A layout engine's answer, stood in for: taller the larger the type.
    let perPx = 10
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('kiosk-notice') ? parseFloat(this.style.fontSize || '30') * perPx : 0
      },
    })
    try {
      screen.show({ kind: 'dataset', dataset: dataset({ notice: { label: 'X', text: 'Y', lang: 'en', icon: 'info' } }) })
      expect(notice().style.fontSize).toBe('30px')
      perPx = 15 // 360 px holds 24 px type
      screen.show({ kind: 'dataset', dataset: dataset({ notice: { label: 'X', text: 'Y.', lang: 'en', icon: 'info' } }) })
      expect(notice().style.fontSize).toBe('24px')
      perPx = 40 // nothing fits: the floor, and the notice is still whole
      screen.show({ kind: 'dataset', dataset: dataset({ notice: { label: 'X', text: 'Y!', lang: 'en', icon: 'info' } }) })
      expect(notice().style.fontSize).toBe('22px')
      expect(q('.kiosk-notice-text').textContent).toBe('Y!')
    } finally {
      delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight
    }
  })

  it("isolates the node's text, which takes its own direction whatever the page's", () => {
    const screen = mountKiosk(q('#kiosk'))
    screen.show({ kind: 'dataset', dataset: dataset() })
    expect(q('.kiosk-title').dir).toBe('auto')
    for (const p of document.querySelectorAll<HTMLElement>('.kiosk-abstract p')) expect(p.dir).toBe('auto')
    expect(q('.kiosk-credit bdi').textContent).toBe('NOAA')
    expect(q('.kiosk-license bdi').textContent).toBe('CC-BY-4.0')
  })

  it("draws a data-encoded dataset's legend as the app's own colour bar, not a control", () => {
    const screen = mountKiosk(q('#kiosk'))
    screen.show({
      kind: 'dataset',
      dataset: dataset({
        legend: {
          kind: 'scale',
          scale: { stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 1, rgba: [255, 0, 0, 255] }], vmin: 0, vmax: 200, units: 'µg m-3' },
        },
      }),
    })
    const bar = q('.kiosk-legend .panel-colorbar')
    expect(bar).not.toBeNull()
    expect(bar.tagName).toBe('DIV')
    expect(bar.getAttribute('role')).toBe('img')
    expect(bar.textContent).toContain('µg m-3')
    // Display only: nothing on the stage can be clicked or focused.
    expect(document.querySelectorAll('.kiosk-stage button, .kiosk-stage a, .kiosk-stage input, .kiosk-stage [tabindex]')).toHaveLength(0)
  })

  it('writes the date and what the globe is doing, touching the screen only when the words change', () => {
    const screen = mountKiosk(q('#kiosk'))
    screen.show({ kind: 'dataset', dataset: dataset() })
    screen.setWhen({ state: 'playing', text: 'Jan 6, 2024', rate: 2 })
    expect(q('.kiosk-date').textContent).toBe('Jan 6, 2024')
    expect(q('.kiosk-state').textContent).toBe(t('kiosk.when.playingFaster'))
    const node = q('.kiosk-date').firstChild
    screen.setWhen({ state: 'playing', text: 'Jan 6, 2024', rate: 2 })
    expect(q('.kiosk-date').firstChild).toBe(node)
    // With no date the row is invisible but keeps its place.
    screen.setWhen({ state: 'none', text: '', rate: 1 })
    expect(q('.kiosk-when').style.visibility).toBe('hidden')
    expect(q('.kiosk-when').hidden).toBe(false)
  })

  it('says loading, that a description could not be read, or that a dataset could not be found', () => {
    const screen = mountKiosk(q('#kiosk'))
    screen.show({ kind: 'loading' })
    expect(q('.kiosk-title').textContent).toBe(t('kiosk.loading'))
    screen.show({ kind: 'unavailable' })
    expect(q('.kiosk-title').textContent).toBe(t('kiosk.unavailable.title'))
    expect(q('.kiosk-abstract').textContent).toBe(t('kiosk.unavailable.body'))
    expect(q('.kiosk-legend').hidden).toBe(true)
    screen.show({ kind: 'notFound' })
    expect(q('.kiosk-title').textContent).toBe(t('kiosk.notFound.title'))
    expect(q('.kiosk-abstract').textContent).toBe(t('kiosk.notFound.body'))
  })

  it('shrinks the abstract on the stage, cuts it with a fade below the smallest size, and does neither on a page', () => {
    windowSize(2048, 1024)
    // A layout engine's answers: the abstract overflows its box at every size.
    const box = Object.getOwnPropertyDescriptors(HTMLElement.prototype)
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.classList.contains('kiosk-abstract') ? 1000 : 0 },
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.classList.contains('kiosk-abstract') ? 400 : 0 },
    })
    try {
      const screen = mountKiosk(q('#kiosk'))
      screen.show({ kind: 'dataset', dataset: dataset() })
      expect(q('.kiosk-abstract').style.fontSize).toBe(`${ABSTRACT_FONT_PX.min}px`)
      expect(q('.kiosk-abstract').classList.contains('kiosk-abstract-cut')).toBe(true)
      windowSize(1440, 900)
      screen.fit()
      expect(q('.kiosk-abstract').style.fontSize).toBe('')
      expect(q('.kiosk-abstract').classList.contains('kiosk-abstract-cut')).toBe(false)
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', box.scrollHeight ?? { configurable: true, value: 0 })
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', box.clientHeight ?? { configurable: true, value: 0 })
    }
  })

  it('shows no sliver of the abstract when a long notice leaves it under a line and a half', () => {
    windowSize(2048, 1024)
    const box = Object.getOwnPropertyDescriptors(HTMLElement.prototype)
    let room = ABSTRACT_FONT_PX.min * 2 - 1
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.classList.contains('kiosk-abstract') ? 1000 : 0 },
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.classList.contains('kiosk-abstract') ? room : 0 },
    })
    try {
      const screen = mountKiosk(q('#kiosk'))
      const abstract = q('.kiosk-abstract')
      screen.show({ kind: 'dataset', dataset: dataset() })
      expect(abstract.classList.contains('kiosk-abstract-none')).toBe(true)
      expect(abstract.classList.contains('kiosk-abstract-cut')).toBe(false)
      room = ABSTRACT_FONT_PX.min * 2
      screen.show({ kind: 'dataset', dataset: dataset() })
      expect(abstract.classList.contains('kiosk-abstract-none')).toBe(false)
      expect(abstract.classList.contains('kiosk-abstract-cut')).toBe(true)
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', box.scrollHeight ?? { configurable: true, value: 0 })
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', box.clientHeight ?? { configurable: true, value: 0 })
    }
  })
})

describe('whenState', () => {
  it('names what the globe is doing, and whether it is sped up or slowed down, not by how much', () => {
    expect(whenState({ state: 'playing', text: 'x', rate: 1 })).toBe(t('kiosk.when.playing'))
    expect(whenState({ state: 'playing', text: 'x', rate: 2 })).toBe(t('kiosk.when.playingFaster'))
    expect(whenState({ state: 'playing', text: 'x', rate: 0.5 })).toBe(t('kiosk.when.playingSlower'))
    expect(whenState({ state: 'paused', text: 'x', rate: 1 })).toBe(t('kiosk.when.paused'))
    expect(whenState({ state: 'live', text: 'x', rate: 1 })).toBe(t('kiosk.when.live'))
    expect(whenState({ state: 'span', text: 'x', rate: 1 })).toBe('')
  })
})

describe('fitFontPx', () => {
  it('takes the largest size that fits, or the smallest when none does', () => {
    expect(fitFontPx(22, 34, () => false)).toBe(34)
    expect(fitFontPx(22, 34, (px) => px > 27)).toBe(27)
    expect(fitFontPx(22, 34, () => true)).toBe(22)
  })
})

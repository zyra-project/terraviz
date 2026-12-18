// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import type { DataNotice } from '../types/data-notice'
import { createSeenMemory, DATA_NOTICE_SEEN_STORAGE_KEY, DATA_NOTICE_VR_SEEN_STORAGE_KEY, noticeWordingKey, type PanelNotice } from '../ui/dataNoticeUI'
import { firstStrongDirection } from '../ui/dataNoticeMarkup'
import {
  createVrDataNotice,
  drawNoticeBar,
  drawNoticePanel,
  vrNoticeEntries,
  wrapNoticeText,
  type VrNoticeEntry,
} from './vrDataNotice'

const RESEARCH: DataNotice = {
  label: 'RESEARCH PURPOSES ONLY',
  text: 'Experimental output. Not for decisions about life or property.',
  lang: 'en',
  icon: 'research',
}
const PROVISIONAL: DataNotice = { label: null, text: 'Values may change.', lang: 'en', icon: 'notice' }

const at = (slot: number, datasetId: string, title: string, notice: DataNotice): PanelNotice =>
  ({ slot, datasetId, title, notice })

/** A 2D context that records what is drawn: each `fillText` with the
 *  direction, alignment, font size, baseline and y it was drawn at. Text is measured at half
 *  the font's pixel size per character. */
function recorder() {
  const texts: Array<{ text: string; direction: string; align: string; px: number; y: number; baseline: string }> = []
  const props: Record<PropertyKey, unknown> = { font: '10px sans-serif', direction: 'inherit', textAlign: 'start' }
  const px = () => Number(/(\d+)px/.exec(String(props.font))?.[1] ?? 10)
  const ctx = new Proxy(props, {
    get(target, prop) {
      if (prop === 'measureText') return (s: string) => ({ width: Array.from(s).length * px() * 0.5 })
      if (prop === 'fillText') {
        return (text: string, _x: number, y: number) => {
          texts.push({ text, direction: String(target.direction), align: String(target.textAlign), px: px(), y, baseline: String(target.textBaseline) })
        }
      }
      if (prop in target) return target[prop]
      return () => {}
    },
    set(target, prop, value) {
      target[prop] = value
      return true
    },
  }) as unknown as CanvasRenderingContext2D
  return { ctx, texts }
}

describe('vrNoticeEntries', () => {
  it('puts the primary panel\'s notice first, naming panels in a multi-globe layout', () => {
    const entries = vrNoticeEntries(
      [at(0, 'RAIN', 'Rainfall', PROVISIONAL), at(1, 'SMOKE', 'HRRR Smoke', RESEARCH)],
      2,
      1,
      'HRRR Smoke',
    )
    expect(entries.map(e => e.label)).toEqual(['RESEARCH PURPOSES ONLY', 'Data notice'])
    expect(entries[0].panels).toBe('panel 2')
    // The HUD's title already names the primary's dataset.
    expect(entries[0].datasets).toBeNull()
    expect(entries[1].panels).toBe('panel 1')
    expect(entries[1].datasets).toBe('for ⁨Rainfall⁩')
  })

  it('names no panel on one globe, and names a dataset the HUD does not', () => {
    const [entry] = vrNoticeEntries([at(0, 'OLD', 'HRRR Smoke', RESEARCH)], 1, 0, 'Sea Surface Temperature')
    expect(entry.panels).toBeNull()
    expect(entry.datasets).toBe('for ⁨HRRR Smoke⁩')
  })

  it('gives the operator\'s label its language and the default label none', () => {
    const [own] = vrNoticeEntries([at(0, 'A', 'A', { ...RESEARCH, lang: 'ar' })], 1, 0, 'A')
    const [fallback] = vrNoticeEntries([at(0, 'B', 'B', { ...PROVISIONAL, lang: 'ar' })], 1, 0, 'B')
    expect(own.labelLang).toBe('ar')
    expect(own.operatorLabel).toBe(true)
    expect(fallback.labelLang).toBeNull()
    expect(fallback.operatorLabel).toBe(false)
    expect(fallback.lang).toBe('ar')
  })

  it('draws one wording on two panels once', () => {
    const entries = vrNoticeEntries([at(0, 'A', 'A', RESEARCH), at(1, 'B', 'B', { ...RESEARCH })], 2, 0, 'A')
    expect(entries).toHaveLength(1)
    expect(entries[0].panels).toBe('panels 1 and 2')
  })

  it('says which wordings a panel shows for its own dataset, not only for a picture still up', () => {
    const lingering: PanelNotice = { ...at(0, 'OLD', 'Old', PROVISIONAL), lingering: true }
    const [fresh, stale] = vrNoticeEntries([at(1, 'A', 'A', RESEARCH), lingering], 2, 1, 'A')
    expect(fresh.fresh).toBe(true)
    expect(fresh.wordingKey).toBe(noticeWordingKey(RESEARCH))
    expect(stale.fresh).toBe(false)
    // One panel's own dataset is enough.
    const [both] = vrNoticeEntries([{ ...at(0, 'OLD', 'Old', RESEARCH), lingering: true }, at(1, 'A', 'A', RESEARCH)], 2, 1, 'A')
    expect(both.fresh).toBe(true)
  })

  it('changes its key when anything drawn changes', () => {
    const one = vrNoticeEntries([at(0, 'A', 'A', RESEARCH)], 1, 0, 'A')[0].key
    expect(vrNoticeEntries([at(0, 'A', 'A', { ...RESEARCH, text: 'Reworded.' })], 1, 0, 'A')[0].key).not.toBe(one)
    expect(vrNoticeEntries([at(0, 'A', 'A', { ...RESEARCH, icon: 'info' })], 1, 0, 'A')[0].key).not.toBe(one)
    expect(vrNoticeEntries([at(0, 'A', 'A', RESEARCH)], 2, 0, 'A')[0].key).not.toBe(one)
  })
})

describe('wrapNoticeText', () => {
  it('breaks at spaces and keeps every word', () => {
    const { ctx } = recorder()
    ctx.font = '20px sans-serif'
    const lines = wrapNoticeText(ctx, RESEARCH.text, 200)
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) expect(ctx.measureText(line).width).toBeLessThanOrEqual(200)
    expect(lines.join(' ')).toBe(RESEARCH.text)
  })

  it('breaks a Chinese run, which has no spaces, without dropping anything', () => {
    const { ctx } = recorder()
    ctx.font = '20px sans-serif'
    const text = '本数据为实验性产品仅供研究使用不得用于生命或财产决策'
    const lines = wrapNoticeText(ctx, text, 100)
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) expect(ctx.measureText(line).width).toBeLessThanOrEqual(100)
    expect(lines.join('')).toBe(text)
  })

  it('breaks Thai between words, though it writes no spaces between them', () => {
    const { ctx } = recorder()
    ctx.font = '20px sans-serif'
    const text = 'ข้อมูลนี้ใช้เพื่อการวิจัยเท่านั้น'
    const lines = wrapNoticeText(ctx, text, 120, 'th')
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join('')).toBe(text)
    // Every break falls on a word boundary the language's segmenter
    // names, never inside a word or a combining mark.
    const Segmenter = (Intl as unknown as { Segmenter: new (l: string, o: object) => { segment(s: string): Iterable<{ index: number }> } }).Segmenter
    const bounds = new Set(Array.from(new Segmenter('th', { granularity: 'word' }).segment(text), s => s.index))
    let at = 0
    for (const line of lines.slice(0, -1)) {
      at += line.length
      expect(bounds.has(at)).toBe(true)
    }
  })

  // Text below is measured at 10 px a character, so a 50 px line holds five.
  it('takes the word before a closing mark down with it, rather than start a line with the mark', () => {
    const { ctx } = recorder()
    ctx.font = '20px sans-serif'
    expect(wrapNoticeText(ctx, 'ab cd, ef', 50)).toEqual(['ab', 'cd,', 'ef'])
    expect(wrapNoticeText(ctx, 'ab cd، ef', 50, 'ar')).toEqual(['ab', 'cd،', 'ef'])
    expect(wrapNoticeText(ctx, 'ab cd) . ef', 50)).toEqual(['ab', 'cd) .', 'ef'])
  })

  it('treats a directional mark the segmenter joins to a mark or a space as part of it', () => {
    const { ctx } = recorder()
    ctx.font = '20px sans-serif'
    // ",\u200F" is one token: still closing, so it never starts a line.
    expect(wrapNoticeText(ctx, 'ab cd,\u200F ef', 50)).toEqual(['ab', 'cd,\u200F', 'ef'])
    // " \u200F" is one token: still a space, so no line starts blank.
    expect(wrapNoticeText(ctx, 'ab cd \u200Fef', 50)).toEqual(['ab cd', 'ef'])
  })

  it('takes the character before a closing mark down with it in a run broken by character', () => {
    const { ctx } = recorder()
    ctx.font = '20px sans-serif'
    const lines = wrapNoticeText(ctx, 'abcdefghij。', 50)
    expect(lines.join('')).toBe('abcdefghij。')
    for (const line of lines) {
      expect(ctx.measureText(line).width).toBeLessThanOrEqual(50)
      expect(line.startsWith('。')).toBe(false)
    }
  })

  it('hangs a closing mark past the edge only after a line that is one word', () => {
    const { ctx } = recorder()
    ctx.font = '20px sans-serif'
    // Four characters fit; the comma after the fourth hangs rather than
    // split the word or start a line.
    expect(wrapNoticeText(ctx, 'abcd, efgh', 40)).toEqual(['abcd,', 'efgh'])
  })
})

describe('drawing', () => {
  const entries = (notices: PanelNotice[], count = 1, title: string | null = null): VrNoticeEntry[] =>
    vrNoticeEntries(notices, count, 0, title)
  const drawnText = (texts: Array<{ text: string }>) => texts.map(t => t.text).join(' ')
  const fiveNotices = ['A', 'B', 'C', 'D', 'E'].map((id, i) =>
    at(i % 4, id, id, { ...RESEARCH, label: `NOTICE ${id}`, text: `Text ${id}.` }))

  it('lists each notice with its panels, never cutting a label, and says what a press does', () => {
    const { ctx, texts } = recorder()
    const long = { ...RESEARCH, label: 'PROVISIONAL DATA SUBJECT TO REVISION SOON' }
    drawNoticeBar(ctx, entries([at(0, 'A', 'A', long), at(1, 'B', 'B', PROVISIONAL)], 2, 'A'), false)
    const drawn = drawnText(texts)
    for (const word of long.label.split(' ')) expect(drawn).toContain(word)
    expect(drawn).toContain('panel 1')
    expect(drawn).toContain('Data notice')
    expect(drawn).toContain('panel 2')
    expect(drawn).not.toContain('…')
    // Both are listed, so nothing is counted.
    expect(drawn).not.toContain('+')
    expect(texts.at(-1)?.text).toBe('Read full notice')
  })

  it('says the press hides the text while the panel is open', () => {
    const { ctx, texts } = recorder()
    drawNoticeBar(ctx, entries([at(0, 'A', 'A', RESEARCH)], 1, 'A'), true)
    expect(texts.at(-1)?.text).toBe('Hide full notice')
  })

  it('lists four notices and counts the rest beside the action', () => {
    const { ctx, texts } = recorder()
    drawNoticeBar(ctx, entries(fiveNotices, 4, 'A'), false)
    const drawn = drawnText(texts)
    // The primary panel's two first, then the other panels in order.
    expect(drawn.match(/NOTICE [A-E]/g)).toEqual(['NOTICE A', 'NOTICE E', 'NOTICE B', 'NOTICE C'])
    expect(texts.at(-1)?.text).toBe('\u2066+1\u2069  Read full notice')
  })

  it('grows a line at a time rather than shrinking its words', () => {
    const one = recorder()
    const four = recorder()
    const oneHeight = drawNoticeBar(one.ctx, entries(fiveNotices.slice(0, 1), 1, 'A'), false)
    const fourHeight = drawNoticeBar(four.ctx, entries(fiveNotices.slice(0, 4), 4, 'A'), false)
    expect(fourHeight).toBeGreaterThan(oneHeight * 2)
    for (const text of four.texts) expect(text.px).toBeGreaterThanOrEqual(32)
  })

  it('names the dataset a notice covers when the HUD does not', () => {
    const { ctx, texts } = recorder()
    drawNoticeBar(ctx, entries([at(0, 'OLD', 'HRRR Smoke', RESEARCH)], 1, 'Sea Surface Temperature'), false)
    expect(drawnText(texts)).toContain('for \u2068HRRR Smoke\u2069')
  })

  it('draws an Arabic label right to left, beside its icon', () => {
    const { ctx, texts } = recorder()
    drawNoticeBar(ctx, entries([at(0, 'A', 'A', { ...RESEARCH, label: 'للأغراض البحثية فقط', lang: 'ar' })]), false)
    const label = texts.find(t => t.text === 'للأغراض البحثية فقط')
    expect(label?.direction).toBe('rtl')
    // The icon is at the start edge of an English app's layout: left.
    expect(label?.align).toBe('left')
  })

  it('keeps an English label beside its icon in a right-to-left app', () => {
    const { ctx, texts } = recorder()
    document.documentElement.dir = 'rtl'
    try {
      drawNoticeBar(ctx, entries([at(0, 'A', 'A', RESEARCH)], 1, 'A'), false)
    } finally {
      document.documentElement.dir = ''
    }
    const label = texts.find(t => t.text === RESEARCH.label)
    expect(label?.direction).toBe('ltr')
    expect(label?.align).toBe('right')
    // The action at the other edge.
    expect(texts.at(-1)?.align).toBe('left')
  })

  it('reads a notice saved without a right-to-left language by its first letter, as the strip does', () => {
    expect(firstStrongDirection('HRRR-Smoke: نتائج تجريبية')).toBe('ltr')
    expect(firstStrongDirection('2024 נתונים ניסיוניים')).toBe('rtl')
    expect(firstStrongDirection('2024')).toBeNull()
    const { ctx, texts } = recorder()
    document.documentElement.dir = 'rtl'
    try {
      drawNoticePanel(ctx, entries([at(0, 'A', 'A', { ...RESEARCH, label: null, text: 'Values may change.' })], 1, 'A'))
    } finally {
      document.documentElement.dir = ''
    }
    // English words in a right-to-left app still run left to right,
    // while the app's own default label runs the app's way.
    expect(texts.find(t => t.text === 'Values may change.')?.direction).toBe('ltr')
    expect(texts.find(t => t.text === 'Data notice')?.direction).toBe('rtl')
  })

  it('reads an operator label saved without a language by its first letter', () => {
    const { ctx, texts } = recorder()
    drawNoticeBar(ctx, entries([at(0, 'A', 'A', { ...RESEARCH, label: 'للأغراض البحثية فقط', lang: null })], 1, 'A'), false)
    expect(texts.find(t => t.text === 'للأغراض البحثية فقط')?.direction).toBe('rtl')
  })

  it('isolates an operator label in its own direction inside a multi-globe header', () => {
    const { ctx, texts } = recorder()
    const latinFirst = { ...RESEARCH, label: 'HRRR-Smoke تجريبي', lang: 'ar' }
    drawNoticeBar(ctx, entries([at(0, 'A', 'A', latinFirst), at(1, 'A', 'A', latinFirst)], 2, 'A'), false)
    // Right to left, as the strip's dir="rtl" keeps it, not the
    // left-to-right guess a first-strong isolate makes from "HRRR".
    expect(texts.find(t => t.text.includes('HRRR-Smoke'))?.text.startsWith('\u2067HRRR-Smoke تجريبي\u2069')).toBe(true)
  })

  it('counts the directional marks an operator may use as strong, as dir="auto" does', () => {
    expect(firstStrongDirection('\u200FHRRR نتائج تجريبية')).toBe('rtl')
    expect(firstStrongDirection('\u061CHRRR نتائج تجريبية')).toBe('rtl')
    expect(firstStrongDirection('2024 \u200Eنتائج')).toBe('ltr')
  })

  // Four panels sharing a notice, each with a long title. The recorder
  // measures a character at half the font's size, so these stand in
  // for titles a real canvas measures wider (Chinese, at a full em).
  const longTitles = (length: number) => [0, 1, 2, 3].map(slot =>
    at(slot, `D${slot}`, `Title ${slot} ${'long words '.repeat(length / 11)}`.trim(), RESEARCH))

  it('keeps the label and its action on the bar when the datasets alone would outrun it', () => {
    const { ctx, texts } = recorder()
    drawNoticeBar(ctx, entries(longTitles(260), 4, 'Elsewhere'), false)
    for (const text of texts) expect(text.y + text.px * 1.3).toBeLessThanOrEqual(768)
    expect(drawnText(texts)).toContain(RESEARCH.label)
    expect(texts.at(-1)?.text).toBe('Read full notice')
    // The datasets are left to the panel.
    expect(drawnText(texts)).not.toContain('Title 0')
  })

  it('cuts a label longer than the bar can hold, keeping its action on it', () => {
    const { ctx, texts } = recorder()
    const huge = { ...RESEARCH, label: 'VERY LONG LABEL '.repeat(60).trim() }
    drawNoticeBar(ctx, entries([at(0, 'A', 'A', huge)], 1, 'A'), false)
    for (const text of texts) expect(text.y + text.px * 1.3).toBeLessThanOrEqual(768)
    expect(texts.at(-1)?.text).toBe('Read full notice')
    expect(drawnText(texts)).toContain('\u2026')
  })

  it('carries the datasets of a notice over the panel\'s pages with its text, the label on each', () => {
    const list = entries(longTitles(200), 4, 'Elsewhere')
    const count = drawNoticePanel(recorder().ctx, list, 0)
    expect(count).toBeGreaterThan(1)
    const drawn: string[] = []
    for (let page = 0; page < count; page++) {
      const { ctx, texts } = recorder()
      drawNoticePanel(ctx, list, page)
      expect(texts[0].text).toContain(RESEARCH.label)
      for (const line of texts.slice(0, -1)) expect(line.y + line.px * 1.3).toBeLessThanOrEqual(700 - 40 - 48)
      drawn.push(...texts.slice(1, -1).map(t => t.text))
    }
    const all = drawn.join(' ')
    for (let slot = 0; slot < 4; slot++) expect(all.match(new RegExp(`Title ${slot}`, 'g'))).toHaveLength(1)
    // The text whole, after the datasets.
    expect(all.endsWith(RESEARCH.text)).toBe(true)
  })

  it('puts each notice on a page of its own, every word in its own direction', () => {
    const arabic = { ...RESEARCH, label: null, text: 'بيانات تجريبية لا تستخدم لاتخاذ القرارات.', lang: 'ar' }
    const list = entries([at(0, 'A', 'A', RESEARCH), at(0, 'B', 'B', arabic)], 1, 'A')
    const first = recorder()
    expect(drawNoticePanel(first.ctx, list, 0)).toBe(2)
    const drawn = drawnText(first.texts)
    for (const word of RESEARCH.text.split(' ')) expect(drawn).toContain(word)
    expect(drawn).not.toContain('بيانات')
    expect(drawn).toContain('1/2')

    const second = recorder()
    drawNoticePanel(second.ctx, list, 1)
    const arabicLines = second.texts.filter(t => /[؀-ۿ]/.test(t.text))
    expect(arabicLines.length).toBeGreaterThan(0)
    for (const line of arabicLines) {
      expect(line.direction).toBe('rtl')
      expect(line.align).toBe('right')
    }
    // The second notice names its dataset: the HUD names "A".
    expect(drawnText(second.texts)).toContain('for \u2068B\u2069')
    expect(drawnText(second.texts)).toContain('2/2')
  })

  it('shows one short notice on one page, with no page count', () => {
    const { ctx, texts } = recorder()
    expect(drawNoticePanel(ctx, entries([at(0, 'A', 'A', RESEARCH)], 1, 'A'))).toBe(1)
    expect(drawnText(texts)).not.toMatch(/\d\/\d/)
  })

  it('keeps every line above the panel\'s bottom padding, and above the page count', () => {
    const sentence = 'Model output under evaluation, not reviewed for operational use. '
    const list = entries([at(0, 'A', 'A', { ...RESEARCH, text: sentence.repeat(40).trim() }), at(0, 'B', 'B', PROVISIONAL)], 1, 'A')
    const count = drawNoticePanel(recorder().ctx, list, 0)
    for (let page = 0; page < count; page++) {
      const { ctx, texts } = recorder()
      drawNoticePanel(ctx, list, page)
      const counter = texts.at(-1)!
      expect(counter.text).toBe(`${page + 1}/${count}`)
      for (const line of texts.slice(0, -1)) {
        expect(line.baseline).toBe('top')
        expect(line.y + line.px * 1.3).toBeLessThanOrEqual(700 - 40 - 48)
      }
    }
  })

  it('chooses the size with the page count\'s row taken when several notices share the panel', () => {
    // Twelve lines at 34 px with the whole height, thirteen with the
    // count's row taken; eleven at 32 px.
    const long = { ...RESEARCH, text: 'word '.repeat(120).trim() }
    const { ctx, texts } = recorder()
    expect(drawNoticePanel(ctx, entries([at(0, 'A', 'A', long), at(0, 'B', 'B', PROVISIONAL)], 1, 'A'), 0)).toBe(2)
    expect(texts.find(t => t.text.startsWith('word'))?.px).toBe(32)
  })

  it('flows a label taller than a page on to the next, and repeats only its first lines after it', () => {
    // A peer's label: the reader takes one longer than the portal's 40
    // characters. About 22 lines at 30 px here, more than a page.
    const label = 'LABEL '.repeat(200).trim()
    const text = 'Model output under evaluation. '.repeat(30).trim()
    const list = entries([at(0, 'A', 'A', { ...RESEARCH, label, text })], 1, 'A')
    const count = drawNoticePanel(recorder().ctx, list, 0)
    const pages = []
    for (let page = 0; page < count; page++) {
      const { ctx, texts } = recorder()
      drawNoticePanel(ctx, list, page)
      for (const line of texts.slice(0, -1)) expect(line.y + line.px * 1.3).toBeLessThanOrEqual(700 - 40 - 48)
      pages.push(texts.slice(0, -1).map(t => t.text))
    }
    const firstBody = pages.findIndex(lines => lines.some(line => !line.includes('LABEL')))
    expect(firstBody).toBeGreaterThan(0)
    // Whole, once, before the text: nothing cut until it is over.
    const before = pages.slice(0, firstBody + 1).flat().filter(line => line.includes('LABEL'))
    expect(before.join(' ').match(/LABEL/g)).toHaveLength(200)
    expect(before.join(' ')).not.toContain('\u2026')
    // After it, each page starts with its first three lines, cut.
    for (const lines of pages.slice(firstBody + 1)) {
      expect(lines.slice(0, 3).every(line => line.includes('LABEL'))).toBe(true)
      expect(lines[2]!.endsWith('\u2026')).toBe(true)
      expect(lines.slice(3).some(line => line.includes('LABEL'))).toBe(false)
    }
    expect(pages.flat().filter(line => !line.includes('LABEL')).join(' ')).toBe(text)
  })

  it('carries a long notice over pages at no less than 30 px, the label on each, dropping nothing', () => {
    const sentence = 'Model output under evaluation, not reviewed for operational use. '
    const long = { ...RESEARCH, text: sentence.repeat(40).trim() }
    const list = entries([at(0, 'A', 'A', long)], 1, 'A')
    const probe = recorder()
    const count = drawNoticePanel(probe.ctx, list, 0)
    expect(count).toBeGreaterThan(1)
    const body: string[] = []
    for (let page = 0; page < count; page++) {
      const { ctx, texts } = recorder()
      drawNoticePanel(ctx, list, page)
      expect(texts[0].text).toBe(RESEARCH.label)
      for (const text of texts) expect(text.px).toBeGreaterThanOrEqual(30)
      body.push(...texts.slice(1, -1).map(t => t.text))
    }
    expect(body.join(' ')).toBe(long.text)
  })
})

describe('createVrDataNotice', () => {
  let draws: number
  /** What each canvas drew, in creation order: the bar's, then the panel's. */
  let canvases: Array<ReturnType<typeof recorder>>

  beforeEach(() => {
    draws = 0
    canvases = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      const rec = recorder()
      canvases.push(rec)
      return new Proxy(rec.ctx, {
        get(target, prop) {
          if (prop === 'clearRect') {
            return () => {
              draws++
              rec.texts.length = 0
            }
          }
          return Reflect.get(target, prop)
        },
      }) as never
    })
  })
  afterEach(() => vi.restoreAllMocks())

  const ONE = vrNoticeEntries([at(0, 'A', 'A', RESEARCH)], 1, 0, 'A')
  const LONG_TEXT = 'Model output under evaluation, not reviewed for operational use. '.repeat(40).trim()
  const LONG = vrNoticeEntries([at(0, 'A', 'A', { ...RESEARCH, text: LONG_TEXT })], 1, 0, 'A')
  const panelText = () => canvases[1].texts.map(t => t.text).join(' ')

  it('starts hidden, shows the bar for a notice, and opens and closes the panel', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    expect(notice.targets()).toEqual([])
    notice.setEntries(ONE, false)
    expect(notice.bar.visible).toBe(true)
    expect(notice.panel.visible).toBe(false)
    expect(notice.targets()).toEqual([notice.bar])

    notice.toggle()
    expect(notice.isOpen()).toBe(true)
    expect(notice.targets()).toEqual([notice.bar, notice.panel])
    notice.toggle()
    expect(notice.panel.visible).toBe(false)
    notice.dispose()
  })

  it('sits the bar under the HUD and the panel over it', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    notice.setEntries(ONE, false)
    expect(notice.bar.position.y).toBeLessThan(-0.075)
    expect(notice.panel.position.y).toBeGreaterThan(0.075)
  })

  it('shows only the top of the bar\'s canvas that it drew, its top edge under the HUD with a gap', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    notice.setEntries(ONE, false)
    const map = (notice.bar.material as THREE.MeshBasicMaterial).map!
    expect(map.repeat.y).toBeGreaterThan(0)
    expect(map.repeat.y).toBeLessThan(1)
    expect(map.repeat.y).toBeCloseTo(notice.bar.scale.y)
    expect(map.offset.y).toBeCloseTo(1 - map.repeat.y)
    const height = (notice.bar.geometry as THREE.PlaneGeometry).parameters.height * notice.bar.scale.y
    expect(notice.bar.position.y + height / 2).toBeCloseTo(-(0.075 + 0.025))
    // Drawn in whole pixels.
    expect(Math.abs(map.repeat.y * 768 - Math.round(map.repeat.y * 768))).toBeLessThan(1e-6)
  })

  it('turns the panel\'s pages on a press, and closes it after the last', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    notice.setEntries(LONG, false)
    notice.toggle()
    const count = Number(/1\/(\d+)/.exec(panelText())?.[1])
    expect(count).toBeGreaterThan(1)
    for (let page = 2; page <= count; page++) {
      notice.advance()
      expect(notice.isOpen()).toBe(true)
      expect(panelText()).toContain(`${page}/${count}`)
    }
    notice.advance()
    expect(notice.isOpen()).toBe(false)
    // Opened again, it starts at the first page.
    notice.toggle()
    expect(panelText()).toContain(`1/${count}`)
  })

  it('closes a one-page panel on a press on it', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    notice.setEntries(ONE, false)
    notice.toggle()
    notice.advance()
    expect(notice.isOpen()).toBe(false)
    expect(notice.targets()).toEqual([notice.bar])
  })

  it('goes back to the first page, still open, when the notice is reworded', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    notice.setEntries(LONG, false)
    notice.toggle()
    notice.advance()
    expect(panelText()).toMatch(/2\/\d/)
    notice.setEntries(vrNoticeEntries([at(0, 'A', 'A', { ...RESEARCH, text: `Revised. ${LONG_TEXT}` })], 1, 0, 'A'), false)
    expect(notice.isOpen()).toBe(true)
    expect(panelText()).toMatch(/1\/\d/)
    expect(panelText()).toContain('Revised.')
  })

  it('hides the bar and closes the panel while the data did not load', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    notice.setEntries(ONE, false)
    notice.toggle()
    notice.setEntries(ONE, true)
    expect(notice.targets()).toEqual([])
    expect(notice.isOpen()).toBe(false)
    notice.toggle()
    expect(notice.isOpen()).toBe(false)
    // The data arriving shows the bar again, closed.
    notice.setEntries(ONE, false)
    expect(notice.targets()).toEqual([notice.bar])
  })

  it('closes the panel when the notice goes', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    notice.setEntries(ONE, false)
    notice.toggle()
    notice.setEntries([], false)
    expect(notice.targets()).toEqual([])
    expect(notice.isOpen()).toBe(false)
  })

  it('says how far down to move what sits under the HUD, more for more notices', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    expect(notice.dropBelowHud()).toBe(0)
    notice.setEntries(ONE, false)
    const one = notice.dropBelowHud()
    // At least past the bar's lowest edge.
    const barBottom = notice.bar.position.y - (notice.bar.geometry as THREE.PlaneGeometry).parameters.height * notice.bar.scale.y / 2
    expect(-0.075 - one).toBeLessThan(barBottom)
    const four = ['A', 'B', 'C', 'D'].map((id, i) => at(i, id, id, { ...RESEARCH, label: `NOTICE ${id}` }))
    notice.setEntries(vrNoticeEntries(four, 4, 0, 'A'), false)
    expect(notice.dropBelowHud()).toBeGreaterThan(one * 2)
    notice.setEntries(ONE, true)
    expect(notice.dropBelowHud()).toBe(0)
  })

  it('keeps the panel above a floor the session sets, and never on the HUD', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    const half = (notice.panel.geometry as THREE.PlaneGeometry).parameters.height / 2
    notice.setPanelFloor(0.2)
    expect(notice.panel.position.y - half).toBeCloseTo(0.2)
    notice.setPanelFloor(0)
    expect(notice.panel.position.y - half).toBeGreaterThan(0.075)
  })

  describe('first sight', () => {
    /** A memory over a stand-in for `localStorage`, as the HUD makes. */
    function memory(store = new Map<string, string>()) {
      const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value) } }
      return { store, seen: createSeenMemory(storage, DATA_NOTICE_VR_SEEN_STORAGE_KEY) }
    }

    it('opens the panel by itself the first time a wording is met, and only then', () => {
      const { store, seen } = memory()
      const notice = createVrDataNotice(THREE, 0.15, seen)
      notice.setEntries(ONE, false)
      expect(notice.isOpen()).toBe(true)
      expect(panelText()).toContain(RESEARCH.text)
      expect(seen.has(ONE[0]!.wordingKey)).toBe(true)
      // Kept apart from the 2D strip's memory.
      expect(store.has(DATA_NOTICE_VR_SEEN_STORAGE_KEY)).toBe(true)
      expect(store.has(DATA_NOTICE_SEEN_STORAGE_KEY)).toBe(false)

      notice.advance()
      expect(notice.isOpen()).toBe(false)
      // Met again, in this session or the next, it waits for a press.
      notice.setEntries(vrNoticeEntries([at(0, 'B', 'B', RESEARCH)], 1, 0, 'B'), false)
      expect(notice.isOpen()).toBe(false)
      const next = createVrDataNotice(THREE, 0.15, memory(store).seen)
      next.setEntries(ONE, false)
      expect(next.isOpen()).toBe(false)
      // A wording reworded is a new wording.
      notice.setEntries(vrNoticeEntries([at(0, 'A', 'A', { ...RESEARCH, text: 'Reworded.' })], 1, 0, 'A'), false)
      expect(notice.isOpen()).toBe(true)
    })

    it('waits for the HUD to show, so the loading scene does not spend it', () => {
      const { seen } = memory()
      const notice = createVrDataNotice(THREE, 0.15, seen)
      notice.setEntries(ONE, false, false)
      expect(notice.isOpen()).toBe(false)
      expect(seen.has(ONE[0]!.wordingKey)).toBe(false)
      notice.setEntries(ONE, false, true)
      expect(notice.isOpen()).toBe(true)
    })

    it('waits while the data did not load, and for a picture that lingers', () => {
      const { seen } = memory()
      const notice = createVrDataNotice(THREE, 0.15, seen)
      notice.setEntries(ONE, true)
      expect(notice.isOpen()).toBe(false)
      expect(seen.has(ONE[0]!.wordingKey)).toBe(false)
      const lingering = vrNoticeEntries([{ ...at(0, 'A', 'A', RESEARCH), lingering: true }], 1, 0, 'B')
      notice.setEntries(lingering, false)
      expect(notice.isOpen()).toBe(false)
      expect(seen.has(ONE[0]!.wordingKey)).toBe(false)
      // Its own dataset on a globe: now it is met.
      notice.setEntries(ONE, false)
      expect(notice.isOpen()).toBe(true)
    })

    it('opens at the page of the wording not yet met, after one already met', () => {
      const { seen } = memory()
      seen.mark([noticeWordingKey(RESEARCH)])
      const notice = createVrDataNotice(THREE, 0.15, seen)
      notice.setEntries(vrNoticeEntries([at(0, 'A', 'A', RESEARCH), at(1, 'B', 'B', PROVISIONAL)], 2, 0, 'A'), false)
      expect(notice.isOpen()).toBe(true)
      expect(panelText()).toContain('2/2')
      expect(panelText()).toContain(PROVISIONAL.text)
      // Its last page: a press closes it.
      notice.advance()
      expect(notice.isOpen()).toBe(false)
    })
  })

  it('redraws only what changed', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    notice.setEntries(ONE, false)
    expect(draws).toBe(1)
    notice.setEntries(vrNoticeEntries([at(0, 'A', 'A', { ...RESEARCH })], 1, 0, 'A'), false)
    expect(draws).toBe(1)
    notice.toggle()
    // The bar's action words, and the panel.
    expect(draws).toBe(3)
    // A one-page panel has no page to turn to: the press closes it,
    // redrawing only the bar.
    notice.advance()
    expect(draws).toBe(4)
  })
})

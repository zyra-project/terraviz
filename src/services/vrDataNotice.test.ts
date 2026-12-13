// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import type { DataNotice } from '../types/data-notice'
import type { PanelNotice } from '../ui/dataNoticeUI'
import {
  createVrDataNotice,
  drawNoticeBar,
  firstStrongDirection,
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
 *  direction and alignment it was drawn in. Text is measured at half
 *  the font's pixel size per character. */
function recorder() {
  const texts: Array<{ text: string; direction: string; align: string; maxWidth?: number }> = []
  const props: Record<PropertyKey, unknown> = { font: '10px sans-serif', direction: 'inherit', textAlign: 'start' }
  const px = () => Number(/(\d+)px/.exec(String(props.font))?.[1] ?? 10)
  const ctx = new Proxy(props, {
    get(target, prop) {
      if (prop === 'measureText') return (s: string) => ({ width: Array.from(s).length * px() * 0.5 })
      if (prop === 'fillText') {
        return (text: string, _x: number, _y: number, maxWidth?: number) => {
          texts.push({ text, direction: String(target.direction), align: String(target.textAlign), ...(maxWidth !== undefined ? { maxWidth } : {}) })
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
    expect(fallback.labelLang).toBeNull()
    expect(fallback.lang).toBe('ar')
  })

  it('draws one wording on two panels once', () => {
    const entries = vrNoticeEntries([at(0, 'A', 'A', RESEARCH), at(1, 'B', 'B', { ...RESEARCH })], 2, 0, 'A')
    expect(entries).toHaveLength(1)
    expect(entries[0].panels).toBe('panels 1 and 2')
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

  it('breaks a run with no spaces by character rather than cutting it', () => {
    const { ctx } = recorder()
    ctx.font = '20px sans-serif'
    const text = '本数据为实验性产品仅供研究使用不得用于生命或财产决策'
    const lines = wrapNoticeText(ctx, text, 100)
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join('')).toBe(text)
  })
})

describe('drawing', () => {
  const entries = (notices: PanelNotice[], count = 1, title: string | null = null): VrNoticeEntry[] =>
    vrNoticeEntries(notices, count, 0, title)

  it('never cuts the label on the bar, and counts the other notices', () => {
    const { ctx, texts } = recorder()
    const long = { ...RESEARCH, label: 'PROVISIONAL DATA SUBJECT TO REVISION SOON' }
    drawNoticeBar(ctx, entries([at(0, 'A', 'A', long), at(1, 'B', 'B', PROVISIONAL)], 2, 'A'), false)
    expect(texts.map(t => t.text)).toContain(long.label)
    expect(texts.some(t => t.text.includes('…'))).toBe(false)
    expect(texts.map(t => t.text)).toContain('\u2066+1\u2069')
    expect(texts.map(t => t.text)).toContain(' · panel 1')
  })

  it('draws an Arabic label right to left', () => {
    const { ctx, texts } = recorder()
    drawNoticeBar(ctx, entries([at(0, 'A', 'A', { ...RESEARCH, label: 'للأغراض البحثية فقط', lang: 'ar' })]), false)
    expect(texts.find(t => t.text === 'للأغراض البحثية فقط')?.direction).toBe('rtl')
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
    // English words in a right-to-left app still run left to right.
    expect(texts.find(t => t.text === 'Values may change.')?.direction).toBe('ltr')
  })

  it('draws every word of the text on the panel, in its own direction', () => {
    const { ctx, texts } = recorder()
    const arabic = { ...RESEARCH, label: null, text: 'بيانات تجريبية لا تستخدم لاتخاذ القرارات.', lang: 'ar' }
    drawNoticePanel(ctx, entries([at(0, 'A', 'A', RESEARCH), at(0, 'B', 'B', arabic)], 1, 'A'))
    const drawn = texts.map(t => t.text).join(' ')
    for (const word of RESEARCH.text.split(' ')) expect(drawn).toContain(word)
    const arabicLines = texts.filter(t => /[؀-ۿ]/.test(t.text))
    expect(arabicLines.length).toBeGreaterThan(0)
    for (const line of arabicLines) {
      expect(line.direction).toBe('rtl')
      expect(line.align).toBe('right')
    }
    // The second notice names its dataset: the HUD names "A".
    expect(drawn).toContain('for ⁨B⁩')
  })
})

describe('createVrDataNotice', () => {
  let draws: number

  beforeEach(() => {
    draws = 0
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      const { ctx } = recorder()
      return new Proxy(ctx, {
        get(target, prop) {
          if (prop === 'clearRect') return () => { draws++ }
          return Reflect.get(target, prop)
        },
      }) as never
    })
  })
  afterEach(() => vi.restoreAllMocks())

  const ONE = vrNoticeEntries([at(0, 'A', 'A', RESEARCH)], 1, 0, 'A')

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
    expect(notice.bar.position.y).toBeLessThan(-0.075)
    expect(notice.panel.position.y).toBeGreaterThan(0.075)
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

  it('redraws only what changed', () => {
    const notice = createVrDataNotice(THREE, 0.15)
    notice.setEntries(ONE, false)
    expect(draws).toBe(1)
    notice.setEntries(vrNoticeEntries([at(0, 'A', 'A', { ...RESEARCH })], 1, 0, 'A'), false)
    expect(draws).toBe(1)
    notice.toggle()
    // The bar's arrow, and the panel.
    expect(draws).toBe(3)
  })
})

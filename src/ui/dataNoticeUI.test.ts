// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The data notice strip: when the info panel may hide, what the strip
 * shows and says, when it opens by itself, and that nothing else in the
 * app can hide the info panel (`docs/DATA_DISCLAIMER_PLAN.md` 1b).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DataNotice } from '../types/data-notice'
import {
  DATA_NOTICE_SEEN_STORAGE_KEY,
  DATA_NOTICE_TEXT_ID,
  INFO_PANEL_NOTICED_CLASS,
  noticeMarkerHtml,
  noticeTextHtml,
  titleWithNotice,
  INFO_PANEL_STRIP_CLASS,
  applyInfoPanelMode,
  createDataNoticeStrip,
  createSeenMemory,
  effectiveInfoPanelMode,
  groupNotices,
  mountDataNoticeStrip,
  noticeAnnouncement,
  noticeDirection,
  withOperatorRun,
  watchTourDock,
  noticeWordingKey,
  noticesOnScreen,
  operatorText,
  panelsText,
  type InfoPanelMode,
  type PanelNotice,
  type SeenStorage,
} from './dataNoticeUI'
import { announcementText, type Announcement } from './domUtils'
import { __installMessagesForTests, __resetI18nForTests, setLocale } from '../i18n'
import { formatList } from '../i18n/format'
import { logger } from '../utils/logger'

const GSL: DataNotice = {
  label: 'RESEARCH PURPOSES ONLY',
  text:
    'PLEASE NOTE: This dataset is for RESEARCH PURPOSES ONLY. It should not be used to make decisions ' +
    'related to the safety of life and property. There is NO GUARANTEE that the data will be updated or ' +
    'that this product will continue to be available.',
  lang: 'en',
  icon: 'research',
}
const PROVISIONAL: DataNotice = { label: 'Provisional', text: 'Provisional data, subject to revision.', lang: 'en', icon: 'notice' }

const smoke = (slot = 0): PanelNotice => ({ slot, datasetId: 'SMOKE', title: 'HRRR Smoke', notice: GSL })

class MemoryStorage implements SeenStorage {
  values = new Map<string, string>()
  getItem(key: string) {
    return this.values.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.values.set(key, value)
  }
}

class BrokenStorage implements SeenStorage {
  getItem(): string | null {
    throw new Error('denied')
  }
  setItem(): void {
    throw new Error('denied')
  }
}

describe('effectiveInfoPanelMode', () => {
  it('turns a request to hide the panel into the strip while a notice is on screen', () => {
    expect(effectiveInfoPanelMode('hidden', [smoke()])).toBe('strip')
    expect(effectiveInfoPanelMode('hidden', [])).toBe('hidden')
  })

  it('keeps the whole panel, with the strip inside it', () => {
    expect(effectiveInfoPanelMode('full', [smoke()])).toBe('full')
    expect(effectiveInfoPanelMode('full', [])).toBe('full')
  })

  it('has no strip to show without a notice', () => {
    expect(effectiveInfoPanelMode('strip', [])).toBe('hidden')
    expect(effectiveInfoPanelMode('strip', [smoke()])).toBe('strip')
  })
})

describe('applyInfoPanelMode', () => {
  it('hides the panel only in hidden mode, and marks strip mode for the stylesheet', () => {
    const panel = document.createElement('section')
    applyInfoPanelMode(panel, 'hidden', false)
    expect(panel.classList.contains('hidden')).toBe(true)
    expect(panel.classList.contains(INFO_PANEL_STRIP_CLASS)).toBe(false)
    applyInfoPanelMode(panel, 'strip', true)
    expect(panel.classList.contains('hidden')).toBe(false)
    expect(panel.classList.contains(INFO_PANEL_STRIP_CLASS)).toBe(true)
    applyInfoPanelMode(panel, 'full', false)
    expect(panel.classList.contains('hidden')).toBe(false)
    expect(panel.classList.contains(INFO_PANEL_STRIP_CLASS)).toBe(false)
  })

  it('marks a panel showing a notice, and only while it shows', () => {
    const panel = document.createElement('section')
    applyInfoPanelMode(panel, 'full', true)
    expect(panel.classList.contains(INFO_PANEL_NOTICED_CLASS)).toBe(true)
    applyInfoPanelMode(panel, 'hidden', true)
    expect(panel.classList.contains(INFO_PANEL_NOTICED_CLASS)).toBe(false)
    applyInfoPanelMode(panel, 'full', false)
    expect(panel.classList.contains(INFO_PANEL_NOTICED_CLASS)).toBe(false)
  })
})

describe('noticeWordingKey', () => {
  it('changes with the label, the text or the language, and not with the icon', () => {
    const key = noticeWordingKey(GSL)
    expect(noticeWordingKey({ ...GSL, icon: 'info' })).toBe(key)
    expect(noticeWordingKey({ ...GSL, label: 'RESEARCH ONLY' })).not.toBe(key)
    expect(noticeWordingKey({ ...GSL, text: `${GSL.text} ` })).not.toBe(key)
    expect(noticeWordingKey({ ...GSL, lang: 'es' })).not.toBe(key)
    expect(noticeWordingKey({ ...GSL, lang: null })).not.toBe(key)
  })

  it('does not let a field run into the next', () => {
    expect(noticeWordingKey({ ...GSL, label: 'ab', text: 'c' })).not.toBe(noticeWordingKey({ ...GSL, label: 'a', text: 'bc' }))
  })
})

describe('groupNotices', () => {
  it('groups panels sharing a wording, in panel order, without repeating a title', () => {
    const groups = groupNotices([
      { slot: 3, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL },
      { slot: 2, datasetId: 'SMOKE2', title: 'HRRR Smoke', notice: GSL },
      smoke(1),
    ])
    expect(groups.map(g => [g.notice.label, g.slots, g.titles])).toEqual([
      ['RESEARCH PURPOSES ONLY', [1, 2], ['HRRR Smoke']],
      ['Provisional', [3], ['Soil moisture']],
    ])
  })
})

describe('noticesOnScreen', () => {
  const smokeRow = { id: 'SMOKE', title: 'HRRR Smoke', dataNotice: GSL }
  const plain = { id: 'BLUE', title: 'Blue Marble' }

  it("gives each panel's notice, in panel order", () => {
    expect(noticesOnScreen([{ requested: smokeRow, shown: smokeRow }, null, { requested: plain, shown: plain }])).toEqual([
      { slot: 0, datasetId: 'SMOKE', title: 'HRRR Smoke', notice: GSL },
    ])
  })

  it('keeps the notice of a picture still on the globe after a load that failed', () => {
    // Asked for Blue Marble, still showing HRRR Smoke: a failed image
    // load leaves the earlier picture up.
    expect(noticesOnScreen([{ requested: plain, shown: smokeRow }])).toEqual([
      { slot: 0, datasetId: 'SMOKE', title: 'HRRR Smoke', notice: GSL, lingering: true },
    ])
  })

  it('gives both notices while one picture is replacing another, marking the one on its way out', () => {
    const soil = { id: 'SOIL', title: 'Soil moisture', dataNotice: PROVISIONAL }
    expect(noticesOnScreen([{ requested: soil, shown: smokeRow }]).map(n => [n.datasetId, n.lingering ?? false]))
      .toEqual([['SOIL', false], ['SMOKE', true]])
  })

  it('gives the requested notice before any picture has arrived', () => {
    expect(noticesOnScreen([{ requested: smokeRow, shown: null }]).map(n => n.datasetId)).toEqual(['SMOKE'])
  })
})

describe('panelsText', () => {
  it('names no panel in a single-globe layout', () => {
    expect(panelsText([0], 1)).toBeNull()
  })

  it('names one panel or several, counting from 1', () => {
    expect(panelsText([1], 2)).toBe('panel 2')
    expect(panelsText([1, 2], 4)).toBe('panels 2 and 3')
    expect(panelsText([0, 1, 3], 4)).toBe('panels 1, 2, and 4')
  })
})

describe('noticeAnnouncement', () => {
  it('says the full text the first time a page meets a wording, the label after', () => {
    expect(announcementText(noticeAnnouncement(smoke(), new Set()))).toBe(`HRRR Smoke has a notice: ${GSL.text}`)
    expect(announcementText(noticeAnnouncement(smoke(), new Set([noticeWordingKey(GSL)]))))
      .toBe('HRRR Smoke has a notice: RESEARCH PURPOSES ONLY')
  })

  it("reads the operator's words in the notice's language, the sentence in the page's", () => {
    const spanish = { ...smoke(), notice: { ...GSL, label: 'SOLO INVESTIGACIÓN', text: 'Solo para investigación.', lang: 'es' } }
    expect(noticeAnnouncement(spanish, new Set())).toEqual([
      'HRRR Smoke has a notice: ',
      { text: 'Solo para investigación.', lang: 'es' },
    ])
    expect(noticeAnnouncement(spanish, new Set([noticeWordingKey(spanish.notice)]))).toEqual([
      'HRRR Smoke has a notice: ',
      { text: 'SOLO INVESTIGACIÓN', lang: 'es' },
    ])
    // No language declared: one line in the page's voice.
    expect(noticeAnnouncement({ ...smoke(), notice: { ...GSL, lang: null } }, new Set()))
      .toBe(`HRRR Smoke has a notice: ${GSL.text}`)
  })

  it("still says the operator's words when a translation lost or repeated their placeholder", () => {
    // Nothing in the locale pipeline holds a translation to its
    // placeholders, and the full text is said once a page.
    expect(withOperatorRun('{title} has a notice.', 'text', { title: 'HRRR Smoke' }, 'Words.', 'es'))
      .toEqual(['HRRR Smoke has a notice. ', { text: 'Words.', lang: 'es' }])
    expect(withOperatorRun('{title} has a notice.', 'text', { title: 'HRRR Smoke' }, 'Words.', null))
      .toBe('HRRR Smoke has a notice. Words.')
    expect(withOperatorRun('{text} ({title}): {text}', 'text', { title: 'HRRR Smoke' }, 'Words.', 'es'))
      .toEqual([{ text: 'Words.', lang: 'es' }, ' (HRRR Smoke): ', { text: 'Words.', lang: 'es' }])
  })

  it('never takes a title for the place the words go', () => {
    expect(withOperatorRun('{title}: {text}', 'text', { title: 'A {text} B\u0000' }, 'Words.', 'es'))
      .toEqual(['A {text} B\u0000: ', { text: 'Words.', lang: 'es' }])
  })

  it("names a notice without a label by the app's default, in the page's language", () => {
    const entry = { ...smoke(), notice: { ...GSL, label: null, lang: 'fr' } }
    expect(noticeAnnouncement(entry, new Set([noticeWordingKey(entry.notice)]))).toBe('HRRR Smoke has a notice: Data notice')
  })
})

describe('noticeDirection', () => {
  it("runs a notice the way its declared language does, whatever letter it opens with", () => {
    expect(noticeDirection('ar')).toBe('rtl')
    expect(noticeDirection('he-IL')).toBe('rtl')
    expect(noticeDirection('fa')).toBe('rtl')
    expect(noticeDirection('aii-Syrn')).toBe('rtl')
    const arabic = operatorText(document, 'p', 'x', 'HRRR-Smoke للأغراض البحثية فقط.', 'ar')
    expect(arabic.getAttribute('dir')).toBe('rtl')
  })

  it('leaves the words to set it otherwise, since a notice saved without a language is stored as en', () => {
    expect(noticeDirection('en')).toBe('auto')
    expect(noticeDirection('es-419')).toBe('auto')
    expect(noticeDirection('und')).toBe('auto')
    const hebrew = operatorText(document, 'p', 'x', 'למטרות מחקר בלבד.', 'en')
    expect(hebrew.getAttribute('dir')).toBe('auto')
    expect(noticeDirection(null)).toBe('auto')
    expect(noticeDirection('not a tag!')).toBe('auto')
  })
})

describe('createSeenMemory', () => {
  it('remembers a wording across pages through storage', () => {
    const storage = new MemoryStorage()
    createSeenMemory(storage).mark(['abc'])
    expect(createSeenMemory(storage).has('abc')).toBe(true)
    expect(createSeenMemory(storage).has('def')).toBe(false)
  })

  it('keeps what the page has seen when storage refuses, and only for the page', () => {
    const memory = createSeenMemory(new BrokenStorage())
    expect(memory.has('abc')).toBe(false)
    memory.mark(['abc'])
    expect(memory.has('abc')).toBe(true)
    expect(createSeenMemory(new BrokenStorage()).has('abc')).toBe(false)
  })

  it('reads a stored value that is not a list as nothing seen', () => {
    const storage = new MemoryStorage()
    storage.setItem(DATA_NOTICE_SEEN_STORAGE_KEY, '{"abc":true}')
    expect(createSeenMemory(storage).has('abc')).toBe(false)
  })

  it('keeps the most recent wordings, without duplicates', () => {
    const storage = new MemoryStorage()
    const memory = createSeenMemory(storage)
    for (let i = 0; i < 250; i++) memory.mark([`k${i}`])
    memory.mark(['k249'])
    const stored = JSON.parse(storage.getItem(DATA_NOTICE_SEEN_STORAGE_KEY)!) as string[]
    expect(stored).toHaveLength(200)
    expect(new Set(stored).size).toBe(200)
    expect(createSeenMemory(storage).has('k0')).toBe(false)
    expect(createSeenMemory(storage).has('k249')).toBe(true)
  })
})

describe('createDataNoticeStrip', () => {
  let storage: MemoryStorage
  let said: string[]
  /** How many lines each announcement carried. */
  let calls: number[]
  const hear = (lines: readonly Announcement[]) => {
    calls.push(lines.length)
    said.push(...lines.map(announcementText))
  }

  beforeEach(() => {
    storage = new MemoryStorage()
    said = []
    calls = []
    document.body.replaceChildren()
  })

  const make = () => {
    const strip = createDataNoticeStrip({ storage, announce: hear })
    const panel = document.createElement('section')
    panel.id = 'info-panel'
    const header = document.createElement('div')
    header.id = 'info-header'
    panel.append(header)
    mountDataNoticeStrip(panel, strip)
    document.body.append(panel)
    return { strip, panel }
  }
  const button = (strip: ReturnType<typeof createDataNoticeStrip>) =>
    strip.element.querySelector<HTMLButtonElement>('button.data-notice-toggle')!
  const text = (strip: ReturnType<typeof createDataNoticeStrip>) =>
    strip.element.querySelector<HTMLElement>(`#${DATA_NOTICE_TEXT_ID}`)!

  it('mounts as the first child of the info panel, before the header, once', () => {
    const { strip, panel } = make()
    mountDataNoticeStrip(panel, strip)
    expect(panel.firstElementChild).toBe(strip.element)
    expect(panel.querySelectorAll('#data-notice')).toHaveLength(1)
  })

  it('shows nothing without a notice, or with the panel hidden', () => {
    const { strip } = make()
    strip.update({ notices: [], panelCount: 1, mode: 'full' })
    expect(strip.element.classList.contains('hidden')).toBe(true)
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'hidden' })
    expect(strip.element.classList.contains('hidden')).toBe(true)
    expect(said).toEqual([])
  })

  it('opens on first contact, says the notice in full, and remembers the wording', () => {
    const { strip } = make()
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    expect(strip.element.classList.contains('hidden')).toBe(false)
    expect(strip.expanded).toBe(true)
    expect(button(strip).getAttribute('aria-expanded')).toBe('true')
    expect(text(strip).hidden).toBe(false)
    expect(text(strip).textContent).toBe(GSL.text)
    expect(said).toEqual([`HRRR Smoke has a notice: ${GSL.text}`])

    // A later page with the same storage meets it compact.
    const again = createDataNoticeStrip({ storage, announce: () => {} })
    again.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    expect(again.expanded).toBe(false)
    expect(text(again).hidden).toBe(true)
  })

  it('opens again for a reworded notice', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    const { strip } = make()
    strip.update({ notices: [{ ...smoke(), notice: { ...GSL, text: `${GSL.text} Updated.` } }], panelCount: 1, mode: 'full' })
    expect(strip.expanded).toBe(true)
  })

  it('opens on every page when storage refuses', () => {
    for (let page = 0; page < 2; page++) {
      const strip = createDataNoticeStrip({ storage: new BrokenStorage(), announce: () => {} })
      strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
      expect(strip.expanded).toBe(true)
    }
  })

  it('names the button by its label and action, and writes the operator words as written', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    const { strip } = make()
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    const b = button(strip)
    // Every visible word, in order (WCAG 2.5.3), with no stray spaces.
    expect(b.getAttribute('aria-label')).toBe('RESEARCH PURPOSES ONLY. Read full notice')
    expect(b.textContent).toBe('RESEARCH PURPOSES ONLYRead full notice▸')
    expect(b.getAttribute('aria-controls')).toBe(DATA_NOTICE_TEXT_ID)
    const label = b.querySelector<HTMLElement>('.data-notice-label')!
    expect(label.getAttribute('lang')).toBe('en')
    expect(label.getAttribute('dir')).toBe('auto')
    expect(b.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true')
    expect(b.querySelector('.data-notice-action-arrow')!.getAttribute('aria-hidden')).toBe('true')
    const body = text(strip).querySelector<HTMLElement>('.data-notice-body')!
    expect(body.textContent).toBe(GSL.text)
    expect(body.getAttribute('lang')).toBe('en')
  })

  it('writes lang="" for a notice without a language', () => {
    const { strip } = make()
    strip.update({ notices: [{ ...smoke(), notice: { ...GSL, lang: null } }], panelCount: 1, mode: 'full' })
    expect(button(strip).querySelector('.data-notice-label')!.getAttribute('lang')).toBe('')
    expect(text(strip).querySelector('.data-notice-body')!.getAttribute('lang')).toBe('')
  })

  it("writes the app's default label for a notice without one, in the page's language", () => {
    const { strip } = make()
    strip.update({ notices: [{ ...smoke(), notice: { ...GSL, label: null, lang: 'fr' } }], panelCount: 1, mode: 'full' })
    const label = button(strip).querySelector<HTMLElement>('.data-notice-label')!
    expect(label.textContent).toBe('Data notice')
    expect(label.hasAttribute('lang')).toBe(false)
    expect(text(strip).querySelector('.data-notice-body')!.getAttribute('lang')).toBe('fr')
  })

  it('never writes markup from the operator', () => {
    const { strip } = make()
    const notice = { ...GSL, label: '<img src=x onerror=alert(1)>', text: '<b>bold</b>' }
    strip.update({ notices: [{ ...smoke(), notice }], panelCount: 1, mode: 'full' })
    expect(strip.element.querySelector('img, b')).toBeNull()
    expect(button(strip).querySelector('.data-notice-label')!.textContent).toBe(notice.label)
  })

  it('puts the dataset in the name when the header is hidden', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    const { strip } = make()
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'strip' })
    expect(button(strip).getAttribute('aria-label')).toBe('RESEARCH PURPOSES ONLY, for HRRR Smoke. Read full notice')
  })

  it('toggles in place, keeping focus on the button, without reaching the header', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    const { strip, panel } = make()
    let headerClicks = 0
    let documentClicks = 0
    panel.querySelector('#info-header')!.addEventListener('click', () => headerClicks++)
    const onDocument = () => documentClicks++
    document.addEventListener('click', onDocument)
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    const b = button(strip)
    b.focus()
    b.click()
    expect(strip.expanded).toBe(true)
    expect(b.textContent).toContain('Hide full notice')
    expect(b.getAttribute('aria-label')).toBe('RESEARCH PURPOSES ONLY. Hide full notice')
    expect(document.activeElement).toBe(b)
    b.click()
    expect(strip.expanded).toBe(false)
    // The header is a sibling; the page still hears the click, so an
    // open Tools menu closes on it as on any click outside.
    expect(headerClicks).toBe(0)
    expect(documentClicks).toBe(2)
    document.removeEventListener('click', onDocument)
  })

  it('keeps the same button, focus and expansion through a repaint, and says nothing', () => {
    const { strip } = make()
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    const b = button(strip)
    b.focus()
    said = []
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'strip' })
    expect(button(strip)).toBe(b)
    expect(document.activeElement).toBe(b)
    expect(strip.expanded).toBe(true)
    expect(said).toEqual([])
  })

  it('says a returning wording by its label when another dataset brings it on screen', () => {
    const { strip } = make()
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    strip.update({ notices: [], panelCount: 1, mode: 'hidden' })
    strip.update({ notices: [{ ...smoke(), datasetId: 'SMOKE2', title: 'HRRR Smoke, 48 h' }], panelCount: 1, mode: 'full' })
    expect(said).toEqual([`HRRR Smoke has a notice: ${GSL.text}`, 'HRRR Smoke, 48 h has a notice: RESEARCH PURPOSES ONLY'])
  })

  it('holds what comes on screen, and says it on release in panel order', () => {
    const { strip } = make()
    strip.holdAnnouncements()
    const soil: PanelNotice = { slot: 0, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL }
    strip.update({ notices: [smoke(1)], panelCount: 2, mode: 'full' })
    strip.update({ notices: [smoke(1), soil], panelCount: 2, mode: 'full' })
    expect(said).toEqual([])
    strip.releaseAnnouncements()
    expect(said).toEqual([
      `Soil moisture has a notice: ${PROVISIONAL.text}`,
      `HRRR Smoke has a notice: ${GSL.text}`,
    ])
    // One announcement of two lines: said beside the first-launch
    // privacy notice, four of these pushed that out of the announcer.
    expect(calls).toEqual([2])
    // Released once: a repaint after says nothing more.
    strip.releaseAnnouncements()
    strip.update({ notices: [smoke(1), soil], panelCount: 2, mode: 'full' })
    expect(said).toHaveLength(2)
  })

  it('says notices that arrive together as one announcement, a wording in full once', () => {
    const { strip } = make()
    const panels: PanelNotice[] = [0, 1, 2, 3].map(slot => ({ ...smoke(slot), datasetId: `SMOKE${slot}`, title: `HRRR Smoke ${slot + 1}` }))
    strip.update({ notices: panels, panelCount: 4, mode: 'full' })
    expect(calls).toEqual([4])
    expect(said[0]).toBe(`HRRR Smoke 1 has a notice: ${GSL.text}`)
    expect(said.slice(1)).toEqual([2, 3, 4].map(n => `HRRR Smoke ${n} has a notice: RESEARCH PURPOSES ONLY`))
  })

  it('says a dataset on several panels once', () => {
    const { strip } = make()
    strip.update({ notices: [smoke(0), smoke(1), smoke(2), smoke(3)], panelCount: 4, mode: 'full' })
    expect(said).toEqual([`HRRR Smoke has a notice: ${GSL.text}`])
  })

  it('stays open on first contact as the picture it was loaded over leaves', () => {
    // Panel 1 shows HRRR Smoke, already seen; the visitor loads soil
    // moisture, which this browser has not met. Its picture lands
    // after the load starts, and the smoke picture leaves then.
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    const { strip } = make()
    const soil: PanelNotice = { slot: 0, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL }
    const lingering: PanelNotice = { ...smoke(), lingering: true }
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    expect(strip.expanded).toBe(false)
    strip.update({ notices: [soil, lingering], panelCount: 1, mode: 'full' })
    expect(strip.expanded).toBe(true)
    strip.update({ notices: [soil], panelCount: 1, mode: 'full' })
    expect(strip.expanded).toBe(true)
  })

  it('says nothing and decides nothing for a superseded picture that paints late', () => {
    // Smoke is on screen; the visitor asks for soil moisture, then for
    // a third dataset before soil moisture's picture arrives. That
    // picture paints anyway, late, while the third is still loading.
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    const { strip } = make()
    const soil: PanelNotice = { slot: 0, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL }
    const draft: DataNotice = { label: 'Draft', text: 'A draft product.', lang: 'en', icon: 'notice' }
    const third: PanelNotice = { slot: 0, datasetId: 'DRAFT', title: 'Draft winds', notice: draft }
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    strip.update({ notices: [soil, { ...smoke(), lingering: true }], panelCount: 1, mode: 'full' })
    strip.update({ notices: [third, { ...smoke(), lingering: true }], panelCount: 1, mode: 'full' })
    expect(strip.expanded).toBe(true)
    said = []
    strip.update({ notices: [third, { ...soil, lingering: true }], panelCount: 1, mode: 'full' })
    expect(said).toEqual([])
    expect(strip.expanded).toBe(true)
    expect(button(strip).getAttribute('aria-label')).toContain('Provisional, for Soil moisture')
  })

  it('names each dataset while a picture lingers under another\'s header', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL), noticeWordingKey(PROVISIONAL)])
    const { strip } = make()
    const soil: PanelNotice = { slot: 0, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL }
    strip.update({ notices: [soil, { ...smoke(), lingering: true }], panelCount: 1, mode: 'full' })
    expect(button(strip).getAttribute('aria-label'))
      .toBe('Provisional, for Soil moisture. RESEARCH PURPOSES ONLY, for HRRR Smoke. Read full notice')
    // On screen too, after each label: the header names Soil moisture
    // and would otherwise be taken to describe the smoke picture.
    expect([...button(strip).querySelectorAll('.data-notice-label-item')].map(i => i.textContent))
      .toEqual(['Provisional , ·\u00a0for Soil moisture', 'RESEARCH PURPOSES ONLY , ·\u00a0for HRRR Smoke'])
    button(strip).click()
    expect([...text(strip).querySelectorAll('.data-notice-entry-head')].map(h => h.textContent))
      .toEqual(['Provisional , ·\u00a0for Soil moisture', 'RESEARCH PURPOSES ONLY , ·\u00a0for HRRR Smoke'])
    expect(text(strip).querySelectorAll('.data-notice-entry-head .data-notice-dataset')).toHaveLength(2)
    // Once the picture it describes is the one on screen, the header
    // names it again and the strip does not repeat it.
    strip.update({ notices: [soil], panelCount: 1, mode: 'full' })
    expect(button(strip).getAttribute('aria-label')).toBe('Provisional. Hide full notice')
    expect(strip.element.querySelector('.data-notice-dataset')).toBeNull()
  })

  it('isolates each title it shows, so one in the other direction keeps its order', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    const { strip } = make()
    const season: PanelNotice = { slot: 1, datasetId: 'SEASON', title: '2024 Atlantic Hurricane Season', notice: GSL }
    strip.update({ notices: [{ ...smoke(), lingering: true }, { ...season, lingering: true }], panelCount: 2, mode: 'full' })
    const shown = button(strip).querySelector('.data-notice-dataset')!
    expect([...shown.querySelectorAll('bdi')].map(b => b.textContent))
      .toEqual(['HRRR Smoke', '2024 Atlantic Hurricane Season'])
    // The joining words stay outside the isolates, in the sentence.
    expect(shown.textContent).toBe(', ·\u00a0for HRRR Smoke and 2024 Atlantic Hurricane Season')
    // The name reads the same words, unmarked.
    expect(button(strip).getAttribute('aria-label')).toContain('for HRRR Smoke and 2024 Atlantic Hurricane Season')
  })

  it('writes on screen the joining words the name says, which a language can choose by the next word', async () => {
    // Spanish joins with "e" before a word opening with an "i" sound,
    // and "y" otherwise: joined around a placeholder, the screen read
    // "y Islandia" while the name read "e Islandia".
    await setLocale('es')
    try {
      createSeenMemory(storage).mark([noticeWordingKey(GSL)])
      const { strip } = make()
      const iceland: PanelNotice = { slot: 1, datasetId: 'ICELAND', title: 'Islandia', notice: GSL }
      strip.update({ notices: [{ ...smoke(), lingering: true }, { ...iceland, lingering: true }], panelCount: 2, mode: 'full' })
      const shown = button(strip).querySelector('.data-notice-dataset')!
      expect([...shown.querySelectorAll('bdi')].map(b => b.textContent)).toEqual(['HRRR Smoke', 'Islandia'])
      expect(shown.textContent).toContain('HRRR Smoke e Islandia')
      expect(button(strip).getAttribute('aria-label')).toContain('HRRR Smoke e Islandia')
    } finally {
      await setLocale('en')
    }
  })

  it('keeps right-to-left joining words outside the isolates', () => {
    // Arabic writes its "and" against the next item, with no space:
    // it belongs to the sentence, and inside a left-to-right title's
    // isolate it would be laid out on the wrong side.
    __installMessagesForTests('ar', {})
    try {
      createSeenMemory(storage).mark([noticeWordingKey(GSL)])
      const { strip } = make()
      const iceland: PanelNotice = { slot: 1, datasetId: 'ICELAND', title: 'Islandia', notice: GSL }
      strip.update({ notices: [{ ...smoke(), lingering: true }, { ...iceland, lingering: true }], panelCount: 2, mode: 'full' })
      const shown = button(strip).querySelector('.data-notice-dataset')!
      expect([...shown.querySelectorAll('bdi')].map(b => b.textContent)).toEqual(['HRRR Smoke', 'Islandia'])
      const list = formatList(['HRRR Smoke', 'Islandia'])
      expect(shown.textContent).toContain(list)
      expect(button(strip).getAttribute('aria-label')).toContain(list)
    } finally {
      __resetI18nForTests()
    }
  })

  it('still names the titles where a translation lost its placeholder, and at each place it repeats one', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    for (const [template, said] of [
      ['dataset:', 'dataset: HRRR Smoke'],
      ['{title} ({title})', 'HRRR Smoke (HRRR Smoke)'],
    ] as const) {
      __installMessagesForTests('en', { 'dataNotice.forDataset': template })
      try {
        const { strip } = make()
        strip.update({ notices: [{ ...smoke(), lingering: true }], panelCount: 2, mode: 'full' })
        const shown = button(strip).querySelector('.data-notice-dataset')!
        expect(shown.textContent).toContain(said)
        expect(button(strip).getAttribute('aria-label')).toContain(said)
        expect(shown.querySelectorAll('bdi')).toHaveLength(said.split('HRRR Smoke').length - 1)
        document.body.replaceChildren()
      } finally {
        __resetI18nForTests()
      }
    }
  })

  it('shows a title whole that holds the characters used to place the list', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    const { strip } = make()
    const odd: PanelNotice = { slot: 1, datasetId: 'ODD', title: 'A\uE000\uE001B', notice: GSL }
    strip.update({ notices: [{ ...odd, lingering: true }], panelCount: 2, mode: 'full' })
    const shown = button(strip).querySelector('.data-notice-dataset')!
    expect([...shown.querySelectorAll('bdi')].map(b => b.textContent)).toEqual(['A\uE000\uE001B'])
  })

  it('keeps the dataset for screen readers alone in a strip, where no header names another', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL), noticeWordingKey(PROVISIONAL)])
    const { strip } = make()
    const soil: PanelNotice = { slot: 0, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL }
    strip.update({ notices: [soil, { ...smoke(), lingering: true }], panelCount: 1, mode: 'strip' })
    expect(button(strip).getAttribute('aria-label'))
      .toBe('Provisional, for Soil moisture. RESEARCH PURPOSES ONLY, for HRRR Smoke. Read full notice')
    expect(strip.element.querySelector('.data-notice-dataset')).toBeNull()
    button(strip).click()
    expect([...text(strip).querySelectorAll('.data-notice-entry-head .sr-only')].map(s => s.textContent))
      .toEqual([', for Soil moisture', ', for HRRR Smoke'])
  })

  it('names the dataset as soon as its picture starts to linger', () => {
    // A load that brings no notice of its own: the smoke picture's
    // notice is unchanged in every other way, and still has to be
    // named once the header stops describing it.
    createSeenMemory(storage).mark([noticeWordingKey(GSL)])
    const { strip } = make()
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    expect(button(strip).getAttribute('aria-label')).toBe('RESEARCH PURPOSES ONLY. Read full notice')
    expect(button(strip).querySelector('.data-notice-dataset')).toBeNull()
    strip.update({ notices: [{ ...smoke(), lingering: true }], panelCount: 1, mode: 'full' })
    expect(button(strip).getAttribute('aria-label')).toBe('RESEARCH PURPOSES ONLY, for HRRR Smoke. Read full notice')
    expect(button(strip).querySelector('.data-notice-dataset')!.textContent).toBe(', ·\u00a0for HRRR Smoke')
  })

  it('tells the page when the visitor opens or closes the text, never when it opens itself', () => {
    const toggles: boolean[] = []
    const strip = createDataNoticeStrip({ storage, announce: hear, onToggle: (open) => toggles.push(open) })
    // A first contact opens the text by itself.
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    expect(strip.expanded).toBe(true)
    expect(toggles).toEqual([])
    button(strip).click()
    button(strip).click()
    expect(toggles).toEqual([false, true])
  })

  it('runs what waits on the held notice after the notice is said', () => {
    const order: string[] = []
    const strip = createDataNoticeStrip({
      storage,
      announce: (lines) => order.push(...lines.map(announcementText)),
      held: true,
    })
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    strip.afterRelease(() => order.push('after'))
    expect(order).toEqual([])
    strip.releaseAnnouncements()
    expect(order).toHaveLength(2)
    expect(order[0]).toContain('HRRR Smoke has a notice')
    expect(order[1]).toBe('after')
    // Run once: a later release says nothing more of it.
    strip.releaseAnnouncements()
    expect(order).toHaveLength(2)
  })

  it('runs the rest of what waits when one of them throws, and logs it', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const strip = createDataNoticeStrip({ storage, announce: hear, held: true })
    const ran = vi.fn()
    strip.afterRelease(() => { throw new Error('boom') })
    strip.afterRelease(ran)
    expect(() => strip.releaseAnnouncements()).not.toThrow()
    expect(ran).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledOnce()
    // Run at once when nothing is held, it is logged the same way.
    expect(() => strip.afterRelease(() => { throw new Error('boom') })).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('runs what waits at once when nothing is held', () => {
    const strip = createDataNoticeStrip({ storage, announce: hear })
    const ran = vi.fn()
    strip.afterRelease(ran)
    expect(ran).toHaveBeenCalledOnce()
  })

  it('remembers a held wording as seen only once the screen lifts on it', () => {
    const key = noticeWordingKey(GSL)
    const strip = createDataNoticeStrip({ storage, announce: hear, held: true })
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    expect(strip.expanded).toBe(true)
    expect(createSeenMemory(storage).has(key)).toBe(false)
    strip.releaseAnnouncements()
    expect(createSeenMemory(storage).has(key)).toBe(true)
  })

  it('does not remember a wording that came and went while held', () => {
    const strip = createDataNoticeStrip({ storage, announce: hear, held: true })
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    strip.update({ notices: [{ slot: 0, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL }], panelCount: 1, mode: 'full' })
    strip.releaseAnnouncements()
    const memory = createSeenMemory(storage)
    expect(memory.has(noticeWordingKey(GSL))).toBe(false)
    expect(memory.has(noticeWordingKey(PROVISIONAL))).toBe(true)
    // So a later page meets it open.
    const later = createDataNoticeStrip({ storage, announce: () => {} })
    later.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    expect(later.expanded).toBe(true)
  })

  it('says nothing on release for a dataset that came and went while held', () => {
    const strip = createDataNoticeStrip({ storage, announce: hear, held: true })
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    strip.update({ notices: [], panelCount: 1, mode: 'full' })
    strip.releaseAnnouncements()
    expect(said).toEqual([])
    // Never said, so in full when it does come on screen unheld.
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    expect(said).toEqual([`HRRR Smoke has a notice: ${GSL.text}`])
  })

  it('closes when the wordings on screen change to ones already seen', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL), noticeWordingKey(PROVISIONAL)])
    const { strip } = make()
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    button(strip).click()
    expect(strip.expanded).toBe(true)
    strip.update({ notices: [{ slot: 0, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL }], panelCount: 1, mode: 'full' })
    expect(strip.expanded).toBe(false)
  })

  it('moves focus from the text it closes to the button', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL), noticeWordingKey(PROVISIONAL)])
    const { strip } = make()
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    button(strip).click()
    text(strip).tabIndex = 0
    text(strip).focus()
    expect(document.activeElement).toBe(text(strip))
    strip.update({ notices: [{ slot: 0, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL }], panelCount: 1, mode: 'full' })
    expect(strip.expanded).toBe(false)
    expect(document.activeElement).toBe(button(strip))
  })

  it('groups panels in a multi-globe layout, one line a wording, each naming its panels', () => {
    createSeenMemory(storage).mark([noticeWordingKey(GSL), noticeWordingKey(PROVISIONAL)])
    const { strip } = make()
    strip.update({
      notices: [smoke(1), { ...smoke(2), datasetId: 'SMOKE2' }, { slot: 3, datasetId: 'SOIL', title: 'Soil moisture', notice: PROVISIONAL }],
      panelCount: 4,
      mode: 'full',
    })
    expect(button(strip).getAttribute('aria-label'))
      .toBe('RESEARCH PURPOSES ONLY, panels 2 and 3. Provisional, panel 4. Read full notice')
    const items = [...button(strip).querySelectorAll('.data-notice-label-item')]
    // "· panels 2 and 3" wraps as one phrase, the dot with it.
    expect(items.map(i => i.querySelector('.data-notice-panels')!.textContent)).toEqual([', · panels 2 and 3', ', · panel 4'])
    expect(items.map(i => i.textContent)).toEqual(['RESEARCH PURPOSES ONLY , · panels 2 and 3', 'Provisional , · panel 4'])
    const heads = [...text(strip).querySelectorAll('.data-notice-entry-head')].map(h => h.textContent)
    expect(heads).toEqual(['RESEARCH PURPOSES ONLY , · panels 2 and 3', 'Provisional , · panel 4'])
    expect([...text(strip).querySelectorAll('.data-notice-body')].map(b => b.textContent)).toEqual([GSL.text, PROVISIONAL.text])
  })

  it('heads no text with the label the button above already gives, for one wording', () => {
    const { strip } = make()
    strip.update({ notices: [smoke(0), { ...smoke(1), datasetId: 'SMOKE2' }], panelCount: 2, mode: 'full' })
    expect(button(strip).textContent).toContain('panels 1 and 2')
    expect(text(strip).querySelector('.data-notice-entry-head')).toBeNull()
    expect(text(strip).textContent).toBe(GSL.text)
  })

  it('makes the text a named, focusable region only when it scrolls', async () => {
    const { strip } = make()
    const t = text(strip)
    Object.defineProperty(t, 'scrollHeight', { configurable: true, get: () => 400 })
    Object.defineProperty(t, 'clientHeight', { configurable: true, get: () => 120 })
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    await new Promise(r => requestAnimationFrame(() => r(null)))
    expect(t.tabIndex).toBe(0)
    expect(t.getAttribute('role')).toBe('region')
    expect(t.getAttribute('aria-label')).toBe('Full notice text')

    Object.defineProperty(t, 'scrollHeight', { configurable: true, get: () => 100 })
    button(strip).click()
    button(strip).click()
    await new Promise(r => requestAnimationFrame(() => r(null)))
    expect(t.hasAttribute('tabindex')).toBe(false)
    expect(t.hasAttribute('role')).toBe(false)
  })

  it('hands focus in the text to the button when the text stops scrolling', async () => {
    const { strip } = make()
    const t = text(strip)
    Object.defineProperty(t, 'scrollHeight', { configurable: true, get: () => 400 })
    Object.defineProperty(t, 'clientHeight', { configurable: true, get: () => 120 })
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    await new Promise(r => requestAnimationFrame(() => r(null)))
    t.focus()
    expect(document.activeElement).toBe(t)

    // A wider window: the same notice, re-checked, now fits.
    Object.defineProperty(t, 'scrollHeight', { configurable: true, get: () => 100 })
    strip.update({ notices: [smoke()], panelCount: 1, mode: 'full' })
    await new Promise(r => requestAnimationFrame(() => r(null)))
    expect(t.hasAttribute('tabindex')).toBe(false)
    expect(document.activeElement).toBe(button(strip))
  })
})

describe('catalog markers', () => {
  it("names a dataset with its notice's label, and alone without one", () => {
    expect(titleWithNotice('HRRR Smoke', GSL)).toBe('HRRR Smoke, notice: RESEARCH PURPOSES ONLY')
    expect(titleWithNotice('HRRR Smoke', { ...GSL, label: null })).toBe('HRRR Smoke, notice: Data notice')
    expect(titleWithNotice('Sea Surface Temperature', undefined)).toBe('Sea Surface Temperature')
  })

  it('writes the marker and full text as text, in the notice\'s language', () => {
    const hostile: DataNotice = { label: '<img src=x onerror=alert(1)>', text: '<b>bold</b> & "quoted"', lang: 'es', icon: 'notice' }
    const host = document.createElement('div')
    host.innerHTML = noticeMarkerHtml(hostile, 'browse-card-notice') + noticeTextHtml(hostile, 'browse-card-notice-text')
    expect(host.querySelector('img, b')).toBeNull()
    const marker = host.querySelector('.browse-card-notice')!
    expect(marker.classList.contains('data-notice-marker')).toBe(true)
    expect(marker.querySelector('svg.data-notice-icon--notice')!.getAttribute('aria-hidden')).toBe('true')
    const label = marker.querySelector('.data-notice-label')!
    expect(label.textContent).toBe(hostile.label)
    expect(label.getAttribute('lang')).toBe('es')
    expect(label.getAttribute('dir')).toBe('auto')
    const text = host.querySelector('.browse-card-notice-text')!
    expect(text.textContent).toBe(hostile.text)
    expect(text.getAttribute('lang')).toBe('es')
  })
})

describe('nothing else hides the info panel', () => {
  // The strip is the info panel's child, so anything that hides the
  // panel hides a notice. Every caller asks `applyInfoPanelMode`, after
  // `effectiveInfoPanelMode`, and this holds the eighth call site,
  // written by someone who never read the plan, to the same rule.
  const SRC = resolve(__dirname, '..')
  const files: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (/\.ts$/.test(name) && !/\.test\.ts$|\.d\.ts$/.test(name)) files.push(path)
    }
  }
  walk(SRC)

  const PANEL_LOOKUP = /(?:getElementById\(\s*['"]info-panel['"]\s*\)|querySelector(?:All)?\(\s*['"]#info-panel['"]\s*\))/
  const HIDES = /\.classList\.(?:add|toggle)\(\s*['"]hidden['"]|\.hidden\s*=|\.style\.(?:display|visibility)\s*=|setAttribute\(\s*['"](?:hidden|aria-hidden)['"]/

  it('finds the source to check', () => {
    expect(files.some(f => f.endsWith('main.ts'))).toBe(true)
    expect(files.length).toBeGreaterThan(100)
  })

  it('has no code but applyInfoPanelMode hiding #info-panel', () => {
    const offenders: string[] = []
    for (const file of files) {
      const rel = relative(SRC, file)
      if (rel === 'ui/dataNoticeUI.ts') continue
      const source = readFileSync(file, 'utf8')
      if (!PANEL_LOOKUP.test(source)) continue
      const lines = source.split('\n')
      // Names bound to the panel in this file.
      const names = new Set<string>()
      for (const line of lines) {
        const m = line.match(/(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*(?:document\.)?(?:getElementById\(\s*['"]info-panel['"]|querySelector\(\s*['"]#info-panel['"])/)
        if (m) names.add(m[1])
      }
      lines.forEach((line, i) => {
        const direct = PANEL_LOOKUP.test(line) && HIDES.test(line)
        const viaName = [...names].some(n => new RegExp(`\\b${n}\\??(?:${HIDES.source})`).test(line))
        if (direct || viaName) offenders.push(`${rel}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(offenders).toEqual([])
  })
})

describe('every caller that hides the info panel', () => {
  // The plan's table ("Everything else that hides the info panel"), one
  // row a situation: who asks, what they ask, and what is shown. Each
  // row is held twice, to the rule and to `main.ts` still asking it.
  const MAIN = readFileSync(resolve(__dirname, '..', 'main.ts'), 'utf8')
  /**
   * A method's body, from its signature to the brace that closes it at
   * the class's indentation. Read by indentation rather than by the
   * next method's header, so a comment or a getter between two methods
   * cannot end one early or join two.
   */
  const methodBody = (name: string): string => {
    const start = MAIN.search(new RegExp(`\\n  private (?:async )?${name}\\(`))
    if (start < 0) return ''
    const end = MAIN.indexOf('\n  }\n', start + 1)
    return end < 0 ? '' : MAIN.slice(start + 1, end + 4)
  }
  // `asks` is the call each method makes, argument included: a caller
  // that started asking for 'full' where it hid the panel would pass
  // the rule's check and still be wrong.
  const HIDE = /this\.setInfoPanelMode\('hidden'\)/
  const ROWS: Array<{ callers: string[]; when: string; asks: RegExp; requested: InfoPanelMode; notices: PanelNotice[]; shown: InfoPanelMode }> = [
    { callers: ['loadDatasetForTour', 'runTourFromFile'], when: 'a tour runs at 768 px or less', asks: HIDE, requested: 'hidden', notices: [smoke()], shown: 'strip' },
    { callers: ['applyDatasetInfoVisibility'], when: 'Dataset info is off', asks: /this\.setInfoPanelMode\([^)]*this\.viewPrefs\.infoPanelVisible[^)]*\? 'full' : 'hidden'\)/, requested: 'hidden', notices: [smoke()], shown: 'strip' },
    { callers: ['renderInfoPanel', 'onViewportPrimaryChange'], when: "the described panel is empty and another panel's dataset has a notice", asks: HIDE, requested: 'hidden', notices: [smoke(1)], shown: 'strip' },
    { callers: ['unloadForTour', 'goHome'], when: 'everything is unloaded', asks: HIDE, requested: 'hidden', notices: [], shown: 'hidden' },
  ]

  it('reads whole methods out of main.ts', () => {
    // The extraction is what every row stands on: a body cut short
    // would let a row pass on a call it never reached.
    const body = methodBody('setInfoPanelMode')
    expect(body).toMatch(/^  private setInfoPanelMode\(/)
    expect(body).toMatch(/applyInfoPanelMode\(/)
    expect(body.trimEnd().endsWith('}')).toBe(true)
  })

  for (const row of ROWS) {
    it(`${row.callers.join(', ')}: when ${row.when}, shows ${row.shown}`, () => {
      expect(effectiveInfoPanelMode(row.requested, row.notices)).toBe(row.shown)
      for (const caller of row.callers) {
        const body = methodBody(caller)
        expect(body, `${caller} in main.ts`).not.toBe('')
        expect(body, `${caller} asks setInfoPanelMode for '${row.requested}'`).toMatch(row.asks)
      }
    })
  }
})

describe('watchTourDock', () => {
  const box = (top: number, height: number) =>
    ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
  const root = document.documentElement.style
  let stop: (() => void) | null = null

  beforeEach(() => {
    document.body.innerHTML = '<div id="tour-controls"></div><div id="playback-controls"></div><section id="info-panel"></section>'
    vi.spyOn(document.getElementById('tour-controls')!, 'getBoundingClientRect').mockReturnValue(box(700, 40))
    vi.spyOn(document.getElementById('info-panel')!, 'getBoundingClientRect').mockReturnValue(box(600, 90))
  })

  afterEach(() => {
    stop?.()
    stop = null
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('publishes how far a panel showing a notice reaches, for the phone caption sheet', () => {
    document.getElementById('info-panel')!.classList.add(INFO_PANEL_NOTICED_CLASS)
    stop = watchTourDock()
    expect(root.getPropertyValue('--tour-controls-top')).toBe(`${window.innerHeight - 700}px`)
    expect(root.getPropertyValue('--tour-notice-top')).toBe(`${window.innerHeight - 600}px`)
    // The playback controls are hidden: no box, nothing published.
    expect(root.getPropertyValue('--tour-playback-top')).toBe('')
    stop()
    stop = null
    expect(root.getPropertyValue('--tour-notice-top')).toBe('')
  })

  it('publishes nothing for a panel without a notice, so the caption keeps its place', () => {
    stop = watchTourDock()
    expect(root.getPropertyValue('--tour-notice-top')).toBe('')
  })
})

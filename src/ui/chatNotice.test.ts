// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatAction } from '../types'
import type { DataNotice } from '../types/data-notice'
import {
  chatNoticeGroups,
  chatNoticesHtml,
  keepingNoticeFocus,
  noticedDatasetIds,
  noticeHasFocus,
  noticeSentences,
  SPOKEN_PIECE_MAX,
  replaceNoticeBlock,
  resetChatNotices,
  wireChatNotices,
  type ChatNoticeDataset,
} from './chatNotice'

// Every wording shares one short key here, so a test that still sees
// two lines proves the grouping compares wordings whole: the short key
// is a hash, and two wordings can share one.
vi.mock('./dataNoticeUI', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dataNoticeUI')>()),
  noticeWordingKey: () => 'same-key',
}))

const RESEARCH: DataNotice = {
  label: 'RESEARCH PURPOSES ONLY',
  text: 'Experimental output. Not for decisions about life or property.',
  lang: 'en',
  icon: 'research',
}
const PROVISIONAL: DataNotice = { label: 'Provisional', text: 'Values may change.', lang: 'en', icon: 'notice' }

const CATALOG: Record<string, ChatNoticeDataset> = {
  SMOKE: { title: 'HRRR Smoke', dataNotice: RESEARCH },
  SMOKE_SFC: { title: 'HRRR Smoke Near-Surface', dataNotice: { ...RESEARCH } },
  SST: { title: 'Sea Surface Temperature' },
  RAIN: { title: 'Rainfall', dataNotice: PROVISIONAL },
}
const lookup = (id: string) => CATALOG[id]

const load = (datasetId: string): ChatAction => ({ type: 'load-dataset', datasetId, datasetTitle: CATALOG[datasetId]?.title ?? datasetId })

describe('noticedDatasetIds', () => {
  it('reads kept ids, Load, Load frame and measurement, each once, in order', () => {
    const ids = noticedDatasetIds({
      noticeDatasetIds: ['RAIN'],
      actions: [
        load('SMOKE'),
        { type: 'fly-to', lat: 1, lon: 2 },
        { type: 'load-frame', datasetId: 'SST', datasetTitle: 'SST', frameQuery: 'latest', displayName: 'SST latest' },
        { type: 'measurement', valueText: '3 kg m-2', datasetId: 'SMOKE' },
        load('RAIN'),
      ],
    })
    expect(ids).toEqual(['RAIN', 'SMOKE', 'SST'])
  })

  it('reads nothing from a measurement saved without a dataset id', () => {
    expect(noticedDatasetIds({ actions: [{ type: 'measurement', valueText: '3', dataset: 'HRRR Smoke' }] })).toEqual([])
  })
})

describe('chatNoticeGroups', () => {
  it('groups datasets by wording and skips those without a notice', () => {
    const groups = chatNoticeGroups({ actions: [load('SST'), load('SMOKE'), load('RAIN'), load('SMOKE_SFC')] }, lookup)
    expect(groups.map(g => g.notice.label)).toEqual(['RESEARCH PURPOSES ONLY', 'Provisional'])
    expect(groups[0].titles).toEqual(['HRRR Smoke', 'HRRR Smoke Near-Surface'])
    expect(groups[1].titles).toEqual(['Rainfall'])
  })

  it('skips a dataset the catalog no longer has', () => {
    expect(chatNoticeGroups({ actions: [load('GONE')] }, lookup)).toEqual([])
  })

  it('draws two wordings as two lines even when their short keys match', () => {
    const groups = chatNoticeGroups({ actions: [load('A'), load('B')] }, (id) => ({
      title: id,
      dataNotice: { ...RESEARCH, text: id === 'A' ? 'First wording.' : 'Second wording.' },
    }))
    expect(groups).toHaveLength(2)
    expect(groups.map(g => g.titles)).toEqual([['A'], ['B']])
  })

  it('names a measured dataset', () => {
    const groups = chatNoticeGroups({ actions: [{ type: 'measurement', valueText: '3 kg m-2', datasetId: 'SMOKE' }] }, lookup)
    expect(groups).toHaveLength(1)
    expect(groups[0].titles).toEqual(['HRRR Smoke'])
  })
})

describe('chatNoticesHtml and wireChatNotices', () => {
  let container: HTMLElement

  beforeEach(() => {
    resetChatNotices()
    document.body.innerHTML = '<div id="log"></div>'
    container = document.getElementById('log')!
  })
  afterEach(() => resetChatNotices())

  const draw = (msgId: string, groups = chatNoticeGroups({ actions: [load('SMOKE'), load('SMOKE_SFC')] }, lookup)) => {
    container.innerHTML = `<div data-msg-id="${msgId}">${chatNoticesHtml(msgId, groups)}</div>`
    return groups
  }

  it('draws nothing without a notice', () => {
    expect(chatNoticesHtml('m1', [])).toBe('')
  })

  it('draws one closed disclosure per wording, named with what it shows', () => {
    draw('m1')
    const buttons = container.querySelectorAll<HTMLButtonElement>('.chat-notice-toggle')
    expect(buttons).toHaveLength(1)
    const button = buttons[0]
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.getAttribute('aria-label')).toBe(
      'RESEARCH PURPOSES ONLY, for HRRR Smoke and HRRR Smoke Near-Surface. Read full notice',
    )
    // The visible words are the name's words (WCAG 2.5.3).
    expect(button.textContent).toContain('RESEARCH PURPOSES ONLY')
    expect(button.textContent).toContain('for HRRR Smoke and HRRR Smoke Near-Surface')
    expect(button.textContent).toContain('Read full notice')
    const text = document.getElementById(button.getAttribute('aria-controls')!)!
    expect(text.hidden).toBe(true)
    expect(text.textContent).toBe(RESEARCH.text)
    expect(text.querySelector('.chat-notice-body')!.getAttribute('lang')).toBe('en')
  })

  it('keeps the operator\'s words and the titles as text', () => {
    const groups = chatNoticeGroups({ actions: [load('X')] }, () => ({
      title: '<img src=x onerror=alert(1)>',
      dataNotice: { label: '<b>bold</b>', text: '<script>alert(1)</script>', lang: null, icon: 'notice' },
    }))
    draw('m1', groups)
    expect(container.querySelector('img, b, script')).toBeNull()
    expect(container.textContent).toContain('<b>bold</b>')
    expect(container.textContent).toContain('<script>alert(1)</script>')
  })

  it('writes a right-to-left notice right to left', () => {
    const groups = chatNoticeGroups({ actions: [load('X')] }, () => ({
      title: 'Rain',
      dataNotice: { label: 'للأغراض البحثية فقط', text: 'بيانات تجريبية.', lang: 'ar', icon: 'notice' },
    }))
    draw('m1', groups)
    // The words carry their own direction; the wrapper keeps the
    // reply's, so its rule sits on the same edge as the button's bar.
    const body = container.querySelector('.chat-notice-body')!
    expect(body.getAttribute('dir')).toBe('rtl')
    expect(body.getAttribute('lang')).toBe('ar')
    expect(container.querySelector('.chat-notice-text')!.hasAttribute('dir')).toBe(false)
  })

  it('opens and closes the text on a press, renaming the button', () => {
    let groups = draw('m1')
    wireChatNotices(container, () => groups)
    const button = container.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    const text = document.getElementById(button.getAttribute('aria-controls')!)!

    button.click()
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(text.hidden).toBe(false)
    expect(button.getAttribute('aria-label')).toMatch(/\. Hide full notice$/)
    expect(button.querySelector('.chat-notice-action')!.textContent).toBe('Hide full notice')

    // A redraw keeps it open.
    groups = draw('m1')
    const again = container.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    expect(again.getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById(again.getAttribute('aria-controls')!)!.hidden).toBe(false)

    again.click()
    expect(again.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(again.getAttribute('aria-controls')!)!.hidden).toBe(true)
  })

  it('tells the chat of each press, after the line has opened or closed, with its wording', () => {
    const groups = draw('m1')
    const heard: Array<[string, boolean, string | null]> = []
    wireChatNotices(container, () => groups, (group, open) => {
      const button = container.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
      heard.push([group.notice.text, open, button.getAttribute('aria-expanded')])
    })
    const button = container.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    button.click()
    button.click()
    expect(heard).toEqual([[RESEARCH.text, true, 'true'], [RESEARCH.text, false, 'false']])
  })

  it('names the pressed line, the same on each press and apart from another reply\'s line', () => {
    const groups = chatNoticeGroups({ actions: [load('SMOKE')] }, lookup)
    container.innerHTML = `<div>${chatNoticesHtml('m1', groups)}</div><div>${chatNoticesHtml('m2', groups)}</div>`
    const lines: string[] = []
    wireChatNotices(container, () => groups, (_group, _open, line) => { lines.push(line) })
    const [first, second] = container.querySelectorAll<HTMLButtonElement>('.chat-notice-toggle')
    first.click()
    second.click()
    first.click()
    expect(lines[0]).toBe(lines[2])
    expect(lines[1]).not.toBe(lines[0])
  })

  it('keeps each reply\'s line apart', () => {
    const groups = chatNoticeGroups({ actions: [load('SMOKE')] }, lookup)
    container.innerHTML = `<div>${chatNoticesHtml('m1', groups)}</div><div>${chatNoticesHtml('m2', groups)}</div>`
    wireChatNotices(container, () => groups)
    const [first, second] = container.querySelectorAll<HTMLButtonElement>('.chat-notice-toggle')
    expect(first.getAttribute('aria-controls')).not.toBe(second.getAttribute('aria-controls'))
    first.click()
    expect(first.getAttribute('aria-expanded')).toBe('true')
    expect(second.getAttribute('aria-expanded')).toBe('false')
  })

  it('opens once when wired twice', () => {
    const groups = draw('m1')
    wireChatNotices(container, () => groups)
    wireChatNotices(container, () => groups)
    const button = container.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    button.click()
    expect(button.getAttribute('aria-expanded')).toBe('true')
  })

  it('puts focus back on the button a redraw replaced', () => {
    draw('m1')
    const before = container.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    before.focus()
    expect(noticeHasFocus(container)).toBe(true)
    expect(keepingNoticeFocus(container, () => { draw('m1') })).toBe(true)
    const again = container.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    expect(again).not.toBe(before)
    expect(document.activeElement).toBe(again)
  })

  it('leaves focus alone when no notice button had it', () => {
    container.insertAdjacentHTML('afterend', '<button id="other">Other</button>')
    const other = document.getElementById('other')!
    other.focus()
    draw('m1')
    expect(noticeHasFocus(container)).toBe(false)
    expect(keepingNoticeFocus(container, () => { draw('m1') })).toBe(false)
    expect(document.activeElement).toBe(other)
  })
})

describe('noticeSentences', () => {
  it('splits the text into sentences as written, dropping nothing', () => {
    expect(noticeSentences(RESEARCH.text)).toEqual(['Experimental output.', 'Not for decisions about life or property.'])
    // The operator's words are not projected: no glossary, no markdown.
    expect(noticeSentences('SST is *provisional*.\nSee NWS.')).toEqual(['SST is *provisional*.', 'See NWS.'])
  })

  it('splits after the Chinese and Japanese stops, which take no space, and the Arabic question mark', () => {
    expect(noticeSentences('実験的な出力です。判断には使わないでください。')).toEqual(['実験的な出力です。', '判断には使わないでください。'])
    expect(noticeSentences('هل هي تجريبية؟ نعم.')).toEqual(['هل هي تجريبية؟', 'نعم.'])
  })

  it('cuts a sentence longer than a voice takes at once at a space, keeping every word', () => {
    const words = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ')
    const pieces = noticeSentences(words)
    expect(pieces.length).toBeGreaterThan(1)
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(SPOKEN_PIECE_MAX)
    expect(pieces.join(' ')).toBe(words)
  })

  it('cuts a long sentence after a clause mark where one falls late enough, and never at a no-break space', () => {
    const clause = `${'Neither the United States Government nor any agency thereof '.repeat(3)}, ${'nor the producers of this experimental output '.repeat(2)}`
    const sentence = `${clause}shall be liable for any damages arising from its use.`
    const [first] = noticeSentences(sentence)
    expect(first!.endsWith(',')).toBe(true)
    // A French number held together by narrow no-break spaces.
    const number = `${'Le panache couvre environ '.repeat(11)}largement 10\u202F000\u202Fkm² ce jour-là.`
    const pieces = noticeSentences(number)
    expect(pieces.some(piece => piece.endsWith('10'))).toBe(false)
    expect(pieces.join(' ')).toBe(number)
  })

  it('cuts unspaced text between whole characters, never inside one', () => {
    const text = 'あ'.repeat(SPOKEN_PIECE_MAX - 1) + '👍🏽' + 'い'.repeat(400)
    const pieces = noticeSentences(text)
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(SPOKEN_PIECE_MAX)
    expect(pieces[0]).toBe('あ'.repeat(SPOKEN_PIECE_MAX - 1))
    expect(pieces[1]!.startsWith('👍🏽')).toBe(true)
    expect(pieces.join('')).toBe(text)
  })

  it('splits after the Devanagari danda and the Urdu full stop', () => {
    expect(noticeSentences('यह प्रयोगात्मक है। निर्णय के लिए नहीं।')).toEqual(['यह प्रयोगात्मक है।', 'निर्णय के लिए नहीं।'])
    expect(noticeSentences('یہ تجرباتی ہے۔ فیصلوں کے لیے نہیں۔')).toEqual(['یہ تجرباتی ہے۔', 'فیصلوں کے لیے نہیں۔'])
  })
})

describe('replaceNoticeBlock', () => {
  let msg: HTMLElement

  beforeEach(() => {
    resetChatNotices()
    document.body.innerHTML = '<div id="msg"><div class="chat-msg-text">Hi</div></div>'
    msg = document.getElementById('msg')!
  })
  afterEach(() => resetChatNotices())

  const html = (ids: string[]) => chatNoticesHtml('m1', chatNoticeGroups({ actions: ids.map(load) }, lookup))

  it('adds the block last, and leaves it alone while the markup is the same', () => {
    replaceNoticeBlock(msg, html(['SMOKE']))
    const block = msg.querySelector(':scope > .chat-notices')
    expect(block).not.toBeNull()
    expect(msg.lastElementChild).toBe(block)

    replaceNoticeBlock(msg, html(['SMOKE']))
    expect(msg.querySelector(':scope > .chat-notices')).toBe(block)
  })

  it('replaces the block when the markup changes, keeping focus on its line', () => {
    replaceNoticeBlock(msg, html(['SMOKE']))
    const block = msg.querySelector(':scope > .chat-notices')!
    block.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.focus()

    replaceNoticeBlock(msg, html(['SMOKE', 'RAIN']))
    const next = msg.querySelector(':scope > .chat-notices')!
    expect(next).not.toBe(block)
    expect(msg.querySelectorAll('.chat-notices')).toHaveLength(1)
    expect(next.querySelectorAll('.chat-notice-toggle')).toHaveLength(2)
    expect(document.activeElement).toBe(next.querySelector('.chat-notice-toggle'))
  })

  it('recognises a block a full redraw drew, and one a press changed', () => {
    msg.insertAdjacentHTML('beforeend', html(['SMOKE']))
    const block = msg.querySelector(':scope > .chat-notices')!
    replaceNoticeBlock(msg, html(['SMOKE']))
    expect(msg.querySelector(':scope > .chat-notices')).toBe(block)

    const groups = chatNoticeGroups({ actions: [load('SMOKE')] }, lookup)
    wireChatNotices(msg, () => groups)
    block.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
    replaceNoticeBlock(msg, html(['SMOKE']))
    expect(msg.querySelector(':scope > .chat-notices')).toBe(block)
    expect(block.querySelector('.chat-notice-toggle')!.getAttribute('aria-expanded')).toBe('true')
  })

  it('removes the block when the reply no longer has a notice', () => {
    replaceNoticeBlock(msg, html(['SMOKE']))
    replaceNoticeBlock(msg, '')
    expect(msg.querySelector('.chat-notices')).toBeNull()
    expect(msg.querySelector('.chat-msg-text')).not.toBeNull()
  })
})

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The data-notice rules. The parse is what the serializer and the
 * public app trust, so its edges are where a notice could be shown
 * wrong or dropped: fail-closed on anything it cannot show whole,
 * lenient only about the icon.
 */

import { describe, expect, it } from 'vitest'
import {
  DATA_NOTICE_LABEL_MAX_LEN,
  DATA_NOTICE_LANG_MAX_LEN,
  DATA_NOTICE_TEXT_MAX_LEN,
  dataNoticeIconOrDefault,
  isDataNoticeLang,
  parseDataNotice,
  parseDataNoticeForReader,
  validateDataNoticeFields,
} from './data-notice'

const GSL_TEXT =
  'PLEASE NOTE: This dataset is for RESEARCH PURPOSES ONLY. It should not be used to make decisions ' +
  'related to the safety of life and property. There is NO GUARANTEE that the data will be updated or ' +
  'that this product will continue to be available.'

describe('parseDataNotice', () => {
  it('reads a full notice', () => {
    expect(
      parseDataNotice({ label: 'RESEARCH PURPOSES ONLY', text: GSL_TEXT, lang: 'en', icon: 'research' }),
    ).toEqual({ label: 'RESEARCH PURPOSES ONLY', text: GSL_TEXT, lang: 'en', icon: 'research' })
  })

  it('reads a peer notice with only text, with the default icon', () => {
    expect(parseDataNotice({ text: 'Provisional data, subject to revision.' })).toEqual({
      label: null,
      text: 'Provisional data, subject to revision.',
      lang: null,
      icon: 'notice',
    })
  })

  it('reads an empty label or language as absent', () => {
    expect(parseDataNotice({ text: 'T', label: '  ', lang: '' })).toMatchObject({ label: null, lang: null })
    expect(parseDataNotice({ text: 'T', label: null, lang: null })).toMatchObject({ label: null, lang: null })
  })

  it('trims what it keeps', () => {
    expect(parseDataNotice({ text: '  T  ', label: ' L ', lang: ' es ' })).toMatchObject({
      text: 'T',
      label: 'L',
      lang: 'es',
    })
  })

  it('ignores an icon it does not know, and keeps the notice', () => {
    for (const icon of ['hazard', 'RESEARCH', 7, null, {}]) {
      expect(parseDataNotice({ text: 'T', icon })).toMatchObject({ text: 'T', icon: 'notice' })
    }
  })

  it('is no notice for anything that is not an object', () => {
    for (const v of [null, undefined, 'text', 1, true, ['text']]) expect(parseDataNotice(v)).toBeNull()
  })

  it('is no notice without usable text', () => {
    for (const text of [undefined, null, '', '   ', 5, ['a']]) expect(parseDataNotice({ text })).toBeNull()
    expect(parseDataNotice({ text: 'x'.repeat(DATA_NOTICE_TEXT_MAX_LEN + 1) })).toBeNull()
    expect(parseDataNotice({ text: 'one\ntwo' })).toBeNull()
    expect(parseDataNotice({ text: 'bidi ‮ override' })).toBeNull()
    expect(parseDataNotice({ text: 'ㅤ' })).toBeNull()
  })

  it('is no notice when the text or a label draws nothing, though each character is allowed', () => {
    // Joiners, directional marks, combining marks and variation
    // selectors pass the character rules, and alone show a blank.
    for (const blank of ['\u200d\u200c', '\u200e\u200f\u061c', '\u0301\u0308', '\ufe0f', '\u200d \u0301']) {
      expect(parseDataNotice({ text: blank }), JSON.stringify(blank)).toBeNull()
      expect(parseDataNotice({ text: 'T', label: blank }), JSON.stringify(blank)).toBeNull()
    }
    // One visible character is enough, marks and all.
    expect(parseDataNotice({ text: 'e\u0301' })?.text).toBe('e\u0301')
  })

  it('accepts text at its bound, the bound measured after trimming', () => {
    const full = 'x'.repeat(DATA_NOTICE_TEXT_MAX_LEN)
    expect(parseDataNotice({ text: ` ${full} ` })?.text).toBe(full)
  })

  it('is no notice when the label is present and unusable, never a partial one', () => {
    expect(parseDataNotice({ text: 'T', label: 'x'.repeat(DATA_NOTICE_LABEL_MAX_LEN + 1) })).toBeNull()
    expect(parseDataNotice({ text: 'T', label: 'a\tb' })).toBeNull()
    expect(parseDataNotice({ text: 'T', label: 3 })).toBeNull()
  })

  it('is no notice when the language is present and unusable', () => {
    expect(parseDataNotice({ text: 'T', lang: 'not a tag' })).toBeNull()
    expect(parseDataNotice({ text: 'T', lang: 4 })).toBeNull()
  })

  it('keeps the joiners and directional marks real scripts need', () => {
    const persian = 'داده‌های پژوهشی'
    expect(parseDataNotice({ text: persian, label: 'تحقیقاتی‏', lang: 'fa' })?.text).toBe(persian)
  })
})

describe('parseDataNoticeForReader', () => {
  it('reads a full notice as the strict parse does', () => {
    const value = { label: 'RESEARCH PURPOSES ONLY', text: GSL_TEXT, lang: 'en', icon: 'research' }
    expect(parseDataNoticeForReader(value)).toEqual(parseDataNotice(value))
  })

  it('keeps a notice longer than every bound this build holds a producer to', () => {
    const text = 'x'.repeat(DATA_NOTICE_TEXT_MAX_LEN * 3)
    const label = 'L'.repeat(DATA_NOTICE_LABEL_MAX_LEN * 2)
    expect(parseDataNotice({ text, label })).toBeNull()
    expect(parseDataNoticeForReader({ text, label })).toEqual({ label, text, lang: null, icon: 'notice' })
  })

  it('removes forbidden characters rather than dropping the notice, and joins lines with a space', () => {
    expect(parseDataNoticeForReader({ text: 'Research\nonly\u200B data\u0007', label: 'Re\u202Esearch' })).toEqual({
      label: 'Research',
      text: 'Research only data',
      lang: null,
      icon: 'notice',
    })
  })

  it('reads an unusable label or language as absent, never dropping the notice', () => {
    expect(parseDataNoticeForReader({ text: 'Provisional data.', label: 42, lang: 'not a tag' })).toEqual({
      label: null,
      text: 'Provisional data.',
      lang: null,
      icon: 'notice',
    })
    expect(parseDataNoticeForReader({ text: 'Provisional data.', label: '\u200B \u0301', lang: '' })?.label).toBeNull()
    expect(parseDataNoticeForReader({ text: 'Provisional data.', lang: 'en_US' })?.lang).toBeNull()
    // No length bound on a language either, so a long but well-formed tag stays.
    expect(parseDataNoticeForReader({ text: 'Provisional data.', lang: 'zh-Hant-TW-x-abcdefgh-ijklmnop-qrst' })?.lang).toBe(
      'zh-Hant-TW-x-abcdefgh-ijklmnop-qrst',
    )
    expect(parseDataNoticeForReader({ text: 'Provisional data.', lang: ' es-MX ' })?.lang).toBe('es-MX')
  })

  it('draws the default icon for one it does not know', () => {
    expect(parseDataNoticeForReader({ text: 'Provisional data.', icon: 'skull' })?.icon).toBe('notice')
    expect(parseDataNoticeForReader({ text: 'Provisional data.', icon: 'info' })?.icon).toBe('info')
  })

  it('drops a notice only when no text remains', () => {
    for (const value of [
      null,
      'text',
      [],
      {},
      { text: 42 },
      { text: '' },
      { text: '  \n\t ' },
      { text: '\u200B\u202E\u0007' },
    ]) {
      expect(parseDataNoticeForReader(value)).toBeNull()
    }
  })

  it('keeps a notice whose text is only marks or joiners, as the protocol says', () => {
    // The producer refuses to write one; a reader built to the published
    // rule shows it, and so does this one, label and all.
    expect(parseDataNoticeForReader({ text: '\u0301\u200D', label: 'Label' })).toEqual({
      label: 'Label',
      text: '\u0301\u200D',
      lang: null,
      icon: 'notice',
    })
    expect(parseDataNoticeForReader({ text: '\u200E', label: 'RESEARCH PURPOSES ONLY' })?.label)
      .toBe('RESEARCH PURPOSES ONLY')
  })

  it('keeps the joiners and directional marks real scripts need', () => {
    const persian = 'داده‌های پژوهشی'
    expect(parseDataNoticeForReader({ text: persian, label: 'تحقیقاتی‏', lang: 'fa' })).toEqual({
      label: 'تحقیقاتی‏',
      text: persian,
      lang: 'fa',
      icon: 'notice',
    })
  })
})

describe('isDataNoticeLang', () => {
  it('accepts tag shapes', () => {
    for (const ok of ['en', 'es-MX', 'zh-Hant-TW', 'sr-Latn', 'haw', 'en-US-x-twain']) {
      expect(isDataNoticeLang(ok)).toBe(true)
    }
  })

  it('refuses what is not a tag', () => {
    for (const bad of ['', 'e', 'en_US', 'en-', '-en', 'en US', '日本', 'en-toolongsubtag']) {
      expect(isDataNoticeLang(bad)).toBe(false)
    }
    expect(isDataNoticeLang(`en-${'a1234567-'.repeat(4)}x`)).toBe(false)
    expect(DATA_NOTICE_LANG_MAX_LEN).toBe(35)
  })
})

describe('dataNoticeIconOrDefault', () => {
  it('passes known icons and defaults the rest', () => {
    expect(dataNoticeIconOrDefault('research')).toBe('research')
    expect(dataNoticeIconOrDefault('info')).toBe('info')
    expect(dataNoticeIconOrDefault('triangle')).toBe('notice')
    expect(dataNoticeIconOrDefault(undefined)).toBe('notice')
  })
})

describe('validateDataNoticeFields', () => {
  it('accepts a full entry and trims it', () => {
    expect(
      validateDataNoticeFields({ label: ' RESEARCH PURPOSES ONLY ', text: ` ${GSL_TEXT} `, lang: 'en', icon: 'research' }),
    ).toEqual({ ok: true, value: { label: 'RESEARCH PURPOSES ONLY', text: GSL_TEXT, lang: 'en', icon: 'research' } })
  })

  it('defaults the language to en and the icon to notice', () => {
    expect(validateDataNoticeFields({ label: 'L', text: 'T' })).toEqual({
      ok: true,
      value: { label: 'L', text: 'T', lang: 'en', icon: 'notice' },
    })
    expect(validateDataNoticeFields({ label: 'L', text: 'T', lang: '', icon: null })).toMatchObject({
      ok: true,
      value: { lang: 'en', icon: 'notice' },
    })
  })

  it('requires a label and text', () => {
    const r = validateDataNoticeFields({ label: '  ', text: undefined })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.map(e => [e.field, e.code])).toEqual([
        ['label', 'required'],
        ['text', 'required'],
      ])
    }
    // A value of characters that draw nothing is no value.
    const blank = validateDataNoticeFields({ label: '\u200d\u200e', text: '\u0301\ufe0f' })
    expect(blank.ok).toBe(false)
    if (!blank.ok) {
      expect(blank.errors.map(e => [e.field, e.code])).toEqual([
        ['label', 'required'],
        ['text', 'required'],
      ])
    }
  })

  it('refuses over-long, mistyped and invisible-character values, field by field', () => {
    const r = validateDataNoticeFields({
      label: 'x'.repeat(DATA_NOTICE_LABEL_MAX_LEN + 1),
      text: 'line\nbreak',
      lang: 'en_US',
      icon: 'triangle',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.map(e => [e.field, e.code])).toEqual([
        ['label', 'too_long'],
        ['text', 'invalid_characters'],
        ['lang', 'invalid'],
        ['icon', 'invalid'],
      ])
    }
    const typed = validateDataNoticeFields({ label: 1, text: 'T', lang: 2 })
    expect(typed.ok).toBe(false)
    if (!typed.ok) {
      expect(typed.errors.map(e => [e.field, e.code])).toEqual([
        ['label', 'invalid'],
        ['lang', 'invalid'],
      ])
    }
  })

  it('accepts at the bounds', () => {
    const r = validateDataNoticeFields({
      label: 'x'.repeat(DATA_NOTICE_LABEL_MAX_LEN),
      text: 'y'.repeat(DATA_NOTICE_TEXT_MAX_LEN),
    })
    expect(r.ok).toBe(true)
  })

  it('writes nothing the parse would refuse', () => {
    const r = validateDataNoticeFields({ label: 'L', text: GSL_TEXT, lang: 'es-MX', icon: 'info' })
    expect(r.ok).toBe(true)
    if (r.ok) expect(parseDataNotice(r.value)).toEqual(r.value)
  })
})

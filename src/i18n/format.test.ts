// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import {
  __resetFormatterCacheForTests,
  formatDate,
  formatDateRange,
  formatList,
  formatListParts,
  formatNumber,
  formatRegion,
  formatRelative,
} from './format'
import { __installMessagesForTests, __resetI18nForTests } from './index'
import { SUPPORTED_LOCALES } from './messages'

describe('format helpers', () => {
  beforeEach(() => {
    __resetFormatterCacheForTests()
  })

  it('formats dates via the active locale', () => {
    // Default locale in tests is 'en' — output is en-format. We
    // don't assert exact text (varies by ICU version) but the
    // result should contain the year and be non-empty.
    const out = formatDate('2010-06-15T00:00:00Z')
    expect(out.length).toBeGreaterThan(0)
    expect(out).toContain('2010')
  })

  it('formats a span as the language writes one, shared parts once', () => {
    const opts = { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' } as const
    const a = new Date('2024-01-01T00:00:00Z')
    const b = new Date('2024-01-11T00:00:00Z')
    const range = formatDateRange(a, b, opts)
    expect(range).toContain('2024')
    // The year is written once, not at both ends.
    expect(range.match(/2024/g)).toHaveLength(1)
    // The same date at both ends is just that date.
    expect(formatDateRange(a, a, opts)).toBe(formatDate(a, opts))
  })

  it('formats numbers via the active locale', () => {
    expect(formatNumber(1234567)).toMatch(/[1-9]/)
    // English grouping comma — sanity check on locale plumbing.
    expect(formatNumber(1234)).toContain('1,234')
  })

  it('formatRegion expands ISO country codes to full names', () => {
    expect(formatRegion('US')).toBe('United States')
    expect(formatRegion('FR')).toBe('France')
  })

  it('formatRegion falls back to the raw code for unknown values', () => {
    // Cloudflare emits XX (unknown) / T1 (Tor) pseudo-codes that
    // aren't real regions — show them verbatim rather than throw.
    expect(formatRegion('XX')).toBe('XX')
  })

  it('formatRelative returns localized relative-time strings', () => {
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const out = formatRelative(past)
    // Don't pin exact wording (ICU variance) — just check we got
    // something English-ish back, not an empty string or thrown.
    expect(out.length).toBeGreaterThan(0)
  })

  it('reuses Intl.DateTimeFormat instances per (locale, opts) tuple', () => {
    // Memoization regression: the helpers used to construct a new
    // Intl.* on every call, which showed up as measurable cost in
    // browse-card render where formatDate fires twice per card.
    // vi.spyOn doesn't track `new` calls reliably across runtimes,
    // so monkey-patch the constructor with a counting wrapper.
    const original = Intl.DateTimeFormat
    let count = 0
    ;(Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat =
      function (this: unknown, ...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
        count++
        return new original(...args)
      } as unknown as typeof Intl.DateTimeFormat
    try {
      formatDate('2010-06-15')
      formatDate('2011-07-20')
      formatDate('2012-08-25')
      expect(count).toBe(1)
    } finally {
      ;(Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = original
    }
  })

  it('rebuilds the formatter when opts change (different cache key)', () => {
    const original = Intl.DateTimeFormat
    let count = 0
    ;(Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat =
      function (this: unknown, ...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
        count++
        return new original(...args)
      } as unknown as typeof Intl.DateTimeFormat
    try {
      formatDate('2010-06-15', { year: 'numeric' })
      formatDate('2010-06-15', { month: 'short' })
      expect(count).toBe(2)
    } finally {
      ;(Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = original
    }
  })

  it('reuses Intl.NumberFormat instances per (locale, opts) tuple', () => {
    const original = Intl.NumberFormat
    let count = 0
    ;(Intl as unknown as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat =
      function (this: unknown, ...args: ConstructorParameters<typeof Intl.NumberFormat>) {
        count++
        return new original(...args)
      } as unknown as typeof Intl.NumberFormat
    try {
      formatNumber(1)
      formatNumber(2)
      formatNumber(3)
      expect(count).toBe(1)
    } finally {
      ;(Intl as unknown as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat = original
    }
  })
})

describe('formatList', () => {
  beforeEach(() => {
    __resetFormatterCacheForTests()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('joins items in the active locale', () => {
    expect(formatList(['1', '2', '3'], { type: 'conjunction', style: 'long' })).toBe('1, 2, and 3')
    expect(formatList(['2'])).toBe('2')
  })

  it("joins with a comma where the browser answers in another language's words", () => {
    // Kabyle has no list data in Chromium or Node and resolves to
    // English: an English "and" inside a Kabyle sentence.
    const Real = Intl.ListFormat
    vi.spyOn(Intl, 'ListFormat').mockImplementation(function (_locales?: string | string[], options?: Intl.ListFormatOptions) {
      return new Real('de', options)
    } as unknown as typeof Intl.ListFormat)
    expect(formatList(['1', '2', '3'])).toBe('1, 2, 3')
    expect(formatListParts(['1', '2']).map(p => p.value).join('')).toBe('1, 2')
  })

  it('joins with a comma when the formatter cannot be made', () => {
    vi.spyOn(Intl, 'ListFormat').mockImplementation(function () {
      throw new RangeError('no list data')
    } as unknown as typeof Intl.ListFormat)
    expect(formatList(['1', '2'])).toBe('1, 2')
    expect(formatListParts(['1', '2'])).toEqual([
      { type: 'element', value: '1' },
      { type: 'literal', value: ', ' },
      { type: 'element', value: '2' },
    ])
  })

  it.each(SUPPORTED_LOCALES)('gives the pieces of the same words in %s', locale => {
    // Spanish picks "e" before "Islandia" and Arabic writes its "and"
    // against the next item: the pieces have to say what the whole
    // list says, wherever the joining word depends on its neighbour.
    __installMessagesForTests(locale, {})
    try {
      const items = ['HRRR Smoke', 'Islandia', '2024 Atlantic Hurricane Season']
      const parts = formatListParts(items)
      expect(parts.map(p => p.value).join('')).toBe(formatList(items))
      expect(parts.filter(p => p.type === 'element').map(p => p.value)).toEqual(items)
    } finally {
      __resetI18nForTests()
    }
  })
})

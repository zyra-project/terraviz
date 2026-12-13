// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Locale-aware formatting helpers.
 *
 * Wrap the platform `Intl.*` constructors so display code reads from
 * the active locale (via {@link getLocale}) without each call site
 * threading the locale through. Replaces hardcoded `'en-US'` calls
 * elsewhere — see `src/utils/time.ts:formatDate()` for the previous
 * pattern.
 *
 * Formatter instances are cached per (locale, opts) tuple. The
 * native constructors do non-trivial work (locale data lookups,
 * options normalization) and these helpers run on hot paths
 * (browse-card render iterates the dataset list, each card calls
 * formatDate twice). A single page session sees a small number of
 * distinct opts shapes, so the cache stays bounded in practice.
 */

import { getLocale } from './index'

/** Cache key for formatter memoization — locale + a stable opts
 *  signature. JSON.stringify is good enough since options objects
 *  contain only primitives and the SAME caller hands in the same
 *  shape each time. */
function cacheKey(locale: string, opts: object | undefined): string {
  return opts ? `${locale}|${JSON.stringify(opts)}` : locale
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>()
const numberFormatters = new Map<string, Intl.NumberFormat>()
const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>()
const regionFormatters = new Map<string, Intl.DisplayNames>()
/** A formatter, or null where the browser has no list data for the
 *  locale's language and would answer in another one's words. */
const listFormatters = new Map<string, Intl.ListFormat | null>()

function dateFormatter(opts: Intl.DateTimeFormatOptions | undefined): Intl.DateTimeFormat {
  const locale = getLocale()
  const key = cacheKey(locale, opts)
  let fmt = dateFormatters.get(key)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, opts)
    dateFormatters.set(key, fmt)
  }
  return fmt
}

/** Format a `Date` (or ISO string) with the active locale. */
export function formatDate(
  value: Date | string | number,
  opts?: Intl.DateTimeFormatOptions,
): string {
  const date = value instanceof Date ? value : new Date(value)
  return dateFormatter(opts).format(date)
}

/**
 * Format the span from `start` to `end` with the active locale, as the
 * language writes one: its own joining mark, and the parts both ends
 * share written once ("Jan 1 – 11, 2024"), or a single date where they
 * are the same. `formatRange` is in every engine this app supports, but
 * not in the ES2020 types; an engine without it gets the two ends joined
 * by an en dash.
 */
export function formatDateRange(start: Date, end: Date, opts?: Intl.DateTimeFormatOptions): string {
  const fmt = dateFormatter(opts) as Intl.DateTimeFormat & { formatRange?: (a: Date, b: Date) => string }
  if (typeof fmt.formatRange === 'function') return fmt.formatRange(start, end)
  const a = fmt.format(start)
  const b = fmt.format(end)
  return a === b ? a : `${a} – ${b}` // i18n-exempt: punctuation, for an engine without formatRange
}

/** Format a number with the active locale (default: locale-default). */
export function formatNumber(
  value: number,
  opts?: Intl.NumberFormatOptions,
): string {
  const locale = getLocale()
  const key = cacheKey(locale, opts)
  let fmt = numberFormatters.get(key)
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, opts)
    numberFormatters.set(key, fmt)
  }
  return fmt.format(value)
}

/**
 * Join items as a list in the active locale ("2 and 3", "2, 3 und 4").
 * Items are joined as given, so format any numbers first.
 *
 * Where the browser has no list data for the locale's language
 * (Kabyle, in Chromium and Node, resolves to English) it would write
 * another language's "and" into the sentence, so the items are joined
 * with a comma instead, which reads in any language. So is a browser
 * whose `Intl.ListFormat` throws: this sits on paths that must not.
 */
export function formatList(items: readonly string[], opts?: Intl.ListFormatOptions): string {
  const fmt = listFormatter(opts)
  return fmt ? fmt.format(items) : items.join(', ')
}

/**
 * `formatList`'s result in pieces: each item, and the words between
 * items, in order, so a caller can mark the items up (isolate each in
 * a `<bdi>`, say) and still write exactly the words `formatList`
 * would. Those can depend on the item that follows: Spanish writes
 * "y" before most words and "e" before "Islandia", so joining marks
 * in the items' place and swapping the items in afterwards can write
 * the wrong word. Falls back to commas where `formatList` does.
 */
export function formatListParts(
  items: readonly string[],
  opts?: Intl.ListFormatOptions,
): { type: 'element' | 'literal'; value: string }[] {
  const fmt = listFormatter(opts)
  if (fmt) return fmt.formatToParts(items)
  return items.flatMap((value, i) => [
    ...(i > 0 ? [{ type: 'literal' as const, value: ', ' }] : []),
    { type: 'element' as const, value },
  ])
}

function listFormatter(opts?: Intl.ListFormatOptions): Intl.ListFormat | null {
  const locale = getLocale()
  const key = cacheKey(locale, opts)
  let fmt = listFormatters.get(key)
  if (fmt === undefined) {
    fmt = null
    try {
      const made = new Intl.ListFormat(locale, opts)
      // Canonical languages, so a legacy tag (`iw`) matches what the
      // browser resolves it to (`he`).
      const language = (tag: string) => new Intl.Locale(tag).language
      if (language(made.resolvedOptions().locale) === language(locale)) fmt = made
    } catch {
      // Left null: joined with commas by the callers.
    }
    listFormatters.set(key, fmt)
  }
  return fmt
}

/**
 * Full region name for an ISO 3166-1 alpha-2 country code in the
 * active locale ("US" → "United States", "FR" → "France").
 *
 * Falls back to the code itself for unknown / non-region values
 * (e.g. Cloudflare's `XX` unknown or `T1` Tor pseudo-codes), and
 * for runtimes whose ICU build lacks region data — same defensive
 * stance as `docentContext.ts`'s language-name lookup.
 */
export function formatRegion(code: string): string {
  const locale = getLocale()
  let fmt = regionFormatters.get(locale)
  if (!fmt) {
    try {
      fmt = new Intl.DisplayNames(locale, { type: 'region', fallback: 'code' })
    } catch {
      return code
    }
    regionFormatters.set(locale, fmt)
  }
  try {
    return fmt.of(code) ?? code
  } catch {
    // `.of()` throws RangeError on malformed codes (not just unknown
    // ones); show the raw code rather than blow up the table.
    return code
  }
}

/**
 * Relative-time format ("3 days ago" / "hace 3 días").
 *
 * Picks the largest sensible unit (day / hour / minute / second) so
 * callers don't have to do unit math themselves.
 */
export function formatRelative(target: Date, baseline: Date = new Date()): string {
  const diffMs = target.getTime() - baseline.getTime()
  const locale = getLocale()
  const opts: Intl.RelativeTimeFormatOptions = { numeric: 'auto' }
  const key = cacheKey(locale, opts)
  let fmt = relativeFormatters.get(key)
  if (!fmt) {
    fmt = new Intl.RelativeTimeFormat(locale, opts)
    relativeFormatters.set(key, fmt)
  }
  const abs = Math.abs(diffMs)
  const SECOND = 1000
  const MINUTE = 60 * SECOND
  const HOUR = 60 * MINUTE
  const DAY = 24 * HOUR
  if (abs >= DAY) return fmt.format(Math.round(diffMs / DAY), 'day')
  if (abs >= HOUR) return fmt.format(Math.round(diffMs / HOUR), 'hour')
  if (abs >= MINUTE) return fmt.format(Math.round(diffMs / MINUTE), 'minute')
  return fmt.format(Math.round(diffMs / SECOND), 'second')
}

/** Test-only: drop all cached formatters. Locale changes already
 *  trigger reload in production, so the cache keys never collide
 *  in normal flow; tests that switch locales mid-run need an
 *  explicit reset. */
export function __resetFormatterCacheForTests(): void {
  dateFormatters.clear()
  numberFormatters.clear()
  relativeFormatters.clear()
  listFormatters.clear()
  regionFormatters.clear()
}

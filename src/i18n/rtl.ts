// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Right-to-left locale list.
 *
 * No RTL locale ships in L1 — the set exists so {@link directionFor}
 * returns `'rtl'` once Arabic / Hebrew / etc. land in `locales/`.
 * The CSS audit (logical properties) tracked as L1.5 in
 * `docs/I18N_PLAN.md` blocks shipping any of these.
 */

const RTL_LOCALES: ReadonlySet<string> = new Set([
  'ar',
  'fa',
  'he',
  'ur',
])

/** Direction attribute value for an active locale. */
export function directionFor(locale: string): 'ltr' | 'rtl' {
  const base = locale.split('-')[0]?.toLowerCase() ?? locale
  return RTL_LOCALES.has(base) ? 'rtl' : 'ltr'
}

/** U+2068 FIRST STRONG ISOLATE. */
const FSI = '⁨'
/** U+2069 POP DIRECTIONAL ISOLATE. */
const PDI = '⁩'

/**
 * Wrap text in FSI…PDI so the Unicode bidi algorithm (UAX #9) lays
 * it out in its own direction, taken from its first strong
 * character, instead of the surrounding paragraph's.
 *
 * The reason to reach for this is text made only of digits and
 * punctuation, such as a "1 / 3" counter. It has no strong character,
 * so an isolate resolves left to right and it reads "1 / 3" on any
 * page. Unisolated on a `dir="rtl"` page, rule N1 sends the spaced
 * slash right to left between the numbers and it reads "3 / 1". A
 * translation that does contain RTL words ("1 من 3") resolves right
 * to left inside the isolate and reads naturally. Forcing
 * `dir="ltr"` on the element would garble it.
 *
 * Control characters rather than `dir="auto"` or `<bdi>`, for two
 * reasons. UAX #9 defines what an isolate with no strong character
 * does (left to right), so it does not depend on how a browser reads
 * the HTML spec's `dir=auto` fallback. And the same string works on
 * a 2D canvas (`fillText`), which has no `dir` attribute: the VR
 * tour strip draws one. Both characters are default-ignorable, so
 * they render no glyph. Keep them out of text a screen reader reads
 * or a person copies, and give screen readers their own wording.
 */
export function isolate(text: string): string {
  return FSI + text + PDI
}

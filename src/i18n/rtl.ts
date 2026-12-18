// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Right-to-left support: the locale list behind `<html dir>`, and
 * {@link isolate} for text that must keep its own direction inside it.
 *
 * Arabic is a supported locale (`locales/ar.json`). Persian, Hebrew
 * and Urdu are listed so {@link directionFor} is right for them the
 * day they land. The CSS side is held to logical properties by
 * `check:css-logical` (`docs/CSS_ARCHITECTURE_PLAN.md` §RTL safety).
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
const FSI = '\u2068'
/** U+2069 POP DIRECTIONAL ISOLATE. */
const PDI = '\u2069'

/**
 * Wrap text in FSI…PDI so the Unicode bidi algorithm (UAX #9) lays
 * it out in its own direction, taken from its first strong
 * character, instead of the surrounding paragraph's.
 *
 * Two uses. A value placed inside a translated sentence (a URL, a
 * header value) keeps its own left-to-right order inside an Arabic
 * one. And text made only of numbers and punctuation, such as a
 * "1 / 3" counter, stops following the page: unisolated on a
 * `dir="rtl"` page, rule N1 resolves the spaced slash right to left
 * between the numbers and it reads "3 / 1". An isolate with no strong
 * character resolves left to right, so it reads "1 / 3" on any page,
 * while a translation that does contain RTL words ("1 من 3") resolves
 * right to left inside it and reads naturally. Forcing `dir="ltr"` on
 * the element would scramble that translation.
 *
 * That holds for Latin and Persian digits (bidi class EN), not for
 * Arabic-Indic ones (٠–٩, class AN). N1 treats AN as right to left,
 * so "١ / ٣" lays out right to left whatever wraps it, an isolate and
 * `dir="ltr"` alike. Which digits `ar` gets is up to the runtime's
 * ICU: current Chromium gives Latin; `ar-EG`, `ar-SA` and older ICU
 * builds give Arabic-Indic.
 *
 * In the DOM, `dir="auto"` or `<bdi>` lays text out the same way.
 * Control characters are used because the same string also works on
 * a 2D canvas (`fillText`), which no `dir` attribute reaches: the VR
 * data notice panel draws one. Both characters are default-ignorable, so
 * they render no glyph. Keep them out of text a screen reader reads
 * or a person copies, and give screen readers their own wording.
 */
export function isolate(text: string): string {
  return FSI + text + PDI
}

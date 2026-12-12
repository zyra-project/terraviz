// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the tour step counter: the translated, direction-isolated
 * visible form shared with the VR strip, and the wording a screen
 * reader says in its place.
 *
 * happy-dom does no bidi layout, so these pin the string and the DOM
 * that the layout depends on (the FSI…PDI pair, the aria-hidden /
 * sr-only split), not the rendered order. That order was checked in
 * Chromium when the isolate went in: a bare "1 / 3" under
 * `<html dir="rtl">` lays out as "3 / 1", and the isolated one as
 * "1 / 3".
 */

import { afterEach, describe, expect, it } from 'vitest'
import { __installMessagesForTests, __resetI18nForTests, type Locale } from '../i18n'
import { tourStepCounterText, updateTourProgress } from './tourUI'

const FSI = '\u2068'
const PDI = '\u2069'

afterEach(() => {
  __resetI18nForTests()
  document.body.replaceChildren()
})

describe('tourStepCounterText', () => {
  it('counts from 1 and isolates the visible form only', () => {
    expect(tourStepCounterText(0, 3)).toEqual({
      visible: `${FSI}1 / 3${PDI}`,
      spoken: 'Step 1 of 3',
    })
  })

  it('takes the separator and word order from the translation', () => {
    __installMessagesForTests('ar', {
      'tour.stepCounter.label': '{current} من {total}',
      'tour.stepCounter.aria': 'الخطوة {current} من {total}',
    })
    expect(tourStepCounterText(0, 3)).toEqual({
      visible: `${FSI}1 من 3${PDI}`,
      spoken: 'الخطوة 1 من 3',
    })
  })

  it("writes the numbers in the active locale's digits", () => {
    // No supported locale is sure to get non-Latin digits: whether
    // `ar` resolves to `latn` or `arab` is up to the runtime's ICU,
    // and it is `latn` in current Node and Chromium. Persian, an RTL
    // locale not yet shipped, defaults to Extended Arabic-Indic
    // digits in CLDR, so it shows the numbers go through the locale
    // formatter. This needs a Node with full ICU (official builds,
    // CI's included); a small-icu build would format Latin digits and
    // fail here. Persian's missing messages fall back to English.
    __installMessagesForTests('fa' as Locale, {})
    expect(tourStepCounterText(1, 12)).toEqual({
      visible: `${FSI}۲ / ۱۲${PDI}`,
      spoken: 'Step ۲ of ۱۲',
    })
  })

  it('shows a dash and says nothing for a tour with no steps', () => {
    expect(tourStepCounterText(0, 0)).toEqual({ visible: '—', spoken: '' })
  })
})

describe('updateTourProgress', () => {
  function counter(): HTMLElement {
    document.body.innerHTML = '<span id="tour-step-counter"></span>'
    return document.getElementById('tour-step-counter')!
  }

  it('hides the short counter from screen readers and gives them the step wording', () => {
    const el = counter()
    updateTourProgress(1, 5)
    expect(el.children).toHaveLength(2)
    const [shown, said] = Array.from(el.children)
    expect(shown.getAttribute('aria-hidden')).toBe('true')
    expect(shown.textContent).toBe(`${FSI}2 / 5${PDI}`)
    expect(said.classList.contains('sr-only')).toBe(true)
    expect(said.hasAttribute('aria-hidden')).toBe(false)
    expect(said.textContent).toBe('Step 2 of 5')
  })

  it('keeps its two spans and changes only their text between steps', () => {
    const el = counter()
    updateTourProgress(0, 5)
    const [shown, said] = Array.from(el.children)
    updateTourProgress(4, 5)
    expect(el.children).toHaveLength(2)
    expect(el.children[0]).toBe(shown)
    expect(el.children[1]).toBe(said)
    expect(el.textContent).toBe(`${FSI}5 / 5${PDI}Step 5 of 5`)
  })

  it('leaves the text node alone when the step has not changed', () => {
    const el = counter()
    updateTourProgress(2, 5)
    const textNode = el.children[1].firstChild
    updateTourProgress(2, 5)
    expect(el.children[1].firstChild).toBe(textNode)
  })

  it('does nothing when the counter is not in the page', () => {
    expect(() => updateTourProgress(0, 1)).not.toThrow()
  })
})

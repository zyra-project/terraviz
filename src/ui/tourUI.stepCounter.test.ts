// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the tour step counter: the translated, direction-isolated
 * visible form shared with the VR strip, and the wording a screen
 * reader says in its place.
 *
 * jsdom does no bidi layout, so these pin the string and the DOM that
 * the layout depends on (the FSI…PDI pair, the aria-hidden / sr-only
 * split), not the rendered order. That order was checked in Chromium
 * when the isolate went in: a bare "1 / 3" under `<html dir="rtl">`
 * lays out as "3 / 1", and the isolated one as "1 / 3".
 */

import { afterEach, describe, expect, it } from 'vitest'
import { __installMessagesForTests, __resetI18nForTests, type Locale } from '../i18n'
import { tourStepCounterText, updateTourProgress } from './tourUI'

const FSI = '⁨'
const PDI = '⁩'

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
    // No shipped locale defaults to non-Latin digits under current
    // ICU (`ar` resolves to `latn`). Persian, an RTL locale not yet
    // shipped, defaults to Extended Arabic-Indic digits, so it shows
    // the numbers go through the locale formatter. Its missing
    // messages fall back to English.
    __installMessagesForTests('fa' as Locale, {})
    expect(tourStepCounterText(1, 12)).toEqual({
      visible: `${FSI}۲ / ۱۲${PDI}`,
      spoken: 'Step ۲ of ۱۲',
    })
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

  it('replaces the previous step instead of adding to it', () => {
    const el = counter()
    updateTourProgress(0, 5)
    updateTourProgress(4, 5)
    expect(el.children).toHaveLength(2)
    expect(el.textContent).toBe(`${FSI}5 / 5${PDI}Step 5 of 5`)
  })

  it('does nothing when the counter is not in the page', () => {
    expect(() => updateTourProgress(0, 1)).not.toThrow()
  })
})

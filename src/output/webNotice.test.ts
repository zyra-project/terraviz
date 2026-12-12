// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The output page's data notice caption, and the check that leaves it
 * out in a Second Life viewer (Phase 1d).
 */

import { afterEach, describe, expect, it } from 'vitest'
import {
  HAS_NOTICE_CLASS,
  NOTICE_CAPTION_ID,
  captionForBrowser,
  createNoticeCaption,
  inSecondLifeViewer,
} from './webNotice'
import type { DataNotice } from '../types/data-notice'

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** What each viewer's `getCurrentUserAgent` appends to Chromium's own. */
const LINDEN = `${CHROME} SecondLife/7.1.11.12345678 (Second Life Release; default skin)`
const FIRESTORM = `${CHROME} SecondLife/7.1.11.76496 (Firestorm-Releasex64; firestorm skin)`

const NOTICE: DataNotice = {
  label: 'RESEARCH PURPOSES ONLY',
  text: 'Experimental forecast output. Not for operational use.',
  lang: 'en',
  icon: 'research',
}

afterEach(() => {
  document.body.replaceChildren()
  document.body.className = ''
})

describe('inSecondLifeViewer', () => {
  it("knows a viewer's media browser by the token both viewers add", () => {
    expect(inSecondLifeViewer(LINDEN)).toBe(true)
    expect(inSecondLifeViewer(FIRESTORM)).toBe(true)
  })

  it('takes nothing else for one', () => {
    for (const ua of [
      CHROME,
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
      `${CHROME} SecondLifeBot`,
      `${CHROME} NotSecondLife/1`,
      '',
    ]) {
      expect(inSecondLifeViewer(ua), ua).toBe(false)
    }
  })
})

describe('the caption', () => {
  it('takes a tab stop only while it scrolls, so a keyboard can scroll a long notice', () => {
    const caption = createNoticeCaption(document)
    const el = caption.element
    let scrollHeight = 400
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 300 })

    caption.show(NOTICE)
    expect(el.tabIndex).toBe(0)

    // The page grows until the notice fits: the stop goes.
    scrollHeight = 300
    window.dispatchEvent(new Event('resize'))
    expect(el.hasAttribute('tabindex')).toBe(false)

    scrollHeight = 400
    window.dispatchEvent(new Event('resize'))
    expect(el.tabIndex).toBe(0)

    // Hidden, it is never a tab stop, whatever its size says.
    caption.show(null)
    expect(el.hidden).toBe(true)
    expect(el.hasAttribute('tabindex')).toBe(false)
  })

  it('is hidden until a notice shows, then carries it whole as a note', () => {
    const caption = createNoticeCaption(document)
    const el = document.getElementById(NOTICE_CAPTION_ID) as HTMLElement
    expect(el).toBe(caption.element)
    expect(el.hidden).toBe(true)
    expect(el.getAttribute('role')).toBe('note')

    caption.show(NOTICE)
    expect(el.hidden).toBe(false)
    expect(el.getAttribute('lang')).toBe('en')
    expect(el.getAttribute('dir')).toBe('auto')
    expect(el.querySelector('.output-notice-label')?.textContent).toBe(NOTICE.label)
    // The full text, always: no control to open it, since the page has
    // no translated strings.
    expect(el.querySelector('.output-notice-text')?.textContent).toBe(NOTICE.text)
    // Two paragraphs, so a screen reader pauses after the label and can
    // reach it alone, and nothing else in the band.
    expect([...el.querySelectorAll('p')].map(p => p.className)).toEqual(['output-notice-label', 'output-notice-text'])
    // Inside the box that lets a long unbroken word wrap (output.css).
    expect(el.querySelector('.output-notice-label')?.parentElement?.className).toBe('output-notice-words')
    expect(el.textContent).toBe(`${NOTICE.label}${NOTICE.text}`)
    // Not scrolling (jsdom lays nothing out), so no tab stop.
    expect(el.hasAttribute('tabindex')).toBe(false)
    expect(el.querySelector('button, a, [tabindex]')).toBeNull()
    const icon = el.querySelector('svg')
    expect(icon?.getAttribute('aria-hidden')).toBe('true')
    expect(icon?.getAttribute('class')).toContain('data-notice-icon--research')
    expect(document.body.classList.contains(HAS_NOTICE_CLASS)).toBe(true)
  })

  it('goes away with the notice, and moves the picture back', () => {
    const caption = createNoticeCaption(document)
    caption.show(NOTICE)
    caption.show(null)
    expect(caption.element.hidden).toBe(true)
    expect(caption.element.textContent).toBe('')
    expect(document.body.classList.contains(HAS_NOTICE_CLASS)).toBe(false)
  })

  it("writes the operator's words as text, never as markup", () => {
    const caption = createNoticeCaption(document)
    caption.show({ ...NOTICE, text: 'Values <b>may</b> change & <img src=x onerror=alert(1)>' })
    expect(caption.element.querySelector('b, img')).toBeNull()
    expect(caption.element.querySelector('.output-notice-text')?.textContent).toBe(
      'Values <b>may</b> change & <img src=x onerror=alert(1)>',
    )
  })

  it("shows a notice without a label as its text alone, with no default in the page's language", () => {
    const caption = createNoticeCaption(document)
    caption.show({ ...NOTICE, label: null })
    expect(caption.element.querySelector('.output-notice-label')).toBeNull()
    expect(caption.element.textContent).toBe(NOTICE.text)
  })

  it('runs a right-to-left notice right to left, and one with no language by its letters', () => {
    const caption = createNoticeCaption(document)
    caption.show({ label: 'لأغراض البحث فقط', text: 'HRRR-Smoke: مخرجات تجريبية.', lang: 'ar', icon: 'notice' })
    expect(caption.element.getAttribute('dir')).toBe('rtl')
    expect(caption.element.getAttribute('lang')).toBe('ar')
    caption.show({ ...NOTICE, lang: null })
    expect(caption.element.getAttribute('dir')).toBe('auto')
    expect(caption.element.getAttribute('lang')).toBe('')
  })

  it('leaves the band alone when told the same notice again', () => {
    const caption = createNoticeCaption(document)
    caption.show(NOTICE)
    const text = caption.element.querySelector('.output-notice-text')
    caption.show({ ...NOTICE })
    expect(caption.element.querySelector('.output-notice-text')).toBe(text)
    caption.show({ ...NOTICE, text: 'Reworded.' })
    expect(caption.element.querySelector('.output-notice-text')?.textContent).toBe('Reworded.')
  })
})

describe('captionForBrowser', () => {
  it('builds no caption in a Second Life viewer, where it would be painted on the sphere', () => {
    expect(captionForBrowser(LINDEN, document)).toBeNull()
    expect(captionForBrowser(FIRESTORM, document)).toBeNull()
    expect(document.getElementById(NOTICE_CAPTION_ID)).toBeNull()
  })

  it('builds one in any other browser', () => {
    const caption = captionForBrowser(CHROME, document)
    expect(caption).not.toBeNull()
    expect(document.getElementById(NOTICE_CAPTION_ID)).toBe(caption?.element)
  })
})

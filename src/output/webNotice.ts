// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The output page's data notice caption, and the check that leaves it
 * out in a Second Life viewer (`docs/DATA_DISCLAIMER_PLAN.md`, "The
 * output page and Second Life", Phase 1d).
 *
 * The page is a texture with no chrome, and it is also a public address
 * anyone can open or embed. So when the dataset on it carries a notice,
 * an ordinary browser shows a band along the bottom: the icon, the label
 * and the full text, always expanded, as a `role="note"`. While one is up
 * the picture moves to the top of a letterboxed page, so the band sits in
 * the letterbox when the page leaves room, and over the picture's bottom
 * edge when it doesn't (a page wider than 2:1, or `fit=fill`). It has no
 * "Read notice" control: the page's bundle stays clear of the i18n
 * runtime, so everything the band shows is the operator's own text. The
 * label is left out for a notice without one rather than replaced by
 * the app's translated default. The label and the text are separate
 * paragraphs, so a screen reader pauses between them and can reach the
 * label alone. It sits above the debug HUD.
 *
 * **It never hides the label.** The band is capped at part of the page's
 * height and scrolls inside itself past that, which is what a long notice
 * on a small embed or a zoomed page needs: grown upward unbounded, its
 * top lines (the label first) went off the page, which hides its own
 * overflow. While it scrolls it takes a tab stop, so a keyboard can
 * scroll it too.
 *
 * **Not in a Second Life viewer.** Whatever the page draws is painted
 * onto the sphere, where the exhibit card carries the notice instead.
 * The viewer is told by its user agent, the one signal a site embedding
 * the page can't set: a URL parameter could be copied by anyone, and
 * `fit=fill`, which Second Life uses, is one. A viewer the check misses
 * gets the caption on its sphere, which is ugly but never a missing
 * notice. No parameter removes the caption.
 *
 * Desktop output windows never build one: the operator sees the notice
 * in the control window, and an installation uses its own signage.
 */

import type { DataNotice } from '../types/data-notice'
import { noticeDirection, noticeIcon } from '../ui/dataNoticeMarkup'

/**
 * What a Second Life viewer's media browser adds to its user agent,
 * `SecondLife/<version> (<channel>; <skin> skin)`, after Chromium's own
 * (`LLViewerMedia::getCurrentUserAgent`, the same in Linden Lab's viewer
 * and in Firestorm, read from their source in December 2026). Checked
 * in-world in Firestorm 7.2.4 on 12 December 2026 (smoke step 12 in
 * `scripts/second-life-exhibit/README.md`): the globe drew no caption and
 * Chrome, on the same address, did. Linden Lab's viewer is not yet checked.
 */
const SECOND_LIFE_VIEWER = /\bSecondLife\/\d/

/** Whether the page is running in a Second Life viewer's media browser. */
export function inSecondLifeViewer(userAgent: string): boolean {
  return SECOND_LIFE_VIEWER.test(userAgent)
}

export const NOTICE_CAPTION_ID = 'output-data-notice'

/** The class on the host while a caption shows, which moves a
 *  letterboxed picture to the top (`output.css`). */
export const HAS_NOTICE_CLASS = 'output-has-notice'

export interface NoticeCaption {
  /** Show this notice, or none. */
  show(notice: DataNotice | null): void
  readonly element: HTMLElement
}

function sameNotice(a: DataNotice | null, b: DataNotice | null): boolean {
  return a === b || (a !== null && b !== null && a.label === b.label && a.text === b.text && a.lang === b.lang && a.icon === b.icon)
}

/** The band, appended to `host` and hidden until a notice shows. */
export function createNoticeCaption(doc: Document = document, host: HTMLElement = doc.body): NoticeCaption {
  const element = doc.createElement('div')
  element.id = NOTICE_CAPTION_ID
  element.setAttribute('role', 'note')
  element.hidden = true
  host.appendChild(element)
  let current: DataNotice | null = null

  // A tab stop only while the band scrolls: Safari, unlike Chrome and
  // Firefox, doesn't make a scrolling box focusable on its own.
  const fitScroll = (): void => {
    if (!element.hidden && element.scrollHeight > element.clientHeight) element.tabIndex = 0
    else element.removeAttribute('tabindex')
  }
  doc.defaultView?.addEventListener('resize', fitScroll)

  return {
    element,
    show(notice) {
      if (sameNotice(current, notice)) return
      current = notice
      host.classList.toggle(HAS_NOTICE_CLASS, notice !== null)
      if (!notice) {
        element.hidden = true
        element.replaceChildren()
        element.removeAttribute('lang')
        element.removeAttribute('dir')
        fitScroll()
        return
      }
      // The operator's words in their own language and direction, which
      // sets the side the icon sits on too.
      element.setAttribute('lang', notice.lang ?? '')
      element.setAttribute('dir', noticeDirection(notice.lang))
      // Shrinks and wraps a long unbroken word (output.css), rather than
      // making a narrow or zoomed caption scroll sideways too.
      const body = doc.createElement('div')
      body.className = 'output-notice-words'
      if (notice.label !== null) {
        const label = doc.createElement('p')
        label.className = 'output-notice-label'
        label.textContent = notice.label
        body.append(label)
      }
      const text = doc.createElement('p')
      text.className = 'output-notice-text'
      text.textContent = notice.text
      body.append(text)
      element.replaceChildren(noticeIcon(notice.icon, doc), body)
      element.hidden = false
      fitScroll()
    },
  }
}

/** The caption for this browser, or `null` in a Second Life viewer. */
export function captionForBrowser(userAgent: string, doc: Document = document): NoticeCaption | null {
  return inSecondLifeViewer(userAgent) ? null : createNoticeCaption(doc)
}

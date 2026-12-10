// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Small DOM helpers shared across UI modules.
 *
 * Lives in its own file so modules can import escape helpers without
 * pulling in the full browseUI module — keeps the UI modules free of
 * circular dependencies.
 */

/** Escape HTML special characters to prevent XSS in rendered content. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Escape a string for safe use inside an HTML attribute value. */
export function escapeAttr(value: string): string {
  return value.replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/**
 * The value as an absolute http(s) URL, resolved against this page,
 * or null. For a URL from data written into an `href` or `src`:
 * escaping keeps a value inside its attribute but does nothing about a
 * `javascript:` scheme.
 *
 * Returns the *parsed* URL, never the input, so what is written always
 * starts with a literal `http://` or `https://`. Checking the input and
 * writing it back was bypassable: `&#x6a;avascript:alert(1)` has no
 * scheme, so it parses as a relative path and passes, and the HTML
 * parser then decodes the entity inside the attribute. Write the
 * result with `escapeHtml`, which escapes `&`; `escapeAttr` does not.
 */
export function httpUrlOrNull(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const base = typeof location !== 'undefined' ? location.href : 'http://localhost/'
    const url = new URL(value, base)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

/** One run of an announcement in a language other than the page's:
 *  an operator's words, read in their own voice (WCAG 3.1.2). */
export interface AnnouncementPart {
  text: string
  lang: string
}

/** What `announcePolite` says: a line of text, or a line in parts. */
export type Announcement = string | readonly (string | AnnouncementPart)[]

/** An announcement as plain text, as a screen reader would hear its words. */
export function announcementText(message: Announcement): string {
  return typeof message === 'string'
    ? message
    : message.map(part => (typeof part === 'string' ? part : part.text)).join('')
}

/** What makes two announcements the same, languages included. */
function announcementKey(message: Announcement): string {
  return typeof message === 'string' ? message : JSON.stringify(message)
}

/**
 * Push a polite announcement to the app-wide ARIA live region
 * (`#a11y-announcer`, in `src/index.html`).
 *
 * Shared rather than copied because the clear-then-set-next-frame
 * dance is the part that is easy to leave out and impossible to
 * notice: a live region whose text is assigned the value it already
 * holds is not a change, so the second identical announcement is
 * silently dropped — which is exactly the shape of an announcement
 * worth making twice ("link stale", again, about a different output).
 *
 * Announcements made in the same frame are read together, each its
 * own line, and a repeat within the frame is read once. At most the
 * last `MAX_ANNOUNCEMENT_LINES` are kept, since a hidden tab runs no
 * frames and a tour left playing behind it would otherwise queue
 * everything it said for the moment the tab comes back.
 *
 * Absence of the region is not an error. `src/orbit.html` carries one
 * and so does the SPA, but a module mounted into some other document
 * should cost its caller nothing.
 */
export function announcePolite(message: Announcement): void {
  const live = document.getElementById('a11y-announcer')
  if (!live) return
  // Several announcements in one frame are read together. The region
  // is atomic and each write replaced the last, so three globes
  // drifting off the time label in one pass were read as the third
  // alone. Kept per region, so a document rebuilt with a new one (a
  // test, a remount) never inherits a frame that will not come.
  const waiting = pendingAnnouncements.get(live)
  if (waiting) {
    const key = announcementKey(message)
    if (waiting.some(m => announcementKey(m) === key)) return
    waiting.push(message)
    if (waiting.length > MAX_ANNOUNCEMENT_LINES) waiting.shift()
    return
  }
  pendingAnnouncements.set(live, [message])
  live.textContent = ''
  requestAnimationFrame(() => {
    const messages = pendingAnnouncements.get(live) ?? [message]
    pendingAnnouncements.delete(live)
    // One block each, so a screen reader pauses between them without
    // this joining sentences in any one language's punctuation.
    live.replaceChildren(...messages.map((message) => {
      const line = document.createElement('p')
      if (typeof message === 'string') {
        line.textContent = message
      } else {
        // A run in another language gets its own `lang`, so a screen
        // reader switches voice for it and back after.
        for (const part of message) {
          if (typeof part === 'string') {
            line.append(part)
          } else {
            const run = document.createElement('span')
            run.lang = part.lang
            run.textContent = part.text
            line.append(run)
          }
        }
      }
      return line
    }))
  })
}

/** Messages waiting for the next frame, per live region. */
const pendingAnnouncements = new WeakMap<HTMLElement, Announcement[]>()

/** One line per globe in the largest layout, which is the most one
 *  check can have to say at once. */
const MAX_ANNOUNCEMENT_LINES = 4

/**
 * Keep a custom property on `<html>` set to one measurement of `el`'s
 * box, in whole CSS pixels rounded up, until the returned function is
 * called, which stops watching and removes the property. While `el`
 * has no box (`display: none`, or not yet laid out), or `read` returns
 * null, the property is absent, so a stylesheet reading it falls back
 * to its default.
 *
 * For layout facts CSS cannot derive: the catalog tabs' bottom edge
 * (`catalogTabsUI`) and the first-launch privacy banner's height
 * (`disclosureBanner`), both of which follow the browser's font size
 * as well as `--ui-scale`, so a constant would be wrong exactly for
 * the people who enlarged their text (#133).
 *
 * A `ResizeObserver` catches every change of `el`'s size. Its writes
 * wait for the next animation frame: a write from inside the
 * observer's callback can resize another observed element in the
 * same delivery, and when that element is shallower in the tree the
 * browser reports "ResizeObserver loop completed with undelivered
 * notifications" as a page error, which the app's error capture
 * sends as telemetry. (The privacy banner's height cap reads the
 * tabs' edge, so changing the UI scale with the banner up did
 * exactly that.) The window's `resize` writes at once, and is a
 * backstop for a change of position alone, which no observer
 * reports and which only a measurement of an edge can see. Where
 * `el` moves when other elements change size (a panel docked above
 * them), pass those as `movedBy` and they are observed too. A value
 * equal to the one already written is not written again, since a
 * resize fires on every frame of a drag.
 */
export function publishLayoutPx(
  el: HTMLElement,
  name: string,
  read: (box: DOMRect) => number | null,
  movedBy: readonly Element[] = [],
): () => void {
  const root = document.documentElement.style
  // `undefined` until the first measurement, so that one always writes.
  let written: string | null | undefined
  const update = (): void => {
    const box = el.getBoundingClientRect()
    const measured = box.height > 0 ? read(box) : null
    const value = measured === null ? null : `${Math.ceil(measured)}px`
    if (value === written) return
    written = value
    if (value === null) root.removeProperty(name)
    else root.setProperty(name, value)
  }
  update()
  let frame: number | null = null
  const updateNextFrame = (): void => {
    if (frame !== null) return
    frame = requestAnimationFrame(() => {
      frame = null
      update()
    })
  }
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateNextFrame) : null
  observer?.observe(el, { box: 'border-box' })
  for (const other of movedBy) observer?.observe(other, { box: 'border-box' })
  window.addEventListener('resize', update)
  return () => {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    observer?.disconnect()
    window.removeEventListener('resize', update)
    root.removeProperty(name)
  }
}

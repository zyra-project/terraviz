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
 *
 * A relative value resolves against the page, so on the macOS and
 * Linux desktop builds (`tauri://localhost/`) it comes out `tauri:`
 * and is refused. Data that means a web address should carry one.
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
 * Absence of the region is not an error. `src/orbit.html` carries one
 * and so does the SPA, but a module mounted into some other document
 * should cost its caller nothing.
 */
export function announcePolite(message: string): void {
  const live = document.getElementById('a11y-announcer')
  if (!live) return
  live.textContent = ''
  requestAnimationFrame(() => {
    live.textContent = message
  })
}

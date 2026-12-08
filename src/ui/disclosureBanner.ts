// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * First-session disclosure banner.
 *
 * Shown on first launch to make the telemetry posture visible without
 * making the user dig into Tools → Privacy. Four pieces:
 *   - one-line summary of what's collected and that it's anonymous
 *   - a "Privacy settings" button that opens privacyUI
 *   - a "Read policy" link to /privacy
 *   - a dismiss button
 *
 * Dismissal persists in localStorage under `sos-disclosure-seen`.
 * We emit a `settings_changed` event with key `disclosure_seen` on
 * dismiss so the ingest side can confirm the banner actually ran
 * (and, eventually, that users aren't silently bouncing off it).
 *
 * The banner does not block the app — it's a non-modal strip at the
 * top of the viewport, a labelled region a screen reader can jump to.
 * It is placed right after the skip link, so it comes first in
 * reading and focus order as it does on screen; it used to be
 * appended last, about 630 Tab stops from the catalog's search box.
 * Its text is announced through the app-wide `#a11y-announcer`,
 * without stealing focus: at launch once the loading screen has had
 * its last word (`announceDisclosureBanner`, from `main.ts`), and
 * when the badge expands. It used to be its own `aria-live` region,
 * which announced nothing: a live region is read when its content
 * changes, and this one arrived with its content already in it and
 * never changed. Dismissing it returns focus to where it was before
 * it entered the notice, since the catalog's content moves up at the
 * same moment.
 *
 * On small viewports (≤ 600 px wide OR ≤ 480 px tall — typical for
 * embedded iframe demos and phones) the full banner would dominate
 * the available real estate and obscure the globe. In that case we
 * render a small pulsing shield badge in the top-left corner instead;
 * tapping the badge expands to the full banner content. The choice
 * is made once at show time — no resize listener — to keep the
 * behaviour predictable.
 */

import { emit } from '../analytics'
import { openPrivacyUI } from './privacyUI'
import { t, tAttr, tHtml } from '../i18n'
import { announcePolite, publishLayoutPx } from './domUtils'

const STORAGE_KEY = 'sos-disclosure-seen'

/** Below either of these dimensions, render the badge instead of
 *  the full banner. Picked to match the existing privacy-ui.css
 *  ≤ 600 px breakpoint plus a height check that catches embedded
 *  demos with short aspect ratios. */
const SMALL_VIEWPORT_WIDTH = 600
const SMALL_VIEWPORT_HEIGHT = 480

/** How long the badge pulses before settling into a quiet rest
 *  state. Pulse is for attention on first appearance, not nagging. */
const PULSE_DURATION_MS = 6000

let mounted = false

/** Custom property on `<html>` holding the full banner's height (px)
 *  while it is on screen. Absent otherwise, and while only the badge
 *  shows. The catalog reads it to start below the banner
 *  (`browse.css`), which sits at a top edge CSS already knows
 *  (`--disclosure-banner-top`), so only the height is measured. */
export const BANNER_HEIGHT_VAR = '--disclosure-banner-height'

/** Stops keeping `BANNER_HEIGHT_VAR` current, and clears it. Null
 *  while the full banner is not on screen. */
let stopWatchingHeight: (() => void) | null = null

/** Remove whichever form is on screen and stop measuring it. */
function removeBannerAndBadge(): void {
  stopWatchingHeight?.()
  stopWatchingHeight = null
  document.getElementById('disclosure-banner')?.remove()
  document.getElementById('disclosure-badge')?.remove()
}

/** True from show until the launch announcement is made, or until
 *  the notice is expanded (which announces itself) or goes away. */
let launchAnnouncementPending = false

/** Where focus was before it entered the banner or the badge. */
let focusBeforeNotice: HTMLElement | null = null

/** Put the notice right after the skip link, so it comes first in
 *  reading and focus order, as it does on screen. Still a child of
 *  `<body>`, which `browse.css`'s `:has(> #disclosure-banner)` needs. */
function placeNotice(el: HTMLElement): void {
  const skip = document.querySelector('body > .skip-link')
  if (skip) skip.after(el)
  else document.body.prepend(el)
  el.addEventListener('focusin', (ev) => {
    const from = ev.relatedTarget
    if (from instanceof HTMLElement && !el.contains(from)) focusBeforeNotice = from
  })
  // A mouse press in Safari, whose buttons take no focus on click,
  // clears focus to <body> in its mousedown default (WebKit does this
  // on purpose for a click on a link or button), so by the click there
  // is neither a focusin nor a focused control left to read. Pointerdown
  // comes before that, in the capture phase before any handler inside.
  el.addEventListener('pointerdown', () => {
    const here = focusOutside(el)
    if (here) focusBeforeNotice = here
  }, true)
}

/** The focused element, when it is a control outside the notice:
 *  null for <body>, nothing focused, or focus inside the notice. */
function focusOutside(notice: Element): HTMLElement | null {
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body && !notice.contains(active) ? active : null
}

/** Return focus to where it was before the notice took it, if that
 *  element is still on screen. Otherwise leave it: the browser goes
 *  on from where the notice was, which is now the top of the page. */
function restoreFocus(): void {
  const target = focusBeforeNotice
  focusBeforeNotice = null
  if (target?.isConnected && target.getClientRects().length > 0) target.focus()
}
/** Tracks the badge's pulse-settle setTimeout so dispose / dismiss
 *  / expand paths can cancel it. Without this, a stale callback
 *  from a previous show could later fire after a new badge has
 *  been mounted and silently strip its pulse. */
let pulseTimer: ReturnType<typeof setTimeout> | null = null

/** Cancel any pending pulse-settle timer. Idempotent. */
function clearPulseTimer(): void {
  if (pulseTimer != null) {
    clearTimeout(pulseTimer)
    pulseTimer = null
  }
}

/** Has the user already dismissed the banner? */
export function hasSeenDisclosure(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    // Treat a locked-down storage (private mode, some school devices)
    // as "seen" so the banner doesn't nag on every reload when we
    // can't persist dismissal.
    return true
  }
}

/** Persist the dismissal. Silent on storage failure. */
function markSeen(): void {
  try {
    localStorage.setItem(STORAGE_KEY, '1')
  } catch {
    // ignore
  }
}

/** True when the viewport is small enough that the full banner
 *  would obscure most of the app. Exported for tests. */
export function isSmallViewport(): boolean {
  return (
    window.innerWidth <= SMALL_VIEWPORT_WIDTH ||
    window.innerHeight <= SMALL_VIEWPORT_HEIGHT
  )
}

/** Build + attach the full banner DOM. */
function buildBanner(): HTMLElement {
  const banner = document.createElement('section')
  banner.id = 'disclosure-banner'
  banner.className = 'disclosure-banner'
  banner.setAttribute('role', 'region')
  // setAttribute is API-level (browser handles attribute escaping
  // internally), so plain t() is safe here. innerHTML below is
  // string-level: every translated value flows through tHtml/tAttr.
  banner.setAttribute('aria-label', t('disclosureBanner.aria'))
  banner.innerHTML = `
    <p class="disclosure-banner-text">${tHtml('disclosureBanner.text')}</p>
    <div class="disclosure-banner-actions">
      <button
        type="button"
        id="disclosure-banner-settings"
        class="disclosure-banner-btn disclosure-banner-btn-secondary"
      >${tHtml('disclosureBanner.settings')}</button>
      <a
        id="disclosure-banner-policy"
        class="disclosure-banner-link"
        href="/privacy"
        target="_blank"
        rel="noopener"
      >${tHtml('disclosureBanner.policy')}</a>
      <button
        type="button"
        id="disclosure-banner-dismiss"
        class="disclosure-banner-btn disclosure-banner-btn-primary"
        aria-label="${tAttr('disclosureBanner.dismiss.aria')}"
      >${tHtml('disclosureBanner.dismiss')}</button>
    </div>
  `
  placeNotice(banner)
  stopWatchingHeight?.()
  stopWatchingHeight = publishLayoutPx(banner, BANNER_HEIGHT_VAR, (box) => box.height)
  return banner
}

/** The full banner's announcement: its own text, after the region's
 *  name. */
function announceBanner(): void {
  announcePolite(t('disclosureBanner.announce.banner', { text: t('disclosureBanner.text') }))
}

/** Build + attach the small-viewport badge (pulsing shield icon).
 *  Click expands to the full banner. */
function buildBadge(): HTMLElement {
  const badge = document.createElement('button')
  badge.id = 'disclosure-badge'
  badge.type = 'button'
  badge.className = 'disclosure-badge disclosure-badge--pulse'
  badge.setAttribute('aria-label', t('disclosureBanner.badge.aria'))
  badge.innerHTML = `
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12 2 L4 5 V12 C4 17 7.5 21 12 22 C16.5 21 20 17 20 12 V5 L12 2 Z" fill="currentColor" />
      <path d="M8.5 12 L11 14.5 L15.5 9.5" stroke="white" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  `
  placeNotice(badge)
  return badge
}

/** Wire the standard banner buttons (dismiss + settings shortcut).
 *  Used both when the banner renders directly on a large viewport
 *  AND when it expands from the small-viewport badge on click. */
function wireBannerHandlers(): void {
  document
    .getElementById('disclosure-banner-dismiss')
    ?.addEventListener('click', () => dismiss(), { once: true })

  document
    .getElementById('disclosure-banner-settings')
    ?.addEventListener('click', () => {
      // Opening settings counts as engagement — dismiss the banner
      // so the user isn't pestered by it after they've acted. The
      // dialog takes focus, and returns it on close to where the
      // visitor was, since the button that opened it goes with the
      // banner. That is focus outside the banner now, when there is
      // some (a screen reader that activates without moving focus),
      // which beats a return point recorded on an earlier visit to the
      // banner. Otherwise it is the return point: where focus was
      // before it entered the banner, or before a mouse press cleared it
      // (Safari). Failing both the dialog is given nothing, not the
      // removed button.
      const banner = document.getElementById('disclosure-banner')
      const back = (banner && focusOutside(banner)) ?? focusBeforeNotice
      dismiss({ restoreFocus: false })
      openPrivacyUI(back?.isConnected ? back : null)
    }, { once: true })
}

/** Tear down the badge and render the full banner in its place.
 *  Triggered by the user tapping the badge.
 *
 *  Focus management: the user just clicked a button (the badge)
 *  that no longer exists in the DOM, so the browser would drop
 *  focus to <body> by default — bad for keyboard / screen-reader
 *  users. Move focus to the dismiss button so the next Tab /
 *  Enter has a sensible target. */
function expandBadgeToBanner(): void {
  clearPulseTimer()
  document.getElementById('disclosure-badge')?.remove()
  buildBanner()
  wireBannerHandlers()
  const focusTarget = document.getElementById('disclosure-banner-dismiss')
  if (focusTarget instanceof HTMLElement) {
    focusTarget.focus()
  }
  // Focus lands on "Got it", which would be read without the notice
  // it dismisses. The visitor asked for this, so it is said now, and
  // replaces the badge's launch announcement if that is still to come.
  launchAnnouncementPending = false
  announceBanner()
}

/** Dismiss: persist, emit, remove DOM. Tolerates either form
 *  (banner or badge) being live. */
function dismiss({ restoreFocus: restore = true } = {}): void {
  clearPulseTimer()
  markSeen()
  emit({
    event_type: 'settings_changed',
    key: 'disclosure_seen',
    value_class: 'dismissed',
  })
  const banner = document.getElementById('disclosure-banner')
  // Focus in the banner goes with it. So does focus a mouse press on
  // its button cleared to <body> (Safari), which has a return point
  // only when that press recorded one.
  const active = document.activeElement
  const hadFocus = !!banner && (banner.contains(active) || active === document.body || active === null)
  removeBannerAndBadge()
  launchAnnouncementPending = false
  mounted = false
  if (hadFocus && restore) restoreFocus()
  focusBeforeNotice = null
}

/**
 * Show the banner if the user has not already dismissed it.
 * Idempotent — a second call while the banner is visible is a no-op.
 * Returns true when the banner (or badge) was actually rendered.
 */
export function showDisclosureBannerIfNeeded(): boolean {
  if (mounted) return false
  if (hasSeenDisclosure()) return false
  mounted = true
  focusBeforeNotice = null
  launchAnnouncementPending = true

  if (isSmallViewport()) {
    const badge = buildBadge()
    badge.addEventListener('click', () => expandBadgeToBanner(), { once: true })
    // Settle the pulse after a few seconds even if the user
    // doesn't tap — pulse is for attention on first appearance,
    // not for steady nagging. Capture the badge in the closure so
    // a stale callback can never strip the pulse class from a
    // *different* badge mounted later (after dispose / re-show).
    // We also store the timer id at module scope so dispose paths
    // can cancel it eagerly.
    clearPulseTimer()
    pulseTimer = setTimeout(() => {
      pulseTimer = null
      badge.classList.remove('disclosure-badge--pulse')
    }, PULSE_DURATION_MS)
  } else {
    buildBanner()
    wireBannerHandlers()
  }

  return true
}

/**
 * Announce the notice on screen, once: the banner's text, or for the
 * badge where it is and what it opens. Without the badge's line, a
 * screen-reader user would learn of the notice only by tabbing onto
 * it.
 *
 * Not said at show time, because the notice is built during boot, and
 * a polite line said then (about ten seconds of speech for the
 * banner) is cut off by what follows within the second: the loading
 * screen's assertive "Ready" and the catalog search box taking focus.
 * `main.ts` calls this as the loading screen starts to fade, after
 * both. A no-op when nothing is pending, so later calls (each dataset
 * load hides the loading screen again) say nothing.
 */
export function announceDisclosureBanner(): void {
  if (!launchAnnouncementPending) return
  launchAnnouncementPending = false
  if (document.getElementById('disclosure-banner')) announceBanner()
  else if (document.getElementById('disclosure-badge')) announcePolite(t('disclosureBanner.announce'))
}

/** Tear down. Idempotent. Exposed for tests. */
export function disposeDisclosureBanner(): void {
  clearPulseTimer()
  removeBannerAndBadge()
  launchAnnouncementPending = false
  focusBeforeNotice = null
  mounted = false
}

/** Test helper to forget the persisted dismissal. */
export function resetDisclosureForTests(): void {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore
  }
}

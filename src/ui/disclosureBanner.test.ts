// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import {
  showDisclosureBannerIfNeeded,
  hasSeenDisclosure,
  disposeDisclosureBanner,
  resetDisclosureForTests,
  isSmallViewport,
  BANNER_HEIGHT_VAR,
  announceDisclosureBanner,
} from './disclosureBanner'
import { closePrivacyUI, disposePrivacyUI, isPrivacyUIOpen } from './privacyUI'
import { playbackShortcutFor } from './playbackController'
import { resetForTests, __peek } from '../analytics/emitter'
import { setTier } from '../analytics/config'

/** announcePolite writes on the next frame. */
const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()))

/** Force the window to a viewport size for the duration of the test.
 *  The stubs are torn down by `vi.unstubAllGlobals()` in afterEach
 *  (vi.restoreAllMocks alone does NOT reset stubGlobal stubs). */
function setViewport(width: number, height: number): void {
  vi.stubGlobal('innerWidth', width)
  vi.stubGlobal('innerHeight', height)
}

beforeEach(() => {
  // The badge path looks up #a11y-announcer to push a polite
  // announcement when it mounts. Provide one in the test DOM
  // so that path runs (and is testable). Tests that care about
  // the announcement assert on its textContent after rAF.
  document.body.innerHTML = '<div id="a11y-announcer" aria-live="polite" aria-atomic="true"></div>'
  localStorage.clear()
  resetForTests()
  resetDisclosureForTests()
  disposeDisclosureBanner()
  disposePrivacyUI()
  setTier('essential')
  // Default to a comfortably large viewport so existing tests
  // hit the full-banner branch.
  setViewport(1280, 800)
})

afterEach(() => {
  disposeDisclosureBanner()
  disposePrivacyUI()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('disclosureBanner — show once', () => {
  it('renders on first call and remembers the dismissal afterwards', () => {
    expect(hasSeenDisclosure()).toBe(false)
    expect(showDisclosureBannerIfNeeded()).toBe(true)

    const banner = document.getElementById('disclosure-banner')
    expect(banner).not.toBeNull()

    // Dismiss
    const dismiss = document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement
    dismiss.click()

    expect(document.getElementById('disclosure-banner')).toBeNull()
    expect(hasSeenDisclosure()).toBe(true)

    // Second call is a no-op
    expect(showDisclosureBannerIfNeeded()).toBe(false)
    expect(document.getElementById('disclosure-banner')).toBeNull()
  })

  it('is a no-op when storage already marks it seen', () => {
    localStorage.setItem('sos-disclosure-seen', '1')
    expect(showDisclosureBannerIfNeeded()).toBe(false)
    expect(document.getElementById('disclosure-banner')).toBeNull()
  })

  it('is idempotent while visible — a second call does not double-render', () => {
    expect(showDisclosureBannerIfNeeded()).toBe(true)
    expect(showDisclosureBannerIfNeeded()).toBe(false)
    const banners = document.querySelectorAll('#disclosure-banner')
    expect(banners.length).toBe(1)
  })
})

describe('disclosureBanner — emits on dismiss', () => {
  it('records a settings_changed event with key=disclosure_seen', () => {
    showDisclosureBannerIfNeeded()
    const dismiss = document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement
    dismiss.click()

    const evs = __peek()
    const dismissed = evs.find(
      (e): e is Extract<typeof e, { event_type: 'settings_changed' }> =>
        e.event_type === 'settings_changed' && e.key === 'disclosure_seen',
    )
    expect(dismissed).toBeTruthy()
    expect(dismissed?.value_class).toBe('dismissed')
  })
})

describe('disclosureBanner — Privacy settings shortcut', () => {
  it('clicking Privacy settings opens the privacy dialog and dismisses the banner', () => {
    showDisclosureBannerIfNeeded()
    const settings = document.getElementById('disclosure-banner-settings') as HTMLButtonElement
    settings.click()

    expect(document.getElementById('disclosure-banner')).toBeNull()
    expect(hasSeenDisclosure()).toBe(true)
    expect(isPrivacyUIOpen()).toBe(true)
  })
})

describe('disclosureBanner — a11y shape', () => {
  it('is a labelled region, not a live region', () => {
    showDisclosureBannerIfNeeded()
    const banner = document.getElementById('disclosure-banner')!
    expect(banner.getAttribute('role')).toBe('region')
    expect(banner.getAttribute('aria-label')).toMatch(/privacy/i)
    // A live region created with its content already in it is never
    // announced; the announcer below does that job.
    expect(banner.hasAttribute('aria-live')).toBe(false)
  })

  it('says nothing while it is built, and its text when the page is ready', async () => {
    const live = document.getElementById('a11y-announcer')!
    showDisclosureBannerIfNeeded()
    await nextFrame()
    // Said during boot, the line would be cut off by the loading
    // screen's assertive "Ready" and the search box's autofocus.
    expect(live.textContent).toBe('')
    announceDisclosureBanner()
    await nextFrame()
    expect(live.textContent).toMatch(/^privacy notice/i)
    expect(live.textContent).toContain('anonymous usage events')
  })

  it('announces once, however often the loading screen hides', async () => {
    const live = document.getElementById('a11y-announcer')!
    showDisclosureBannerIfNeeded()
    announceDisclosureBanner()
    await nextFrame()
    live.textContent = ''
    announceDisclosureBanner()
    await nextFrame()
    expect(live.textContent).toBe('')
  })

  it('announces nothing once the banner is gone', async () => {
    const live = document.getElementById('a11y-announcer')!
    showDisclosureBannerIfNeeded()
    ;(document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement).click()
    announceDisclosureBanner()
    await nextFrame()
    expect(live.textContent).toBe('')
  })

  it('links to the canonical /privacy page', () => {
    showDisclosureBannerIfNeeded()
    const link = document.getElementById('disclosure-banner-policy') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('/privacy')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
  })
})

// ---------------------------------------------------------------------------
// Small-viewport collapsed form
// ---------------------------------------------------------------------------
describe('disclosureBanner — small-viewport badge', () => {
  it('isSmallViewport reports true at narrow widths', () => {
    setViewport(500, 800)
    expect(isSmallViewport()).toBe(true)
  })

  it('isSmallViewport reports true at short heights', () => {
    setViewport(1280, 400)
    expect(isSmallViewport()).toBe(true)
  })

  it('isSmallViewport reports false on a comfortable desktop viewport', () => {
    setViewport(1280, 800)
    expect(isSmallViewport()).toBe(false)
  })

  it('renders the badge instead of the banner on a small viewport', () => {
    setViewport(500, 400)

    expect(showDisclosureBannerIfNeeded()).toBe(true)

    expect(document.getElementById('disclosure-banner')).toBeNull()
    const badge = document.getElementById('disclosure-badge')
    expect(badge).not.toBeNull()
    expect(badge!.classList.contains('disclosure-badge--pulse')).toBe(true)
    expect(badge!.getAttribute('aria-label')).toMatch(/privacy/i)
  })

  it('clicking the badge expands to the full banner content', () => {
    setViewport(500, 400)
    showDisclosureBannerIfNeeded()

    const badge = document.getElementById('disclosure-badge') as HTMLButtonElement
    badge.click()

    expect(document.getElementById('disclosure-badge')).toBeNull()
    const banner = document.getElementById('disclosure-banner')
    expect(banner).not.toBeNull()
    // Same buttons as the desktop banner — Privacy settings,
    // Read policy, Got it.
    expect(document.getElementById('disclosure-banner-settings')).not.toBeNull()
    expect(document.getElementById('disclosure-banner-policy')).not.toBeNull()
    expect(document.getElementById('disclosure-banner-dismiss')).not.toBeNull()
  })

  it('dismissing from the expanded banner persists and removes everything', () => {
    setViewport(500, 400)
    showDisclosureBannerIfNeeded()

    const badge = document.getElementById('disclosure-badge') as HTMLButtonElement
    badge.click()

    const dismiss = document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement
    dismiss.click()

    expect(document.getElementById('disclosure-banner')).toBeNull()
    expect(document.getElementById('disclosure-badge')).toBeNull()
    expect(hasSeenDisclosure()).toBe(true)

    // Subsequent shows are a no-op even with a small viewport.
    expect(showDisclosureBannerIfNeeded()).toBe(false)
  })

  it('emits the same dismissal event whether dismissed from the banner or the expanded badge', () => {
    setViewport(500, 400)
    showDisclosureBannerIfNeeded();
    (document.getElementById('disclosure-badge') as HTMLButtonElement).click();
    (document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement).click()

    const evs = __peek()
    const dismissed = evs.find(
      (e): e is Extract<typeof e, { event_type: 'settings_changed' }> =>
        e.event_type === 'settings_changed' && e.key === 'disclosure_seen',
    )
    expect(dismissed).toBeTruthy()
    expect(dismissed?.value_class).toBe('dismissed')
  })

  it('disposeDisclosureBanner cleans up the badge as well as the banner', () => {
    setViewport(500, 400)
    showDisclosureBannerIfNeeded()
    expect(document.getElementById('disclosure-badge')).not.toBeNull()

    disposeDisclosureBanner()
    expect(document.getElementById('disclosure-badge')).toBeNull()
    // After disposing, mounted resets so a fresh show works again.
    expect(showDisclosureBannerIfNeeded()).toBe(true)
  })

  it('mounts a polite announcement to #a11y-announcer so AT users discover the badge', async () => {
    setViewport(500, 400)
    showDisclosureBannerIfNeeded()
    announceDisclosureBanner()
    await nextFrame()

    const live = document.getElementById('a11y-announcer')!
    expect(live.textContent).toMatch(/privacy notice/i)
    expect(live.textContent).toMatch(/shield/i)
  })

  it('announces the banner\'s text when the badge expands, and not the badge\'s line after it', async () => {
    setViewport(500, 400)
    showDisclosureBannerIfNeeded()
    ;(document.getElementById('disclosure-badge') as HTMLButtonElement).click()
    await nextFrame()
    const live = document.getElementById('a11y-announcer')!
    expect(live.textContent).toContain('anonymous usage events')
    expect(live.textContent).not.toMatch(/shield/i)
    // The launch line, had the loading screen not faded yet, is now
    // the wrong one: the badge is gone.
    live.textContent = ''
    announceDisclosureBanner()
    await nextFrame()
    expect(live.textContent).toBe('')
  })

  it('expanding the badge moves focus to the dismiss button so keyboard users do not lose context', () => {
    setViewport(500, 400)
    showDisclosureBannerIfNeeded()

    const badge = document.getElementById('disclosure-badge') as HTMLButtonElement
    badge.focus()
    expect(document.activeElement).toBe(badge)

    badge.click()

    const dismiss = document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement
    // Focus should land on the dismiss button rather than dropping
    // to <body> when the badge is removed.
    expect(document.activeElement).toBe(dismiss)
  })
})

// ---------------------------------------------------------------------------
// Pulse settle timer + race
// ---------------------------------------------------------------------------
describe('disclosureBanner — pulse settle timer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('removes the pulse class after the settle interval elapses', () => {
    setViewport(500, 400)
    showDisclosureBannerIfNeeded()

    const badge = document.getElementById('disclosure-badge') as HTMLElement
    expect(badge.classList.contains('disclosure-badge--pulse')).toBe(true)

    // PULSE_DURATION_MS is 6000 in the source. Advance well past it.
    vi.advanceTimersByTime(7000)

    expect(badge.classList.contains('disclosure-badge--pulse')).toBe(false)
  })

  it('a stale pulse timeout from a disposed badge cannot strip the pulse from a freshly-mounted one', () => {
    setViewport(500, 400)

    // T=0: first show schedules its pulse-settle timer for T=6000.
    showDisclosureBannerIfNeeded()

    // T=2000: dispose. The original badge is gone; the original
    // timer must be cancelled, otherwise it will fire at T=6000
    // and strip the pulse class from whatever badge happens to be
    // mounted then.
    vi.advanceTimersByTime(2000)
    disposeDisclosureBanner()

    // T=2000: re-show. New badge gets pulse class, new timer
    // scheduled for T=8000 (current time + PULSE_DURATION_MS).
    showDisclosureBannerIfNeeded()
    const badge = document.getElementById('disclosure-badge') as HTMLElement
    expect(badge.classList.contains('disclosure-badge--pulse')).toBe(true)

    // T=6000: advance to when the *original* timer would have
    // fired. If the cancel-on-dispose fix is missing, the pulse
    // class would be stripped here.
    vi.advanceTimersByTime(4000)
    expect(badge.classList.contains('disclosure-badge--pulse')).toBe(true)

    // T=8000: the *new* timer fires normally on its own schedule.
    vi.advanceTimersByTime(2000)
    expect(badge.classList.contains('disclosure-badge--pulse')).toBe(false)
  })
})

describe('disclosureBanner — publishes its height for the catalog\'s room', () => {
  /** The banner's height, as layout would report it. */
  let height = 80.4
  let resize: (() => void) | null = null
  let disconnects = 0

  beforeEach(() => {
    height = 80.4
    resize = null
    disconnects = 0
    const real = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.id !== 'disclosure-banner') return real.call(this)
      return { top: 70, bottom: 70 + height, height, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resize = cb }
      observe(): void {}
      disconnect(): void { disconnects += 1 }
    })
  })

  const published = (): string => document.documentElement.style.getPropertyValue(BANNER_HEIGHT_VAR)

  it('publishes the full banner\'s height, rounded up, while it is shown', async () => {
    showDisclosureBannerIfNeeded()
    expect(published()).toBe('81px')
    // A larger text size wraps the banner onto more lines.
    height = 122
    resize!()
    await nextFrame()
    expect(published()).toBe('122px')
  })

  it('clears the height when the banner is dismissed', () => {
    showDisclosureBannerIfNeeded()
    ;(document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement).click()
    expect(published()).toBe('')
    expect(disconnects).toBe(1)
  })

  it('clears the height when Privacy settings dismisses the banner', () => {
    showDisclosureBannerIfNeeded()
    ;(document.getElementById('disclosure-banner-settings') as HTMLButtonElement).click()
    expect(published()).toBe('')
  })

  it('clears the height on dispose', () => {
    showDisclosureBannerIfNeeded()
    disposeDisclosureBanner()
    expect(published()).toBe('')
    expect(disconnects).toBe(1)
  })

  it('publishes nothing for the badge, and the banner\'s height once it expands', () => {
    setViewport(390, 844)
    showDisclosureBannerIfNeeded()
    expect(document.getElementById('disclosure-badge')).not.toBeNull()
    expect(published()).toBe('')
    ;(document.getElementById('disclosure-badge') as HTMLButtonElement).click()
    expect(published()).toBe('81px')
  })
})

describe('disclosureBanner — place in reading order, and focus', () => {
  it('sits right after the skip link, first in reading and focus order', () => {
    document.body.insertAdjacentHTML('afterbegin', '<a href="#container" class="skip-link">Skip</a>')
    document.body.insertAdjacentHTML('beforeend', '<div id="ui"><button id="later">Later</button></div>')
    showDisclosureBannerIfNeeded()
    const skip = document.querySelector('.skip-link')!
    expect(skip.nextElementSibling?.id).toBe('disclosure-banner')
    expect(document.getElementById('disclosure-banner')!.parentElement).toBe(document.body)
  })

  it('goes first in <body> where there is no skip link, and so does the badge', () => {
    setViewport(390, 844)
    showDisclosureBannerIfNeeded()
    expect(document.body.firstElementChild?.id).toBe('disclosure-badge')
  })

  /** A control outside the notice, laid out as far as the restore's
   *  visibility check can tell (jsdom gives every element no boxes). */
  function controlOnScreen(id: string): HTMLButtonElement {
    document.body.insertAdjacentHTML('beforeend', `<button id="${id}">x</button>`)
    const el = document.getElementById(id) as HTMLButtonElement
    vi.spyOn(el, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    return el
  }

  it('returns focus to where it was before the notice when "Got it" dismisses it', () => {
    const search = controlOnScreen('search')
    showDisclosureBannerIfNeeded()
    search.focus()
    const gotIt = document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement
    gotIt.focus()
    gotIt.click()
    expect(document.activeElement).toBe(search)
  })

  it('returns focus to where it was before the badge, after the badge expands and is dismissed', () => {
    setViewport(390, 844)
    const search = controlOnScreen('search')
    showDisclosureBannerIfNeeded()
    search.focus()
    const badge = document.getElementById('disclosure-badge') as HTMLButtonElement
    badge.focus()
    badge.click()
    expect(document.activeElement?.id).toBe('disclosure-banner-dismiss')
    ;(document.activeElement as HTMLButtonElement).click()
    expect(document.activeElement).toBe(search)
  })

  it('leaves focus alone when it was not in the banner', () => {
    const search = controlOnScreen('search')
    const other = controlOnScreen('other')
    showDisclosureBannerIfNeeded()
    search.focus()
    ;(document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement).focus()
    other.focus()
    ;(document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement).click()
    expect(document.activeElement).toBe(other)
  })

  it('does not send focus to a control that has gone from the page', () => {
    const search = controlOnScreen('search')
    showDisclosureBannerIfNeeded()
    search.focus()
    const gotIt = document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement
    gotIt.focus()
    search.remove()
    gotIt.click()
    expect(document.activeElement).not.toBe(search)
  })

  it('hands Privacy settings the control focus came from, for the dialog to return to', () => {
    const search = controlOnScreen('search')
    showDisclosureBannerIfNeeded()
    search.focus()
    const settings = document.getElementById('disclosure-banner-settings') as HTMLButtonElement
    settings.focus()
    settings.click()
    expect(isPrivacyUIOpen()).toBe(true)
    // The button that opened the dialog is gone with the banner.
    closePrivacyUI()
    expect(document.activeElement).toBe(search)
  })

  // A screen reader activating the button moves no focus into the
  // notice: focus is still where it was.
  it('returns focus to where it was when the press moved none', () => {
    const search = controlOnScreen('search')
    showDisclosureBannerIfNeeded()
    search.focus()
    ;(document.getElementById('disclosure-banner-settings') as HTMLButtonElement).click()
    expect(isPrivacyUIOpen()).toBe(true)
    closePrivacyUI()
    expect(document.activeElement).toBe(search)
  })

  // A mouse press in Safari clears focus to <body> in its mousedown
  // default, before the click: what pointerdown saw is all there is.
  function safariClick(button: HTMLButtonElement, focused: HTMLElement): void {
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    focused.blur()
    button.click()
  }

  it('returns focus to the control a Safari mouse press cleared, from Privacy settings', () => {
    const search = controlOnScreen('search')
    showDisclosureBannerIfNeeded()
    search.focus()
    safariClick(document.getElementById('disclosure-banner-settings') as HTMLButtonElement, search)
    expect(isPrivacyUIOpen()).toBe(true)
    closePrivacyUI()
    expect(document.activeElement).toBe(search)
  })

  it('returns focus to the control a Safari mouse press cleared, from "Got it"', () => {
    const search = controlOnScreen('search')
    showDisclosureBannerIfNeeded()
    search.focus()
    safariClick(document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement, search)
    expect(document.getElementById('disclosure-banner')).toBeNull()
    expect(document.activeElement).toBe(search)
  })

  it('prefers where focus is now to where it was on an earlier visit to the banner', () => {
    const search = controlOnScreen('search')
    const card = controlOnScreen('card')
    showDisclosureBannerIfNeeded()
    search.focus()
    ;(document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement).focus()
    card.focus()
    // A screen reader activates Privacy settings without moving focus.
    ;(document.getElementById('disclosure-banner-settings') as HTMLButtonElement).click()
    closePrivacyUI()
    expect(document.activeElement).toBe(card)
  })

  // The playback keys leave the banner's by its id: renaming it would
  // hand Home, End and the arrows on "Got it" back to the dataset.
  it('keeps Home, End and the arrows on its buttons from the playback keys', () => {
    showDisclosureBannerIfNeeded()
    const gotIt = document.getElementById('disclosure-banner-dismiss') as HTMLButtonElement
    const outside = controlOnScreen('outside')
    const press = (key: string, target: Element) =>
      playbackShortcutFor({ key, target, defaultPrevented: false, isComposing: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false })
    expect(press('Home', outside)).not.toBeNull()
    for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight']) expect(press(key, gotIt), key).toBeNull()
  })
})

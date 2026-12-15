// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import {
  openPrivacyUI,
  closePrivacyUI,
  isPrivacyUIOpen,
  disposePrivacyUI,
} from './privacyUI'
import { loadConfig, setTier } from '../analytics/config'
import { emit, optOutForPage, resetForTests, size, __peek } from '../analytics/emitter'
import type { LayerLoadedEvent, DwellEvent } from '../types'

// ---- Fixtures ----

function layerLoaded(id = 'A'): LayerLoadedEvent {
  return {
    event_type: 'layer_loaded',
    layer_id: id,
    layer_source: 'network',
    slot_index: '0',
    trigger: 'browse',
    load_ms: 100,
  }
}

function dwell(): DwellEvent {
  return {
    event_type: 'dwell',
    view_target: 'chat',
    duration_ms: 1000,
  }
}

// ---- Setup ----

beforeEach(() => {
  document.body.innerHTML = ''
  localStorage.clear()
  resetForTests()
})

afterEach(() => {
  disposePrivacyUI()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

// ---- Rendering + open/close ----

describe('privacyUI — open / close', () => {
  it('lazy-mounts the dialog on first open', () => {
    expect(document.getElementById('privacy-ui-panel')).toBeNull()
    openPrivacyUI()
    expect(document.getElementById('privacy-ui-panel')).not.toBeNull()
    expect(isPrivacyUIOpen()).toBe(true)
  })

  it('hides the dialog on close and keeps it in the DOM for reopen', () => {
    openPrivacyUI()
    const panel = document.getElementById('privacy-ui-panel')!
    closePrivacyUI()
    expect(isPrivacyUIOpen()).toBe(false)
    expect(panel.classList.contains('hidden')).toBe(true)
    // Reopen is cheap — same node.
    openPrivacyUI()
    expect(document.getElementById('privacy-ui-panel')).toBe(panel)
    expect(panel.classList.contains('hidden')).toBe(false)
  })

  it('closes on Escape', () => {
    openPrivacyUI()
    const ev = new KeyboardEvent('keydown', { key: 'Escape' })
    document.dispatchEvent(ev)
    expect(isPrivacyUIOpen()).toBe(false)
  })

  it('closes on backdrop click', () => {
    openPrivacyUI()
    const backdrop = document.getElementById('privacy-ui-backdrop')!
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(isPrivacyUIOpen()).toBe(false)
  })

  function triggerOnScreen(id: string): HTMLButtonElement {
    const trigger = document.createElement('button')
    trigger.id = id
    document.body.appendChild(trigger)
    vi.spyOn(trigger, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    return trigger
  }

  it('returns focus to the trigger on close', () => {
    const trigger = triggerOnScreen('fake-trigger')
    const focusSpy = vi.spyOn(trigger, 'focus')

    openPrivacyUI(trigger)
    closePrivacyUI()
    expect(focusSpy).toHaveBeenCalled()
  })

  it('sends focus to the Tools button when the trigger has gone', () => {
    const trigger = triggerOnScreen('fake-trigger')
    const tools = triggerOnScreen('tools-menu-toggle')
    openPrivacyUI(trigger)
    trigger.remove()
    closePrivacyUI()
    expect(document.activeElement).toBe(tools)
    tools.remove()
  })

  it('keeps the first trigger when opened again while open', () => {
    const first = triggerOnScreen('first-trigger')
    openPrivacyUI(first)
    const radio = document.querySelector<HTMLElement>('input[name="privacy-ui-tier"]:checked')!
    expect(document.activeElement).toBe(radio)
    openPrivacyUI(radio)
    closePrivacyUI()
    expect(document.activeElement).toBe(first)
    first.remove()
  })

  it('traps Tab + Shift-Tab focus inside the dialog', () => {
    openPrivacyUI()
    const panel = document.getElementById('privacy-ui-panel')!
    // Use the same query the trap uses, but skip the offsetParent
    // filter — happy-dom doesn't compute layout, so the production
    // filter would zero everything out in this environment. The
    // trap's own selector is what we exercise here.
    // Same selector the trap uses, so first/last match its view.
    const focusables = Array.from(
      panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    )
    expect(focusables.length).toBeGreaterThan(1)
    const first = focusables[0]
    const last = focusables[focusables.length - 1]

    // Tab from the last focusable should cycle back to the first.
    last.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
    expect(document.activeElement).toBe(first)

    // Shift-Tab from the first should cycle to the last.
    first.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true }))
    expect(document.activeElement).toBe(last)
  })
})

describe('privacyUI — tier selection', () => {
  it('reflects the currently persisted tier on open', () => {
    setTier('research')
    openPrivacyUI()
    const checked = document.querySelector<HTMLInputElement>(
      'input[name="privacy-ui-tier"]:checked',
    )
    expect(checked?.value).toBe('research')
  })

  it('persists the new tier and announces the change', () => {
    setTier('essential')
    openPrivacyUI()
    const off = document.querySelector<HTMLInputElement>(
      'input[name="privacy-ui-tier"][value="off"]',
    )!
    off.checked = true
    off.dispatchEvent(new Event('change', { bubbles: true }))

    expect(loadConfig().tier).toBe('off')
    const status = document.getElementById('privacy-ui-status')
    expect(status?.textContent ?? '').toMatch(/off/i)
  })

  it('emits a settings_changed event carrying the new tier', () => {
    setTier('essential')
    openPrivacyUI()
    const research = document.querySelector<HTMLInputElement>(
      'input[name="privacy-ui-tier"][value="research"]',
    )!
    research.checked = true
    research.dispatchEvent(new Event('change', { bubbles: true }))

    const queued = __peek()
    const lastSettings = [...queued]
      .reverse()
      .find((e) => e.event_type === 'settings_changed')
    expect(lastSettings?.key).toBe('telemetry_tier')
    expect(lastSettings?.value_class).toBe('research')
  })

  it('drops the in-flight queue when switching to Off', () => {
    setTier('research')
    // Pre-seed queue *before* opening the UI.
    emit(layerLoaded())
    emit(dwell())
    expect(size()).toBeGreaterThan(0)

    openPrivacyUI()
    const off = document.querySelector<HTMLInputElement>(
      'input[name="privacy-ui-tier"][value="off"]',
    )!
    off.checked = true
    off.dispatchEvent(new Event('change', { bubbles: true }))

    expect(size()).toBe(0)
  })

  it('strips queued Tier B events when stepping down Research → Essential', () => {
    setTier('research')
    emit(layerLoaded()) // Tier A
    emit(dwell()) // Tier B
    expect(__peek().map((e) => e.event_type)).toContain('dwell')

    openPrivacyUI()
    const essential = document.querySelector<HTMLInputElement>(
      'input[name="privacy-ui-tier"][value="essential"]',
    )!
    essential.checked = true
    essential.dispatchEvent(new Event('change', { bubbles: true }))

    const remaining = __peek().map((e) => e.event_type)
    expect(remaining).not.toContain('dwell')
    expect(remaining).toContain('layer_loaded')
  })
})

describe('privacyUI — session ID display', () => {
  it('renders the current in-memory session id, not a persisted one', () => {
    openPrivacyUI()
    const id = document.getElementById('privacy-ui-session-id')?.textContent ?? ''
    // Session IDs are UUID-ish — at minimum non-empty and not persisted.
    expect(id.length).toBeGreaterThan(8)
    for (const key of Object.keys(localStorage)) {
      const val = localStorage.getItem(key) ?? ''
      expect(val).not.toContain(id)
    }
  })
})

describe('privacyUI — accessibility shape', () => {
  it('renders as a modal dialog with a labeled heading', () => {
    openPrivacyUI()
    const panel = document.getElementById('privacy-ui-panel')!
    expect(panel.getAttribute('role')).toBe('dialog')
    expect(panel.getAttribute('aria-modal')).toBe('true')
    const labelledby = panel.getAttribute('aria-labelledby')
    expect(labelledby).toBeTruthy()
    expect(document.getElementById(labelledby!)?.textContent).toMatch(/privacy/i)
  })

  it('uses a radiogroup for the tier selector', () => {
    openPrivacyUI()
    const group = document.querySelector('[role="radiogroup"]')
    expect(group).not.toBeNull()
    const radios = document.querySelectorAll('input[name="privacy-ui-tier"]')
    expect(radios.length).toBe(3)
  })

  it('includes a link to the canonical /privacy page', () => {
    openPrivacyUI()
    const link = document.querySelector<HTMLAnchorElement>('.privacy-ui-policy-link')
    expect(link?.getAttribute('href')).toBe('/privacy')
  })
})

describe('privacyUI — clear visit history (§9.2)', () => {
  // happy-dom doesn't implement window.confirm; tests assign a stub.
  // Capture the original (undefined) and restore it after each test so
  // the stub can't leak into other suites and cause order-dependent
  // flakiness.
  const originalConfirm = window.confirm
  afterEach(() => {
    ;(window as unknown as { confirm: typeof window.confirm }).confirm = originalConfirm
  })

  it('disables the clear button when there is no visit history', async () => {
    const { resetVisitsForTests } = await import('../services/visitMemory')
    resetVisitsForTests()
    localStorage.clear()
    openPrivacyUI()
    const btn = document.getElementById('privacy-ui-clear-visits') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
  })

  it('clears the visit log on confirm and updates the button', async () => {
    const { recordVisit, visitCount, resetVisitsForTests } = await import('../services/visitMemory')
    resetVisitsForTests()
    localStorage.clear()
    recordVisit('a')
    recordVisit('b')
    // happy-dom doesn't implement window.confirm — assign a stub
    // directly (spyOn can't wrap an undefined property).
    window.confirm = vi.fn(() => true)
    openPrivacyUI()
    const btn = document.getElementById('privacy-ui-clear-visits') as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    btn.click()
    expect(visitCount()).toBe(0)
    expect(btn.disabled).toBe(true)
  })

  it('does nothing when the confirm is dismissed', async () => {
    const { recordVisit, visitCount, resetVisitsForTests } = await import('../services/visitMemory')
    resetVisitsForTests()
    localStorage.clear()
    recordVisit('a')
    window.confirm = vi.fn(() => false)
    openPrivacyUI()
    ;(document.getElementById('privacy-ui-clear-visits') as HTMLButtonElement).click()
    expect(visitCount()).toBe(1)
  })
})

describe('privacyUI — page opt-out note', () => {
  it('is hidden on an ordinary page, and describes nothing', () => {
    openPrivacyUI()
    const note = document.getElementById('privacy-ui-pageoptout')
    expect(note?.hidden).toBe(true)
    expect(document.querySelector('.privacy-ui-tiers')?.hasAttribute('aria-describedby')).toBe(false)
    expect(document.getElementById('privacy-ui-panel')?.getAttribute('aria-describedby')).toBe(
      'privacy-ui-desc',
    )
  })

  it('shows when the address turned telemetry off, and describes the radio group', () => {
    setTier('essential')
    optOutForPage('address')
    openPrivacyUI()
    const note = document.getElementById('privacy-ui-pageoptout')
    expect(note?.hidden).toBe(false)
    expect(note?.textContent ?? '').toMatch(/this page sends no telemetry/i)
    expect(note?.textContent ?? '').toMatch(/web address/i)
    expect(document.querySelector('.privacy-ui-tiers')?.getAttribute('aria-describedby')).toBe(
      'privacy-ui-pageoptout',
    )
    // The dialog's description drops "takes effect immediately", which
    // is untrue here, and the note is referenced once, from the group,
    // so a screen reader entering both on open does not read it twice.
    const desc = document.getElementById('privacy-ui-desc')?.textContent ?? ''
    expect(desc).not.toMatch(/immediately/i)
    expect(document.getElementById('privacy-ui-panel')?.getAttribute('aria-describedby')).toBe(
      'privacy-ui-desc',
    )
    // The radios still show the stored tier, which later pages use.
    const checked = document.querySelector<HTMLInputElement>('input[name="privacy-ui-tier"]:checked')
    expect(checked?.value).toBe('essential')
  })

  it('names Global Privacy Control when that is the reason', () => {
    optOutForPage('gpc')
    openPrivacyUI()
    const note = document.getElementById('privacy-ui-pageoptout')
    expect(note?.hidden).toBe(false)
    expect(note?.textContent ?? '').toMatch(/global privacy control/i)
    expect(note?.textContent ?? '').not.toMatch(/web address/i)
    expect(document.getElementById('privacy-ui-desc')?.textContent ?? '').not.toMatch(/immediately/i)
    expect(document.getElementById('privacy-ui-panel')?.getAttribute('aria-describedby')).toBe(
      'privacy-ui-desc',
    )
    expect(document.querySelector('.privacy-ui-tiers')?.getAttribute('aria-describedby')).toBe(
      'privacy-ui-pageoptout',
    )
  })

  it('announces a choice under GPC as saved, naming the signal', () => {
    setTier('essential')
    optOutForPage('gpc')
    openPrivacyUI()
    const research = document.querySelector<HTMLInputElement>(
      'input[name="privacy-ui-tier"][value="research"]',
    )!
    research.checked = true
    research.dispatchEvent(new Event('change', { bubbles: true }))
    expect(loadConfig().tier).toBe('research')
    const status = document.getElementById('privacy-ui-status')?.textContent ?? ''
    expect(status).toMatch(/^saved/i)
    expect(status).toMatch(/global privacy control/i)
    // The choice's settings_changed event is dropped like any other.
    expect(size()).toBe(0)
  })

  it('announces a choice on an opted-out page as saved, not as in effect', () => {
    setTier('essential')
    optOutForPage('address')
    openPrivacyUI()
    const research = document.querySelector<HTMLInputElement>(
      'input[name="privacy-ui-tier"][value="research"]',
    )!
    research.checked = true
    research.dispatchEvent(new Event('change', { bubbles: true }))
    expect(loadConfig().tier).toBe('research')
    const status = document.getElementById('privacy-ui-status')?.textContent ?? ''
    expect(status).toMatch(/^saved/i)
    expect(status).toMatch(/still sends no telemetry/i)
    expect(status).toMatch(/web address/i)
  })

  it('restores the ordinary description and drops every reference once the reason is gone', () => {
    optOutForPage('gpc')
    openPrivacyUI()
    closePrivacyUI()
    // The latch only goes one way in production; resetForTests clears
    // it, which is the one way to reach the shown-to-hidden path.
    resetForTests()
    openPrivacyUI()
    const note = document.getElementById('privacy-ui-pageoptout')
    expect(note?.hidden).toBe(true)
    expect(note?.textContent).toBe('')
    expect(document.querySelector('.privacy-ui-tiers')?.hasAttribute('aria-describedby')).toBe(false)
    expect(document.getElementById('privacy-ui-panel')?.getAttribute('aria-describedby')).toBe(
      'privacy-ui-desc',
    )
    expect(document.getElementById('privacy-ui-desc')?.textContent ?? '').toMatch(/immediately/i)
  })

  it('follows the latch across reopenings', () => {
    openPrivacyUI()
    closePrivacyUI()
    optOutForPage('address')
    openPrivacyUI()
    expect(document.getElementById('privacy-ui-pageoptout')?.hidden).toBe(false)
  })
})

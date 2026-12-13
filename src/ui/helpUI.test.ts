// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { until } from '../test-utils'
import { __installMessagesForTests, __resetI18nForTests, type Locale } from '../i18n'

// Mock chatUI so importing helpUI doesn't pull in the full chat module
vi.mock('./chatUI', () => ({
  closeChat: vi.fn(),
}))

// Mock the general feedback service so we can assert the payload
const submitMock = vi.fn()
vi.mock('../services/generalFeedbackService', () => ({
  submitGeneralFeedback: (...args: unknown[]) => submitMock(...args),
}))

// Mock the screenshot service
vi.mock('../services/screenshotService', () => ({
  captureFullScreen: vi.fn(async () => 'data:image/jpeg;base64,fake'),
  captureGlobeScreenshot: vi.fn(async () => 'data:image/jpeg;base64,fake-globe'),
}))

// Import after mocks are set up
import {
  initHelpUI, disposeHelpUI, openHelp, closeHelp, toggleHelp, setActiveDataset, setFeedbackEnabled, withRatingsBullet,
  feedbackCounterText, feedbackCounterAnnouncement,
} from './helpUI'

function setupDom(): void {
  document.body.innerHTML = `
    <div id="a11y-announcer" aria-live="polite"></div>
    <button id="help-trigger-browse" aria-expanded="false">?</button>
    <button id="help-trigger" aria-expanded="false">
      <span class="help-trigger-icon">?</span>
      <span class="help-trigger-label">Help</span>
    </button>
    <div id="help-backdrop" class="hidden" aria-hidden="true"></div>
    <div id="help-panel" class="hidden" role="dialog" aria-modal="true" aria-hidden="true">
      <div id="help-header">
        <span id="help-title">Help</span>
        <button id="help-close">×</button>
      </div>
      <div class="help-tablist" role="tablist">
        <button class="help-tab active" role="tab" data-tab="guide" id="help-tab-guide" aria-selected="true">Guide</button>
        <button class="help-tab" role="tab" data-tab="feedback" id="help-tab-feedback" aria-selected="false" tabindex="-1">Feedback</button>
      </div>
      <div id="help-tabpanel-guide" class="help-tabpanel" role="tabpanel"></div>
      <div id="help-tabpanel-feedback" class="help-tabpanel hidden" role="tabpanel"></div>
    </div>
  `
}

describe('helpUI', () => {
  beforeEach(() => {
    setupDom()
    submitMock.mockReset()
    initHelpUI()
  })

  afterEach(() => {
    closeHelp()
    disposeHelpUI()
    document.body.innerHTML = ''
  })

  describe('panel open/close', () => {
    it('opens when the trigger is clicked', () => {
      const trigger = document.getElementById('help-trigger')!
      trigger.click()
      const panel = document.getElementById('help-panel')!
      const backdrop = document.getElementById('help-backdrop')!
      expect(panel.classList.contains('hidden')).toBe(false)
      expect(backdrop.classList.contains('hidden')).toBe(false)
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
    })

    it('closes when the backdrop is clicked', () => {
      openHelp()
      const panel = document.getElementById('help-panel')!
      const backdrop = document.getElementById('help-backdrop')!
      expect(panel.classList.contains('hidden')).toBe(false)

      backdrop.click()
      expect(panel.classList.contains('hidden')).toBe(true)
      expect(backdrop.classList.contains('hidden')).toBe(true)
    })

    it('closes when Escape is pressed', () => {
      openHelp()
      const panel = document.getElementById('help-panel')!
      expect(panel.classList.contains('hidden')).toBe(false)

      const evt = new KeyboardEvent('keydown', { key: 'Escape' })
      document.dispatchEvent(evt)
      expect(panel.classList.contains('hidden')).toBe(true)
    })

    it('toggleHelp switches state', () => {
      const panel = document.getElementById('help-panel')!
      toggleHelp()
      expect(panel.classList.contains('hidden')).toBe(false)
      toggleHelp()
      expect(panel.classList.contains('hidden')).toBe(true)
    })

    it('renders guide content on first open', () => {
      openHelp()
      const guide = document.getElementById('help-tabpanel-guide')!
      expect(guide.innerHTML).toContain('Navigating the globe')
      expect(guide.innerHTML).toContain('Guided tours')
      expect(guide.innerHTML).toContain('Talking to Orbit')
    })

    it("ends the Orbit section's list with the bullet on rating replies", () => {
      openHelp()
      const items = document.querySelectorAll('.help-guide-section-orbit ul > li')
      const last = items[items.length - 1]
      expect(items.length).toBeGreaterThan(1)
      expect(last.classList.contains('help-guide-ratings')).toBe(true)
      expect(last.classList.contains('hidden')).toBe(false)
      // Named as a screen reader announces the buttons, not only by shape.
      expect(last.textContent).toContain('Good response and Bad response buttons')
      // One list, so a screen reader counts the bullet with the others.
      expect(document.querySelectorAll('.help-guide-section-orbit ul')).toHaveLength(1)
    })

    it('traps Tab focus inside the dialog', () => {
      openHelp()
      // Switch to the feedback tab so there are multiple focusable
      // elements in the panel (otherwise the trap has nothing to cycle
      // between).
      document.getElementById('help-tab-feedback')!.click()

      const panel = document.getElementById('help-panel')!
      // Find the last focusable element by querying the same way the
      // trap does.
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled])',
      ))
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

  describe('tab switching', () => {
    beforeEach(() => openHelp())

    it('updates aria-selected when a tab is clicked', () => {
      const feedbackTab = document.getElementById('help-tab-feedback')!
      feedbackTab.click()
      expect(feedbackTab.getAttribute('aria-selected')).toBe('true')
      const guideTab = document.getElementById('help-tab-guide')!
      expect(guideTab.getAttribute('aria-selected')).toBe('false')
    })

    it('shows the feedback panel body when the feedback tab is active', () => {
      document.getElementById('help-tab-feedback')!.click()
      const panel = document.getElementById('help-tabpanel-feedback')!
      expect(panel.classList.contains('hidden')).toBe(false)
      // Feedback form rendered
      expect(document.getElementById('help-feedback-form')).toBeTruthy()
      expect(document.getElementById('help-feedback-message')).toBeTruthy()
    })

    it('arrow keys navigate between tabs', () => {
      const guideTab = document.getElementById('help-tab-guide')!
      const feedbackTab = document.getElementById('help-tab-feedback')!
      // Ensure the guide tab is active before the arrow-key test
      guideTab.click()
      expect(guideTab.getAttribute('aria-selected')).toBe('true')

      const evt = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
      guideTab.dispatchEvent(evt)
      expect(feedbackTab.getAttribute('aria-selected')).toBe('true')
      expect(guideTab.getAttribute('aria-selected')).toBe('false')
    })

    // Alt+Left is the browser's Back; it must not switch tabs or be cancelled.
    it.each(['altKey', 'ctrlKey', 'metaKey'] as const)('leaves an arrow held with %s alone', (modifier) => {
      const guideTab = document.getElementById('help-tab-guide')!
      guideTab.click()
      const evt = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true, [modifier]: true })
      guideTab.dispatchEvent(evt)
      expect(guideTab.getAttribute('aria-selected')).toBe('true')
      expect(evt.defaultPrevented).toBe(false)
    })
  })

  describe('a node with feedback turned off (setFeedbackEnabled)', () => {
    afterEach(() => setFeedbackEnabled(true))

    const isHidden = (id: string) => document.getElementById(id)!.classList.contains('hidden')

    it('opens on the Guide tab alone, with no form built', () => {
      setFeedbackEnabled(false)
      openHelp()
      expect(isHidden('help-tab-feedback')).toBe(true)
      expect(isHidden('help-tabpanel-feedback')).toBe(true)
      expect(isHidden('help-tabpanel-guide')).toBe(false)
      expect(document.getElementById('help-feedback-form')).toBeNull()
      expect(document.activeElement).toBe(document.getElementById('help-tab-guide'))
    })

    it("renders the guide with the bullet on rating Orbit's replies hidden", () => {
      setFeedbackEnabled(false)
      openHelp()
      const bullet = document.querySelector('.help-guide-section-orbit .help-guide-ratings')!
      expect(document.getElementById('help-tabpanel-guide')!.innerHTML).toContain('Talking to Orbit')
      expect(bullet.classList.contains('hidden')).toBe(true)
    })

    it('hides that bullet in a guide rendered before the switch, and brings it back', () => {
      openHelp()
      const bullet = document.querySelector('.help-guide-section-orbit .help-guide-ratings')!
      expect(bullet.classList.contains('hidden')).toBe(false)
      setFeedbackEnabled(false)
      expect(bullet.classList.contains('hidden')).toBe(true)
      setFeedbackEnabled(true)
      expect(bullet.classList.contains('hidden')).toBe(false)
    })

    it('leaves arrow keys on the lone Guide tab alone', () => {
      setFeedbackEnabled(false)
      openHelp()
      const guideTab = document.getElementById('help-tab-guide')!
      const evt = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
      guideTab.dispatchEvent(evt)
      expect(guideTab.getAttribute('aria-selected')).toBe('true')
      expect(evt.defaultPrevented).toBe(false)
      expect(document.getElementById('help-feedback-form')).toBeNull()
    })

    it('labels both triggers as Help alone, keys included', () => {
      setFeedbackEnabled(false)
      for (const id of ['help-trigger', 'help-trigger-browse']) {
        const trigger = document.getElementById(id)!
        expect(trigger.getAttribute('aria-label')).toBe('Help')
        expect(trigger.getAttribute('title')).toBe('Help')
        expect(trigger.getAttribute('data-i18n-aria-label')).toBe('help.button.label')
        expect(trigger.getAttribute('data-i18n-title')).toBe('help.button.label')
      }
    })

    it('refuses the Feedback tab even when it is clicked', () => {
      setFeedbackEnabled(false)
      openHelp()
      document.getElementById('help-tab-feedback')!.click()
      expect(document.getElementById('help-tab-guide')!.getAttribute('aria-selected')).toBe('true')
      expect(isHidden('help-tabpanel-feedback')).toBe(true)
      expect(document.getElementById('help-feedback-form')).toBeNull()
    })

    it('says why when it takes away a form that was showing', async () => {
      openHelp()
      document.getElementById('help-tab-feedback')!.click()
      setFeedbackEnabled(false)
      const announcer = document.getElementById('a11y-announcer')!
      await until(() => announcer.textContent !== '', 'the announcement')
      expect(announcer.textContent).toBe("Feedback isn't available on this site. Showing the guide.")
    })

    it('announces nothing when the panel was not showing the form', () => {
      openHelp()
      const announcer = document.getElementById('a11y-announcer')!
      announcer.textContent = 'earlier'
      setFeedbackEnabled(false)
      // announcePolite clears the region synchronously before writing.
      expect(announcer.textContent).toBe('earlier')
    })

    it('sends nothing when the switch lands while a screenshot is captured', async () => {
      const { captureFullScreen } = await import('../services/screenshotService')
      let finishCapture: (v: string) => void = () => {}
      vi.mocked(captureFullScreen).mockImplementationOnce(
        () => new Promise<string>(resolve => { finishCapture = resolve }),
      )
      openHelp()
      document.getElementById('help-tab-feedback')!.click()
      const textarea = document.getElementById('help-feedback-message') as HTMLTextAreaElement
      textarea.value = 'A report the node would discard'
      ;(document.getElementById('help-feedback-screenshot') as HTMLInputElement).checked = true
      const submit = document.getElementById('help-feedback-submit') as HTMLButtonElement
      const form = document.getElementById('help-feedback-form') as HTMLFormElement
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      expect(submit.disabled).toBe(true)

      setFeedbackEnabled(false)
      finishCapture('data:image/jpeg;base64,fake')

      // The handler re-enables its button on every exit path.
      await until(() => !submit.disabled, 'the submit handler to finish')
      expect(submitMock).not.toHaveBeenCalled()
    })

    it('builds the form at once when switched back on with the panel open', () => {
      setFeedbackEnabled(false)
      openHelp()
      setFeedbackEnabled(true)
      document.getElementById('help-tab-feedback')!.click()
      expect(document.getElementById('help-feedback-form')).toBeTruthy()
    })

    it('keeps the tab hidden across a re-init', () => {
      setFeedbackEnabled(false)
      setupDom()
      initHelpUI()
      expect(isHidden('help-tab-feedback')).toBe(true)
      expect(document.getElementById('help-trigger')!.getAttribute('aria-label')).toBe('Help')
    })

    it('removes a form already showing and moves focus to the Guide tab', () => {
      openHelp()
      document.getElementById('help-tab-feedback')!.click()
      const textarea = document.getElementById('help-feedback-message') as HTMLTextAreaElement
      textarea.value = 'A report the node would discard'
      textarea.focus()
      expect(document.activeElement).toBe(textarea)

      setFeedbackEnabled(false)

      expect(document.getElementById('help-feedback-form')).toBeNull()
      expect(isHidden('help-tabpanel-feedback')).toBe(true)
      expect(isHidden('help-tabpanel-guide')).toBe(false)
      const guideTab = document.getElementById('help-tab-guide')!
      expect(guideTab.getAttribute('aria-selected')).toBe('true')
      expect(document.activeElement).toBe(guideTab)
      expect(submitMock).not.toHaveBeenCalled()
    })

    it('leaves focus alone when it was not on the feedback tab or form', () => {
      openHelp()
      const closeBtn = document.getElementById('help-close')!
      closeBtn.focus()
      setFeedbackEnabled(false)
      expect(document.activeElement).toBe(closeBtn)
    })

    it('restores the tab, the form and the label when switched back on', () => {
      setFeedbackEnabled(false)
      setFeedbackEnabled(true)
      openHelp()
      expect(isHidden('help-tab-feedback')).toBe(false)
      document.getElementById('help-tab-feedback')!.click()
      expect(document.getElementById('help-feedback-form')).toBeTruthy()
      const trigger = document.getElementById('help-trigger')!
      expect(trigger.getAttribute('aria-label')).toBe('Open help and feedback')
      expect(trigger.getAttribute('data-i18n-aria-label')).toBe('help.trigger.aria')
    })
  })

  describe('feedback form validation', () => {
    beforeEach(() => {
      openHelp()
      document.getElementById('help-tab-feedback')!.click()
    })

    it('rejects empty/short messages', async () => {
      const form = document.getElementById('help-feedback-form') as HTMLFormElement
      const textarea = document.getElementById('help-feedback-message') as HTMLTextAreaElement
      textarea.value = 'too short'
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      // Wait a tick for async handler
      await Promise.resolve()
      expect(submitMock).not.toHaveBeenCalled()
      const status = document.getElementById('help-feedback-status')!
      expect(status.textContent).toMatch(/at least/)
      expect(status.classList.contains('error')).toBe(true)
    })

    it('submits a valid payload and reports success', async () => {
      submitMock.mockResolvedValue({ ok: true, status: 200 })
      setActiveDataset('INTERNAL_TEST_001')

      const form = document.getElementById('help-feedback-form') as HTMLFormElement
      const textarea = document.getElementById('help-feedback-message') as HTMLTextAreaElement
      const contact = document.getElementById('help-feedback-contact') as HTMLInputElement
      textarea.value = 'Here is a detailed bug report with enough characters.'
      contact.value = 'user@example.com'
      // Select "feature"
      const featureRadio = form.querySelector<HTMLInputElement>('input[name="help-kind"][value="feature"]')!
      featureRadio.checked = true

      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()

      expect(submitMock).toHaveBeenCalledTimes(1)
      const payload = submitMock.mock.calls[0][0]
      expect(payload.kind).toBe('feature')
      expect(payload.message).toBe('Here is a detailed bug report with enough characters.')
      expect(payload.contact).toBe('user@example.com')
      expect(payload.datasetId).toBe('INTERNAL_TEST_001')
      expect(payload.platform).toBe('web')
      // Screenshot not attached since checkbox was not checked
      expect(payload.screenshot).toBeUndefined()

      // Status updated on success (wait for state to flush)
      await new Promise(resolve => setTimeout(resolve, 0))
      const status = document.getElementById('help-feedback-status')!
      expect(status.textContent).toMatch(/Thanks/)
      expect(status.classList.contains('success')).toBe(true)
    })

    it('attaches a screenshot when the checkbox is checked', async () => {
      submitMock.mockResolvedValue({ ok: true, status: 200 })

      const form = document.getElementById('help-feedback-form') as HTMLFormElement
      const textarea = document.getElementById('help-feedback-message') as HTMLTextAreaElement
      const screenshotBox = document.getElementById('help-feedback-screenshot') as HTMLInputElement
      textarea.value = 'A bug report with enough length to pass the validation.'
      screenshotBox.checked = true

      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()

      const payload = submitMock.mock.calls[0][0]
      expect(payload.screenshot).toBe('data:image/jpeg;base64,fake')
    })

    it('surfaces a server error message on failure', async () => {
      submitMock.mockResolvedValue({ ok: false, status: 429, error: 'Rate limit exceeded' })

      const form = document.getElementById('help-feedback-form') as HTMLFormElement
      const textarea = document.getElementById('help-feedback-message') as HTMLTextAreaElement
      textarea.value = 'Another detailed bug report with ample characters.'

      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))

      const status = document.getElementById('help-feedback-status')!
      expect(status.textContent).toContain('Rate limit exceeded')
      expect(status.classList.contains('error')).toBe(true)
    })

    it('submits without a screenshot when capture returns null', async () => {
      // Simulate the iOS Safari hang path: captureFullScreen returns
      // null (either timed out or failed). Submit should still fire
      // with screenshot undefined rather than stranding the user.
      const { captureFullScreen } = await import('../services/screenshotService')
      vi.mocked(captureFullScreen).mockResolvedValueOnce(null)
      submitMock.mockResolvedValue({ ok: true, status: 200 })

      const form = document.getElementById('help-feedback-form') as HTMLFormElement
      const textarea = document.getElementById('help-feedback-message') as HTMLTextAreaElement
      const screenshotBox = document.getElementById('help-feedback-screenshot') as HTMLInputElement
      textarea.value = 'Report where the capture stalls on iOS mobile.'
      screenshotBox.checked = true

      vi.useFakeTimers()
      try {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        // The handler awaits the (null) capture and then the 800ms
        // "sending text only" pause before submitting. Advance
        // timers to flush the pause deterministically instead of
        // sleeping in real time.
        await vi.advanceTimersByTimeAsync(900)

        expect(submitMock).toHaveBeenCalledTimes(1)
        const payload = submitMock.mock.calls[0][0]
        expect(payload.screenshot).toBeUndefined()

        const status = document.getElementById('help-feedback-status')!
        expect(status.textContent).toMatch(/Thanks/)
        expect(status.classList.contains('success')).toBe(true)
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

/**
 * The feedback form's character counter. happy-dom does no bidi
 * layout, so these pin what the layout depends on (`dir="auto"` on the
 * visible counter, and no FSI/PDI in any of the text), not the
 * rendered order. That order was measured in Chromium: on a
 * `dir="rtl"` page a bare "12 / 2,000" lays out as "2,000 / 12" and
 * the counter with `dir="auto"` as "12 / 2,000".
 */
describe('feedback character counter', () => {
  const MAX = 2000
  /** COUNTER_SPEAK_DELAY_MS in helpUI.ts. */
  const PAUSE = 750

  beforeEach(() => {
    vi.useFakeTimers()
    setupDom()
    initHelpUI()
    openHelp()
    document.getElementById('help-tab-feedback')!.click()
  })

  afterEach(() => {
    vi.useRealTimers()
    closeHelp()
    disposeHelpUI()
    __resetI18nForTests()
    document.body.innerHTML = ''
  })

  const el = (id: string) => document.getElementById(id)!
  const said = () => el('help-feedback-counter-status').textContent

  /** Put `length` characters in the message box, as typing or a paste would. */
  function fill(length: number): void {
    const textarea = el('help-feedback-message') as HTMLTextAreaElement
    textarea.value = 'x'.repeat(length)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  }

  it('shows a locale-formatted count that keeps its own direction, with wording for screen readers beside it', () => {
    const counter = el('help-feedback-counter')
    const spoken = el('help-feedback-counter-spoken')
    expect(counter.textContent).toBe('0 / 2,000')
    expect(counter.getAttribute('dir')).toBe('auto')
    expect(counter.getAttribute('aria-hidden')).toBe('true')
    expect(counter.hasAttribute('aria-live')).toBe(false)
    expect(spoken.textContent).toBe('Characters used: 0 of 2,000')
    expect(spoken.classList.contains('sr-only')).toBe(true)
    expect(spoken.hasAttribute('aria-hidden')).toBe(false)
    expect(spoken.hasAttribute('aria-live')).toBe(false)
    fill(1234)
    expect(counter.textContent).toBe('1,234 / 2,000')
    expect(spoken.textContent).toBe('Characters used: 1,234 of 2,000')
    for (const text of [counter.textContent, spoken.textContent]) {
      expect(text).not.toMatch(/[\u2066-\u2069\u200E\u200F]/)
    }
  })

  it('describes the message box with the limit in words, not the running count', () => {
    const textarea = el('help-feedback-message')
    const hint = el(textarea.getAttribute('aria-describedby')!)
    expect(hint.id).toBe('help-feedback-counter-hint')
    expect(hint.classList.contains('sr-only')).toBe(true)
    expect(hint.textContent).toBe('You can enter up to 2,000 characters.')
  })

  it('says nothing while the message is far from the limit, pause or not', () => {
    const status = el('help-feedback-counter-status')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.classList.contains('sr-only')).toBe(true)
    // Inside the dialog: the panel is aria-modal, which can hide a
    // region outside it.
    expect(el('help-panel').contains(status)).toBe(true)
    for (const length of [1, 2, 500, MAX - 201]) {
      fill(length)
      vi.advanceTimersByTime(PAUSE)
      expect(said()).toBe('')
    }
  })

  it('speaks the count left near the limit only once typing pauses', () => {
    fill(MAX - 200)
    vi.advanceTimersByTime(PAUSE - 1)
    expect(said()).toBe('')
    vi.advanceTimersByTime(1)
    expect(said()).toBe('Characters left: 200')
  })

  it('waits out a run of keystrokes and speaks the count at its end', () => {
    for (let length = MAX - 210; length <= MAX - 150; length++) {
      fill(length)
      vi.advanceTimersByTime(PAUSE / 3)
      expect(said()).toBe('')
    }
    vi.advanceTimersByTime(PAUSE)
    expect(said()).toBe('Characters left: 150')
  })

  it('leaves the region alone when the count left has not changed', () => {
    fill(MAX - 37)
    vi.advanceTimersByTime(PAUSE)
    const node = el('help-feedback-counter-status').firstChild
    fill(MAX - 37)
    vi.advanceTimersByTime(PAUSE)
    expect(el('help-feedback-counter-status').firstChild).toBe(node)
  })

  it('says nothing more can be added at the limit, and clears once the message moves out of range', () => {
    fill(MAX)
    vi.advanceTimersByTime(PAUSE)
    expect(said()).toBe('Character limit reached. No more text can be added.')
    fill(MAX - 1)
    vi.advanceTimersByTime(PAUSE)
    expect(said()).toBe('Characters left: 1')
    fill(MAX - 400)
    vi.advanceTimersByTime(PAUSE)
    expect(said()).toBe('')
  })

  it('drops a pending announcement when the panel is torn down', () => {
    fill(MAX - 20)
    disposeHelpUI()
    vi.advanceTimersByTime(PAUSE)
    expect(said()).toBe('')
  })

  it('resets the count and the spoken status at once after a successful send', async () => {
    submitMock.mockResolvedValue({ ok: true, status: 200 })
    fill(MAX)
    vi.advanceTimersByTime(PAUSE)
    expect(said()).toMatch(/limit reached/)
    vi.useRealTimers()
    const form = el('help-feedback-form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await until(() => el('help-feedback-status').classList.contains('success'), 'the success status')
    expect(el('help-feedback-counter').textContent).toBe('0 / 2,000')
    expect(el('help-feedback-counter-spoken').textContent).toBe('Characters used: 0 of 2,000')
    expect(said()).toBe('')
  })

  it('formats the minimum in the too-short message', async () => {
    __installMessagesForTests('fa' as Locale, {})
    fill(3)
    ;(el('help-feedback-form') as HTMLFormElement)
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    expect(el('help-feedback-status').textContent).toBe('Please enter at least ۱۰ characters.')
  })
})

describe('feedback counter text', () => {
  afterEach(() => __resetI18nForTests())

  it('is silent above 200 left and names the count at or below it', () => {
    expect(feedbackCounterAnnouncement(2000)).toBe('')
    expect(feedbackCounterAnnouncement(201)).toBe('')
    expect(feedbackCounterAnnouncement(200)).toBe('Characters left: 200')
    expect(feedbackCounterAnnouncement(1)).toBe('Characters left: 1')
    expect(feedbackCounterAnnouncement(0)).toBe('Character limit reached. No more text can be added.')
  })

  it('takes the separator and word order from the translation', () => {
    __installMessagesForTests('ar', {
      'help.feedback.counter': '{count} من {max}',
      'help.feedback.counter.aria': 'الأحرف المستخدمة: {count} من {max}',
    })
    expect(feedbackCounterText(12)).toEqual({
      visible: '12 من 2,000',
      spoken: 'الأحرف المستخدمة: 12 من 2,000',
    })
  })

  it("writes the numbers in the active locale's digits", () => {
    // As in tourUI.stepCounter.test.ts: Persian defaults to Extended
    // Arabic-Indic digits in CLDR, where `ar` is up to the runtime's
    // ICU. Needs a Node with full ICU, as CI's is. Missing Persian
    // messages fall back to English.
    __installMessagesForTests('fa' as Locale, {})
    expect(feedbackCounterText(12)).toEqual({
      visible: '۱۲ / ۲٬۰۰۰',
      spoken: 'Characters used: ۱۲ of ۲٬۰۰۰',
    })
    expect(feedbackCounterAnnouncement(150)).toBe('Characters left: ۱۵۰')
  })
})

describe('withRatingsBullet: where a translation puts the ratings bullet', () => {
  const bullet = 'Rate it'

  it('joins the last list, so the guide keeps one list', () => {
    expect(withRatingsBullet('<h3>O</h3><ul><li>a</li></ul>', bullet, true))
      .toBe('<h3>O</h3><ul><li>a</li><li class="help-guide-ratings">Rate it</li></ul>')
  })

  it('joins a numbered list rather than starting a second one', () => {
    expect(withRatingsBullet('<ol><li>a</li></ol>', bullet, true))
      .toBe('<ol><li>a</li><li class="help-guide-ratings">Rate it</li></ol>')
  })

  it('gives a blob with no list one of its own, hidden as a whole', () => {
    // Hiding only the item would leave an empty list for a screen reader.
    expect(withRatingsBullet('<p>Orbit</p>', bullet, false))
      .toBe('<p>Orbit</p><ul class="help-guide-ratings hidden"><li>Rate it</li></ul>')
  })

  it('leaves an empty section empty', () => {
    expect(withRatingsBullet('', bullet, true)).toBe('')
    expect(withRatingsBullet('  ', bullet, true)).toBe('  ')
  })
})

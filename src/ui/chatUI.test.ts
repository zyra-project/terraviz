// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest'
import {
  initChatUI,
  openChat,
  closeChat,
  getMessages,
  clearChat,
  notifyDatasetChanged,
  submitFeedback,
  openChatSettings,
  showChatTrigger,
  hideChatTrigger,
  isOrbitAvailable,
  setOrbitAvailable,
  setRatingsEnabled,
  chatWouldCoverNotice,
  offerChat,
  yieldToNotice,
} from './chatUI'
import type { ChatCallbacks } from './chatUI'
import type { TtsEngine } from '../services/voiceService'
import { until } from '../test-utils'
import { __peek, resetForTests as resetTelemetryForTests } from '../analytics/emitter'
import { setTier } from '../analytics/config'
import { loadConfig } from '../services/docentService'
import { HandsFreeController } from './voiceHandsFree'
import { markVoiceNoticeSeen } from './voiceNotice'
import {
  clearDegraded,
  markDegraded,
  resetForTests as resetDegradedForTests,
} from '../services/docentDegradedState'
import { ensureLoaded as ensureQALoaded, isLoaded as isQALoaded } from '../services/qaService'

// Opening the chat pre-loads the Q&A knowledge base, fire-and-forget and
// once per module. Load it here, from a stub, so that read never leaves
// the test or outlives one; every later open finds it loaded.
beforeAll(async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
  )
  await ensureQALoaded()
  fetchSpy.mockRestore()
  expect(isQALoaded()).toBe(true)
})

vi.mock('../services/docentService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/docentService')>()
  return {
    ...actual,
    processMessage: vi.fn(),
  }
})

// The real resolver unless a test hands Orbit a fake voice.
vi.mock('../services/voiceService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/voiceService')>()
  return {
    ...actual,
    resolveTtsEngine: vi.fn(actual.resolveTtsEngine),
    resolveSttEngine: vi.fn(actual.resolveSttEngine),
  }
})

// Minimal DOM setup
function setupDOM(): void {
  document.body.innerHTML = `
    <button id="chat-trigger"></button>
    <div id="chat-dataset-prompt" class="hidden"></div>
    <div id="chat-panel" class="hidden">
      <button id="chat-close"></button>
      <button id="chat-settings-btn"></button>
      <button id="chat-clear"></button>
      <div id="chat-settings" class="hidden">
        <input id="chat-settings-url" type="text" />
        <input id="chat-settings-key" type="password" />
        <input id="chat-settings-model" type="text" />
        <input id="chat-settings-enabled" type="checkbox" checked />
        <input id="chat-settings-vision" type="checkbox" />
        <select id="chat-settings-reading-level"><option value="general" selected>General</option></select>
        <select id="chat-settings-voice-lang">
          <option value=""></option>
          <option value="es">es</option>
          <option value="ja">ja</option>
        </select>
        <select id="chat-settings-voice-handsfree">
          <option value="off"></option>
          <option value="push-to-talk">Push to talk</option>
          <option value="open-mic">Open mic</option>
        </select>
        <button id="chat-settings-test"></button>
        <button id="chat-settings-save"></button>
        <span id="chat-settings-status"></span>
      </div>
      <div id="chat-messages"></div>
      <div id="chat-typing" class="hidden"></div>
      <div id="chat-vision-hint" class="chat-vision-hint"></div>
      <button id="chat-vision-toggle" class="chat-vision-btn" aria-pressed="false"></button>
      <div id="chat-input-limit"></div>
      <textarea id="chat-input" rows="1"></textarea>
      <button id="chat-send"></button>
    </div>
  `
}

type MockCallbacks = {
  [K in keyof ChatCallbacks]: ChatCallbacks[K] & ReturnType<typeof vi.fn>
}

function makeCallbacks(): MockCallbacks {
  return {
    onLoadDataset: vi.fn(),
    getDatasets: vi.fn().mockReturnValue([]),
    getCurrentDataset: vi.fn().mockReturnValue(null),
    announce: vi.fn(),
    onOpenBrowse: vi.fn(),
    onVoiceAudioFocus: vi.fn(),
    onShowAnalysis: vi.fn(),
    // Globe-control seams. Absent here, every assertion about whether
    // the camera moved silently passes on `undefined` — which is how a
    // measurement's fly-to reached production without a test noticing
    // it was being queued and never run.
    onFlyTo: vi.fn(),
    onAddMarker: vi.fn(),
  } as MockCallbacks
}

/** Let pending micro/macrotasks settle (handleSend is async). */
async function flush(n = 12): Promise<void> {
  for (let i = 0; i < n; i++) {
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
  }
}

beforeEach(() => {
  setupDOM()
  sessionStorage.clear()
  localStorage.clear()
  resetDegradedForTests()
  // The message list is module-level; clear it so a test that sends a
  // message doesn't leak into a later "no messages" assertion.
  clearChat()
})

afterEach(() => {
  vi.restoreAllMocks()
  resetDegradedForTests()
})

describe('recognition-language override (voiceLang)', () => {
  it('saves a chosen language and clears it on "Same as app"', () => {
    initChatUI(makeCallbacks())
    const sel = document.getElementById('chat-settings-voice-lang') as HTMLSelectElement
    const save = document.getElementById('chat-settings-save') as HTMLButtonElement

    sel.value = 'es'
    save.click()
    expect(loadConfig().voiceLang).toBe('es')

    // "" is the "Same as app" default — clears the override so voice
    // tracks the UI locale again.
    sel.value = ''
    save.click()
    expect(loadConfig().voiceLang).toBeUndefined()
  })
})

describe('voice audio ducking', () => {
  it('ducks dataset audio on send and restores it after the turn', async () => {
    const cb = makeCallbacks()
    initChatUI(cb)
    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'hello orbit'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()
    await flush()
    const calls = (cb.onVoiceAudioFocus as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    // Ducked at the start of the turn, restored once it completes.
    expect(calls[0]).toBe(true)
    expect(calls[calls.length - 1]).toBe(false)
  })
})

describe('hands-free mode (voiceHandsFree)', () => {
  it('persists the chosen hands-free mode through settings', () => {
    initChatUI(makeCallbacks())
    const sel = document.getElementById('chat-settings-voice-handsfree') as HTMLSelectElement
    const save = document.getElementById('chat-settings-save') as HTMLButtonElement

    sel.value = 'open-mic'
    save.click()
    expect(loadConfig().voiceHandsFree).toBe('open-mic')

    sel.value = 'off'
    save.click()
    expect(loadConfig().voiceHandsFree).toBe('off')
  })
})

describe('initChatUI', () => {
  it('initializes without error', () => {
    const cb = makeCallbacks()
    expect(() => initChatUI(cb)).not.toThrow()
  })

  it('renders welcome state when no messages', () => {
    initChatUI(makeCallbacks())
    const messages = document.getElementById('chat-messages')
    expect(messages?.innerHTML).toContain('chat-welcome')
  })

  it('restores messages from sessionStorage', () => {
    const session = {
      messages: [
        { id: 'test1', role: 'user', text: 'hello', timestamp: 1 },
        { id: 'test2', role: 'docent', text: 'Hi!', timestamp: 2 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))

    initChatUI(makeCallbacks())
    const msgs = getMessages()
    expect(msgs).toHaveLength(2)
    expect(msgs[0].text).toBe('hello')
  })
})

// ── Phase 1f/D + 1f/I + 1f/N — degraded-mode badge ─────────────
describe('degraded-mode badge', () => {
  function badgeEl(): HTMLElement | null {
    return document.getElementById('chat-degraded-badge')
  }

  it('renders the badge on init when state is already degraded', () => {
    // 1f/D: initChatUI synchronously reads getDegradedReason() so an
    // early-detection (e.g. disclosure banner triggering a search
    // before the chat UI mounts) shows up immediately rather than
    // waiting for the next state change.
    markDegraded('quota_exhausted')
    initChatUI(makeCallbacks())
    expect(badgeEl()).not.toBeNull()
    expect(badgeEl()!.textContent).toMatch(/Workers AI quota reached/)
    expect(badgeEl()!.getAttribute('role')).toBe('status')
    expect(badgeEl()!.getAttribute('aria-live')).toBe('polite')
  })

  it('does not render the badge on init when state is clean', () => {
    initChatUI(makeCallbacks())
    expect(badgeEl()).toBeNull()
  })

  it('renders the badge when markDegraded fires after init', () => {
    initChatUI(makeCallbacks())
    expect(badgeEl()).toBeNull()
    markDegraded('quota_exhausted')
    expect(badgeEl()).not.toBeNull()
  })

  it('removes the badge when clearDegraded fires', () => {
    initChatUI(makeCallbacks())
    markDegraded('quota_exhausted')
    expect(badgeEl()).not.toBeNull()
    clearDegraded()
    expect(badgeEl()).toBeNull()
  })

  it('does not duplicate the badge on repeated state changes', () => {
    initChatUI(makeCallbacks())
    markDegraded('quota_exhausted')
    // Re-marking is a no-op at the state layer (markDegraded
    // suppresses the listener fanout for the same reason), but
    // even a forced re-render must not stack badge elements.
    markDegraded('quota_exhausted')
    expect(document.querySelectorAll('#chat-degraded-badge').length).toBe(1)
  })

  it('1f/I — re-initialising the UI does not stack listeners', () => {
    // initChatUI is normally called once at boot; tests + hot-reload
    // can re-call it. Pre-1f/I each call appended a fresh subscriber
    // so a single markDegraded fired the render N times. The
    // unsubscribe-before-resubscribe guard means after a re-init,
    // exactly one listener still routes state changes to the DOM.
    initChatUI(makeCallbacks())
    initChatUI(makeCallbacks())
    initChatUI(makeCallbacks())
    markDegraded('quota_exhausted')
    expect(document.querySelectorAll('#chat-degraded-badge').length).toBe(1)
    clearDegraded()
    expect(badgeEl()).toBeNull()
  })

  // A quota-exhausted turn ends in the local engine's answer with
  // `fallback: true`. The badge already says why; the generic "AI service
  // unavailable — … Check LLM settings." hint would contradict it and send
  // the operator after settings that are fine.
  async function sendFallbackTurn(): Promise<string> {
    const { processMessage } = await import('../services/docentService')
    vi.mocked(processMessage).mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'Offline answer.' }
      yield { type: 'done' as const, fallback: true }
    })
    initChatUI(makeCallbacks())
    openChat()
    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'what is this'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()
    await vi.waitFor(() => {
      expect(getMessages()[1]?.text).toContain('Offline answer.')
    })
    // Let the `done` chunk land; the second test proves this is long
    // enough for the hint to appear when it should.
    await flush()
    return getMessages()[1].text
  }

  it('shows the badge instead of the settings hint on a degraded fallback', async () => {
    markDegraded('quota_exhausted')
    const text = await sendFallbackTurn()
    expect(badgeEl()).not.toBeNull()
    expect(text).toBe('Offline answer.')
    expect(text).not.toMatch(/AI service unavailable/)
  })

  it('keeps the settings hint on a fallback with no degraded reason', async () => {
    const text = await sendFallbackTurn()
    expect(badgeEl()).toBeNull()
    expect(text).toMatch(/AI service unavailable/)
  })
})

describe('openChat / closeChat', () => {
  it('opens the chat panel', () => {
    initChatUI(makeCallbacks())
    openChat()
    const panel = document.getElementById('chat-panel')
    expect(panel?.classList.contains('hidden')).toBe(false)
  })

  it('closes the chat panel', () => {
    initChatUI(makeCallbacks())
    openChat()
    closeChat()
    const panel = document.getElementById('chat-panel')
    expect(panel?.classList.contains('hidden')).toBe(true)
  })

  it("toggles the chat panel from Orbit's button", () => {
    initChatUI(makeCallbacks())
    const trigger = document.getElementById('chat-trigger')!
    trigger.click() // open
    expect(document.getElementById('chat-panel')?.classList.contains('hidden')).toBe(false)
    trigger.click() // close
    expect(document.getElementById('chat-panel')?.classList.contains('hidden')).toBe(true)
  })

  it('adds active class to trigger when open', () => {
    initChatUI(makeCallbacks())
    openChat()
    const trigger = document.getElementById('chat-trigger')
    expect(trigger?.classList.contains('chat-trigger-active')).toBe(true)
  })

  it('announces when opening/closing', () => {
    const cb = makeCallbacks()
    initChatUI(cb)
    openChat()
    expect(cb.announce).toHaveBeenCalledWith('Chat opened')
    closeChat()
    expect(cb.announce).toHaveBeenCalledWith('Chat closed')
  })

  it('says "Chat closed" when the close button is pressed', () => {
    // The button closes through its own listener rather than
    // closeChat, so it is checked on its own.
    const cb = makeCallbacks()
    initChatUI(cb)
    openChat()
    cb.announce.mockClear()
    document.getElementById('chat-close')!.click()
    expect(cb.announce).toHaveBeenCalledWith('Chat closed')
  })

  it('says nothing when asked to close a chat that is not open', () => {
    // The page calls closeChat to get Orbit out of the way (details
    // expand, browse load, tour start, home view, help on a phone),
    // nearly always with it closed already: "Chat closed" there names
    // a chat the visitor never opened.
    const cb = makeCallbacks()
    initChatUI(cb)
    // `isOpen` is module state and outlives each test's fresh DOM, so
    // a test before this one may have left Orbit open.
    closeChat()
    cb.announce.mockClear()
    closeChat()
    expect(cb.announce).not.toHaveBeenCalled()
    // A real close after that still speaks, once.
    openChat()
    cb.announce.mockClear()
    closeChat()
    closeChat()
    expect(cb.announce).toHaveBeenCalledTimes(1)
    expect(cb.announce).toHaveBeenCalledWith('Chat closed')
  })
})

describe('focus when the chat closes', () => {
  const trigger = () => document.getElementById('chat-trigger')!
  const closeButton = () => document.getElementById('chat-close')!

  /** The browse panel's markup that focus can land on, `collapsed`
   *  as it is with a dataset on the globe. */
  function browseOverlay(state: 'open' | 'collapsed'): HTMLElement {
    const el = document.createElement('aside')
    el.id = 'browse-overlay'
    if (state === 'collapsed') el.classList.add('collapsed')
    el.innerHTML = `
      <input type="search" id="browse-search" />
      <button id="browse-chat-btn"></button>
    `
    document.body.prepend(el)
    return el
  }

  function outsideButton(id: string): HTMLButtonElement {
    const el = document.createElement('button')
    el.id = id
    document.body.prepend(el)
    return el
  }

  /** Open Orbit's settings, as the Tools menu does, with the models list
   *  they fetch answered by a stub, and wait for the list to land, so
   *  the request neither leaves the test nor outlives it. */
  async function openSettings(): Promise<void> {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ data: [{ id: 'stub-model' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    openChatSettings()
    await until(
      () => document.querySelector('#chat-settings-model option[value="stub-model"]') !== null,
      'the models list',
    )
    fetchSpy.mockRestore()
  }

  /** Focus on the page itself, where a reply leaves it (sending
   *  disables the input it was in). */
  function focusOnPage(): void {
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(document.activeElement).toBe(document.body)
  }

  /** The globe's main region around Orbit, as the page has it: it
   *  takes focus, so a click that Safari or an iOS tap does not give
   *  the button lands there. */
  function wrapInMain(): HTMLElement {
    const main = document.createElement('div')
    main.id = 'container'
    main.tabIndex = -1
    main.append(document.getElementById('chat-trigger')!, document.getElementById('chat-panel')!)
    document.body.append(main)
    return main
  }

  beforeEach(() => {
    // `isOpen` is module state and outlives each test's fresh DOM.
    closeChat()
  })

  it('returns focus to the button that opened Orbit, ahead of every fallback', () => {
    initChatUI(makeCallbacks())
    showChatTrigger()
    browseOverlay('open') // the first fallback, were the opener skipped
    trigger().focus()
    trigger().click()
    expect(document.activeElement).toBe(document.getElementById('chat-input'))
    closeButton().focus()
    closeButton().click()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
    expect(document.activeElement).toBe(trigger())
  })

  it("prefers the open browse panel's Orbit button to Orbit's own, which a phone's browse sheet covers", () => {
    // Opened by a link, so no opener.
    initChatUI(makeCallbacks())
    showChatTrigger()
    browseOverlay('open')
    openChat()
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(document.getElementById('browse-chat-btn'))
  })

  it('returns focus to the Tools button where Orbit settings opened Orbit, wherever focus was', async () => {
    // Focus left on the page, as a tap on the menu item leaves it.
    initChatUI(makeCallbacks())
    showChatTrigger()
    const tools = outsideButton('tools-menu-toggle')
    await openSettings()
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(tools)
  })

  it('returns focus to the button pressed, not to a field a tap left focus in', () => {
    // A tap does not focus the button it presses, so focus can still be
    // in the search the visitor was typing in. Orbit's own button, with
    // the browse panel's open: that is the first fallback, so landing
    // on Orbit's says the press was recorded, not just the field
    // refused.
    initChatUI(makeCallbacks())
    showChatTrigger()
    browseOverlay('open')
    document.getElementById('browse-search')!.focus()
    trigger().click()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(false)
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(trigger())
  })

  it('takes no opener from the main region around Orbit', () => {
    initChatUI(makeCallbacks())
    showChatTrigger()
    const main = wrapInMain()
    main.focus()
    openChat()
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(trigger())
  })

  it('takes no text field for the opener where the page opens Orbit', () => {
    // The browse panel's no-results hint opens Orbit through the page;
    // a tap on it leaves focus in the search.
    initChatUI(makeCallbacks())
    showChatTrigger()
    browseOverlay('open')
    document.getElementById('browse-search')!.focus()
    openChat()
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(document.getElementById('browse-chat-btn'))
  })

  it('hands focus to a fallback, not to whatever had it, where the dataset prompt opened Orbit', () => {
    initChatUI(makeCallbacks())
    showChatTrigger()
    const infoHeader = outsideButton('info-header')
    infoHeader.focus()
    notifyDatasetChanged({ id: 'DS_001', title: 'Sea Surface Temperature' } as Parameters<typeof notifyDatasetChanged>[0])
    document.getElementById('chat-dataset-prompt')!.click()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(false)
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(trigger())
  })

  it("closes back to Orbit's button when pressing it left focus on the page", () => {
    initChatUI(makeCallbacks())
    showChatTrigger()
    trigger().click()
    focusOnPage()
    trigger().click()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
    expect(document.activeElement).toBe(trigger())
  })

  it("skips Orbit's button where the browse sheet covers it, though it opened Orbit", () => {
    // Opened on a desktop, then the window turned to a portrait phone,
    // where the browse sheet is drawn over Orbit's button.
    initChatUI(makeCallbacks())
    showChatTrigger()
    const overlay = browseOverlay('open')
    trigger().focus()
    trigger().click()
    trigger().getBoundingClientRect = () =>
      ({ top: 700, bottom: 740, height: 40, left: 12, right: 52, width: 40, x: 12, y: 700 }) as DOMRect
    const atPoint = vi.spyOn(document, 'elementFromPoint').mockReturnValue(overlay)
    try {
      closeButton().focus()
      closeButton().click()
      expect(atPoint).toHaveBeenCalledWith(32, 720)
      expect(document.activeElement).toBe(document.getElementById('browse-chat-btn'))
    } finally {
      atPoint.mockRestore()
    }
  })

  it("counts Orbit's button uncovered where its own icon is on top, or where its centre is off-screen", () => {
    // What a browser hands back at the button's centre is its icon, not
    // the button.
    initChatUI(makeCallbacks())
    showChatTrigger()
    browseOverlay('open')
    const icon = document.createElement('span')
    trigger().append(icon)
    trigger().getBoundingClientRect = () =>
      ({ top: 700, bottom: 740, height: 40, left: 12, right: 52, width: 40, x: 12, y: 700 }) as DOMRect
    const atPoint = vi.spyOn(document, 'elementFromPoint').mockReturnValue(icon)
    try {
      for (const top of [icon, null]) {
        atPoint.mockReturnValue(top)
        trigger().focus()
        trigger().click()
        closeButton().focus()
        closeButton().click()
        expect(document.activeElement, top ? 'icon on top' : 'off-screen').toBe(trigger())
      }
    } finally {
      atPoint.mockRestore()
    }
  })

  it("falls back to Orbit's button where the control that opened it has gone", () => {
    // The browse panel's no-results hint, re-rendered away.
    initChatUI(makeCallbacks())
    showChatTrigger()
    const hint = outsideButton('docent-hint')
    hint.focus()
    openChat()
    hint.remove()
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(trigger())
  })

  it('skips a button slid off-screen with the collapsed browse panel', () => {
    // No opener; Orbit's button not shown (the home view hides it).
    initChatUI(makeCallbacks())
    browseOverlay('collapsed')
    const tools = outsideButton('tools-menu-toggle')
    openChat()
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(tools)
  })

  it('skips a control that refuses focus, as one hidden by a stylesheet does', () => {
    // happy-dom applies no stylesheet, so a disabled button stands in
    // for one an embed's or `orbit-disabled`'s CSS hides.
    initChatUI(makeCallbacks())
    showChatTrigger()
    trigger().setAttribute('disabled', '')
    const tools = outsideButton('tools-menu-toggle')
    openChat()
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(tools)
  })

  it("lands on the globe's main region where nothing else can take focus, as in an embed", () => {
    initChatUI(makeCallbacks())
    const main = wrapInMain()
    openChat()
    closeButton().focus()
    closeButton().click()
    expect(document.activeElement).toBe(main)
  })

  it('returns focus for a press that did not focus the button: after a reply, or with nothing around Orbit to take it', () => {
    initChatUI(makeCallbacks())
    showChatTrigger()
    trigger().focus()
    openChat()
    focusOnPage()
    closeButton().click()
    expect(document.activeElement).toBe(trigger())
  })

  it('returns focus for a press that focused the main region, as a click in Safari or an iOS tap does', () => {
    initChatUI(makeCallbacks())
    showChatTrigger()
    const main = wrapInMain()
    trigger().focus()
    openChat()
    main.focus()
    closeButton().click()
    expect(document.activeElement).toBe(trigger())
  })

  it("opens from the browse panel's Orbit button, and closes back to it ahead of what opened Orbit", async () => {
    browseOverlay('open') // before init, so its Orbit button is wired
    initChatUI(makeCallbacks())
    showChatTrigger()
    outsideButton('tools-menu-toggle')
    const browseChat = document.getElementById('browse-chat-btn')!
    // A press with focus on the page, as one there leaves it: the
    // button sits outside the main region and nothing around it takes
    // focus.
    browseChat.click()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(false)
    closeButton().click()
    // Opened from the Tools button this time, so closing back to the
    // browse panel's button says the press was preferred, not that it
    // is the first fallback.
    await openSettings()
    focusOnPage()
    browseChat.click()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
    expect(document.activeElement).toBe(browseChat)
  })

  it('returns focus to the button pressed to close Orbit, ahead of what opened it', async () => {
    initChatUI(makeCallbacks())
    showChatTrigger()
    outsideButton('tools-menu-toggle')
    await openSettings() // opened from the Tools button
    focusOnPage()
    trigger().click()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
    expect(document.activeElement).toBe(trigger())
  })

  it('leaves focus where it is when a press to close finds it on another control', () => {
    // A tap on Orbit's button while typing in the browse search.
    initChatUI(makeCallbacks())
    showChatTrigger()
    browseOverlay('open')
    trigger().click()
    const search = document.getElementById('browse-search')!
    search.focus()
    trigger().click()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
    expect(document.activeElement).toBe(search)
  })

  it('leaves focus where it is when the page closes Orbit while the visitor is elsewhere', () => {
    // The details expand, a tour start, Help: the visitor's own action
    // put focus there, and closing Orbit must not take it away.
    initChatUI(makeCallbacks())
    showChatTrigger()
    trigger().focus()
    openChat()
    const infoHeader = outsideButton('info-header')
    infoHeader.focus()
    closeChat()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
    expect(document.activeElement).toBe(infoHeader)
    // Or on the page: a tour started from a reply's Load button, which
    // took itself away, is no press on the panel's controls.
    trigger().focus()
    openChat()
    focusOnPage()
    closeChat()
    expect(document.activeElement).toBe(document.body)
  })

  it('leaves focus where the withdrawal of Orbit put it', () => {
    // `setOrbitAvailable(false)` moves focus off Orbit, then closes
    // it; the close must not pull focus back to the opener it is about
    // to hide.
    initChatUI(makeCallbacks())
    showChatTrigger()
    const tools = outsideButton('tools-menu-toggle')
    trigger().focus()
    openChat()
    expect(document.activeElement).toBe(document.getElementById('chat-input'))
    setOrbitAvailable(false)
    try {
      expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
      expect(document.activeElement).toBe(tools)
    } finally {
      setOrbitAvailable(true)
    }
  })

  describe('Compare in Browse', () => {
    async function pressCompareInBrowse(focusOn: 'link' | 'main' = 'link'): Promise<HTMLElement> {
      const { processMessage } = await import('../services/docentService')
      vi.mocked(processMessage).mockImplementation(async function* () {
        for (const n of [1, 2, 3]) {
          yield { type: 'action' as const, action: { type: 'load-dataset' as const, datasetId: `DS_00${n}`, datasetTitle: `Dataset ${n}` } }
        }
        yield { type: 'done' as const, fallback: false }
      })
      const overlay = browseOverlay('collapsed')
      // What the page's openBrowsePanel does to the overlay.
      const onOpenBrowse = vi.fn(() => overlay.classList.remove('collapsed'))
      const cb = { ...makeCallbacks(), onOpenBrowse }
      initChatUI(cb)
      const main = wrapInMain()
      showChatTrigger()
      openChat()
      const input = document.getElementById('chat-input') as HTMLTextAreaElement
      input.value = 'show me ocean data'
      document.getElementById('chat-send')!.click()
      await until(() => cb.announce.mock.calls.some(([m]) => m === 'Docent responded'), 'the reply')
      const link = document.querySelector<HTMLElement>('.chat-browse-link')!
      ;(focusOn === 'link' ? link : main).focus()
      link.click()
      expect(onOpenBrowse).toHaveBeenCalled()
      expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
      return link
    }

    afterEach(() => {
      Reflect.deleteProperty(navigator, 'maxTouchPoints')
    })

    it("lands in the browser it opened, on its search", async () => {
      await pressCompareInBrowse()
      expect(document.activeElement).toBe(document.getElementById('browse-search'))
    })

    it('lands there too where the press focused the main region, as a click in Safari does', async () => {
      await pressCompareInBrowse('main')
      expect(document.activeElement).toBe(document.getElementById('browse-search'))
    })

    it("lands on the browser's Orbit button where focusing the search would raise a touch keyboard", async () => {
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 })
      await pressCompareInBrowse()
      expect(document.activeElement).toBe(document.getElementById('browse-chat-btn'))
    })
  })
})

describe('orbit=open beside a data notice (chatWouldCoverNotice / offerChat)', () => {
  // At the test DOM's 16 px root and a UI scale of 1, Orbit needs its
  // 8 px gap, the 64 px kept for the top row and 160 px to be usable:
  // a noticed panel whose top is under 232 px leaves too little.
  function infoPanel(top: number, classes = 'info-panel--noticed'): HTMLElement {
    const el = document.createElement('div')
    el.id = 'info-panel'
    el.className = classes
    el.getBoundingClientRect = () =>
      ({ top, bottom: top + 150, height: 150, left: 0, right: 300, width: 300, x: 0, y: top }) as DOMRect
    document.body.appendChild(el)
    return el
  }
  const trigger = () => document.getElementById('chat-trigger')!
  const input = () => document.getElementById('chat-input') as HTMLTextAreaElement

  afterEach(() => {
    closeChat()
    document.body.classList.remove('embed-show-chat')
    setOrbitAvailable(true)
  })

  it('asks the same question placing Orbit does, at the edge of the room', () => {
    // 232 px is the last top that leaves 160 px usable (232 - 8 - 64);
    // a pixel less and Orbit no longer fits above the notice. The panel
    // is placed through the page's own resize path, so the two answers
    // cannot drift apart unnoticed.
    initChatUI(makeCallbacks())
    const panel = infoPanel(232)
    window.dispatchEvent(new Event('resize'))
    expect(chatWouldCoverNotice()).toBe(false)
    expect(document.getElementById('chat-panel')!.classList.contains('chat-panel--above-notice')).toBe(true)
    panel.getBoundingClientRect = () =>
      ({ top: 231, bottom: 381, height: 150, left: 0, right: 300, width: 300, x: 0, y: 231 }) as DOMRect
    window.dispatchEvent(new Event('resize'))
    expect(chatWouldCoverNotice()).toBe(true)
    expect(document.getElementById('chat-panel')!.classList.contains('chat-panel--above-notice')).toBe(false)
  })

  it('closes Orbit when a notice opened under it leaves it no room, keeping what was typed', () => {
    const cb = makeCallbacks()
    initChatUI(cb)
    infoPanel(200)
    openChat()
    input().value = 'half a question'
    yieldToNotice()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
    // Says why: the visitor did not ask Orbit to close.
    expect(cb.announce).toHaveBeenCalledWith(
      "Orbit closed so it would not cover the data notice. Your conversation is still there. Orbit's button, Open digital docent chat, comes after the notice.",
    )
    expect(cb.announce).not.toHaveBeenCalledWith('Chat closed')
    expect(input().value).toBe('half a question')
    // Closed to its button, in an embed without `chat=1` too, where
    // the button is otherwise hidden and Orbit would be gone.
    expect(trigger().classList.contains('visible')).toBe(true)
    expect(document.body.classList.contains('embed-show-chat')).toBe(true)
  })

  it('leaves Orbit open where it still fits above the notice, or is already closed', () => {
    const cb = makeCallbacks()
    initChatUI(cb)
    infoPanel(500)
    openChat()
    yieldToNotice()
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(false)
    expect(document.body.classList.contains('embed-show-chat')).toBe(false)
    closeChat()
    cb.announce.mockClear()
    document.getElementById('info-panel')!.remove()
    infoPanel(200)
    yieldToNotice()
    expect(cb.announce).not.toHaveBeenCalled()
    // A visitor who never had Orbit open is offered nothing.
    expect(document.body.classList.contains('embed-show-chat')).toBe(false)
    expect(trigger().classList.contains('visible')).toBe(false)
  })

  it('reports a noticed panel with too little room above it', () => {
    infoPanel(200)
    expect(chatWouldCoverNotice()).toBe(true)
  })

  it('leaves Orbit to open where there is room above the notice', () => {
    infoPanel(500)
    expect(chatWouldCoverNotice()).toBe(false)
  })

  it('has nothing to cover without a notice, or with the panel hidden', () => {
    infoPanel(200, '')
    expect(chatWouldCoverNotice()).toBe(false)
    document.getElementById('info-panel')!.remove()
    infoPanel(200, 'info-panel--noticed hidden')
    expect(chatWouldCoverNotice()).toBe(false)
    document.getElementById('info-panel')!.remove()
    expect(chatWouldCoverNotice()).toBe(false)
  })

  it('offers Orbit: its button shows, in an embed too, with the question waiting', () => {
    initChatUI(makeCallbacks())
    offerChat('What am I looking at?')
    expect(document.getElementById('chat-panel')!.classList.contains('hidden')).toBe(true)
    expect(trigger().classList.contains('visible')).toBe(true)
    // What lets `body.embed-mode` show the button without `chat=1`.
    expect(document.body.classList.contains('embed-show-chat')).toBe(true)
    expect(input().value).toBe('What am I looking at?')
  })

  it('sizes the waiting question once the visitor opens Orbit', () => {
    initChatUI(makeCallbacks())
    offerChat('What am I looking at?')
    Object.defineProperty(input(), 'scrollHeight', { configurable: true, value: 40 })
    openChat()
    expect(input().style.height).toBe('40px')
  })

  it('says the offer when told to, naming the button as a screen reader hears it', () => {
    const cb = makeCallbacks()
    initChatUI(cb)
    let say: (() => void) | null = null
    offerChat('What am I looking at?', (fn) => { say = fn })
    // Not yet: the page waits for the notice to be said first.
    expect(cb.announce).not.toHaveBeenCalled()
    say!()
    expect(cb.announce).toHaveBeenCalledWith(
      'Orbit is ready, with a question in its message box for you to send or change. Its button, Open digital docent chat, comes after the data notice.',
    )
    cb.announce.mockClear()
    offerChat()
    expect(cb.announce).toHaveBeenCalledWith(
      'Orbit is ready. Its button, Open digital docent chat, comes after the data notice.',
    )
  })

  it('says nothing of an offer that stopped being true before it was said', () => {
    const cb = makeCallbacks()
    initChatUI(cb)
    let say: (() => void) | null = null
    offerChat('What am I looking at?', (fn) => { say = fn })
    openChat()
    cb.announce.mockClear()
    say!()
    expect(cb.announce).not.toHaveBeenCalled()
    closeChat()
    offerChat('What am I looking at?', (fn) => { say = fn })
    setOrbitAvailable(false)
    cb.announce.mockClear()
    say!()
    expect(cb.announce).not.toHaveBeenCalled()
    setOrbitAvailable(true)
    offerChat('What am I looking at?', (fn) => { say = fn })
    hideChatTrigger()
    say!()
    expect(cb.announce).not.toHaveBeenCalled()
  })

  it('makes one offer: the dataset prompt beside the button goes', () => {
    initChatUI(makeCallbacks())
    const prompt = document.getElementById('chat-dataset-prompt')!
    prompt.classList.remove('hidden')
    offerChat('What am I looking at?')
    expect(prompt.classList.contains('hidden')).toBe(true)
  })

  it('offers nothing on a node with Orbit off', () => {
    setOrbitAvailable(false)
    const defer = vi.fn()
    offerChat('What am I looking at?', defer)
    expect(defer).not.toHaveBeenCalled()
    expect(trigger().classList.contains('visible')).toBe(false)
    expect(document.body.classList.contains('embed-show-chat')).toBe(false)
    expect(input().value).toBe('')
  })
})

describe('clearChat', () => {
  it('clears all messages', () => {
    const session = {
      messages: [{ id: 'x', role: 'user', text: 'hi', timestamp: 1 }],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    expect(getMessages()).toHaveLength(1)
    clearChat()
    expect(getMessages()).toHaveLength(0)
  })

  it('saves empty session to sessionStorage', () => {
    initChatUI(makeCallbacks())
    clearChat()
    const stored = JSON.parse(sessionStorage.getItem('sos-docent-chat')!)
    expect(stored.messages).toHaveLength(0)
  })
})

describe('notifyDatasetChanged', () => {
  // Orbit's open state is module state, and a test that opens it leaves
  // it open for whichever test runs next.
  beforeEach(() => closeChat())

  it('does not throw with null', () => {
    initChatUI(makeCallbacks())
    expect(() => notifyDatasetChanged(null)).not.toThrow()
  })

  it('shows the dataset prompt when chat is closed and dataset is non-null', () => {
    initChatUI(makeCallbacks())
    const dataset = { id: 'DS_001', title: 'Sea Surface Temperature' } as Parameters<typeof notifyDatasetChanged>[0]
    notifyDatasetChanged(dataset)
    const prompt = document.getElementById('chat-dataset-prompt')
    expect(prompt?.classList.contains('hidden')).toBe(false)
    expect(prompt?.textContent).toContain('Sea Surface Temperature')
  })

  it('hides the dataset prompt when null is passed', () => {
    initChatUI(makeCallbacks())
    const dataset = { id: 'DS_001', title: 'Sea Surface Temperature' } as Parameters<typeof notifyDatasetChanged>[0]
    notifyDatasetChanged(dataset)
    notifyDatasetChanged(null)
    const prompt = document.getElementById('chat-dataset-prompt')
    expect(prompt?.classList.contains('hidden')).toBe(true)
  })

  it('does not show the dataset prompt when chat is open', () => {
    initChatUI(makeCallbacks())
    openChat()
    const dataset = { id: 'DS_001', title: 'Sea Surface Temperature' } as Parameters<typeof notifyDatasetChanged>[0]
    notifyDatasetChanged(dataset)
    const prompt = document.getElementById('chat-dataset-prompt')
    expect(prompt?.classList.contains('hidden')).toBe(true)
  })

  describe('in an embed', () => {
    const dataset = { id: 'DS_001', title: 'Sea Surface Temperature' } as Parameters<typeof notifyDatasetChanged>[0]
    const prompt = () => document.getElementById('chat-dataset-prompt')!
    afterEach(() => document.body.classList.remove('embed-mode', 'embed-show-chat'))

    it('shows no prompt where the embed hides Orbit\'s button (no chat=1)', () => {
      initChatUI(makeCallbacks())
      document.body.classList.add('embed-mode')
      notifyDatasetChanged(dataset)
      expect(prompt().classList.contains('hidden')).toBe(true)
      expect(prompt().textContent).toBe('')
    })

    // Passes with or without the gate: it catches the opposite mistake,
    // a gate on embed mode alone, which would hide the prompt here too.
    it('shows the prompt with chat=1', () => {
      initChatUI(makeCallbacks())
      document.body.classList.add('embed-mode', 'embed-show-chat')
      notifyDatasetChanged(dataset)
      expect(prompt().classList.contains('hidden')).toBe(false)
    })

    it('shows the prompt once an offer has shown the button', () => {
      initChatUI(makeCallbacks())
      document.body.classList.add('embed-mode')
      notifyDatasetChanged(dataset)
      expect(prompt().classList.contains('hidden')).toBe(true)
      offerChat()
      notifyDatasetChanged(dataset)
      expect(prompt().classList.contains('hidden')).toBe(false)
    })
  })
})

describe('a node with Orbit turned off (setOrbitAvailable)', () => {
  const SST = { id: 'DS_001', title: 'Sea Surface Temperature' } as Parameters<typeof notifyDatasetChanged>[0]
  const panel = () => document.getElementById('chat-panel')!

  // Availability is module state; leave the next test an Orbit that is on.
  afterEach(() => setOrbitAvailable(true))

  it('marks the body so CSS hides the static chrome, and unmarks it when offered again', () => {
    setOrbitAvailable(false)
    expect(isOrbitAvailable()).toBe(false)
    expect(document.body.classList.contains('orbit-disabled')).toBe(true)
    setOrbitAvailable(true)
    expect(isOrbitAvailable()).toBe(true)
    expect(document.body.classList.contains('orbit-disabled')).toBe(false)
  })

  it('refuses every programmatic way into the panel', () => {
    // As boot does it: the chat is never initialized.
    setOrbitAvailable(false)
    for (const enter of [openChat, openChatSettings]) {
      enter()
      expect(panel().classList.contains('hidden'), enter.name).toBe(true)
    }
    expect(document.getElementById('chat-settings')!.classList.contains('hidden')).toBe(true)
  })

  it('never shows the floating trigger', () => {
    setOrbitAvailable(false)
    showChatTrigger()
    expect(document.getElementById('chat-trigger')!.classList.contains('visible')).toBe(false)
  })

  it('closes a panel and trigger that were already showing', () => {
    initChatUI(makeCallbacks())
    showChatTrigger()
    openChat()
    expect(panel().classList.contains('hidden')).toBe(false)
    setOrbitAvailable(false)
    expect(panel().classList.contains('hidden')).toBe(true)
    expect(document.getElementById('chat-trigger')!.classList.contains('visible')).toBe(false)
  })

  it('offers no dataset nudge and leaves the stored conversation alone', () => {
    sessionStorage.setItem('sos-docent-chat', '{"messages":["kept"]}')
    setOrbitAvailable(false)
    notifyDatasetChanged(SST)
    expect(document.getElementById('chat-dataset-prompt')!.classList.contains('hidden')).toBe(true)
    expect(sessionStorage.getItem('sos-docent-chat')).toBe('{"messages":["kept"]}')
  })
})

describe('session persistence', () => {
  it('persists messages across init cycles', () => {
    const cb = makeCallbacks()

    // Manually set a session
    const session = {
      messages: [
        { id: 'm1', role: 'user', text: 'test message', timestamp: 1 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))

    // Re-init
    setupDOM()
    initChatUI(cb)
    expect(getMessages()).toHaveLength(1)
    expect(getMessages()[0].text).toBe('test message')
  })

  it('handles corrupted sessionStorage gracefully', () => {
    sessionStorage.setItem('sos-docent-chat', 'not-json')
    initChatUI(makeCallbacks())
    expect(getMessages()).toHaveLength(0)
  })
})

describe('handleSend streaming', () => {
  it('appends streaming deltas to docent message', async () => {
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)

    mockedProcessMessage.mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'Hello ' }
      yield { type: 'delta' as const, text: 'world!' }
      yield { type: 'done' as const, fallback: false }
    })

    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()

    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'test message'

    const sendBtn = document.getElementById('chat-send') as HTMLButtonElement
    sendBtn.click()

    // Wait for async stream processing
    await vi.waitFor(() => {
      const msgs = getMessages()
      expect(msgs).toHaveLength(2) // user + docent
      expect(msgs[1].text).toBe('Hello world!')
    })
  })

  it('calls onLoadDataset for auto-load chunks', async () => {
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)

    mockedProcessMessage.mockImplementation(async function* () {
      yield {
        type: 'auto-load' as const,
        action: { type: 'load-dataset' as const, datasetId: 'DS_001', datasetTitle: 'Test Dataset' },
        alternatives: [],
      }
      yield { type: 'done' as const, fallback: false }
    })

    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()

    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'show oceans'

    const sendBtn = document.getElementById('chat-send') as HTMLButtonElement
    sendBtn.click()

    await vi.waitFor(() => {
      expect(cb.onLoadDataset).toHaveBeenCalledWith('DS_001')
    })
  })

  it('renders a unit exponent however the model wrote it', async () => {
    // §A6 answers quote units from the dataset's own sidecar as plain
    // text ("kg m-2"). Live, the model re-set them in LaTeX — "at least
    // 427 mg m$^{-2}$" — and this chat has no math renderer, so the
    // markup reached the reader raw. Fixed in the renderer rather than
    // with another prompt rule: after ten failed instructions about how
    // to write a value, notation is a rendering concern.
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)

    mockedProcessMessage.mockImplementation(async function* () {
      // Every notation seen or plausible, plus a price that must survive:
      // the conversion is all-or-nothing per exponent and only fires on
      // something shaped like one.
      yield { type: 'delta' as const, text: 'At least 427 mg m$^{-2}$, or 2 kg m^{-3}, or 5 m^2, costing $30.' }
      yield { type: 'done' as const, fallback: false }
    })

    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()

    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'how bad is it'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()

    await vi.waitFor(() => {
      const rendered = document.querySelector('#chat-messages')?.textContent ?? ''
      expect(rendered).toContain('427 mg m\u207b\u00b2')
      expect(rendered).toContain('2 kg m\u207b\u00b3')
      expect(rendered).toContain('5 m\u00b2')
      // The exponents are gone; the price is not.
      expect(rendered).not.toContain('^')
      expect(rendered).toContain('$30')
    })
  })

  it('renders a measurement card for a measurement action', async () => {
    // Reported live: no card visible on a build that has this code.
    // The render path had never been asserted end-to-end — only that
    // docentService emits the chunk — so this pins the other half.
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)

    mockedProcessMessage.mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'The smoke is worst over Canada.' }
      yield {
        type: 'action' as const,
        action: {
          type: 'measurement' as const,
          valueText: '0.000427 kg m-2, the highest anywhere in Canada',
          lat: 54.2,
          lon: -101.4,
          frameTime: 'Jul 31, 2026, 07:00 AM',
          dataset: 'Wildfire Smoke Overhead',
        },
      }
      yield { type: 'done' as const, fallback: false }
    })

    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()

    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'where is it worst'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()

    await vi.waitFor(() => {
      const card = document.querySelector('.chat-measurement')
      expect(card).not.toBeNull()
      const shown = card!.textContent ?? ''
      expect(shown).toContain('0.000427 kg m-2')
      expect(shown).toContain('Canada')
      // Signed floats become compass letters only at render time.
      expect(shown).toContain('54.20°N')
      expect(shown).toContain('101.40°W')
      expect(shown).toContain('Wildfire Smoke Overhead')
    })
  })

  it('moves the globe for a measurement even when the reply offers a dataset to load', async () => {
    // Reported live: the reading was right, the card rendered, and the
    // globe never moved. The same reply recommended a different dataset,
    // and globe actions are held until a pending Load is tapped — which
    // is correct for an event card (Load, then fly to where it happened)
    // and wrong for a measurement, which describes the frame already on
    // the globe.
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)

    mockedProcessMessage.mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'The smoke is worst in northern Canada.' }
      yield {
        type: 'action' as const,
        action: {
          type: 'measurement' as const,
          valueText: 'at least 0.0005 kg m-2, the highest anywhere in the whole dataset',
          lat: 65.879,
          lon: -121.851,
        },
      }
      yield { type: 'action' as const, action: { type: 'fly-to' as const, lat: 65.879, lon: -121.851, fromMeasurement: true as const } }
      yield {
        type: 'action' as const,
        action: { type: 'add-marker' as const, lat: 65.879, lng: -121.851, label: '0.0005 kg m-2', fromMeasurement: true as const },
      }
      // The recommendation that used to hold the camera hostage.
      yield {
        type: 'action' as const,
        action: { type: 'load-dataset' as const, datasetId: 'DS_OTHER', datasetTitle: 'Wildfire Smoke Forecast' },
      }
      yield { type: 'done' as const, fallback: false }
    })

    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()

    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'where is the smoke worst'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()

    await vi.waitFor(() => {
      expect(cb.onFlyTo).toHaveBeenCalledWith(65.879, -121.851, undefined)
      expect(cb.onAddMarker).toHaveBeenCalledWith(65.879, -121.851, '0.0005 kg m-2')
    })
    // And the unrelated dataset was not loaded as a side effect.
    expect(cb.onLoadDataset).not.toHaveBeenCalled()
  })

  it('still holds an untagged fly-to behind a pending Load', async () => {
    // The event-card ordering this deferral exists for must survive.
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)

    mockedProcessMessage.mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'There is an outbreak.' }
      yield { type: 'action' as const, action: { type: 'fly-to' as const, lat: 10, lon: 20 } }
      yield {
        type: 'action' as const,
        action: { type: 'load-dataset' as const, datasetId: 'DS_OTHER', datasetTitle: 'Some Dataset' },
      }
      yield { type: 'done' as const, fallback: false }
    })

    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()

    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'what is happening'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()

    await vi.waitFor(() => {
      expect(getMessages()).toHaveLength(2)
    })
    expect(cb.onFlyTo).not.toHaveBeenCalled()
  })

  it('renders a cited event card for an event-citation action', async () => {
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)

    mockedProcessMessage.mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'There is an active wildfire outbreak.' }
      yield {
        type: 'action' as const,
        action: {
          type: 'event-citation' as const,
          eventId: 'EVT_1',
          title: 'Wildfire outbreak in the Sierra',
          sourceName: 'InciWeb',
          sourceUrl: 'https://inciweb.example/1',
        },
      }
      yield { type: 'done' as const, fallback: false }
    })

    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()

    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = "what's happening with wildfires?"
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()

    await vi.waitFor(() => {
      const card = document.querySelector('.chat-event-citation')
      expect(card).not.toBeNull()
      expect(card!.querySelector('.chat-event-title')!.textContent).toBe('Wildfire outbreak in the Sierra')
      const link = card!.querySelector('.chat-event-source') as HTMLAnchorElement
      expect(link.href).toContain('inciweb.example/1')
    })
  })

  it('cites an event whose source is not an http(s) URL as text, with no link', async () => {
    const { processMessage } = await import('../services/docentService')
    vi.mocked(processMessage).mockImplementation(async function* () {
      yield {
        type: 'action' as const,
        action: {
          type: 'event-citation' as const,
          eventId: 'EVT_2',
          title: 'A cited event',
          sourceName: 'Somewhere',
          sourceUrl: 'javascript:alert(1)',
        },
      }
      yield { type: 'done' as const, fallback: false }
    })
    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()
    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'cite something'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()

    await until(() => document.querySelector('.chat-event-citation') !== null, 'the citation card')
    const card = document.querySelector('.chat-event-citation')!
    expect(card.querySelector('.chat-event-source')!.textContent).toBe('Somewhere')
    expect(card.querySelector('a')).toBeNull()
  })

  it('suppresses the eager set-time error when a Load is pending in the same message', async () => {
    // An Orbit current-event card streams Load + Fly + Seek together at app
    // start; the seek is deferred until the Load tap, so flagging "no video
    // dataset loaded" before then is misleading.
    const { processMessage } = await import('../services/docentService')
    vi.mocked(processMessage).mockImplementation(async function* () {
      yield { type: 'action' as const, action: { type: 'load-dataset' as const, datasetId: 'DS_NEW', datasetTitle: 'Clouds' } }
      yield { type: 'action' as const, action: { type: 'set-time' as const, isoDate: '2026-08-01' } }
      yield { type: 'done' as const, fallback: false }
    })
    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    cb.canSetTime = vi.fn().mockReturnValue({ ok: false, message: 'No video dataset loaded' })
    initChatUI(cb)
    openChat()
    ;(document.getElementById('chat-input') as HTMLTextAreaElement).value = 'x'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()

    await vi.waitFor(() => expect(document.querySelector('.chat-action-status')).not.toBeNull())
    expect(document.querySelector('.chat-action-status-err')).toBeNull()
  })

  it('clears a premature set-time error at done when a Load arrives after it', async () => {
    // An inline set_time tool call streams BEFORE the turn-end load-dataset,
    // so the stream-time eager check saw no pending load and stamped the
    // error. The done handler must clear it once the full action set is known.
    const { processMessage } = await import('../services/docentService')
    vi.mocked(processMessage).mockImplementation(async function* () {
      yield { type: 'action' as const, action: { type: 'set-time' as const, isoDate: '2026-08-01' } }
      yield { type: 'action' as const, action: { type: 'load-dataset' as const, datasetId: 'DS_LATE', datasetTitle: 'Clouds' } }
      yield { type: 'done' as const, fallback: false }
    })
    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    cb.canSetTime = vi.fn().mockReturnValue({ ok: false, message: 'No video dataset loaded' })
    initChatUI(cb)
    openChat()
    ;(document.getElementById('chat-input') as HTMLTextAreaElement).value = 'x'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()

    // After the stream completes, the premature error must be gone.
    await vi.waitFor(() => expect(document.querySelector('.chat-action-status')).not.toBeNull())
    await flush()
    expect(document.querySelector('.chat-action-status-err')).toBeNull()
  })

  it('still flags a set-time error when no Load is pending', async () => {
    const { processMessage } = await import('../services/docentService')
    vi.mocked(processMessage).mockImplementation(async function* () {
      yield { type: 'action' as const, action: { type: 'set-time' as const, isoDate: '2026-08-01' } }
      yield { type: 'done' as const, fallback: false }
    })
    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    cb.canSetTime = vi.fn().mockReturnValue({ ok: false, message: 'No video dataset loaded' })
    initChatUI(cb)
    openChat()
    ;(document.getElementById('chat-input') as HTMLTextAreaElement).value = 'x'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()

    await vi.waitFor(() => expect(document.querySelector('.chat-action-status-err')).not.toBeNull())
  })

  it('disables send button while streaming', async () => {
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)

    let resolve: (() => void) | undefined
    const gate = new Promise<void>(r => { resolve = r })

    mockedProcessMessage.mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'Thinking...' }
      await gate
      yield { type: 'done' as const, fallback: false }
    })

    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()

    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'test'

    const sendBtn = document.getElementById('chat-send') as HTMLButtonElement
    sendBtn.click()

    // Send button should be disabled while streaming
    await vi.waitFor(() => {
      expect(sendBtn.disabled).toBe(true)
    })

    // Release the gate
    resolve!()

    // After streaming, send button should be re-enabled
    await vi.waitFor(() => {
      expect(sendBtn.disabled).toBe(false)
    })
  })

  it('renders action buttons from action chunks', async () => {
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)

    mockedProcessMessage.mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'Here are results:' }
      yield {
        type: 'action' as const,
        action: { type: 'load-dataset' as const, datasetId: 'DS_002', datasetTitle: 'Climate Data' },
      }
      yield { type: 'done' as const, fallback: false }
    })

    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()

    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'climate data'

    const sendBtn = document.getElementById('chat-send') as HTMLButtonElement
    sendBtn.click()

    await vi.waitFor(() => {
      const actionBtns = document.querySelectorAll('.chat-action-btn')
      expect(actionBtns.length).toBeGreaterThan(0)
      expect(actionBtns[0].getAttribute('data-dataset-id')).toBe('DS_002')
    })
  })
})

describe('trigger label collapse', () => {
  it('adds collapsed class to trigger on first openChat call', () => {
    initChatUI(makeCallbacks())
    openChat()
    expect(document.getElementById('chat-trigger')?.classList.contains('collapsed')).toBe(true)
  })

  it('sets localStorage flag on first openChat call', () => {
    initChatUI(makeCallbacks())
    openChat()
    expect(localStorage.getItem('sos-docent-seen')).toBe('1')
  })

  it('applies collapsed class on init if user has previously opened chat', () => {
    localStorage.setItem('sos-docent-seen', '1')
    initChatUI(makeCallbacks())
    expect(document.getElementById('chat-trigger')?.classList.contains('collapsed')).toBe(true)
  })

  it('does not apply collapsed class on init for first-time users', () => {
    initChatUI(makeCallbacks())
    expect(document.getElementById('chat-trigger')?.classList.contains('collapsed')).toBe(false)
  })
})

describe('welcome state copy', () => {
  it('renders the Digital Docent introduction', () => {
    initChatUI(makeCallbacks())
    clearChat() // ensure welcome state regardless of prior module state
    const messages = document.getElementById('chat-messages')
    expect(messages?.textContent).toContain('Orbit')
  })

  it('renders domain-specific suggestion buttons', () => {
    initChatUI(makeCallbacks())
    clearChat()
    const suggestions = document.querySelectorAll('.chat-suggestion')
    const queries = Array.from(suggestions).map(b => (b as HTMLElement).dataset.query ?? '')
    expect(queries.some(q => q.includes('sea level rise'))).toBe(true)
    expect(queries.some(q => q.includes('NDVI'))).toBe(true)
  })
})

describe('browse handoff', () => {
  it('shows "Compare in Browse" link when 3 or more action cards are rendered', async () => {
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)
    const makeAction = (id: string, title: string) => ({
      type: 'action' as const,
      action: { type: 'load-dataset' as const, datasetId: id, datasetTitle: title },
    })
    mockedProcessMessage.mockImplementation(async function* () {
      yield makeAction('DS_001', 'Dataset One')
      yield makeAction('DS_002', 'Dataset Two')
      yield makeAction('DS_003', 'Dataset Three')
      yield { type: 'done' as const, fallback: false }
    })
    initChatUI(makeCallbacks())
    openChat()
    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'show me ocean data'
    document.getElementById('chat-send')?.click()
    await vi.waitFor(() => {
      expect(document.querySelector('.chat-browse-link')).not.toBeNull()
    })
  })

  it('does not show "Compare in Browse" link when fewer than 3 action cards are rendered', async () => {
    const { processMessage } = await import('../services/docentService')
    const mockedProcessMessage = vi.mocked(processMessage)
    mockedProcessMessage.mockImplementation(async function* () {
      yield { type: 'action' as const, action: { type: 'load-dataset' as const, datasetId: 'DS_001', datasetTitle: 'Dataset One' } }
      yield { type: 'action' as const, action: { type: 'load-dataset' as const, datasetId: 'DS_002', datasetTitle: 'Dataset Two' } }
      yield { type: 'done' as const, fallback: false }
    })
    initChatUI(makeCallbacks())
    clearChat() // start from clean state so no prior messages with 3+ actions remain
    openChat()
    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = 'show me something'
    document.getElementById('chat-send')?.click()
    await vi.waitFor(() => {
      expect(document.querySelector('.chat-action-btn')).not.toBeNull()
    })
    expect(document.querySelector('.chat-browse-link')).toBeNull()
  })
})

describe('vision toggle', () => {
  it('starts with vision disabled by default', () => {
    initChatUI(makeCallbacks())
    const btn = document.getElementById('chat-vision-toggle')
    expect(btn?.getAttribute('aria-pressed')).toBe('false')
  })

  it('toggles vision on click and updates aria-pressed', () => {
    initChatUI(makeCallbacks())
    const btn = document.getElementById('chat-vision-toggle')!
    btn.click()
    expect(btn.getAttribute('aria-pressed')).toBe('true')
    btn.click()
    expect(btn.getAttribute('aria-pressed')).toBe('false')
  })

  it('persists vision state to localStorage', () => {
    initChatUI(makeCallbacks())
    const btn = document.getElementById('chat-vision-toggle')!
    btn.click()

    const stored = JSON.parse(localStorage.getItem('sos-docent-config')!)
    expect(stored.visionEnabled).toBe(true)
  })

  it('restores vision state on init', () => {
    localStorage.setItem('sos-docent-config', JSON.stringify({ visionEnabled: true }))
    initChatUI(makeCallbacks())
    const btn = document.getElementById('chat-vision-toggle')
    expect(btn?.getAttribute('aria-pressed')).toBe('true')
  })

  it('shows hint banner when vision is enabled', () => {
    initChatUI(makeCallbacks())
    const btn = document.getElementById('chat-vision-toggle')!
    const hint = document.getElementById('chat-vision-hint')!
    expect(hint.classList.contains('visible')).toBe(false)
    btn.click()
    expect(hint.classList.contains('visible')).toBe(true)
    btn.click()
    expect(hint.classList.contains('visible')).toBe(false)
  })

  it('syncs settings checkbox with toggle button', () => {
    initChatUI(makeCallbacks())
    const btn = document.getElementById('chat-vision-toggle')!
    const checkbox = document.getElementById('chat-settings-vision') as HTMLInputElement

    btn.click()
    expect(checkbox.checked).toBe(true)
    btn.click()
    expect(checkbox.checked).toBe(false)
  })

  it('announces vision state changes', () => {
    const cb = makeCallbacks()
    initChatUI(cb)
    const btn = document.getElementById('chat-vision-toggle')!
    btn.click()
    expect(cb.announce).toHaveBeenCalledWith('Vision mode enabled')
    btn.click()
    expect(cb.announce).toHaveBeenCalledWith('Vision mode disabled')
  })
})

describe('feedback mechanism', () => {
  it('renders feedback buttons on docent messages but not user messages', () => {
    const session = {
      messages: [
        { id: 'u1', role: 'user', text: 'hello', timestamp: 1 },
        { id: 'd1', role: 'docent', text: 'Hi there!', timestamp: 2 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const container = document.getElementById('chat-messages')!
    const userMsg = container.querySelector('[data-msg-id="u1"]')
    const docentMsg = container.querySelector('[data-msg-id="d1"]')

    expect(userMsg?.querySelector('.chat-feedback')).toBeNull()
    expect(docentMsg?.querySelector('.chat-feedback')).not.toBeNull()
    expect(docentMsg?.querySelectorAll('.chat-feedback-btn')).toHaveLength(2)
  })

  it('does not render feedback buttons on empty docent messages', () => {
    const session = {
      messages: [
        { id: 'd1', role: 'docent', text: '', timestamp: 1 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const container = document.getElementById('chat-messages')!
    const docentMsg = container.querySelector('[data-msg-id="d1"]')
    expect(docentMsg?.querySelector('.chat-feedback')).toBeNull()
  })

  it('submits rating immediately on click without modal', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )

    const session = {
      messages: [
        { id: 'u1', role: 'user', text: 'hello', timestamp: 1 },
        { id: 'd1', role: 'docent', text: 'Hi!', timestamp: 2 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    const cb = makeCallbacks()
    initChatUI(cb)

    const thumbsUp = document.querySelector('[data-feedback="thumbs-up"]') as HTMLElement
    thumbsUp.click()

    // No modal should appear
    expect(document.getElementById('chat-feedback-modal')).toBeNull()

    // Wait for fetch
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledOnce()
    })

    // Verify the payload includes new RLHF fields
    const [url, opts] = fetchSpy.mock.calls[0]
    expect(url).toBe('/api/feedback')
    const body = JSON.parse((opts as RequestInit).body as string)
    expect(body.rating).toBe('thumbs-up')
    expect(body.messageId).toBe('d1')
    expect(body.messages).toHaveLength(2)
    expect(body.userMessage).toBe('hello')
    expect(body.turnIndex).toBe(0)

    fetchSpy.mockRestore()
  })

  it('does NOT reset conversation after feedback', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )

    const session = {
      messages: [
        { id: 'u1', role: 'user', text: 'hello', timestamp: 1 },
        { id: 'd1', role: 'docent', text: 'Hi!', timestamp: 2 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    const cb = makeCallbacks()
    initChatUI(cb)

    const thumbsUp = document.querySelector('[data-feedback="thumbs-up"]') as HTMLElement
    thumbsUp.click()

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledOnce()
    })

    // Conversation should still be intact
    expect(getMessages()).toHaveLength(2)
    expect(cb.announce).toHaveBeenCalledWith('Feedback submitted')

    fetchSpy.mockRestore()
  })

  it('disables buttons and highlights selected on click', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )

    const session = {
      messages: [
        { id: 'd1', role: 'docent', text: 'Answer', timestamp: 1 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const thumbsUp = document.querySelector('[data-feedback="thumbs-up"]') as HTMLElement
    const thumbsDown = document.querySelector('[data-feedback="thumbs-down"]') as HTMLElement
    thumbsUp.click()

    // Selected button should be highlighted, other disabled
    expect(thumbsUp.classList.contains('chat-feedback-rated')).toBe(true)
    expect(thumbsDown.classList.contains('chat-feedback-disabled')).toBe(true)

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledOnce()
    })

    fetchSpy.mockRestore()
  })

  it('re-enables buttons on submission failure', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Rate limit exceeded' }), { status: 429 }),
    )

    const session = {
      messages: [
        { id: 'd1', role: 'docent', text: 'Answer', timestamp: 1 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const thumbsDown = document.querySelector('[data-feedback="thumbs-down"]') as HTMLElement
    thumbsDown.click()

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledOnce()
    })

    // Buttons should be re-enabled after failure
    await vi.waitFor(() => {
      expect(thumbsDown.classList.contains('chat-feedback-rated')).toBe(false)
      expect(thumbsDown.classList.contains('chat-feedback-disabled')).toBe(false)
    })

    // Messages should still be intact
    expect(getMessages()).toHaveLength(1)
    fetchSpy.mockRestore()
  })

  it('sends userMessage in payload (the preceding user message)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )

    const session = {
      messages: [
        { id: 'u1', role: 'user', text: 'Tell me about oceans', timestamp: 1 },
        { id: 'd1', role: 'docent', text: 'Oceans cover 71%...', timestamp: 2 },
        { id: 'u2', role: 'user', text: 'What about coral?', timestamp: 3 },
        { id: 'd2', role: 'docent', text: 'Coral reefs are...', timestamp: 4 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    // Rate the second docent message
    const btns = document.querySelectorAll('[data-feedback="thumbs-up"][data-msg-id="d2"]')
    ;(btns[0] as HTMLElement).click()

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledOnce()
    })

    const body = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string)
    expect(body.userMessage).toBe('What about coral?')
    expect(body.turnIndex).toBe(1)

    fetchSpy.mockRestore()
  })

  it('shows inline expansion with tags after successful rating', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )

    const session = {
      messages: [
        { id: 'd1', role: 'docent', text: 'Answer', timestamp: 1 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const thumbsDown = document.querySelector('[data-feedback="thumbs-down"]') as HTMLElement
    thumbsDown.click()

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledOnce()
    })

    // Expansion should appear with tags
    const expansion = document.getElementById('chat-feedback-expansion')
    expect(expansion).not.toBeNull()
    expect(expansion?.querySelectorAll('.chat-feedback-tag').length).toBeGreaterThan(0)
    expect(expansion?.querySelector('.chat-feedback-comment')).not.toBeNull()

    fetchSpy.mockRestore()
  })

  it('dismisses expansion on Escape key', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )

    const session = {
      messages: [
        { id: 'd1', role: 'docent', text: 'Answer', timestamp: 1 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const thumbsUp = document.querySelector('[data-feedback="thumbs-up"]') as HTMLElement
    thumbsUp.click()

    await vi.waitFor(() => {
      expect(document.getElementById('chat-feedback-expansion')).not.toBeNull()
    })

    const expansion = document.getElementById('chat-feedback-expansion')!
    expansion.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(document.getElementById('chat-feedback-expansion')).toBeNull()

    fetchSpy.mockRestore()
  })

  it('toggles tag aria-pressed on click', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )

    const session = {
      messages: [
        { id: 'd1', role: 'docent', text: 'Answer', timestamp: 1 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const thumbsDown = document.querySelector('[data-feedback="thumbs-down"]') as HTMLElement
    thumbsDown.click()

    await vi.waitFor(() => {
      expect(document.getElementById('chat-feedback-expansion')).not.toBeNull()
    })

    const tag = document.querySelector('.chat-feedback-tag') as HTMLElement
    expect(tag.getAttribute('aria-pressed')).toBe('false')
    tag.click()
    expect(tag.getAttribute('aria-pressed')).toBe('true')
    tag.click()
    expect(tag.getAttribute('aria-pressed')).toBe('false')

    fetchSpy.mockRestore()
  })

  it('submits tags and comment on send', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )

    const session = {
      messages: [
        { id: 'u1', role: 'user', text: 'hello', timestamp: 1 },
        { id: 'd1', role: 'docent', text: 'Answer', timestamp: 2 },
      ],
    }
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const thumbsDown = document.querySelector('[data-feedback="thumbs-down"]') as HTMLElement
    thumbsDown.click()

    // Wait for expansion to appear
    await vi.waitFor(() => {
      expect(document.getElementById('chat-feedback-expansion')).not.toBeNull()
    })

    // Select a tag
    const tag = document.querySelector('.chat-feedback-tag') as HTMLElement
    tag.click()

    // Type a comment
    const textarea = document.querySelector('.chat-feedback-comment') as HTMLTextAreaElement
    textarea.value = 'Wrong dataset suggested'

    // Click send
    const sendBtn = document.querySelector('.chat-feedback-send') as HTMLElement
    sendBtn.click()

    // Wait for second fetch (update)
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })

    const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string)
    expect(body.tags).toHaveLength(1)
    expect(body.comment).toBe('Wrong dataset suggested')

    // Expansion should be dismissed
    await vi.waitFor(() => {
      expect(document.getElementById('chat-feedback-expansion')).toBeNull()
    })

    fetchSpy.mockRestore()
  })
})

describe('a node with feedback turned off (setRatingsEnabled)', () => {
  afterEach(() => setRatingsEnabled(true))

  const session = {
    messages: [
      { id: 'u1', role: 'user', text: 'hello', timestamp: 1 },
      { id: 'd1', role: 'docent', text: 'Hi there!', timestamp: 2 },
    ],
  }

  it('draws replies with no rating buttons and no empty rating row', () => {
    setRatingsEnabled(false)
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const docentMsg = document.querySelector('#chat-messages [data-msg-id="d1"]')!
    expect(docentMsg.querySelector('.chat-msg-text')?.textContent).toContain('Hi there!')
    expect(docentMsg.querySelectorAll('.chat-feedback-btn')).toHaveLength(0)
    // The row is shared with the speak button; it is drawn only to hold one.
    docentMsg.querySelectorAll('.chat-feedback').forEach(row => {
      expect(row.querySelector('button')).not.toBeNull()
    })
  })

  it('takes away ratings already drawn, with their follow-up sheet, and rescues focus', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())

    const thumbsUp = document.querySelector('[data-feedback="thumbs-up"]') as HTMLElement
    thumbsUp.click()
    await until(() => document.getElementById('chat-feedback-expansion') !== null, 'the follow-up sheet')
    const tag = document.querySelector('.chat-feedback-tag') as HTMLElement
    tag.focus()
    expect(document.activeElement).toBe(tag)

    setRatingsEnabled(false)

    expect(document.querySelectorAll('.chat-feedback-btn')).toHaveLength(0)
    // Desktop: the inline sheet goes at once (a phone's slides away).
    expect(document.getElementById('chat-feedback-expansion')).toBeNull()
    expect(document.activeElement).toBe(document.getElementById('chat-input'))
  })

  it('opens no follow-up sheet for a rating still in flight when the switch lands', async () => {
    // A phone, where the sheet is appended to the panel rather than the reply.
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query.includes('max-width: 768px'),
      media: query, onchange: null,
      addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList)
    let okRead = false
    const res = new Response(JSON.stringify({ ok: true }), { status: 200 })
    Object.defineProperty(res, 'ok', { get: () => { okRead = true; return true } })
    let answer: (r: Response) => void = () => {}
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(r => { answer = r }))
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    const cb = makeCallbacks()
    initChatUI(cb)

    ;(document.querySelector('[data-feedback="thumbs-up"]') as HTMLElement).click()
    setRatingsEnabled(false)
    answer(res)

    // Reading `ok` is the last await; everything after it is synchronous.
    await until(() => okRead, 'the rating response to be read')
    expect(document.getElementById('chat-feedback-expansion')).toBeNull()
    expect(cb.announce).not.toHaveBeenCalledWith('Feedback submitted')
  })

  it("closes, and sends nothing from, a follow-up sheet whose Send is pressed after the switch", async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())
    ;(document.querySelector('[data-feedback="thumbs-up"]') as HTMLElement).click()
    await until(() => document.getElementById('chat-feedback-expansion') !== null, 'the follow-up sheet')
    const sheet = document.getElementById('chat-feedback-expansion')!
    ;(sheet.querySelector('.chat-feedback-comment') as HTMLTextAreaElement).value = 'More the node would discard'
    const send = sheet.querySelector('.chat-feedback-send') as HTMLButtonElement
    expect(fetchSpy).toHaveBeenCalledOnce()

    setRatingsEnabled(false)
    send.click()

    // Without the switch, Send disables itself and posts synchronously.
    expect(send.disabled).toBe(false)
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it('moves focus past a disabled chat input', () => {
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())
    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.disabled = true
    ;(document.querySelector('[data-feedback="thumbs-up"]') as HTMLElement).focus()

    setRatingsEnabled(false)

    expect(document.activeElement).toBe(document.getElementById('chat-close'))
  })

  it('leaves focus alone when it was not on a rating', () => {
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()

    setRatingsEnabled(false)

    expect(document.activeElement).toBe(outside)
  })

  it('draws ratings again once switched back on', () => {
    setRatingsEnabled(false)
    setRatingsEnabled(true)
    sessionStorage.setItem('sos-docent-chat', JSON.stringify(session))
    initChatUI(makeCallbacks())
    expect(document.querySelectorAll('[data-msg-id="d1"] .chat-feedback-btn')).toHaveLength(2)
  })
})

describe('§A6 — the Analyze chip', () => {
  /** Stream one show-analysis action and return the rendered chip. */
  async function renderChip(
    action: Record<string, unknown>,
    cb = makeCallbacks(),
  ): Promise<HTMLButtonElement | null> {
    const { processMessage } = await import('../services/docentService')
    vi.mocked(processMessage).mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'The mean is 200 mg m-2.' }
      yield { type: 'action' as const, action: action as never }
      yield { type: 'done' as const, fallback: false }
    })
    initChatUI(cb)
    openChat()
    ;(document.getElementById('chat-input') as HTMLTextAreaElement).value = 'how bad is it?'
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(getMessages()).toHaveLength(2))
    await flush()
    return document.querySelector<HTMLButtonElement>('.chat-action-analyze')
  }

  it('names the region it will open', async () => {
    const chip = await renderChip({ type: 'show-analysis', scope: 'named', regionName: 'Colorado' })
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toContain('Colorado')
  })

  it('opens Analyze on that region when clicked', async () => {
    const cb = makeCallbacks()
    const chip = await renderChip(
      { type: 'show-analysis', scope: 'named', regionName: 'Colorado' },
      cb,
    )
    chip!.click()
    expect(cb.onShowAnalysis).toHaveBeenCalledWith('named', 'Colorado')
  })

  it('never falls through to loading a dataset', async () => {
    // The chip carries no dataset id, so without its own exclusive
    // branch it would reach the load-dataset path with `undefined` —
    // the same footgun the frame-load branch guards against.
    const cb = makeCallbacks()
    const chip = await renderChip({ type: 'show-analysis', scope: 'dataset' }, cb)
    chip!.click()
    expect(cb.onLoadDataset).not.toHaveBeenCalled()
  })

  it('is not rendered by a host that cannot open the panel', async () => {
    // A chip that opens nothing is worse than no chip.
    const cb = makeCallbacks()
    delete (cb as Record<string, unknown>).onShowAnalysis
    const chip = await renderChip({ type: 'show-analysis', scope: 'named', regionName: 'Colorado' }, cb)
    expect(chip).toBeNull()
  })

  it('labels the whole-dataset and view scopes differently', async () => {
    const whole = await renderChip({ type: 'show-analysis', scope: 'dataset' })
    expect(whole!.textContent).not.toContain('undefined')
    clearChat()
    const view = await renderChip({ type: 'show-analysis', scope: 'view' })
    expect(view!.textContent).not.toBe(whole!.textContent)
  })
})

describe('data notice lines under replies (Phase 3)', () => {
  const NOTICE = {
    label: 'RESEARCH PURPOSES ONLY',
    text: 'Experimental output. Not for decisions about life or property.',
    lang: 'en',
    icon: 'research' as const,
  }
  const SMOKE = { id: 'SMOKE', title: 'HRRR Smoke', dataNotice: NOTICE }
  const SST = { id: 'SST', title: 'Sea Surface Temperature', dataNotice: null }
  const NAME = 'RESEARCH PURPOSES ONLY, for HRRR Smoke. Read full notice'
  const OFFER = [
    { type: 'delta', text: 'Try this one.' },
    { type: 'action', action: { type: 'load-dataset', datasetId: 'SMOKE', datasetTitle: 'HRRR Smoke' } },
    { type: 'done', fallback: false },
  ]

  async function reply(chunks: unknown[], question = 'tell me about smoke', gate?: Promise<void>): Promise<void> {
    const { processMessage } = await import('../services/docentService')
    vi.mocked(processMessage).mockImplementation(async function* () {
      for (const chunk of chunks) {
        if (gate && (chunk as { type: string }).type === 'done') await gate
        yield chunk as never
      }
    })
    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    input.value = question
    ;(document.getElementById('chat-send') as HTMLButtonElement).click()
  }

  /** Waits for the `n`th reply to finish: its full redraw is done. */
  function finished(cb: MockCallbacks, n = 1): Promise<void> {
    return until(
      () => cb.announce.mock.calls.filter(([m]) => m === 'Docent responded').length >= n,
      `reply ${n} to finish`,
    )
  }

  function start(): MockCallbacks {
    const cb = makeCallbacks()
    cb.getDatasets.mockReturnValue([SMOKE, SST])
    cb.getCurrentDataset.mockReturnValue(null)
    initChatUI(cb)
    openChat()
    return cb
  }

  it('draws a line under a reply that offers a noticed dataset, and names the notice on its Load button', async () => {
    const cb = start()
    await reply(OFFER)
    await finished(cb)
    const toggle = document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    expect(toggle.getAttribute('aria-label')).toBe(NAME)
    expect(toggle.closest('.chat-msg-docent')).not.toBeNull()
    const load = document.querySelector<HTMLButtonElement>('.chat-action-btn[data-dataset-id="SMOKE"]')!
    expect(load.getAttribute('aria-label')).toBe('Load HRRR Smoke. Notice: RESEARCH PURPOSES ONLY')
  })

  it('draws none under a reply whose datasets carry no notice', async () => {
    const cb = start()
    await reply([
      { type: 'delta', text: 'Try this one.' },
      { type: 'action', action: { type: 'load-dataset', datasetId: 'SST', datasetTitle: 'Sea Surface Temperature' } },
      { type: 'done', fallback: false },
    ])
    await finished(cb)
    expect(document.querySelector('.chat-action-btn[data-dataset-id="SST"]')).not.toBeNull()
    expect(document.querySelector('.chat-notices')).toBeNull()
    const load = document.querySelector<HTMLButtonElement>('.chat-action-btn[data-dataset-id="SST"]')!
    expect(load.getAttribute('aria-label')).toBe('Load Sea Surface Temperature')
  })

  it('keeps the line when the Load button is drawn inside the reply\'s text', async () => {
    const cb = start()
    await reply([
      { type: 'delta', text: 'Try <<LOAD:SMOKE>> for today.' },
      { type: 'action', action: { type: 'load-dataset', datasetId: 'SMOKE', datasetTitle: 'HRRR Smoke' } },
      { type: 'done', fallback: false },
    ])
    await finished(cb)
    expect(document.querySelector('.chat-action-inline[data-dataset-id="SMOKE"]')).not.toBeNull()
    expect(document.querySelector('.chat-notice-toggle')?.getAttribute('aria-label')).toBe(NAME)
  })

  it('draws a line under a measurement of a noticed dataset', async () => {
    const cb = start()
    await reply([
      { type: 'delta', text: 'The smoke is worst over Canada.' },
      { type: 'action', action: { type: 'measurement', valueText: '0.000427 kg m-2', dataset: 'HRRR Smoke', datasetId: 'SMOKE' } },
      { type: 'done', fallback: false },
    ], 'where is it worst')
    await finished(cb)
    expect(document.querySelector('.chat-measurement')).not.toBeNull()
    expect(document.querySelector('.chat-notice-toggle')?.getAttribute('aria-label')).toBe(NAME)
  })

  it('draws a line under a Load frame button for a noticed dataset', async () => {
    const cb = start()
    await reply([
      { type: 'delta', text: 'Here is the latest frame.' },
      { type: 'action', action: { type: 'load-frame', datasetId: 'SMOKE', datasetTitle: 'HRRR Smoke', frameQuery: 'latest', displayName: 'HRRR Smoke, latest' } },
      { type: 'done', fallback: false },
    ])
    await finished(cb)
    expect(document.querySelector('.chat-action-frame')).not.toBeNull()
    expect(document.querySelector('.chat-notice-toggle')?.getAttribute('aria-label')).toBe(NAME)
  })

  it('draws a line under a reply that loaded a noticed dataset by itself', async () => {
    const cb = start()
    await reply([
      { type: 'auto-load', action: { type: 'load-dataset', datasetId: 'SMOKE', datasetTitle: 'HRRR Smoke' }, alternatives: [] },
      { type: 'done', fallback: false },
    ])
    await finished(cb)
    expect(cb.onLoadDataset).toHaveBeenCalledWith('SMOKE')
    expect(getMessages().at(-1)?.noticeDatasetIds).toEqual(['SMOKE'])
    expect(document.querySelector('.chat-notice-toggle')?.getAttribute('aria-label')).toBe(NAME)
  })

  it('keeps the line after Load is pressed, through the next redraw', async () => {
    const cb = start()
    await reply(OFFER)
    await finished(cb)
    document.querySelector<HTMLButtonElement>('.chat-action-btn[data-dataset-id="SMOKE"]')!.click()
    expect(cb.onLoadDataset).toHaveBeenCalledWith('SMOKE')
    const offered = getMessages().find(m => m.role === 'docent')!
    expect(offered.actions).toBeUndefined()
    expect(offered.noticeDatasetIds).toEqual(['SMOKE'])

    await reply([{ type: 'delta', text: 'Anything else?' }, { type: 'done', fallback: false }], 'thanks')
    await finished(cb, 2)
    const toggle = document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    expect(toggle.closest('.chat-msg')?.getAttribute('data-msg-id')).toBe(offered.id)
  })

  it('leaves the line in place while the reply streams on after it', async () => {
    const cb = start()
    const removed: Node[] = []
    const observer = new MutationObserver((records) => {
      for (const r of records) r.removedNodes.forEach(n => { if (n instanceof Element && n.classList.contains('chat-notices')) removed.push(n) })
    })
    observer.observe(document.getElementById('chat-messages')!, { childList: true, subtree: true })
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    await reply([
      { type: 'delta', text: 'Try ' },
      { type: 'action', action: { type: 'load-dataset', datasetId: 'SMOKE', datasetTitle: 'HRRR Smoke' } },
      { type: 'delta', text: 'this ' },
      { type: 'delta', text: 'one, ' },
      { type: 'delta', text: 'today.' },
      { type: 'done', fallback: false },
    ], 'tell me about smoke', gate)
    try {
      await until(() => document.querySelector('.chat-msg-docent .chat-msg-text')?.textContent?.includes('today.') === true, 'the last token')
      await Promise.resolve()
      expect(document.querySelectorAll('.chat-notices')).toHaveLength(1)
      expect(removed).toHaveLength(0)
    } finally {
      observer.disconnect()
      release()
    }
    await finished(cb)
  })

  it("reads notices through the host's lookup, which sees a preview draft the public list leaves out", async () => {
    const cb = makeCallbacks()
    // The public list holds SMOKE as published, with its notice, and
    // knows nothing of DRAFT. The data service holds both as previewed:
    // DRAFT with a notice, SMOKE's draft without one.
    cb.getDatasets.mockReturnValue([SMOKE, SST])
    cb.getCurrentDataset.mockReturnValue(null)
    const drafts: Record<string, unknown> = {
      DRAFT: { id: 'DRAFT', title: 'Draft Smoke', dataNotice: NOTICE },
      SMOKE: { ...SMOKE, dataNotice: null },
    }
    const lookup = vi.fn((id: string) => drafts[id])
    initChatUI({ ...cb, getDatasetById: lookup } as never)
    openChat()
    await reply([
      { type: 'delta', text: 'Try these.' },
      { type: 'action', action: { type: 'load-dataset', datasetId: 'DRAFT', datasetTitle: 'Draft Smoke' } },
      { type: 'action', action: { type: 'load-dataset', datasetId: 'SMOKE', datasetTitle: 'HRRR Smoke' } },
      { type: 'done', fallback: false },
    ])
    await finished(cb)
    const toggles = document.querySelectorAll<HTMLButtonElement>('.chat-notice-toggle')
    expect(toggles).toHaveLength(1)
    expect(toggles[0].getAttribute('aria-label')).toBe('RESEARCH PURPOSES ONLY, for Draft Smoke. Read full notice')
    expect(lookup).toHaveBeenCalledWith('DRAFT')
  })

  it('does not scroll a notice line out of view when focus reaches it after a scroll was queued', async () => {
    const cb = start()
    await reply(OFFER)
    await finished(cb)
    const container = document.getElementById('chat-messages')!
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 900 })
    container.scrollTop = 0
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((frame) => {
      frames.push(frame)
      return frames.length
    })
    // The next reply streams with focus elsewhere, queueing scrolls.
    await reply([{ type: 'delta', text: 'And ' }, { type: 'delta', text: 'more.' }, { type: 'done', fallback: false }], 'more')
    await finished(cb, 2)
    expect(frames.length).toBeGreaterThan(0)
    // The visitor moves onto the notice line before the frames run.
    document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.focus()
    for (const frame of frames) frame(0)
    expect(container.scrollTop).toBe(0)
  })

  describe("Orbit's voice", () => {
    const SPOKEN = 'Please note: RESEARCH PURPOSES ONLY, for HRRR Smoke.'
    const WHERE = 'For the full text, look below my answer on the screen and choose Read full notice.'
    const VISIBILITY = { id: 'VIS', title: 'HRRR Visibility', dataNotice: NOTICE }

    /** An engine whose every sentence waits for the test to finish it,
     *  as a real voice takes time to speak; cancel finishes them all, as
     *  the browser's does. */
    function slowEngine(spoken: string[]): { engine: TtsEngine; finishAll: () => void } {
      const pending: Array<() => void> = []
      const finishAll = (): void => { pending.splice(0).forEach(done => done()) }
      return {
        engine: {
          provider: 'browser',
          supportsLanguage: () => true,
          isAvailable: () => true,
          speak: (text) => new Promise<void>((resolve) => { spoken.push(text); pending.push(resolve) }),
          cancel: finishAll,
        },
        finishAll,
      }
    }

    async function withVoice(run: (spoken: string[]) => Promise<void>, engine?: (spoken: string[]) => TtsEngine): Promise<void> {
      const voice = await import('../services/voiceService')
      const actual = await vi.importActual<typeof import('../services/voiceService')>('../services/voiceService')
      const spoken: string[] = []
      vi.mocked(voice.resolveTtsEngine).mockImplementation(() => engine?.(spoken) ?? voice.createFakeTtsEngine({ spoken }))
      localStorage.setItem('sos-docent-config', JSON.stringify({ voiceAutoSpeak: true }))
      // The Stop control, which the shared page leaves out.
      const stop = document.createElement('button')
      stop.id = 'chat-stop-speaking'
      document.getElementById('chat-panel')!.append(stop)
      try {
        await run(spoken)
      } finally {
        vi.mocked(voice.resolveTtsEngine).mockImplementation(actual.resolveTtsEngine)
      }
    }

    /** The voice has finished everything queued: Stop hides at the end. */
    const quiet = (): boolean => document.getElementById('chat-stop-speaking')!.style.display === 'none'

    it("says the notice's short version after the reply, once, and where the full text is", async () => {
      await withVoice(async (spoken) => {
        const cb = start()
        await reply(OFFER)
        await finished(cb)
        await until(() => spoken.includes(WHERE), 'the notice spoken')
        // After the reply's own words, and followed by where to read more.
        expect(spoken).toEqual(['Try this one.', SPOKEN, WHERE])
        expect(spoken.join(' ')).not.toContain(NOTICE.text)

        // Offered again: the line shows again, but the voice has said it.
        await reply([...OFFER], 'and again?')
        await finished(cb, 2)
        await until(() => spoken.filter(s => s === 'Try this one.').length === 2 && quiet(), 'the second reply spoken')
        expect(spoken.filter(s => s === SPOKEN)).toHaveLength(1)
        expect(document.querySelectorAll('.chat-notice-toggle')).toHaveLength(2)

        // A cleared chat is a new conversation.
        clearChat()
        await reply([...OFFER], 'once more')
        await finished(cb, 3)
        await until(() => spoken.filter(s => s === SPOKEN).length === 2, 'the notice spoken again')
      })
    })

    it('says a notice cut off by Stop the next time', async () => {
      // One engine for the test: the chat resolves an engine more than once.
      let voice: ReturnType<typeof slowEngine> | undefined
      await withVoice(async (spoken) => {
        const cb = start()
        await reply(OFFER)
        await finished(cb)
        await until(() => spoken.includes('Try this one.'), 'the reply being spoken')
        voice!.finishAll()
        // The reply has ended and the notice is being said when Stop comes.
        await until(() => spoken.includes(SPOKEN), 'the notice being spoken')
        document.getElementById('chat-stop-speaking')!.click()

        await reply([...OFFER], 'and again?')
        await finished(cb, 2)
        await until(() => { voice!.finishAll(); return spoken.filter(s => s === SPOKEN).length === 2 }, 'the notice said again')
      }, (spoken) => (voice ??= slowEngine(spoken)).engine)
    })

    it('names a second dataset under a notice it has said', async () => {
      await withVoice(async (spoken) => {
        const cb = start()
        cb.getDatasets.mockReturnValue([SMOKE, SST, VISIBILITY])
        await reply(OFFER)
        await finished(cb)
        await until(() => spoken.includes(WHERE), 'the first notice spoken')
        await reply([
          { type: 'delta', text: 'Or this.' },
          { type: 'action', action: { type: 'load-dataset', datasetId: 'SMOKE', datasetTitle: 'HRRR Smoke' } },
          { type: 'action', action: { type: 'load-dataset', datasetId: 'VIS', datasetTitle: 'HRRR Visibility' } },
          { type: 'done', fallback: false },
        ], 'and visibility?')
        await finished(cb, 2)
        await until(() => spoken.filter(s => s === WHERE).length === 2, 'the second notice spoken')
        // Only the dataset not yet named.
        expect(spoken.slice(spoken.indexOf('Or this.'))).toEqual([
          'Or this.',
          'Please note: RESEARCH PURPOSES ONLY, for HRRR Visibility.',
          WHERE,
        ])
      })
    })

    it('says a notice again once ten minutes have passed, as for the next visitor at an exhibit', async () => {
      await withVoice(async (spoken) => {
        const cb = start()
        await reply(OFFER)
        await finished(cb)
        await until(() => spoken.includes(WHERE), 'the notice spoken')
        const realNow = Date.now.bind(Date)
        const later = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 10 * 60 * 1000 + 1)
        try {
          await reply([...OFFER], 'and smoke?')
          await finished(cb, 2)
          await until(() => spoken.filter(s => s === SPOKEN).length === 2, 'the notice said again')
        } finally {
          later.mockRestore()
        }
      })
    })

    it('says nothing for a reply whose datasets carry no notice', async () => {
      await withVoice(async (spoken) => {
        const cb = start()
        await reply([
          { type: 'delta', text: 'Try this one.' },
          { type: 'action', action: { type: 'load-dataset', datasetId: 'SST', datasetTitle: 'Sea Surface Temperature' } },
          { type: 'done', fallback: false },
        ])
        await finished(cb)
        await until(() => spoken.includes('Try this one.') && quiet(), 'the reply spoken')
        expect(spoken).toEqual(['Try this one.'])
      })
    })

    it('reads the notice with a reply asked for again', async () => {
      await withVoice(async (spoken) => {
        const cb = start()
        await reply(OFFER)
        await finished(cb)
        await until(() => spoken.includes(WHERE), 'the notice spoken')
        spoken.length = 0
        document.querySelector<HTMLButtonElement>('.chat-msg-docent .chat-speak-btn')!.click()
        await until(() => spoken.includes(WHERE), 'the notice spoken on replay')
        expect(spoken).toEqual(['Try this one.', SPOKEN, WHERE])
      })
    })

    it('reads the full text when a visitor opens the line, which then counts as said', async () => {
      await withVoice(async (spoken) => {
        const cb = start()
        await reply(OFFER)
        await finished(cb)
        await until(() => spoken.includes(WHERE) && quiet(), 'the reply spoken')
        // Ten minutes on, the short version would be said again; the
        // full text read in between counts as said.
        const realNow = Date.now.bind(Date)
        const later = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 10 * 60 * 1000 + 1)
        try {
          spoken.length = 0
          document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
          await until(() => quiet(), 'the text read')
          // A sentence at a time, as written.
          expect(spoken).toEqual(['Experimental output.', 'Not for decisions about life or property.'])
          spoken.length = 0
          await reply([...OFFER], 'and again?')
          await finished(cb, 2)
          await until(() => spoken.includes('Try this one.') && quiet(), 'the second reply spoken')
          expect(spoken).toEqual(['Try this one.'])
        } finally {
          later.mockRestore()
        }
      })
    })

    it('stops reading the text when the visitor closes the line', async () => {
      let voice: ReturnType<typeof slowEngine> | undefined
      await withVoice(async (spoken) => {
        const cb = start()
        await reply(OFFER)
        await finished(cb)
        await until(() => { voice!.finishAll(); return spoken.includes(WHERE) && quiet() }, 'the reply spoken')
        spoken.length = 0
        const toggle = document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
        toggle.click()
        // The first sentence starts in the press itself, as iOS needs.
        expect(spoken).toEqual(['Experimental output.'])
        toggle.click()
        expect(quiet()).toBe(true)
        // The next answer is spoken, and the rest of the text never is.
        await reply([{ type: 'delta', text: 'Anything else?' }, { type: 'done', fallback: false }], 'thanks')
        await finished(cb, 2)
        await until(() => { voice!.finishAll(); return spoken.includes('Anything else?') && quiet() }, 'the next answer spoken')
        expect(spoken).toEqual(['Experimental output.', 'Anything else?'])
      }, (spoken) => (voice ??= slowEngine(spoken)).engine)
    })

    it('reports no barge-in when a visitor stops the notice being read', async () => {
      let voice: ReturnType<typeof slowEngine> | undefined
      await withVoice(async (spoken) => {
        resetTelemetryForTests()
        setTier('research')
        try {
          const cb = start()
          await reply(OFFER)
          await finished(cb)
          await until(() => spoken.includes('Try this one.'), 'the reply being spoken')
          // Hands-free, where Stop hands the turn back and counts a barge-in.
          localStorage.setItem('sos-docent-config', JSON.stringify({ voiceAutoSpeak: true, voiceHandsFree: 'open-mic' }))
          const bargeIns = () => __peek().filter(e => e.event_type === 'voice_interaction' && e.interrupted === true)
          const stop = document.getElementById('chat-stop-speaking')!
          // An answer cut short is one.
          stop.click()
          expect(bargeIns()).toHaveLength(1)
          document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
          expect(spoken.at(-1)).toBe('Experimental output.')
          // The notice cut short is not.
          stop.click()
          expect(bargeIns()).toHaveLength(1)
          expect(__peek().filter(e => e.event_type === 'voice_interaction')).toHaveLength(2)
        } finally {
          resetTelemetryForTests()
        }
      }, (spoken) => (voice ??= slowEngine(spoken)).engine)
    })

    /** What the chat last asked of the hands-free mic and of the
     *  dataset's audio: held (true) or given back (false). */
    function holds(cb: MockCallbacks, busy: ReturnType<typeof vi.spyOn>): { mic: unknown; audio: unknown } {
      return { mic: busy.mock.calls.at(-1)?.[0], audio: (cb.onVoiceAudioFocus as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] }
    }

    it("holds the microphone and the dataset's audio while it reads the text, and gives both back after", async () => {
      let voice: ReturnType<typeof slowEngine> | undefined
      const busy = vi.spyOn(HandsFreeController.prototype, 'setBusy')
      try {
        await withVoice(async (spoken) => {
          const cb = start()
          await reply(OFFER)
          await finished(cb)
          await until(() => { voice!.finishAll(); return spoken.includes(WHERE) && quiet() }, 'the reply spoken')
          await until(() => holds(cb, busy).audio === false, 'the turn released')
          document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
          // An open mic must not hear Orbit read it and send that as a question.
          expect(holds(cb, busy)).toEqual({ mic: true, audio: true })
          await until(() => { voice!.finishAll(); return quiet() }, 'the text read')
          await until(() => holds(cb, busy).audio === false, 'the read released')
          expect(holds(cb, busy)).toEqual({ mic: false, audio: false })
        }, (spoken) => (voice ??= slowEngine(spoken)).engine)
      } finally {
        busy.mockRestore()
      }
    })

    it('gives the microphone back when the line is opened while the answer is still being spoken', async () => {
      let voice: ReturnType<typeof slowEngine> | undefined
      const busy = vi.spyOn(HandsFreeController.prototype, 'setBusy')
      try {
        await withVoice(async (spoken) => {
          const cb = start()
          await reply(OFFER)
          await finished(cb)
          await until(() => spoken.includes('Try this one.'), 'the reply being spoken')
          // The answer's last sentence tells the visitor where the line is.
          document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
          expect(spoken.at(-1)).toBe('Experimental output.')
          await until(() => { voice!.finishAll(); return quiet() }, 'the text read')
          await until(() => holds(cb, busy).audio === false, 'the voice released')
          expect(holds(cb, busy)).toEqual({ mic: false, audio: false })
        }, (spoken) => (voice ??= slowEngine(spoken)).engine)
      } finally {
        busy.mockRestore()
      }
    })

    it('keeps the microphone held for an answer still streaming when a notice read ends first', async () => {
      let voice: ReturnType<typeof slowEngine> | undefined
      const busy = vi.spyOn(HandsFreeController.prototype, 'setBusy')
      try {
        await withVoice(async (spoken) => {
          const cb = start()
          await reply(OFFER)
          await finished(cb)
          await until(() => { voice!.finishAll(); return spoken.includes(WHERE) && quiet() }, 'the first reply spoken')
          let release!: () => void
          const gate = new Promise<void>((resolve) => { release = resolve })
          await reply([{ type: 'delta', text: 'Second answer. More words.' }, { type: 'done', fallback: false }], 'and again?', gate)
          await until(() => spoken.includes('Second answer.'), 'the second reply speaking')
          document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
          await until(() => { voice!.finishAll(); return quiet() }, 'the text read')
          // The answer has not finished: its hold stands.
          expect(holds(cb, busy)).toEqual({ mic: true, audio: true })
          release()
          await finished(cb, 2)
          await until(() => holds(cb, busy).audio === false, 'the turn released')
          expect(holds(cb, busy)).toEqual({ mic: false, audio: false })
        }, (spoken) => (voice ??= slowEngine(spoken)).engine)
      } finally {
        busy.mockRestore()
      }
    })

    it('gives the microphone back after the next answer, even when the cancelled read never reports', async () => {
      // A browser can drop the end of an utterance it cancelled: this
      // voice's cancel forgets what it was saying instead of finishing it.
      const pending: Array<() => void> = []
      const finishAll = (): void => { pending.splice(0).forEach(done => done()) }
      const busy = vi.spyOn(HandsFreeController.prototype, 'setBusy')
      try {
        await withVoice(async (spoken) => {
          const cb = start()
          await reply(OFFER)
          await finished(cb)
          await until(() => { finishAll(); return spoken.includes(WHERE) && quiet() }, 'the reply spoken')
          document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
          expect(holds(cb, busy)).toEqual({ mic: true, audio: true })
          await reply([{ type: 'delta', text: 'Anything else?' }, { type: 'done', fallback: false }], 'thanks')
          await finished(cb, 2)
          await until(() => { finishAll(); return spoken.includes('Anything else?') && quiet() }, 'the next answer spoken')
          await until(() => holds(cb, busy).audio === false, 'the voice released')
          expect(holds(cb, busy)).toEqual({ mic: false, audio: false })
        }, (spoken) => ({
          provider: 'browser',
          supportsLanguage: () => true,
          isAvailable: () => true,
          speak: (text) => new Promise<void>((resolve) => { spoken.push(text); pending.push(resolve) }),
          cancel: () => { pending.length = 0 },
        }))
      } finally {
        busy.mockRestore()
      }
    })

    it("ends the microphone button's capture before reading, so it cannot send the notice as a question", async () => {
      const voice = await import('../services/voiceService')
      const actual = await vi.importActual<typeof import('../services/voiceService')>('../services/voiceService')
      const stopped = vi.fn()
      vi.mocked(voice.resolveSttEngine).mockImplementation(() => ({
        provider: 'browser',
        supportsLanguage: () => true,
        isAvailable: () => true,
        start: (opts) => {
          // A capture ends with what it heard, as a real one does: the
          // visitor's words, final, which would auto-send.
          const end = (): void => {
            stopped()
            opts.onResult?.({ transcript: 'what about the ocean', isFinal: true })
            opts.onEnd?.()
          }
          return { stop: end, abort: end }
        },
      }))
      markVoiceNoticeSeen('browser', 'tap')
      const mic = document.createElement('button')
      mic.id = 'chat-mic'
      document.getElementById('chat-panel')!.append(mic)
      try {
        await withVoice(async (spoken) => {
          const cb = start()
          await reply(OFFER)
          await finished(cb)
          await until(() => spoken.includes(WHERE) && quiet(), 'the reply spoken')
          const { processMessage } = await import('../services/docentService')
          const asked = vi.mocked(processMessage).mock.calls.length
          mic.click()
          expect(mic.getAttribute('aria-pressed')).toBe('true')
          document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
          expect(stopped).toHaveBeenCalled()
          expect(mic.getAttribute('aria-pressed')).toBe('false')
          expect(spoken.at(-1)).toBe('Experimental output.')
          await new Promise(resolve => setTimeout(resolve, 0))
          // Not sent: left in the input for the visitor.
          expect(vi.mocked(processMessage).mock.calls.length).toBe(asked)
          expect((document.getElementById('chat-input') as HTMLTextAreaElement).value).toBe('what about the ocean')
        })
      } finally {
        vi.mocked(voice.resolveSttEngine).mockImplementation(actual.resolveSttEngine)
      }
    })

    it("keeps reading one reply's line when the visitor closes another's", async () => {
      let voice: ReturnType<typeof slowEngine> | undefined
      await withVoice(async (spoken) => {
        const cb = start()
        await reply(OFFER)
        await finished(cb)
        await until(() => { voice!.finishAll(); return spoken.includes(WHERE) && quiet() }, 'the first reply spoken')
        await reply([...OFFER], 'and again?')
        await finished(cb, 2)
        await until(() => { voice!.finishAll(); return spoken.filter(s => s === 'Try this one.').length === 2 && quiet() }, 'the second reply spoken')
        const [first, second] = document.querySelectorAll<HTMLButtonElement>('.chat-notice-toggle')
        first.click()
        second.click()
        spoken.length = 0
        // Closing the first reply's line leaves the second's being read.
        first.click()
        expect(quiet()).toBe(false)
        await until(() => { voice!.finishAll(); return quiet() }, 'the text read')
        expect(spoken).toEqual(['Not for decisions about life or property.'])
      }, (spoken) => (voice ??= slowEngine(spoken)).engine)
    })

    it('stops reading the text when the chat is cleared', async () => {
      let voice: ReturnType<typeof slowEngine> | undefined
      await withVoice(async (spoken) => {
        const cb = start()
        await reply(OFFER)
        await finished(cb)
        await until(() => { voice!.finishAll(); return spoken.includes(WHERE) && quiet() }, 'the reply spoken')
        document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
        expect(quiet()).toBe(false)
        clearChat()
        expect(quiet()).toBe(true)
        spoken.length = 0
        voice!.finishAll()
        // The next conversation's first answer still says the notice.
        await reply([...OFFER], 'smoke?')
        await finished(cb, 2)
        await until(() => { voice!.finishAll(); return spoken.includes(WHERE) }, 'the notice said')
        expect(spoken).toEqual(['Try this one.', SPOKEN, WHERE])
      }, (spoken) => (voice ??= slowEngine(spoken)).engine)
    })

    it('reads nothing on opening the line while Speak replies aloud is off', async () => {
      await withVoice(async (spoken) => {
        const cb = start()
        localStorage.setItem('sos-docent-config', JSON.stringify({ voiceAutoSpeak: false }))
        await reply(OFFER)
        await finished(cb)
        document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!.click()
        expect(document.querySelector<HTMLElement>('.chat-notice-text')!.hidden).toBe(false)
        expect(spoken).toEqual([])
      })
    })

    it('gives the voice to a reply asked for again while another streams', async () => {
      await withVoice(async (spoken) => {
        const cb = start()
        await reply(OFFER)
        await finished(cb)
        await until(() => spoken.includes(WHERE), 'the first reply spoken')
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        await reply([
          { type: 'delta', text: 'Second answer. More words.' },
          { type: 'action', action: { type: 'load-dataset', datasetId: 'SMOKE', datasetTitle: 'HRRR Smoke' } },
          { type: 'done', fallback: false },
        ], 'and again?', gate)
        await until(() => spoken.includes('Second answer.'), 'the second reply speaking')
        spoken.length = 0
        document.querySelector<HTMLButtonElement>('.chat-msg-docent .chat-speak-btn')!.click()
        release()
        await finished(cb, 2)
        await until(() => spoken.includes(WHERE) && quiet(), 'the replay spoken')
        // The streaming reply's rest is not queued after the replay.
        expect(spoken).toEqual(['Try this one.', SPOKEN, WHERE])
      })
    })
  })

  it('opens the text on a press, renaming the button, and keeps it open and focused through the next reply', async () => {
    const cb = start()
    await reply(OFFER)
    await finished(cb)
    const toggle = document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    toggle.focus()
    toggle.click()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.getAttribute('aria-label')).toBe('RESEARCH PURPOSES ONLY, for HRRR Smoke. Hide full notice')
    expect(document.querySelector<HTMLElement>('.chat-notice-text')!.hidden).toBe(false)

    // A second reply ends in a full redraw (`renderMessages`).
    await reply([{ type: 'delta', text: 'Anything else?' }, { type: 'done', fallback: false }], 'thanks')
    await finished(cb, 2)
    const again = document.querySelector<HTMLButtonElement>('.chat-notice-toggle')!
    expect(again).not.toBe(toggle)
    expect(again.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector<HTMLElement>('.chat-notice-text')!.hidden).toBe(false)
    expect(document.activeElement).toBe(again)
  })
})

describe('the built-in AI', () => {
  // The real form: each field in the row that hides with it.
  function withRows(): void {
    setupDOM()
    for (const id of ['chat-settings-model', 'chat-settings-vision']) {
      const row = document.createElement('div')
      row.className = 'chat-settings-row'
      const field = document.getElementById(id)!
      field.replaceWith(row)
      row.append(field)
    }
  }
  const gone = (id: string): boolean => {
    const el = document.getElementById(id)!
    return (el.closest('.chat-settings-row') ?? el).classList.contains('hidden')
  }

  it('has no camera or model picker, and another AI has both', () => {
    withRows()
    initChatUI(makeCallbacks())
    expect(['chat-vision-toggle', 'chat-vision-hint', 'chat-settings-model', 'chat-settings-vision'].map(gone)).toEqual([true, true, true, true])
    expect(document.getElementById('chat-input')!.getAttribute('maxlength')).toBe('800')

    const url = document.getElementById('chat-settings-url') as HTMLInputElement
    url.value = 'http://localhost:11434/v1'
    url.dispatchEvent(new Event('input'))
    // The form follows what is typed; the chat waits for Save.
    expect(['chat-settings-model', 'chat-settings-vision'].map(gone)).toEqual([false, false])
    expect(gone('chat-vision-toggle')).toBe(true)
    document.getElementById('chat-settings-save')!.click()
    expect(gone('chat-vision-toggle')).toBe(false)
    expect(document.getElementById('chat-input')!.hasAttribute('maxlength')).toBe(false)
  })
  it('says when the message box is full, and not before', () => {
    setupDOM()
    initChatUI(makeCallbacks())
    const input = document.getElementById('chat-input') as HTMLTextAreaElement
    const note = document.getElementById('chat-input-limit')!
    const type = (text: string): string => {
      input.value = text
      input.dispatchEvent(new Event('input'))
      return note.textContent ?? ''
    }
    expect(type('x'.repeat(799))).toBe('')
    expect(type('x'.repeat(800))).toContain('800')
    expect(type('x')).toBe('')
  })

  it('records the model that answers, not one saved for another AI, and keeps an offline answer marked', async () => {
    const { processMessage } = await import('../services/docentService')
    localStorage.setItem('sos-docent-config', JSON.stringify({ apiUrl: '/api', model: 'gpt-x', enabled: true }))
    vi.mocked(processMessage).mockImplementation(async function* () {
      yield { type: 'delta' as const, text: 'Offline answer.' }
      yield { type: 'done' as const, fallback: true }
    })
    setupDOM()
    resetTelemetryForTests()
    setTier('research')
    try {
      initChatUI(makeCallbacks())
      ;(document.getElementById('chat-input') as HTMLTextAreaElement).value = 'hello'
      document.getElementById('chat-send')!.click()
      const orbit = () => __peek().flatMap(e => (e.event_type === 'orbit_turn' || e.event_type === 'orbit_interaction' ? [e.model] : []))
      await until(() => __peek().some(e => e.event_type === 'orbit_turn' && e.turn_role === 'assistant'), 'the end of the turn')
      expect(new Set(orbit())).toEqual(new Set(['llama-4-scout']))
      await until(() => (sessionStorage.getItem('sos-docent-chat') ?? '').includes('Offline answer.'), 'the saved chat')
      expect(sessionStorage.getItem('sos-docent-chat')).toContain('"offline":true')
    } finally {
      resetTelemetryForTests()
      setTier('essential')
    }
  })
})

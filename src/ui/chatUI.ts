// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Chat UI — digital docent chat panel.
 *
 * Floating panel in the bottom-left with a trigger button.
 * Streams LLM responses token-by-token, falls back to local engine.
 * Persists conversation in sessionStorage, config in localStorage.
 */

import type { ChatMessage, ChatAction, ChatSession, DocentConfig, MapViewContext, ReadingLevel, FeedbackRating, FeedbackPayload } from '../types'
import type { Dataset } from '../types'
import { escapeHtml, escapeAttr, httpUrlOrNull } from './domUtils'
import { onOrbitWithdrawn } from '../services/orbitAvailability'
import { createMessageId } from '../services/docentEngine'
import { BUILT_IN_QUESTION_MAX, isBuiltInAi, modelInUse } from '../services/orbitService'
import { processMessage, loadConfig, loadConfigWithKey, saveConfig, testConnection, getDefaultConfig, isLocalDev, IS_TAURI, captureViewContext } from '../services/docentService'
import {
  getDegradedReason,
  subscribe as subscribeDegraded,
  type DegradedReason,
} from '../services/docentDegradedState'
import { captureGlobeScreenshot } from '../services/screenshotService'
import { ensureLoaded as ensureQALoaded } from '../services/qaService'
import { fetchModels } from '../services/llmProvider'
import { isAvailable as isAppleIntelligenceAvailable } from '../services/appleIntelligenceProvider'
import { setLogLevel, logger } from '../utils/logger'
import { isMobile } from '../utils/deviceCapability'
import { emit, startDwell, type DwellHandle } from '../analytics'
import { enMessages, t, getLocale, type MessageKey } from '../i18n'
import { formatNumber } from '../i18n/format'
import { resolveSttEngine, resolveTtsEngine, resolveStreamingSttEngine, voiceSupportForLocale, splitIntoSpokenChunks, baseLanguage, listVoiceLanguageOptions, type SttSession, type TtsEngine } from '../services/voiceService'
import { HandsFreeController, isWakeWordConfigured } from './voiceHandsFree'
import { confirmVoiceNotice, closeVoiceNotice, hasSeenVoiceNotice, isVoiceNoticeOpen, noticeEngineFor, type VoiceNoticeEngine, type VoiceNoticeMode } from './voiceNotice'
import { registerBrowserVoiceEngines, primeBrowserTts, listBrowserVoices, curateVoices, onBrowserVoicesChanged } from '../services/voiceBrowserEngines'
import { registerCloudVoiceEngines } from '../services/voiceCloudEngines'
import { noticeLabel } from './dataNoticeUI'
import { chatNoticeGroups, chatNoticesHtml, keepingNoticeFocus, noticedDatasetIds, noticeHasFocus, noticeSentences, replaceNoticeBlock, resetChatNotices, spokenNotice, spokenNoticeWhere, wireChatNotices, type ChatNoticeGroup } from './chatNotice'

// --- Constants ---
const SESSION_STORAGE_KEY = 'sos-docent-chat'
const CHAT_OPENED_KEY = 'sos-docent-seen'
const MAX_MESSAGES = 200
const MAX_PERSISTED_MESSAGES = 100

export interface ChatCallbacks {
  onLoadDataset: (id: string) => void
  onFlyTo: (lat: number, lon: number, altitude?: number) => void
  onSetTime: (isoDate: string) => { success: boolean; message: string }
  /**
   * Side-effect-free predicate: would `onSetTime(isoDate)` succeed
   * right now? Used to surface set-time failures inline the moment
   * the action streams in, rather than waiting for the deferred
   * execution after a load-dataset click. Returning `null` means
   * the host doesn't support eager checks — the SPA just renders
   * the optimistic "Seeking to X" status as before.
   */
  canSetTime?: (isoDate: string) => { ok: true } | { ok: false; message: string }
  onFitBounds: (bounds: [number, number, number, number], label?: string) => void
  onAddMarker: (lat: number, lng: number, label?: string) => void
  onToggleLabels: (visible: boolean) => void
  onHighlightRegion: (geojson: GeoJSON.GeoJSON, label?: string) => void
  /** §A6 — open the Analyze panel on the region Orbit just measured.
   *  Optional: a host without the panel simply renders no chip. */
  onShowAnalysis?: (scope: 'dataset' | 'view' | 'named', regionName?: string) => void
  getMapViewContext: () => MapViewContext | null
  getDatasets: () => Dataset[]
  /**
   * The dataset with this id as the app would load it: the data
   * service's lookup, which sees a publisher's preview draft that the
   * public list from `getDatasets` leaves out (or still holds as its
   * published version). The data notice lines under replies read
   * through it; without it they fall back to `getDatasets`.
   */
  getDatasetById?: (id: string) => Dataset | undefined
  getCurrentDataset: () => Dataset | null
  announce: (message: string) => void
  onOpenBrowse?: () => void
  /**
   * Phase 3pg/C — load a single frame from an image-sequence
   * dataset. `frameQuery` is the verbatim payload from the
   * `<<LOAD_FRAME:DATASET_ID:query>>` marker; the host resolves it
   * via `resolveFrameQuery` (or by calling the `/frames` endpoint)
   * before rendering. Optional — chat UIs running against a host
   * that doesn't ship the frame loader can leave it unbound, in
   * which case frame-load buttons silently no-op.
   */
  onLoadFrame?: (datasetId: string, frameQuery: string) => void
  /**
   * Phase 3 hands-free — duck the loaded dataset's audio (the HLS
   * `<video>`, when the user has unmuted it) while a voice turn is
   * active, restoring it afterward. Prevents the mic transcribing
   * dataset audio and TTS competing with it (§9.1). Optional; a host
   * without dataset audio can leave it unbound.
   */
  onVoiceAudioFocus?: (active: boolean) => void
}

let callbacks: ChatCallbacks | null = null
let messages: ChatMessage[] = []
let isOpen = false
/** What opened Orbit, for a close to hand focus back to
 *  (`focusLeavingChat`): the control pressed, where Orbit's own
 *  listeners know it; the Tools button for Orbit settings; else, for an
 *  open the page asks for, the control with focus (`openerFromFocus`).
 *  Null for the dataset prompt, which goes as Orbit opens, where no
 *  control had focus, and while the panel is closed. */
let chatOpener: HTMLElement | null = null
let isStreaming = false
let settingsOpen = false
let datasetPromptTimer: ReturnType<typeof setTimeout> | null = null
/** Tier B dwell handle for the chat panel — non-null while the
 * panel is open. Started in openChat(), stopped in hideChat().
 * Tier-gated at emit time by the dwell helper, so wiring is
 * unconditional here. */
let chatDwellHandle: DwellHandle | null = null
/** Wall-clock at which the most recent user message was sent —
 * used to compute `orbit_load_followed.latency_ms` when the user
 * later clicks an inline load button in the docent's reply. */
let lastUserSendAt: number | null = null

/** Active speech-recognition session, or null when not listening (ORBIT_VOICE_PLAN §1). */
let sttSession: SttSession | null = null
/** Release handle for the `voiceschanged` subscription (re-init safe). */
let voicesUnsub: (() => void) | null = null
/** Set when a send terminates listening, so the session's `onEnd` doesn't re-send. */
let sttSuppressAutoSend = false

/** TTS (auto-speak) state for the in-flight reply (ORBIT_VOICE_PLAN §1.1, §2). */
let ttsEngine: TtsEngine | null = null
let spokenChunkCount = 0
let ttsChain: Promise<void> = Promise.resolve()
let speakingActive = false
let ttsTrigger: 'autospeak' | 'replay' = 'autospeak'
let ttsEmitted = false
/** Monotonic id bumped when a new speaking session begins. Queued
 * `ttsChain` callbacks capture it and bail if a newer session has
 * started — otherwise a prior reply's pending promise could hide the
 * Stop control or enqueue speech into the current session. */
let ttsSessionId = 0
/** How long a data notice Orbit's voice has said stays said. Its line
 *  shows under every reply that names its dataset, but the voice says
 *  it once, after the first spoken reply, and again only once this has
 *  passed: an exhibit's conversation is not cleared between visitors,
 *  so once a conversation alone would leave every visitor after the
 *  first unwarned. Ten minutes is the maintainer's (2026-12-14). */
const NOTICE_SPEECH_MEMORY_MS = 10 * 60 * 1000
/** When Orbit's voice last finished saying each notice for each
 *  dataset (`noticeSpeechKey`). Set once it has been heard, never when
 *  queued, so a notice cut off by Stop or a new question is said the
 *  next time. */
const noticeSpokenAt = new Map<string, number>()
/** The speaking session reading a notice's full text aloud
 *  (`readNoticeAloud`), and the line that asked for it, so closing that
 *  line stops it and closing any other line does not. */
let noticeReadSession = -1
let noticeReadLine = ''
/** The speaking session of speech a visitor asked for (a reply's speak
 *  button, an opened notice line) while it holds the microphone and the
 *  dataset's audio (`holdVoiceFor`), or -1. */
let askedSpeechSession = -1
/** The turn holding the microphone and the dataset's audio, from its
 *  send until its spoken reply drains, or 0. Numbered so a stale turn's
 *  release cannot free a newer turn's hold. */
let turnHolding = 0
let turnHoldSeq = 0

/** Globe-control actions deferred until a load-dataset action in the same message completes. */
let pendingGlobeActions: ChatAction[] = []

/** Tracks dataset load actions clicked per message (implicit positive feedback). */
const actionClickMap = new Map<string, string[]>()

/** False when this node's operator turned feedback off (Node profile →
 *  Features): replies carry no thumbs-up / thumbs-down. */
let ratingsEnabled = true

/**
 * Apply the node's `feedback` feature switch to Orbit's reply ratings.
 * Off means a reply offers no rating at all: the server discards a
 * rating sent while feedback is off, so the buttons would only thank
 * the visitor for something nobody reads. The speak button shares the
 * ratings' row and stays.
 *
 * `main.ts` sets this before `initChatUI`, so normally no reply has
 * been drawn yet. Ratings drawn earlier are removed, along with an
 * open follow-up sheet, and focus on one of them moves to the nearest
 * control still there rather than dropping to the page. A rating
 * already on its way goes, but opens no follow-up sheet.
 */
export function setRatingsEnabled(enabled: boolean): void {
  ratingsEnabled = enabled
  if (enabled) return
  const active = document.activeElement
  const drawn = document.querySelectorAll<HTMLElement>('.chat-feedback-btn, #chat-feedback-expansion')
  const lostFrom = active ? Array.from(drawn).find(el => el.contains(active)) : undefined
  // Nearest first: the speak button left in the same reply's row.
  const sameRowSpeak = lostFrom?.closest('.chat-feedback')?.querySelector<HTMLElement>('.chat-speak-btn')
  dismissFeedbackExpansion()
  document.querySelectorAll('.chat-feedback-btn').forEach(btn => btn.remove())
  document.querySelectorAll('.chat-feedback').forEach(row => {
    if (!row.querySelector('button')) row.remove()
  })
  if (!lostFrom) return
  // The chat input is disabled while a reply is written, and focus()
  // on it then does nothing, so each candidate is checked.
  for (const el of [sameRowSpeak, document.getElementById('chat-input'), document.getElementById('chat-close')]) {
    if (!el) continue
    el.focus()
    if (document.activeElement === el) return
  }
}

/** Phase 1f/I — held across initChatUI calls so a re-init (test
 * teardown / hot reload) releases the prior listener instead of
 * accumulating them. Production calls initChatUI exactly once at
 * boot, so this is purely defensive. */
let degradedUnsubscribe: (() => void) | null = null

/** False when this node's operator turned Orbit off (Node profile →
 * Features, `features.orbit`). Starts true: boot decides before
 * anything can open the panel, and calls {@link setOrbitAvailable}
 * instead of {@link initChatUI} when the answer is no. A page that
 * outlives that decision is withdrawn later through
 * `orbitAvailability`, which {@link initChatUI} subscribes to. */
let orbitAvailable = true

/** Released on re-init, like {@link degradedUnsubscribe}. */
let orbitWithdrawalUnsubscribe: (() => void) | null = null

/**
 * Every element `body.orbit-disabled` hides (`src/styles/chat.css`).
 * Kept here because focus has to leave all of them before they vanish,
 * and pinned to the stylesheet by a test so the two lists cannot drift.
 */
export const ORBIT_CHROME_SELECTOR = [
  '#chat-trigger',
  '#chat-panel',
  '#browse-chat-btn',
  '.browse-docent-hint',
  '.tools-menu-section-orbit',
  '.help-guide-section-orbit',
].join(', ')

/** Whether this node offers Orbit at all. */
export function isOrbitAvailable(): boolean {
  return orbitAvailable
}

/**
 * Offer or withdraw Orbit on this page. Withdrawn means *absent*, not
 * degraded to the local keyword engine: an operator who turns
 * generative AI off is deciding visitors are not offered a chat, and
 * a keyword-only docent still looks like the AI one.
 *
 * Two halves, because Orbit is reached two ways. Static chrome is
 * hidden by `body.orbit-disabled` ({@link ORBIT_CHROME_SELECTOR}),
 * which holds whenever it was rendered. Programmatic ways in
 * (`?orbit=open`, Tools → Orbit settings, a dataset load's "ask about
 * this" nudge, a transcript auto-sending) go through functions that
 * return early here.
 *
 * Withdrawing mid-session stops everything that could still be
 * listening or talking — hands-free voice, a single-tap capture, a
 * reply being spoken — not just the panel, because a microphone left
 * running for a chat nobody can see is the failure that matters most.
 * Focus is moved out first, so a keyboard or screen-reader user is not
 * dropped to the top of the page, and the change is announced, since a
 * panel that vanishes mid-conversation is otherwise silent.
 */
export function setOrbitAvailable(available: boolean): void {
  // A first-use voice notice still open would start the microphone on
  // Start listening; closed as Not now, it starts nothing. Closed first,
  // because the modal makes the page inert and the focus rescue below
  // could otherwise reach nothing.
  if (!available) { closeVoiceNotice(); rescueFocusFromOrbit() }
  const wasAvailable = orbitAvailable
  orbitAvailable = available
  document.body.classList.toggle('orbit-disabled', !available)
  if (available) return
  if (isOpen) closeChat()
  hideChatTrigger()
  dismissDatasetPrompt()
  // A reply's fly-to or set-time waiting on its Load button would
  // otherwise run when a load already under way finishes.
  pendingGlobeActions = []
  handsFree?.teardown()
  handsFree = null
  sttSuppressAutoSend = true
  // Stopped and forgotten here, not left for the engine's `onEnd`: a
  // capture must not survive the withdrawal on an engine slow to say so.
  sttSession?.stop()
  sttSession = null
  stopSpeaking()
  askedSpeechSession = -1
  turnHolding = 0
  setVoiceAudioFocus(false)
  setMicListening(false)
  // Only a chat that was running has anyone to tell: boot withdrawing
  // Orbit before initialising it removed nothing a visitor had seen.
  if (wasAvailable && callbacks) callbacks.announce(t('chat.announce.withdrawn'))
}

/** Move focus off any Orbit control about to be hidden, to the nearest
 *  surviving control: the open Tools popover's close button, the Tools
 *  toggle, then browse search. A candidate that cannot take focus —
 *  hidden in this layout — is skipped by checking where focus landed. */
function rescueFocusFromOrbit(): void {
  const active = document.activeElement
  const onOrbit = active instanceof HTMLElement && !!active.closest(ORBIT_CHROME_SELECTOR)
  // A reply in progress disables the chat input, which drops focus to
  // the body before anything here runs — and a refused reply is the
  // usual way a page learns Orbit was withdrawn. A visitor in the open
  // panel is still in Orbit for this purpose.
  const strandedInChat = isOpen && (!active || active === document.body)
  if (!onOrbit && !strandedInChat) return
  const popoverOpen = !document.getElementById('tools-menu-popover')?.classList.contains('hidden')
  const candidates = [popoverOpen ? 'tools-menu-close' : null, 'tools-menu-toggle', 'browse-search']
  for (const id of candidates) {
    const el = id ? document.getElementById(id) : null
    if (!el) continue
    el.focus()
    if (document.activeElement === el) return
  }
  if (onOrbit) (active as HTMLElement).blur()
}

/**
 * Initialize the chat UI with callbacks and restore session.
 */
export function initChatUI(cb: ChatCallbacks): void {
  callbacks = cb
  restoreSession()
  wireEvents()
  initVoiceInput()
  renderMessages()
  // Apply the persisted debug-prompt setting now, at boot — not just
  // when the settings panel is first opened. Otherwise the checkbox
  // shows as on but the log level stays at the bundle default until
  // the user toggles the box.
  setLogLevel(loadConfig().debugPrompt ? 'debug' : null)
  // Collapse trigger to icon-only if user has opened chat before
  if (localStorage.getItem(CHAT_OPENED_KEY)) {
    document.getElementById('chat-trigger')?.classList.add('collapsed')
  }
  // Phase 1f/D — render an initial degraded badge if the docent
  // already detected quota exhaustion before the chat UI booted
  // (e.g. when the disclosure banner triggered an early search),
  // and keep it in sync with state changes for the session. Release
  // any prior subscription first so a re-init doesn't double-listen.
  renderDegradedBadge(getDegradedReason())
  degradedUnsubscribe?.()
  degradedUnsubscribe = subscribeDegraded(state =>
    renderDegradedBadge(state.reason),
  )
  // The node turning Orbit off after boot (a re-read, or an endpoint
  // refusing a turn or audio) withdraws it from this page.
  orbitWithdrawalUnsubscribe?.()
  orbitWithdrawalUnsubscribe = onOrbitWithdrawn(() => setOrbitAvailable(false))
}

/**
 * Inject / refresh the "Reduced functionality" badge inside the
 * chat panel. Idempotent — repeated calls update the existing
 * element rather than appending duplicates.
 */
function renderDegradedBadge(reason: DegradedReason | null): void {
  const panel = document.getElementById('chat-panel')
  if (!panel) return
  let badge = document.getElementById('chat-degraded-badge') as HTMLDivElement | null
  if (reason === null) {
    badge?.remove()
    return
  }
  if (!badge) {
    badge = document.createElement('div')
    badge.id = 'chat-degraded-badge'
    badge.className = 'chat-degraded-badge'
    badge.setAttribute('role', 'status')
    badge.setAttribute('aria-live', 'polite')
    panel.prepend(badge)
  }
  badge.textContent = degradedBadgeText(reason)
}

function degradedBadgeText(reason: DegradedReason): string {
  switch (reason) {
    case 'quota_exhausted':
      // Phase 1f/I — text matches the state's actual semantics. The
      // SPA only flips this reason in response to a Workers AI 4006
      // (quota *exhausted*, not "approaching"), or the chat's own daily
      // cap for one address, which is reported the same way. The earlier
      // "approaching limit" copy implied a softer state than the
      // server signals.
      return t('chat.degraded.quotaExhausted')
  }
}

/**
 * Open the chat panel.
 */
export function openChat(): void {
  openChatFrom(openerFromFocus())
}

/**
 * `openChat`, naming the control that opened it, for `focusLeavingChat`
 * to hand focus back to: the control pressed, where Orbit's own
 * listeners know it, since a press need not move focus there; else
 * `openerFromFocus`.
 */
function openChatFrom(opener: HTMLElement | null): void {
  if (!orbitAvailable) return
  const panel = document.getElementById('chat-panel')
  const trigger = document.getElementById('chat-trigger')
  const browseChatBtn = document.getElementById('browse-chat-btn')
  if (!panel) return
  if (!isOpen && !chatDwellHandle) {
    chatDwellHandle = startDwell('chat')
  }
  if (!isOpen) chatOpener = opener
  isOpen = true
  panel.classList.remove('hidden')
  // Pre-load Q&A knowledge base (fire-and-forget)
  void ensureQALoaded()
  trigger?.classList.add('chat-trigger-active')
  trigger?.setAttribute('aria-expanded', 'true')
  browseChatBtn?.classList.add('chat-trigger-active')
  // Collapse trigger to icon-only after first open
  localStorage.setItem(CHAT_OPENED_KEY, '1')
  trigger?.classList.add('collapsed')
  dismissDatasetPrompt()
  // Collapse info panel — both can't be tall at the same time
  const infoPanel = document.getElementById('info-panel')
  const infoHeader = document.getElementById('info-header')
  if (infoPanel?.classList.contains('expanded')) {
    infoPanel.classList.remove('expanded')
    infoHeader?.setAttribute('aria-expanded', 'false')
  }
  scrollToBottom()
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  // A question left in the input while the panel was hidden
  // (`offerChat`) was sized as nothing; size it now it shows.
  if (input?.value) {
    input.style.height = 'auto'
    input.style.height = Math.min(input.scrollHeight, 96) + 'px'
  }
  input?.focus()
  callbacks?.announce(t('chat.announce.opened'))
}

/**
 * Open the chat panel and expand the Orbit settings form. Called from
 * the Tools menu as an external entry point — the chat panel has to
 * be open for the inline `#chat-settings` form to be visible in the
 * first place, so we open both in sequence. If settings is already
 * expanded, this just ensures the chat panel is visible.
 */
export function openChatSettings(): void {
  if (!orbitAvailable) return
  // The menu item closes its menu as it opens Orbit, taking itself
  // away, so the menu's own button stands in for it, as it does when
  // Credits closes.
  openChatFrom(document.getElementById('tools-menu-toggle'))
  if (!settingsOpen) {
    toggleSettings()
  } else {
    populateSettings().catch(err => logger.warn('[Chat] Failed to populate settings:', err))
  }
  // Scroll the settings panel into view (it's at the top of the chat body)
  const panel = document.getElementById('chat-settings')
  panel?.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

/**
 * Close the chat panel, moving focus out of it if it was there.
 */
export function closeChat(): void {
  closeChatReturningFocus(false)
}

/** `closeChat`, for a press on one of Orbit's controls, which need not
 *  have put focus on it (`focusLeavingChat`), with `prefer` tried
 *  first. */
function closeChatReturningFocus(pressed: boolean, prefer?: readonly (HTMLElement | null)[]): void {
  const returnFocus = focusLeavingChat(pressed)
  hideChat(t('chat.announce.closed'))
  returnFocus?.(prefer)
}

/** Orbit's button, or the browse panel's, pressed: opened from it, or
 *  closed back to it. */
function toggleChatFrom(control: HTMLElement): void {
  if (isOpen) closeChatReturningFocus(true, [control])
  else openChatFrom(control)
}

/**
 * For an open the page asks for, with no control to name: the element
 * with focus, if that is a control outside the panel. Not a text
 * field: focus left in one is where the visitor was typing, not what
 * opened Orbit (a tap on the browse panel's no-results hint leaves it
 * in the search), and handing focus back to one raises a touch
 * keyboard.
 */
function openerFromFocus(): HTMLElement | null {
  const active = document.activeElement
  const panel = document.getElementById('chat-panel')
  if (!(active instanceof HTMLElement) || !panel) return null
  // Inside the panel, or around it: the page, or the globe's main
  // region, which a click focuses (`isOnPage`).
  if (panel.contains(active) || active.contains(panel)) return null
  return isTextEntry(active) ? null : active
}

/** Input types that take no typing, so raise no keyboard. */
const NON_TEXT_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'image'])

function isTextEntry(el: HTMLElement): boolean {
  if (el.isContentEditable || el instanceof HTMLTextAreaElement) return true
  return el instanceof HTMLInputElement && !NON_TEXT_INPUT_TYPES.has(el.type)
}

/**
 * Called just before the panel hides. Hiding it with focus inside, on
 * its close button above all, takes the focused control away and drops
 * focus to the page, leaving a keyboard or screen-reader visitor
 * nowhere (WCAG 2.4.3). So this returns what puts focus back, to call
 * once the panel is hidden: on the first of `prefer` that can take it,
 * else the control that opened Orbit, else the browse panel's Orbit
 * button (where that panel is open), Orbit's own button, where
 * `rescueFocusFromOrbit` falls back to, and last the globe's main
 * region: in an embed every other candidate can be hidden.
 *
 * `pressed` is for a press on one of Orbit's controls: its close
 * button, Compare in Browse, or its two buttons. That press need not
 * have put focus on the control (`isOnPage`), so for a press, focus on
 * the page counts as in the panel. Not for the page's own closes,
 * which also find focus there, and leave it.
 *
 * Null where focus is elsewhere: the page also closes Orbit to clear
 * the way for something the visitor did (the dataset details, a tour,
 * Help), and focus belongs where that left it.
 */
function focusLeavingChat(pressed = false): ((prefer?: readonly (HTMLElement | null)[]) => void) | null {
  const panel = document.getElementById('chat-panel')
  if (!panel) return null
  const active = document.activeElement
  if (!panel.contains(active) && !(pressed && isOnPage(active, panel))) return null
  const opener = chatOpener
  return (prefer = []) => {
    const candidates = [
      ...prefer,
      opener,
      document.getElementById('browse-chat-btn'),
      document.getElementById('chat-trigger'),
      document.getElementById('tools-menu-toggle'),
      document.getElementById('browse-search'),
    ]
    for (const el of candidates) {
      if (!canReturnFocusTo(el)) continue
      el.focus()
      if (document.activeElement === el) return
    }
    // Covered or not: something over the globe beats focus left on
    // the hidden panel, which falls to the page.
    document.getElementById('container')?.focus()
  }
}

/**
 * Whether focus is on the page around the panel rather than on any
 * control: on the page itself, or on an element the panel sits inside.
 * Where a press leaves it. Safari and Firefox on macOS do not focus a
 * button that is clicked, nor iOS one that is tapped; they focus the
 * nearest ancestor that takes focus, and where there is none, the
 * page. For the panel's controls and Orbit's own button that ancestor
 * is the globe's main region (`#container`, `tabindex="-1"`); the
 * browse panel's Orbit button sits outside it and has none, so a press
 * there leaves the page. A click on a reply's text lands on the main
 * region in every browser. And after a reply sent with Enter, focus is
 * on the page, since sending disables the input it was in; sent with a
 * click on Send in Safari, on the main region.
 */
function isOnPage(active: Element | null, panel: HTMLElement): boolean {
  return !active || active.contains(panel)
}

/**
 * Whether `el` is shown, so focus put on it is somewhere a visitor can
 * see. A hidden control refuses focus by itself, and `focusLeavingChat`
 * checks where focus landed; but one in the collapsed browse panel is
 * slid off-screen rather than hidden, and one under something else is
 * covered, and both take focus there, so they are ruled out here, with
 * the class-hidden cases alongside.
 */
function canReturnFocusTo(el: HTMLElement | null): el is HTMLElement {
  if (!el?.isConnected) return false
  if (el.closest('.hidden, #browse-overlay.collapsed, [inert]')) return false
  // Hidden until shown by class (`chat.css`).
  if (el.id === 'chat-trigger' && !el.classList.contains('visible')) return false
  return !isCovered(el)
}

/**
 * Whether something drawn over `el` hides it, judged at its centre:
 * on a portrait phone the browse panel's sheet covers Orbit's button,
 * which stays `.visible` and takes focus behind the sheet (WCAG
 * 2.4.11), as it can after the window is resized with Orbit open. An
 * element with no box, off-screen, or in a page with no layout, is not
 * covered: what that means for focus is for the checks beside this.
 */
function isCovered(el: HTMLElement): boolean {
  const box = el.getBoundingClientRect()
  if (!box.width || !box.height) return false
  const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
  return top !== null && !el.contains(top)
}

/**
 * Close the panel, saying `announcement`: "Chat closed" from
 * `closeChat` and the close button, or why Orbit gave way from
 * `yieldToNotice`, which keeps focus where it is and so skips
 * `focusLeavingChat`.
 *
 * Says it only if the panel was open. `closeChat` also runs to make
 * sure Orbit is out of the way — on every dataset-details expand,
 * browse load, tour start, return to the globe's home view, and the
 * help panel on a portrait phone — and there Orbit is nearly always
 * closed already, so a screen reader would hear "Chat closed" of a
 * chat the visitor never opened. The rest still runs: each step is a
 * no-op on a closed panel, and setting `aria-expanded` again is safe.
 */
function hideChat(announcement: string): void {
  const panel = document.getElementById('chat-panel')
  const trigger = document.getElementById('chat-trigger')
  const browseChatBtn = document.getElementById('browse-chat-btn')
  if (!panel) return
  const wasOpen = isOpen
  chatOpener = null
  if (chatDwellHandle) {
    chatDwellHandle.stop()
    chatDwellHandle = null
  }
  isOpen = false
  panel.classList.add('hidden')
  trigger?.classList.remove('chat-trigger-active')
  trigger?.setAttribute('aria-expanded', 'false')
  browseChatBtn?.classList.remove('chat-trigger-active')
  if (settingsOpen) toggleSettings()
  if (wasOpen) callbacks?.announce(announcement)
}

/**
 * Notify the chat that the current dataset changed.
 */
export function notifyDatasetChanged(dataset: Dataset | null): void {
  // Nothing to nudge toward, and no session to save: with Orbit off
  // the chat never restored one, so saving would overwrite the
  // visitor's stored conversation with an empty one.
  if (!orbitAvailable) return
  saveSession()
  if (dataset && !isOpen && !embedHidesChat()) {
    showDatasetPrompt(dataset)
  } else {
    dismissDatasetPrompt()
  }
}

/**
 * Whether an embed is hiding Orbit's button: `embed=1` without `chat=1`
 * (`embed.css`), until `offerChat` or `yieldToNotice` shows it for the
 * rest of the page load. The dataset prompt follows the button, so a
 * dataset or tour embed offers no way into Orbit its host did not ask
 * for (a catalog embed keeps the browse panel's Ask Orbit button), and
 * the prompt, which is not reachable by keyboard, is never the only one.
 * Read from the body classes rather than the address so it changes when
 * they do.
 */
function embedHidesChat(): boolean {
  const body = document.body.classList
  return body.contains('embed-mode') && !body.contains('embed-show-chat')
}

/**
 * Get all current messages (for testing).
 */
export function getMessages(): ChatMessage[] {
  return [...messages]
}

/**
 * Clear chat history.
 */
export function clearChat(): void {
  // A notice still being read would count as said, on finishing, in
  // the conversation that follows.
  stopNoticeRead()
  messages = []
  actionClickMap.clear()
  resetChatNotices()
  noticeSpokenAt.clear()
  saveSession()
  renderMessages()
}

// --- Globe control execution ---

/** Execute a globe-control action immediately. */
function executeGlobeAction(action: ChatAction): void {
  if (!callbacks) return
  if (action.type === 'fly-to') {
    callbacks.onFlyTo(action.lat, action.lon, action.altitude)
  } else if (action.type === 'set-time') {
    const result = callbacks.onSetTime(action.isoDate)
    // Find the rendered status span for THIS action. The eager
    // dry-check at stream time may have stamped an `error` on
    // the action and rendered it with failure styling; if the
    // deferred execution now succeeds (user loaded a different
    // time-enabled dataset), the stale error styling has to clear,
    // and the underlying action's `error` field has to come off
    // so a re-render (panel close + reopen) doesn't flash the
    // failure state again.
    //
    // Match by ISO date substring across status spans — the
    // optimistic "Seeking to {date}" badge embeds it, and the
    // dry-check failure messages do too for date-out-of-range
    // cases. For "no dataset loaded" failures the date isn't in
    // the badge text, so substring match miss is acceptable: the
    // execution path can only succeed once a dataset IS loaded,
    // at which point the badge text will have been re-rendered
    // through the action's updated `error`-cleared state.
    const statusEls = document.querySelectorAll('.chat-action-status')
    if (!result.success) {
      callbacks.announce(result.message)
      action.error = result.message
      for (const el of statusEls) {
        if (el.textContent?.includes(action.isoDate) || el.textContent === action.error) {
          el.textContent = result.message
          el.classList.add('chat-action-status-err')
        }
      }
    } else {
      // Successful execution clears any prior eager-dry-check
      // error stamp so the action persists clean in message
      // history (and re-renders without the failure styling).
      delete action.error
      const seeking = t('chat.action.seekingTo', { date: action.isoDate })
      for (const el of statusEls) {
        if (
          el.classList.contains('chat-action-status-err')
          && el.textContent?.includes(action.isoDate)
        ) {
          el.classList.remove('chat-action-status-err')
          el.textContent = seeking
        }
      }
    }
  } else if (action.type === 'fit-bounds') {
    callbacks.onFitBounds(action.bounds, action.label)
  } else if (action.type === 'add-marker') {
    callbacks.onAddMarker(action.lat, action.lng, action.label)
  } else if (action.type === 'toggle-labels') {
    callbacks.onToggleLabels(action.visible)
  } else if (action.type === 'highlight-region') {
    callbacks.onHighlightRegion(action.geojson, action.label)
  }
}

/**
 * Flush any pending globe-control actions that were deferred while waiting
 * for a dataset to load. Call this after a dataset finishes loading from chat.
 */
export function flushPendingGlobeActions(): void {
  const actions = pendingGlobeActions.splice(0)
  for (const action of actions) {
    executeGlobeAction(action)
  }
}

/**
 * Run just the globe actions that belong to a §A6 measurement.
 *
 * Everything else in the queue may legitimately be waiting on a
 * `load-dataset` in the same message — an event card streams Load, Fly
 * and Seek together and the fly has to follow the load. A measurement
 * is the opposite case: it describes the dataset that is *already*
 * loaded, so a Load button for some other dataset in the same reply
 * must not gate it.
 */
function flushMeasurementGlobeActions(): void {
  const keep: ChatAction[] = []
  for (const action of pendingGlobeActions) {
    const owned = (action.type === 'fly-to' || action.type === 'add-marker') && action.fromMeasurement
    if (owned) executeGlobeAction(action)
    else keep.push(action)
  }
  pendingGlobeActions = keep
}

// --- Session persistence ---

function saveSession(): void {
  const session: ChatSession = {
    messages: messages.slice(-MAX_PERSISTED_MESSAGES),
  }
  try {
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session))
  } catch {
    // silently ignore
  }
}

function restoreSession(): void {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY)
    if (raw) {
      const session: ChatSession = JSON.parse(raw)
      messages = session.messages ?? []
    }
  } catch {
    messages = []
  }
}

// --- Event wiring ---

/**
 * Show the standalone floating chat trigger (used when a dataset is loaded).
 */
export function showChatTrigger(): void {
  if (!orbitAvailable) return
  const trigger = document.getElementById('chat-trigger')
  trigger?.classList.add('visible')
  // One-time pulse on first ever appearance to draw attention
  if (!localStorage.getItem(CHAT_OPENED_KEY)) {
    trigger?.classList.remove('pulse')
    // Force reflow so re-adding the class restarts the animation
    void trigger?.offsetWidth
    trigger?.classList.add('pulse')
  }
}

/**
 * Hide the standalone floating chat trigger (used when browse panel is shown).
 */
export function hideChatTrigger(): void {
  document.getElementById('chat-trigger')?.classList.remove('visible')
}

/** Wire DOM event listeners for the chat panel: trigger, input, send, settings, vision toggle. */
function wireEvents(): void {
  // The data notice lines under replies (`chatNotice.ts`): one listener
  // on the log, so it outlives every redraw of the messages.
  const log = document.getElementById('chat-messages')
  if (log) {
    wireChatNotices(log, (msgId) => {
      const msg = messages.find(m => m.id === msgId)
      return msg ? noticeGroupsOf(msg) : []
    }, readNoticeAloud)
  }
  for (const id of ['chat-trigger', 'browse-chat-btn']) {
    const button = document.getElementById(id)
    button?.addEventListener('click', () => toggleChatFrom(button))
  }
  // Slide trigger continuously with the info panel as it opens/closes
  const infoPanel = document.getElementById('info-panel')
  if (infoPanel && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => updateTriggerForInfoPanel()).observe(infoPanel)
  }
  // The panel can also move without resizing: during a tour on a narrow
  // screen a noticed panel sits above the tour's controls, at offsets
  // published on <html>'s style as they are measured (`watchTourDock`).
  // Style only: <html>'s classes change on every pointer move in
  // fullscreen (the idle cursor), and none of them moves the panel.
  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(() => updateTriggerForInfoPanel())
      .observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
  }
  window.addEventListener('resize', () => updateTriggerForInfoPanel())
  document.getElementById('chat-close')?.addEventListener('click', () => closeChatReturningFocus(true))
  document.getElementById('chat-send')?.addEventListener('click', handleSend)
  const micBtn = document.getElementById('chat-mic')
  micBtn?.addEventListener('click', toggleListening)
  // Push-to-talk: capture only while the mic is held down. Pointer
  // events cover mouse, touch and pen; `pointerup`/`leave`/`cancel`
  // all release so a turn can't get stuck capturing.
  micBtn?.addEventListener('pointerdown', () => {
    if ((loadConfig().voiceHandsFree ?? 'off') !== 'push-to-talk') return
    primeBrowserTts()
    void handsFree?.press()
  })
  const releasePtt = (): void => {
    if ((loadConfig().voiceHandsFree ?? 'off') === 'push-to-talk') handsFree?.release()
  }
  micBtn?.addEventListener('pointerup', releasePtt)
  micBtn?.addEventListener('pointerleave', releasePtt)
  micBtn?.addEventListener('pointercancel', releasePtt)
  document.getElementById('chat-stop-speaking')?.addEventListener('click', () => {
    // Only a barge-in if speech was actually produced — Stop clicked
    // before the first chunk speaks shouldn't count (§10.4).
    const wasSpeaking = ttsEmitted
    const asked = askedSpeechSession
    stopSpeaking()
    // Hands-free interrupt: don't just stop Orbit's voice — hand the
    // turn back to the user immediately by resuming the mic and
    // restoring dataset audio, rather than waiting for the cancelled
    // reply to drain. (§9.1 "Stop speaking" → "interrupt".)
    if ((loadConfig().voiceHandsFree ?? 'off') !== 'off') {
      if (wasSpeaking) emitBargeIn() // a real reply was cut short (§10.4)
      handsFree?.setBusy(false)
      setVoiceAudioFocus(false)
    }
    // Speech the visitor asked for gives the dataset's audio back now in
    // every mode, not when its cancelled sentence reports.
    releaseAskedSpeech(asked)
    callbacks?.announce(t('chat.announce.voiceStopped'))
  })
  // Enabling auto-speak is a user gesture — prime iOS TTS here so the
  // very next reply can be spoken without waiting for another tap.
  document.getElementById('chat-settings-voice-autospeak')?.addEventListener('change', (e) => {
    if ((e.target as HTMLInputElement | null)?.checked) primeBrowserTts()
  })
  document.getElementById('chat-settings-btn')?.addEventListener('click', toggleSettings)

  // Prevent wheel events from bubbling to the globe's zoom handler
  document.getElementById('chat-panel')?.addEventListener('wheel', (e) => {
    e.stopPropagation()
  })

  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  if (input) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        handleSend()
      }
    })
    input.addEventListener('input', () => {
      input.style.height = 'auto'
      input.style.height = Math.min(input.scrollHeight, 96) + 'px'
      syncInputLimit()
    })
  }

  document.getElementById('chat-clear')?.addEventListener('click', () => {
    clearChat()
    callbacks?.announce(t('chat.announce.cleared'))
  })

  // Vision toggle — syncs with DocentConfig.visionEnabled
  const visionBtn = document.getElementById('chat-vision-toggle')
  if (visionBtn) {
    // Restore persisted state
    const cfg = loadConfig()
    setVisionUI(cfg.visionEnabled)
    syncForBuiltInAi(cfg.apiUrl)
    visionBtn.addEventListener('click', () => {
      const config = loadConfig()
      config.visionEnabled = !config.visionEnabled
      saveConfig(config)
      setVisionUI(config.visionEnabled)
      callbacks?.announce(t(config.visionEnabled ? 'chat.announce.visionEnabled' : 'chat.announce.visionDisabled'))
    })
  }

  // Settings form
  document.getElementById('chat-settings-save')?.addEventListener('click', handleSettingsSave)
  document.getElementById('chat-settings-test')?.addEventListener('click', handleSettingsTest)
  // Re-fetch model list when the URL field loses focus with a changed value
  let lastFetchedUrl = ''
  const urlInput = document.getElementById('chat-settings-url') as HTMLInputElement | null
  urlInput?.addEventListener('input', () => syncForBuiltInAi(urlInput.value.trim(), true))
  urlInput?.addEventListener('blur', () => {
    const url = urlInput.value.trim()
    if (url && url !== lastFetchedUrl) {
      lastFetchedUrl = url
      void refreshModelSelect(url)
    }
  })
}

const VALID_READING_LEVELS: ReadingLevel[] = ['young-learner', 'general', 'in-depth', 'expert']
function isValidReadingLevel(value: string | undefined): value is ReadingLevel {
  return VALID_READING_LEVELS.includes(value as ReadingLevel)
}

// --- Vision UI helpers ---

/**
 * Hide what the built-in AI has no use for: it never gets a picture, and
 * it picks its own model. `formOnly` while an address is being typed,
 * since the chat itself changes only once that is saved.
 */
function syncForBuiltInAi(apiUrl: string, formOnly = false): void {
  // An empty field saves the default address.
  const builtIn = isBuiltInAi(apiUrl || getDefaultConfig().apiUrl)
  for (const id of ['chat-settings-model', 'chat-settings-vision']) {
    document.getElementById(id)?.closest('.chat-settings-row')?.classList.toggle('hidden', builtIn)
  }
  if (formOnly) return
  for (const id of ['chat-vision-toggle', 'chat-vision-hint']) {
    document.getElementById(id)?.classList.toggle('hidden', builtIn)
  }
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  if (builtIn) input?.setAttribute('maxlength', String(BUILT_IN_QUESTION_MAX))
  else input?.removeAttribute('maxlength')
  syncInputLimit()
}

/** Sync all vision-related UI elements with the given state. */
function setVisionUI(enabled: boolean): void {
  const btn = document.getElementById('chat-vision-toggle')
  const hint = document.getElementById('chat-vision-hint')
  const settingsCheck = document.getElementById('chat-settings-vision') as HTMLInputElement | null
  btn?.setAttribute('aria-pressed', String(enabled))
  hint?.classList.toggle('visible', enabled)
  if (settingsCheck) settingsCheck.checked = enabled
}

// --- Voice input (STT) — ORBIT_VOICE_PLAN.md Phase 1 ---

/**
 * Register the browser speech engines this runtime supports and
 * reveal the mic button when STT is actually available for the
 * active locale. No-op (button stays hidden) otherwise, so the
 * typed experience is unchanged where voice can't run.
 */
function initVoiceInput(): void {
  registerBrowserVoiceEngines()
  // Cloud engines register too but are opt-in (provider=cloud) — `auto`
  // never picks them; web-only (no /api proxy in the desktop shell).
  registerCloudVoiceEngines()
  updateMicVisibility()
  revealWakeWordOption()
  populateVoiceOptions()
  // System voices load asynchronously — refresh the picker when they
  // arrive. Release any prior subscription first so a re-init (hot
  // reload / tests) doesn't accumulate duplicate listeners.
  voicesUnsub?.()
  voicesUnsub = onBrowserVoicesChanged(populateVoiceOptions)
  // Phase 3 hands-free: bridge the realtime session to the input/send
  // path. Inert until the user opts into a mode and a streaming engine
  // resolves. Recreated on re-init (idempotent teardown).
  handsFree?.teardown()
  handsFree = new HandsFreeController({
    onPartial: (text) => fillVoiceInput(text),
    onTurn: (text) => { emitHandsFreeTurn(text); fillVoiceInput(text); void handleSend() },
    onStateChange: (state) => {
      setMicListening(state === 'capturing' || state === 'listening')
      // Duck dataset audio the moment we start capturing a turn (kept
      // ducked through send + reply; released at the resume point).
      if (state === 'capturing') { handsFreeCaptureStartedAt = Date.now(); setVoiceAudioFocus(true) }
    },
    onWakeMisfire: () => emitWakeMisfire(),
  })
  syncHandsFree('boot')
}

/** Module-level hands-free controller (null until init). */
let handsFree: HandsFreeController | null = null

/** Whether dataset audio is currently ducked for a voice turn. */
let voiceAudioFocused = false

/** Wall-clock start of the current hands-free capture, for turn latency. */
let handsFreeCaptureStartedAt = 0

/**
 * Tier B: record a completed hands-free STT turn — provider, language,
 * latency, and which interaction model (`open-mic` vs `push-to-talk`).
 * These are the §10.4 numbers that decide the exhibit's interaction
 * model. No transcript text leaves the device.
 */
function emitHandsFreeTurn(transcript: string): void {
  const cfg = loadConfig()
  const mode = cfg.voiceHandsFree ?? 'off'
  if (mode === 'off') return
  const lang = cfg.voiceLang || getLocale()
  const provider = resolveStreamingSttEngine(cfg.voiceProvider ?? 'auto', lang)?.provider ?? 'browser'
  emit({
    event_type: 'voice_interaction',
    mode: 'stt',
    provider,
    trigger: mode, // 'open-mic' | 'push-to-talk'
    duration_ms: handsFreeCaptureStartedAt ? Math.max(0, Date.now() - handsFreeCaptureStartedAt) : 0,
    lang: baseLanguage(lang),
    // An empty final transcript (the streaming engine can emit one) is
    // not a successful turn — derive success from real text.
    success: transcript.trim().length > 0,
  })
}

/**
 * Tier B: record a wake-word false fire — the wake phrase armed a turn
 * but no speech followed. A `wake-word` STT row with `success:false` and
 * no duration; the false-fire rate is the §10.4 metric that tells the
 * exhibit whether the wake threshold is tuned for the hall.
 */
function emitWakeMisfire(): void {
  const cfg = loadConfig()
  const lang = cfg.voiceLang || getLocale()
  const provider = resolveStreamingSttEngine(cfg.voiceProvider ?? 'auto', lang)?.provider ?? 'browser'
  emit({
    event_type: 'voice_interaction',
    mode: 'stt',
    provider,
    trigger: 'wake-word',
    duration_ms: 0,
    lang: baseLanguage(lang),
    success: false, // a wake with no turn — the false-fire signal
  })
}

/**
 * Tier B: record a hands-free barge-in — the user interrupted Orbit's
 * spoken reply. Drives the barge-in-frequency metric (§10.4).
 */
function emitBargeIn(): void {
  const lang = loadConfig().voiceLang || getLocale()
  emit({
    event_type: 'voice_interaction',
    mode: 'tts',
    // The reply that was cut short — use the engine/trigger that were
    // actually speaking, not a fresh re-resolve.
    provider: ttsEngine?.provider ?? 'browser',
    trigger: ttsTrigger, // 'autospeak' | 'replay'
    duration_ms: 0,
    lang: baseLanguage(lang),
    // TTS *had* started (success = "TTS started"); `interrupted` is what
    // marks the barge-in. Caller only emits this once speech was produced.
    success: true,
    interrupted: true,
  })
}

/** Duck / restore the dataset audio for a voice turn (deduped). */
function setVoiceAudioFocus(active: boolean): void {
  if (voiceAudioFocused === active) return
  voiceAudioFocused = active
  callbacks?.onVoiceAudioFocus?.(active)
}

/** Fill the chat input with a (partial or final) transcript, resizing. */
function fillVoiceInput(text: string): void {
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  if (!input) return
  input.value = withinLimit(text)
  input.style.height = 'auto'
  input.style.height = Math.min(input.scrollHeight, 96) + 'px'
  syncInputLimit()
}

/** `maxlength` holds what is typed or pasted, and not what a script
 *  writes, such as speech turned into text. */
function withinLimit(text: string): string {
  return isBuiltInAi(loadConfig().apiUrl) ? text.slice(0, BUILT_IN_QUESTION_MAX) : text
}

/** Say that the message box is full, which may have cut what was pasted
 *  or said. */
function syncInputLimit(): void {
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  const note = document.getElementById('chat-input-limit')
  if (!input || !note) return
  const full = input.maxLength > 0 && input.value.length >= input.maxLength
  const text = full ? t('chat.input.full', { max: formatNumber(input.maxLength) }) : ''
  if (note.textContent !== text) note.textContent = text
}

/** Why the hands-free controller is being re-synced. */
type HandsFreeSyncReason = 'boot' | 'save' | 'agreed'

const HANDS_FREE_LABEL = {
  'push-to-talk': 'chat.settings.voiceHandsFree.pushToTalk',
  'open-mic': 'chat.settings.voiceHandsFree.openMic',
  'wake-word': 'chat.settings.voiceHandsFree.wakeWord',
} as const satisfies Record<Exclude<VoiceNoticeMode, 'tap'>, MessageKey>

/**
 * (Re)configure the hands-free controller from the current config.
 *
 * A hands-free mode is held Off until the first-use voice notice for
 * the engine that would hear the user has been agreed to (`voiceNotice`),
 * because arming it opens the microphone. When it asks:
 *   - push to talk asks at its first press (`askPushToTalkNotice`):
 *     nothing captures before one, so a notice now would ask about a
 *     microphone that is not on;
 *   - open mic and wake word ask at once on a settings save, and on
 *     boot once the loading screen has gone, so the question does not
 *     open over the splash. A mode stored before the notice existed
 *     asks once, that way.
 * A stored wake word this build cannot run asks nothing: the controller
 * treats it as Off, and a notice would describe a mode that is not there.
 *
 * Returns whether a notice was asked for, so a caller can fold its own
 * announcement into the notice's outcome rather than lose it under the
 * modal.
 */
function syncHandsFree(reason: HandsFreeSyncReason = 'agreed'): boolean {
  const cfg = loadConfig()
  const mode = cfg.voiceHandsFree ?? 'off'
  const lang = cfg.voiceLang || getLocale()
  const provider = cfg.voiceProvider ?? 'auto'
  const runnable = mode !== 'off' && !(mode === 'wake-word' && !isWakeWordConfigured())
  const armed: VoiceNoticeMode | null = runnable ? mode : null
  const resolved = armed ? resolveStreamingSttEngine(provider, lang) : null
  const engine = resolved ? noticeEngineFor(resolved) : null
  const awaitingNotice = !!(armed && engine && !hasSeenVoiceNotice(engine, armed))
  handsFree?.sync({ mode: awaitingNotice ? 'off' : mode, lang, provider })
  // If hands-free ended up inactive (turned off, or no streaming engine
  // resolved), make sure any ducking from a prior turn is released — the
  // send/drain path that normally un-ducks may never run again.
  if (!handsFree?.isActive()) {
    setMicListening(false)
    setVoiceAudioFocus(false)
  }
  if (!awaitingNotice || !armed || !engine || armed === 'push-to-talk') return false
  if (reason === 'boot') {
    afterLoadingScreen(() => { askHandsFreeNotice(engine, armed) })
    return false
  }
  return askHandsFreeNotice(engine, armed, reason === 'save')
}

/**
 * Run `fn` once the boot loading screen is out of the way, at once if
 * there is none. A modal opened over it hides the splash's own status
 * from a screen reader and asks a question before the app is on screen.
 * A screen that never goes (the WebGL error page) never asks, which
 * leaves the mode held Off: the safe side.
 */
function afterLoadingScreen(fn: () => void): void {
  const screen = document.getElementById('loading-screen')
  const gone = (): boolean => !screen || !screen.isConnected
    || screen.style.display === 'none' || screen.classList.contains('fade-out')
  if (gone()) { fn(); return }
  const observer = new MutationObserver(() => {
    if (!gone()) return
    observer.disconnect()
    fn()
  })
  observer.observe(screen!, { attributes: true, attributeFilter: ['style', 'class'] })
}

/**
 * Show the first-use voice notice for a hands-free mode. Start listening
 * arms it and says so. Not now sets Hands-free back to Off, so the
 * settings say what is running rather than naming a mode that is not;
 * it does so only if that mode is still the one stored, since it may
 * have changed while the notice was open. `afterSave` folds "Settings
 * saved" into whichever it announces, since the modal hides the live
 * region while it is open and a second announcement replaces the first.
 * Returns whether it asked.
 */
function askHandsFreeNotice(engine: VoiceNoticeEngine, mode: Exclude<VoiceNoticeMode, 'tap'>, afterSave = false): boolean {
  if (!orbitAvailable || !handsFree || isVoiceNoticeOpen()) return false
  if ((loadConfig().voiceHandsFree ?? 'off') !== mode) return false
  const announce = (message: string): void => {
    callbacks?.announce(afterSave ? t('chat.announce.settingsSavedWith', { detail: message }) : message)
  }
  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  void confirmVoiceNotice({ engine, mode, returnFocus }).then((agreed) => {
    if (!orbitAvailable || !handsFree) return
    if (agreed) {
      syncHandsFree()
      announce(t('chat.announce.handsFreeOn', { mode: t(HANDS_FREE_LABEL[mode]) }))
      return
    }
    const current = loadConfig()
    if ((current.voiceHandsFree ?? 'off') !== mode) {
      if (afterSave) callbacks?.announce(t('chat.announce.settingsSaved'))
      return
    }
    saveConfig({ ...current, voiceHandsFree: 'off' })
    const select = document.getElementById('chat-settings-voice-handsfree') as HTMLSelectElement | null
    if (select) select.value = 'off'
    announce(t('chat.announce.voiceNoticeDeclined'))
  })
  return true
}

/**
 * Push to talk asks at its first press. Returns whether the press was
 * taken by the notice (asked, or one already open), so the caller does
 * not also start a single-tap capture from it. With no streaming engine
 * there is nothing to ask about, and the tap falls through as before.
 */
function askPushToTalkNotice(): boolean {
  if (isVoiceNoticeOpen()) return true
  const cfg = loadConfig()
  const resolved = resolveStreamingSttEngine(cfg.voiceProvider ?? 'auto', cfg.voiceLang || getLocale())
  if (!resolved) return false
  const engine = noticeEngineFor(resolved)
  if (hasSeenVoiceNotice(engine, 'push-to-talk')) return false
  return askHandsFreeNotice(engine, 'push-to-talk')
}

/**
 * Reveal the wake-word hands-free option only when a deploy has
 * configured the on-device model (`VITE_VOICE_WAKEWORD_MODEL_URL`,
 * web-only). Otherwise it stays hidden so it isn't offered as a dead
 * choice. (docs/ORBIT_WAKEWORD.md)
 */
function revealWakeWordOption(): void {
  const opt = document.querySelector<HTMLOptionElement>('#chat-settings-voice-handsfree option[value="wake-word"]')
  if (opt) opt.hidden = !isWakeWordConfigured()
}

/** Show the mic only when an STT engine resolves for the active locale (§3 matrix). */
function updateMicVisibility(): void {
  const btn = document.getElementById('chat-mic')
  if (!btn) return
  const cfg = loadConfig()
  const support = voiceSupportForLocale(cfg.voiceLang || getLocale(), cfg.voiceProvider ?? 'auto')
  btn.style.display = support.stt ? 'flex' : 'none'
}

/**
 * Fill the settings Voice picker with the system TTS voices,
 * preferring those that match the active language. Voices load
 * asynchronously, so this re-runs on `voiceschanged`.
 */
function populateVoiceOptions(): void {
  const select = document.getElementById('chat-settings-voice-name') as HTMLSelectElement | null
  if (!select) return
  const cfg = loadConfig()
  const lang = baseLanguage(cfg.voiceLang || getLocale())
  // Curate first (drop Apple novelty voices, sort best-first), then
  // prefer voices for the active language, falling back to all.
  const all = curateVoices(listBrowserVoices())
  const matching = all.filter(v => baseLanguage(v.lang) === lang)
  const voices = matching.length ? matching : all
  const selected = cfg.voiceName ?? ''
  const defaultLabel = t('chat.settings.voiceName.default')
  select.innerHTML = ''
  const defaultOpt = document.createElement('option')
  defaultOpt.value = ''
  defaultOpt.textContent = defaultLabel
  select.appendChild(defaultOpt)
  for (const v of voices) {
    const opt = document.createElement('option')
    opt.value = v.name
    opt.textContent = `${v.name} (${v.lang})` // i18n-exempt: system voice id + BCP-47 tag
    select.appendChild(opt)
  }
  select.value = selected
}

/**
 * Fill the recognition-language override picker. "Same as app" (value
 * "") keeps voice tracking the UI locale; the rest are the BCP-47
 * languages the voice stack can name (§8 Phase 3), labelled in the
 * active locale via `Intl.DisplayNames` so no per-language i18n keys
 * are needed. Selecting one decouples spoken language from UI locale.
 */
function populateVoiceLanguageOptions(): void {
  const select = document.getElementById('chat-settings-voice-lang') as HTMLSelectElement | null
  if (!select) return
  const cfg = loadConfig()
  const defaultLabel = t('chat.settings.voiceLang.auto')
  let names: Intl.DisplayNames | null = null
  try {
    names = new Intl.DisplayNames([getLocale()], { type: 'language' })
  } catch { /* DisplayNames unsupported — fall back to the raw tag */ }
  select.innerHTML = ''
  const defaultOpt = document.createElement('option')
  defaultOpt.value = ''
  defaultOpt.textContent = defaultLabel
  select.appendChild(defaultOpt)
  for (const code of listVoiceLanguageOptions()) {
    const opt = document.createElement('option')
    opt.value = code
    opt.textContent = names?.of(code) ?? code // i18n-exempt: localized via Intl.DisplayNames or raw BCP-47 tag
    select.appendChild(opt)
  }
  select.value = cfg.voiceLang ?? ''
}

function toggleListening(): void {
  if (!orbitAvailable) return
  // The mic tap is a user gesture — prime iOS TTS now so a
  // voice-initiated reply (which auto-sends later, off-gesture) can
  // still be spoken aloud.
  primeBrowserTts()
  const mode = loadConfig().voiceHandsFree ?? 'off'
  // Open-mic and wake-word: the mic button mutes/unmutes the always-on
  // session (the wake listener, for wake-word). Don't set the indicator
  // here — unmute arms asynchronously and can fail (permission denied);
  // the controller's state-change hook drives setMicListening so the UI
  // never gets stuck showing "listening".
  if ((mode === 'open-mic' || mode === 'wake-word') && handsFree?.isActive()) {
    const muted = handsFree.toggleMute()
    callbacks?.announce(t(muted ? 'chat.announce.voiceMuted' : 'chat.announce.voiceListening'))
    return
  }
  // Push-to-talk is driven by pointer down/up (see wireEvents) — but
  // only when a hands-free session is actually live. If none resolved,
  // fall through to the Phase 1 single-tap path so the mic still works.
  if (mode === 'push-to-talk' && handsFree?.isActive()) return
  // Push to talk not yet agreed to: this press asks, agreeing arms it,
  // and the next press talks.
  if (mode === 'push-to-talk' && askPushToTalkNotice()) return
  // Phase 1 single-tap path.
  if (sttSession) stopListening()
  else startListeningAfterNotice()
}

/**
 * Start a single-tap capture, after the first-use voice notice for the
 * engine that will hear it. Once agreed to, capture starts inside the
 * tap that asked for it, as it always did; the first time, it starts
 * from the notice's Start listening, which is a tap of its own.
 */
function startListeningAfterNotice(): void {
  const cfg = loadConfig()
  const engine = resolveSttEngine(cfg.voiceProvider ?? 'auto', cfg.voiceLang || getLocale())
  // No engine: startListening says voice is unavailable.
  if (!engine || hasSeenVoiceNotice(noticeEngineFor(engine), 'tap')) { startListening(); return }
  if (isVoiceNoticeOpen()) return
  const mic = document.getElementById('chat-mic')
  void confirmVoiceNotice({ engine: noticeEngineFor(engine), mode: 'tap', returnFocus: mic }).then((agreed) => {
    if (agreed) startListening()
  })
}

function startListening(): void {
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  if (!input || isStreaming || !orbitAvailable) return
  // Barge-in: never capture while Orbit is speaking, or the mic would
  // transcribe its own TTS (echo / self-trigger). (§9.1)
  const asked = askedSpeechSession
  stopSpeaking()
  // Speech the visitor asked for gives its hold back now, not when its
  // cancelled sentence reports, which a browser can leave to a timeout.
  releaseAskedSpeech(asked)
  const cfg = loadConfig()
  const lang = cfg.voiceLang || getLocale()
  const engine = resolveSttEngine(cfg.voiceProvider ?? 'auto', lang)
  if (!engine) {
    callbacks?.announce(t('chat.announce.voiceError'))
    return
  }
  // The gate at the capture itself, not only at its caller: the engine
  // is resolved again here, and one that changed since the notice was
  // agreed to (a newly registered engine, say) has not been agreed to.
  if (!hasSeenVoiceNotice(noticeEngineFor(engine), 'tap')) return
  sttSuppressAutoSend = false
  let sawFinal = false
  let sttError = false
  const startedAt = Date.now()
  const provider = engine.provider
  const langBase = baseLanguage(lang)
  setMicListening(true)
  callbacks?.announce(t('chat.announce.voiceListening'))
  sttSession = engine.start({
    lang,
    interim: true,
    // Fill the input live so the user sees what's being heard and
    // can edit before it sends (conversational repair, §9.2).
    onResult: (result) => {
      fillVoiceInput(result.transcript)
      if (result.isFinal) sawFinal = true
    },
    onError: (err) => {
      logger.warn('[voice] STT error', err)
      sttError = true
      endListening()
      callbacks?.announce(t('chat.announce.voiceError'))
    },
    onEnd: () => {
      const hadFinal = sawFinal
      const suppressed = sttSuppressAutoSend
      sttSuppressAutoSend = false
      endListening()
      // Tier B: no transcript text — only provider/lang/duration/success.
      emit({
        event_type: 'voice_interaction',
        mode: 'stt',
        provider,
        trigger: 'mic',
        duration_ms: Math.max(0, Date.now() - startedAt),
        lang: langBase,
        success: hadFinal && !sttError,
      })
      // Auto-send on a committed transcript (push-to-talk turn) —
      // unless an error was reported (could be partial/wrong) or a
      // manual send already terminated this session.
      if (hadFinal && !sttError && !suppressed && input.value.trim()) void handleSend()
    },
  })
}

/** Stop capture; the engine's `onEnd` resets the UI (and may auto-send). */
function stopListening(): void {
  sttSession?.stop()
}

function endListening(): void {
  sttSession = null
  setMicListening(false)
}

function setMicListening(on: boolean): void {
  const btn = document.getElementById('chat-mic')
  if (!btn) return
  btn.classList.toggle('listening', on)
  btn.setAttribute('aria-pressed', String(on))
  btn.title = on ? t('chat.voice.titleListening') : t('chat.voice.title')
}

// --- Voice output (TTS auto-speak) — ORBIT_VOICE_PLAN.md §1.1, §2 ---

/**
 * Start a fresh speaking session for a reply. Cancels any prior
 * speech, then resolves a TTS engine only when auto-speak is on and
 * one is available for the active locale. No engine → stays silent.
 */
function beginSpeaking(): void {
  stopSpeaking()
  ttsSessionId++
  const cfg = loadConfig()
  if (!cfg.voiceAutoSpeak) { ttsEngine = null; return }
  // Runs in the send-click / Enter gesture task — unlock iOS audio
  // before the (later, async) real speech fires.
  primeBrowserTts()
  ttsEngine = resolveTtsEngine(cfg.voiceProvider ?? 'auto', cfg.voiceLang || getLocale())
  spokenChunkCount = 0
  speakingActive = !!ttsEngine
  ttsTrigger = 'autospeak'
  ttsEmitted = false
  if (speakingActive) setStopSpeakingVisible(true)
}

/**
 * Emit the Tier B `voice_interaction` (TTS) event once per speaking
 * session, the first time speech is actually produced. No text or
 * audio — only provider / language / trigger. (ORBIT_VOICE_PLAN §6)
 */
function emitTtsOnce(): void {
  if (ttsEmitted || !ttsEngine) return
  ttsEmitted = true
  emit({
    event_type: 'voice_interaction',
    mode: 'tts',
    provider: ttsEngine.provider,
    trigger: ttsTrigger,
    duration_ms: 0,
    lang: baseLanguage(loadConfig().voiceLang || getLocale()),
    success: true,
  })
}

/**
 * Enqueue any newly-complete sentences for speech. Reads the
 * spoken-form projection of the full message so far (markers /
 * markdown / URLs stripped) and queues sentences past the cursor.
 * While streaming, the last (possibly partial) sentence is held
 * back; `final` flushes it. (§1.1 projection, §2 sentence-chunking)
 */
function pumpSpeech(fullText: string, final: boolean, session: number, notices: readonly SpokenNotice[] = []): void {
  // Only into the turn's own session: a reply asked for again while
  // this one streams now owns the voice, and this reply's rest is not
  // queued after it.
  if (!speakingActive || !ttsEngine || session !== ttsSessionId) return
  const sentences = splitIntoSpokenChunks(fullText)
  const upto = final ? sentences.length : Math.max(0, sentences.length - 1)
  const cfg = loadConfig()
  const lang = cfg.voiceLang || getLocale()
  const rate = cfg.voiceRate
  const voice = cfg.voiceName
  const engine = ttsEngine
  for (let i = spokenChunkCount; i < upto; i++) {
    const sentence = sentences[i]
    if (!sentence) continue
    emitTtsOnce()
    ttsChain = ttsChain.then(() => (speakingActive && session === ttsSessionId ? engine.speak(sentence, { lang, rate, voice }) : undefined))
  }
  spokenChunkCount = Math.max(spokenChunkCount, upto)
  if (final) {
    // What follows the reply: its data notices' short versions.
    ttsChain = chainNotices(ttsChain, notices, session, (text) => engine.speak(text, { lang, rate, voice }))
    // Hide the Stop control once the queued speech drains — but only
    // if this is still the active session.
    ttsChain = ttsChain.then(() => { if (speakingActive && session === ttsSessionId) setStopSpeakingVisible(false) })
  }
}

/** A notice as Orbit's voice says it, with the keys it marks heard. */
interface SpokenNotice {
  text: string
  keys: string[]
}

/** A notice for one dataset: a second dataset under a wording already
 *  said is named aloud too, since the words name their datasets and
 *  silence would read as "no notice". */
function noticeSpeechKey(group: ChatNoticeGroup, title: string): string {
  return `${group.key}\u0000${title}`
}

function spokenNoticeOf(group: ChatNoticeGroup): SpokenNotice {
  return { text: spokenNotice(group), keys: group.titles.map(title => noticeSpeechKey(group, title)) }
}

/**
 * A reply's notices that Orbit's voice has not said lately, each naming
 * only the datasets it has not been said for. Nothing is marked here:
 * `chainNotices` marks a notice once it has been heard.
 */
function unspokenNotices(msg: ChatMessage): SpokenNotice[] {
  const now = Date.now()
  const said = (key: string): boolean => {
    const at = noticeSpokenAt.get(key)
    return at !== undefined && now - at < NOTICE_SPEECH_MEMORY_MS
  }
  const out: SpokenNotice[] = []
  for (const group of noticeGroupsOf(msg)) {
    const titles = group.titles.filter(title => !said(noticeSpeechKey(group, title)))
    if (titles.length > 0) out.push(spokenNoticeOf({ ...group, titles }))
  }
  return out
}

/**
 * Queue `notices` after `chain`, then one sentence saying where their
 * full text is. Each is marked heard when its own sentence finishes
 * with the session still speaking: Stop clears `speakingActive` before
 * it cancels, so a notice cut off part way stays unheard.
 */
function chainNotices(chain: Promise<void>, notices: readonly SpokenNotice[], session: number, speak: (text: string) => Promise<void>): Promise<void> {
  if (notices.length === 0) return chain
  const live = (): boolean => speakingActive && session === ttsSessionId
  let next = chain
  for (const notice of notices) {
    next = next
      .then(() => (live() ? speak(notice.text) : undefined))
      .then(() => {
        if (!live()) return
        const at = Date.now()
        for (const key of notice.keys) noticeSpokenAt.set(key, at)
      })
  }
  return next.then(() => (live() ? speak(spokenNoticeWhere()) : undefined))
}

/** Stop speech immediately (Stop control / barge-in / new reply). */
function stopSpeaking(): void {
  speakingActive = false
  ttsEngine?.cancel()
  ttsChain = Promise.resolve()
  setStopSpeakingVisible(false)
}

function setStopSpeakingVisible(visible: boolean): void {
  const btn = document.getElementById('chat-stop-speaking')
  if (btn) btn.style.display = visible ? 'flex' : 'none'
}

/** Whether a TTS engine resolves for the active locale (gates the per-message Speak button). */
function canSpeakReplies(): boolean {
  const cfg = loadConfig()
  return !!resolveTtsEngine(cfg.voiceProvider ?? 'auto', cfg.voiceLang || getLocale())
}

/**
 * Hold the microphone and duck the dataset's audio for speech a visitor
 * asked for, as `handleSend` does for an answer (ORBIT_VOICE_PLAN
 * §9.1): an open mic left listening hears Orbit's voice and sends what
 * it heard as a question, and a press while an answer is speaking takes
 * over that answer's session, so the answer's own release, which only
 * its session may make, never comes. Released by `releaseAskedSpeech`
 * when the speech ends or is stopped.
 */
function holdVoiceFor(session: number): void {
  askedSpeechSession = session
  handsFree?.setBusy(true)
  setVoiceAudioFocus(true)
  // The microphone button's capture, if still open, would hear the voice
  // and send what it heard as a question: end it, leaving what it heard
  // in the input, as a send does.
  if (sttSession) {
    sttSuppressAutoSend = true
    stopListening()
  }
}

/** End the hold `holdVoiceFor` took for `session`, if it is still that
 *  session's, and give the microphone and the dataset's audio back
 *  unless a turn still holds them. */
function releaseAskedSpeech(session: number): void {
  if (session < 0 || askedSpeechSession !== session) return
  askedSpeechSession = -1
  releaseVoiceIfIdle()
}

/** Give the microphone and the dataset's audio back once neither a turn
 *  nor speech a visitor asked for holds them: whichever ends last
 *  releases, so neither can leave the other's hold stuck. */
function releaseVoiceIfIdle(): void {
  if (turnHolding !== 0 || askedSpeechSession !== -1) return
  handsFree?.setBusy(false)
  setVoiceAudioFocus(false)
}

/** Stop the notice being read aloud (`readNoticeAloud`), if one still is. */
function stopNoticeRead(): void {
  if (askedSpeechSession !== noticeReadSession || ttsSessionId !== noticeReadSession) return
  stopSpeaking()
  releaseAskedSpeech(noticeReadSession)
}

/**
 * Speak a specific message on demand. The first chunk is spoken
 * **synchronously** so this works when invoked from a tap — iOS
 * Safari requires speech to originate inside a user gesture, which
 * the streamed auto-speak path (microtask-queued) can't guarantee.
 */
function speakMessage(text: string, notices: readonly SpokenNotice[] = []): void {
  const cfg = loadConfig()
  const engine = resolveTtsEngine(cfg.voiceProvider ?? 'auto', cfg.voiceLang || getLocale())
  if (!engine) return
  const chunks = splitIntoSpokenChunks(text)
  const first = chunks[0]
  if (!first) return
  stopSpeaking()
  ttsSessionId++
  const session = ttsSessionId
  speakingActive = true
  ttsEngine = engine
  ttsTrigger = 'replay'
  ttsEmitted = false
  holdVoiceFor(session)
  emitTtsOnce()
  setStopSpeakingVisible(true)
  const lang = cfg.voiceLang || getLocale()
  const rate = cfg.voiceRate
  const voice = cfg.voiceName
  let chain = engine.speak(first, { lang, rate, voice })
  for (let i = 1; i < chunks.length; i++) {
    const sentence = chunks[i]
    if (!sentence) continue
    chain = chain.then(() => (speakingActive && session === ttsSessionId ? engine.speak(sentence, { lang, rate, voice }) : undefined))
  }
  chain = chainNotices(chain, notices, session, (notice) => engine.speak(notice, { lang, rate, voice }))
  ttsChain = chain.then(() => {
    if (speakingActive && session === ttsSessionId) setStopSpeakingVisible(false)
    releaseAskedSpeech(session)
  })
}

/**
 * With Speak replies aloud on, a visitor who opens a notice's line
 * hears the operator's full text in Orbit's voice (the maintainer,
 * 2026-12-14), so a visitor at a hands-free exhibit who cannot read the
 * screen can reach it; after an answer the voice says only the short
 * version (`spokenNotice`), and names the line. The press asked for it,
 * so it stops whatever the voice was saying, as a reply's own speak
 * button does, and its first sentence starts in the press's own task,
 * which iOS Safari needs. Closing the line while its text is being read
 * stops it; closing another line does not. Like an answer, it holds the
 * hands-free microphone and ducks the dataset's audio while it speaks
 * (`holdVoiceFor`). Once read to the end, the notice counts as said for
 * its datasets, so the next answer naming them does not say its short
 * version again within `NOTICE_SPEECH_MEMORY_MS`.
 *
 * In Orbit's voice and language, as the short version is, which need
 * not be the notice's. Not reported as a `voice_interaction`: its
 * `trigger` names an answer read on its own or a reply's speak button,
 * and this is neither. Nor is Stop during it a barge-in, which counts
 * an answer cut short: `ttsEmitted` stays false for this session, the
 * flag the Stop control reads as "an answer was being spoken".
 */
function readNoticeAloud(group: ChatNoticeGroup, open: boolean, line: string): void {
  if (!open) {
    if (line === noticeReadLine) stopNoticeRead()
    return
  }
  const cfg = loadConfig()
  if (!cfg.voiceAutoSpeak) return
  const engine = resolveTtsEngine(cfg.voiceProvider ?? 'auto', cfg.voiceLang || getLocale())
  if (!engine) return
  const [first, ...rest] = noticeSentences(group.notice.text)
  if (!first) return
  primeBrowserTts()
  stopSpeaking()
  ttsSessionId++
  const session = ttsSessionId
  noticeReadSession = session
  noticeReadLine = line
  speakingActive = true
  ttsEngine = engine
  // Nothing is reported for this session (above), and Stop reads this
  // as no answer having been spoken, so it reports no barge-in either.
  // Nothing in this session can emit: `pumpSpeech` speaks only into
  // its own turn's session, and a speak button starts a new one.
  ttsEmitted = false
  holdVoiceFor(session)
  setStopSpeakingVisible(true)
  const live = (): boolean => speakingActive && session === ttsSessionId
  const opts = { lang: cfg.voiceLang || getLocale(), rate: cfg.voiceRate, voice: cfg.voiceName }
  let chain = engine.speak(first, opts)
  for (const sentence of rest) chain = chain.then(() => (live() ? engine.speak(sentence, opts) : undefined))
  chain = chain.then(() => {
    if (!live()) return
    const at = Date.now()
    for (const title of group.titles) noticeSpokenAt.set(noticeSpeechKey(group, title), at)
  })
  ttsChain = chain.then(() => {
    if (live()) setStopSpeakingVisible(false)
    releaseAskedSpeech(session)
  })
}

function wireSpeakButtons(container: ParentNode): void {
  container.querySelectorAll<HTMLButtonElement>('.chat-speak-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const msg = messages.find((m) => m.id === btn.dataset.msgId)
      if (!msg?.text) return
      primeBrowserTts()
      // A reply asked for again is read whole, its notices with it.
      speakMessage(msg.text, noticeGroupsOf(msg).map(spokenNoticeOf))
    })
  })
}

// --- Settings panel ---

function toggleSettings(): void {
  const panel = document.getElementById('chat-settings')
  if (!panel) return
  settingsOpen = !settingsOpen
  panel.classList.toggle('hidden', !settingsOpen)
  if (settingsOpen) {
    populateSettings().catch(err => logger.warn('[Chat] Failed to populate settings:', err))
  }
}

async function populateSettings(): Promise<void> {
  const config = await loadConfigWithKey()
  const urlInput = document.getElementById('chat-settings-url') as HTMLInputElement | null
  const keyInput = document.getElementById('chat-settings-key') as HTMLInputElement | null
  const enabledInput = document.getElementById('chat-settings-enabled') as HTMLInputElement | null
  const visionInput = document.getElementById('chat-settings-vision') as HTMLInputElement | null
  const debugInput = document.getElementById('chat-settings-debug') as HTMLInputElement | null
  const readingLevelSelect = document.getElementById('chat-settings-reading-level') as HTMLSelectElement | null
  if (urlInput) {
    urlInput.value = config.apiUrl
    if (IS_TAURI) urlInput.placeholder = t('chat.settings.url.tauri.placeholder')
  }
  if (keyInput) {
    keyInput.value = config.apiKey
    if (IS_TAURI) keyInput.placeholder = t('chat.settings.key.tauri.placeholder')
  }
  if (readingLevelSelect) readingLevelSelect.value = config.readingLevel
  if (enabledInput) enabledInput.checked = config.enabled
  if (visionInput) visionInput.checked = config.visionEnabled
  if (debugInput) debugInput.checked = config.debugPrompt ?? false
  syncForBuiltInAi(config.apiUrl, true)
  const autospeakInput = document.getElementById('chat-settings-voice-autospeak') as HTMLInputElement | null
  if (autospeakInput) autospeakInput.checked = config.voiceAutoSpeak ?? false
  populateVoiceOptions()
  populateVoiceLanguageOptions()
  const providerSelect = document.getElementById('chat-settings-voice-provider') as HTMLSelectElement | null
  if (providerSelect) providerSelect.value = config.voiceProvider ?? 'auto'
  const handsFreeSelect = document.getElementById('chat-settings-voice-handsfree') as HTMLSelectElement | null
  if (handsFreeSelect) handsFreeSelect.value = config.voiceHandsFree ?? 'off'
  const rateSelect = document.getElementById('chat-settings-voice-rate') as HTMLSelectElement | null
  if (rateSelect) rateSelect.value = String(config.voiceRate ?? 1)
  // Apply saved debug log level on startup
  setLogLevel(config.debugPrompt ? 'debug' : null)
  // Seed the select with the saved model immediately, then refresh from API
  seedModelSelect(config.model)
  void refreshModelSelect(config.apiUrl, config.model)
}

/** Put the saved model as the sole option while models are loading. */
function seedModelSelect(currentModel: string): void {
  const select = document.getElementById('chat-settings-model') as HTMLSelectElement | null
  if (!select) return
  select.innerHTML = ''
  if (currentModel) {
    const opt = document.createElement('option')
    opt.value = currentModel
    opt.textContent = currentModel
    select.appendChild(opt)
  }
  select.disabled = true
}

/**
 * Phase 4: prepend "Local (Apple Intelligence)" to a model select if available.
 * Works offline — the check goes through the Tauri plugin, not HTTP.
 */
function addAppleIntelligenceOption(select: HTMLSelectElement, selected: string): void {
  isAppleIntelligenceAvailable().then(available => {
    if (!available || !select) return
    if (Array.from(select.options).some(o => o.value === 'apple-intelligence')) return
    const opt = document.createElement('option')
    opt.value = 'apple-intelligence'
    opt.textContent = t('chat.settings.model.appleIntelligence')
    opt.selected = selected === 'apple-intelligence'
    select.insertBefore(opt, select.firstChild)
  }).catch(() => { /* not available, silently skip */ })
}

/** Fetch models from the API and populate the select, preserving the current selection. */
async function refreshModelSelect(apiUrl: string, preferredModel?: string): Promise<void> {
  const select = document.getElementById('chat-settings-model') as HTMLSelectElement | null
  if (!select) return

  const config = await loadConfigWithKey()
  const selected = preferredModel ?? select.value ?? config.model

  const models = await fetchModels({ ...config, apiUrl })

  select.innerHTML = ''
  if (models.length === 0) {
    // Fallback: keep the current value as a manual entry
    const opt = document.createElement('option')
    opt.value = selected
    opt.textContent = selected || t('chat.settings.model.noneFound')
    select.appendChild(opt)
    select.disabled = false
    // Still check for Apple Intelligence — it's local and works offline
    addAppleIntelligenceOption(select, selected)
    return
  }

  // Ensure the currently configured model is always present, even if not in the list
  const allModels = models.includes(selected) || !selected ? models : [selected, ...models]
  for (const id of allModels) {
    const opt = document.createElement('option')
    opt.value = id
    opt.textContent = id
    opt.selected = id === selected
    select.appendChild(opt)
  }
  select.disabled = false

  addAppleIntelligenceOption(select, selected)

  // Auto-persist the first model when config has none (e.g. fresh Tauri install)
  if (!selected && models.length > 0) {
    const cfg = loadConfig()
    cfg.model = models[0]
    saveConfig(cfg)
  }
}

function readSettingsForm(): DocentConfig {
  const defaults = getDefaultConfig()
  const urlInput = document.getElementById('chat-settings-url') as HTMLInputElement | null
  const keyInput = document.getElementById('chat-settings-key') as HTMLInputElement | null
  const modelSelect = document.getElementById('chat-settings-model') as HTMLSelectElement | null
  const readingLevelSelect = document.getElementById('chat-settings-reading-level') as HTMLSelectElement | null
  const enabledInput = document.getElementById('chat-settings-enabled') as HTMLInputElement | null
  const visionInput = document.getElementById('chat-settings-vision') as HTMLInputElement | null
  const debugInput = document.getElementById('chat-settings-debug') as HTMLInputElement | null
  const autospeakInput = document.getElementById('chat-settings-voice-autospeak') as HTMLInputElement | null
  const voiceNameSelect = document.getElementById('chat-settings-voice-name') as HTMLSelectElement | null
  const voiceRateSelect = document.getElementById('chat-settings-voice-rate') as HTMLSelectElement | null
  const voiceProviderSelect = document.getElementById('chat-settings-voice-provider') as HTMLSelectElement | null
  const voiceLangSelect = document.getElementById('chat-settings-voice-lang') as HTMLSelectElement | null
  const handsFreeSelect = document.getElementById('chat-settings-voice-handsfree') as HTMLSelectElement | null
  const parsedRate = Number(voiceRateSelect?.value)
  // Carry forward voice config not exposed in this form so a save
  // doesn't wipe it.
  const current = loadConfig()
  const providerValue = voiceProviderSelect?.value
  const voiceProvider = providerValue === 'browser' || providerValue === 'cloud' || providerValue === 'auto'
    ? providerValue
    : current.voiceProvider
  // "" (Same as app) clears the override so voice tracks the UI locale.
  const voiceLang = voiceLangSelect ? (voiceLangSelect.value || undefined) : current.voiceLang
  // A stale/persisted 'wake-word' on a deploy that no longer configures
  // it (or Tauri) falls back to 'off' — the option is hidden, so it
  // can't be re-selected and would otherwise strand a dead mode.
  let handsFreeValue = handsFreeSelect?.value
  if (handsFreeValue === 'wake-word' && !isWakeWordConfigured()) handsFreeValue = 'off'
  const voiceHandsFree = handsFreeValue === 'push-to-talk' || handsFreeValue === 'open-mic'
    || handsFreeValue === 'wake-word' || handsFreeValue === 'off'
    ? handsFreeValue
    : current.voiceHandsFree
  return {
    apiUrl: urlInput?.value.trim() || defaults.apiUrl,
    apiKey: keyInput?.value.trim() ?? '',
    model: modelSelect?.value.trim() || defaults.model,
    readingLevel: isValidReadingLevel(readingLevelSelect?.value) ? readingLevelSelect!.value as ReadingLevel : defaults.readingLevel,
    enabled: enabledInput?.checked ?? defaults.enabled,
    visionEnabled: visionInput?.checked ?? defaults.visionEnabled,
    debugPrompt: debugInput?.checked ?? defaults.debugPrompt,
    voiceAutoSpeak: autospeakInput?.checked ?? current.voiceAutoSpeak,
    voiceProvider,
    voiceLang,
    voiceHandsFree,
    voiceName: voiceNameSelect ? (voiceNameSelect.value || undefined) : current.voiceName,
    voiceRate: Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : current.voiceRate,
  }
}

function handleSettingsSave(): void {
  const config = readSettingsForm()
  saveConfig(config, true)
  // Apply debug log level at runtime so production console shows all messages
  setLogLevel(config.debugPrompt ? 'debug' : null)
  // Keep vision toggle button + hint banner in sync with settings checkbox
  setVisionUI(config.visionEnabled)
  syncForBuiltInAi(config.apiUrl)
  // Provider change can flip which engine resolves for the locale —
  // refresh mic visibility + the voice picker.
  updateMicVisibility()
  populateVoiceOptions()
  // Hands-free mode / language / provider may have changed — re-sync
  // the realtime session (creates, tears down, or re-arms as needed).
  // A notice it opens announces "Settings saved" with its outcome.
  const asked = syncHandsFree('save')
  const status = document.getElementById('chat-settings-status')
  if (status) {
    status.textContent = t('chat.settings.status.saved')
    status.className = 'chat-settings-status chat-settings-status-ok'
    setTimeout(() => { status.textContent = '' }, 2000)
  }
  if (!asked) callbacks?.announce(t('chat.announce.settingsSaved'))
}

async function handleSettingsTest(): Promise<void> {
  const config = readSettingsForm()
  // Apply debug level before testing so errors appear in console
  setLogLevel(config.debugPrompt ? 'debug' : null)
  const status = document.getElementById('chat-settings-status')
  const testBtn = document.getElementById('chat-settings-test') as HTMLButtonElement | null
  if (status) {
    status.textContent = t('chat.settings.status.testing')
    status.className = 'chat-settings-status'
  }
  if (testBtn) testBtn.disabled = true

  const result = await testConnection(config)

  if (status) {
    if (result.ok) {
      // Warn if connection works but the Enable checkbox is unchecked
      const enabledInput = document.getElementById('chat-settings-enabled') as HTMLInputElement | null
      if (enabledInput && !enabledInput.checked) {
        status.textContent = t('chat.settings.status.enableHint')
        status.className = 'chat-settings-status chat-settings-status-err'
      } else {
        status.textContent = t('chat.settings.status.connected')
        status.className = 'chat-settings-status chat-settings-status-ok'
      }
    } else {
      status.textContent = result.reason ?? t('chat.settings.status.failedToConnect')
      status.className = 'chat-settings-status chat-settings-status-err'
    }
    setTimeout(() => { status.textContent = '' }, 5000)
  }
  if (testBtn) testBtn.disabled = false
  callbacks?.announce(t(result.ok ? 'chat.announce.testSuccess' : 'chat.announce.testFailed'))
}

// --- Send / receive ---

async function handleSend(): Promise<void> {
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  // A transcript finishing after Orbit was withdrawn must not send.
  if (!input || !callbacks || isStreaming || !orbitAvailable) return

  // Terminate any active listening first (regardless of how send was
  // triggered) so recognition can't keep mutating the input after we
  // read and clear it. Suppress the session's auto-send — this send
  // already commits the current transcript.
  if (sttSession) {
    sttSuppressAutoSend = true
    stopListening()
  }
  // Hands-free: suspend the open mic while Orbit thinks/speaks so it
  // can't transcribe its own reply (§9.1). Resumed once speech drains.
  const turnHold = ++turnHoldSeq
  turnHolding = turnHold
  handsFree?.setBusy(true)
  setVoiceAudioFocus(true)

  const text = input.value.trim()
  if (!text) {
    turnHolding = 0
    releaseVoiceIfIdle()
    return
  }

  // Add user message
  const userMsg: ChatMessage = {
    id: createMessageId(),
    role: 'user',
    text,
    timestamp: Date.now(),
  }
  messages.push(userMsg)
  input.value = ''
  syncInputLimit()
  input.style.height = 'auto'
  renderMessages()
  scrollToBottom()
  saveSession()
  // Tier B: record the send. Length-only — no message text leaves
  // the device through telemetry. Latency anchor for a possible
  // follow-up `orbit_load_followed` event when the user clicks an
  // inline load button in the reply.
  lastUserSendAt = Date.now()
  const cfgForEvent = loadConfig()
  emit({
    event_type: 'orbit_interaction',
    interaction: 'message_sent',
    subtype: 'user_text',
    model: modelInUse(cfgForEvent),
    duration_ms: 0,
    input_tokens: 0,
    output_tokens: 0,
  })

  // Create a placeholder docent message for streaming
  const docentMsg: ChatMessage = {
    id: createMessageId(),
    role: 'docent',
    text: '',
    actions: [],
    timestamp: Date.now(),
  }
  messages.push(docentMsg)
  // Cap in-memory messages to prevent unbounded growth in long sessions
  if (messages.length > MAX_MESSAGES) {
    messages = messages.slice(-MAX_MESSAGES)
  }
  isStreaming = true
  showTyping()
  setSendEnabled(false)
  beginSpeaking()
  // That stopped any speech the visitor had asked for, and this turn's
  // hold covers the microphone now. Its own release would come only when
  // its cancelled sentence reports, which a browser that drops the
  // report after a cancel leaves to a timeout of up to a minute.
  askedSpeechSession = -1
  // Identify this turn's speaking session so its speech stops once a
  // newer session (the next send, a speak button, a notice line) has
  // taken the voice over. The mic's resume goes by `turnHold` instead.
  const turnSpeakId = ttsSessionId
  const turnStartedAt = Date.now()
  let streamFinishReason: 'stop' | 'length' | 'tool_calls' | 'error' = 'stop'

  try {
    // Capture globe screenshot + overlay context only when vision mode and LLM are both active
    const config = await loadConfigWithKey()
    const shouldCaptureVision = config.visionEnabled && config.enabled && !!config.apiUrl && !isBuiltInAi(config.apiUrl)
    const screenshot = shouldCaptureVision ? await captureGlobeScreenshot() : null
    const viewContext = shouldCaptureVision ? captureViewContext() : undefined

    // Map geographic context for the LLM system prompt (skip in local-only
    // mode). Handed over as a getter: `processMessage` reads it beside the
    // value-tool gate, after its own awaits, so both see the same globe.
    const turnCallbacks = callbacks
    const getMapViewContext = config.enabled && config.apiUrl
      ? () => turnCallbacks.getMapViewContext?.()
      : undefined

    const stream = processMessage(
      text,
      messages.slice(0, -2), // history without user msg or placeholder (processMessage re-adds user msg)
      callbacks.getDatasets(),
      callbacks.getCurrentDataset(),
      config,
      screenshot,
      viewContext,
      getMapViewContext,
    )

    let firstChunk = true
    pendingGlobeActions = [] // Clear any stale pending actions
    for await (const chunk of stream) {
      // Withdrawn mid-reply: a refused TTS sentence or the periodic
      // re-read can land while a turn the chat endpoint accepted is
      // still streaming. None of the rest may reach the globe (an
      // auto-load, a deferred fly-to at `done`) or count as a reply.
      // Leaving the loop stops reading the stream; the request itself
      // is not aborted, so the endpoint finishes that one reply.
      if (!orbitAvailable) {
        streamFinishReason = 'error'
        break
      }
      if (firstChunk && chunk.type !== 'done') {
        hideTyping()
        firstChunk = false
      }
      switch (chunk.type) {
        case 'delta':
          docentMsg.text += chunk.text
          updateStreamingMessage(docentMsg)
          scrollToBottom()
          // Only re-chunk for speech when this delta may have completed
          // a sentence — re-splitting the whole message on every token
          // would be O(n²). The `done` flush catches any trailing text.
          if (/[.!?\n]/.test(chunk.text)) pumpSpeech(docentMsg.text, false, turnSpeakId)
          break

        case 'action': {
          if (!docentMsg.actions) docentMsg.actions = []
          let action = chunk.action
          // Eager dry-check for set-time so the user sees the
          // failure ("no time-enabled dataset loaded", "date out
          // of range") the moment the action streams in, rather
          // than staring at an optimistic "Seeking to X" badge
          // until they click some unrelated Load button. The
          // dry-check is side-effect-free — actual seeking still
          // happens later via executeGlobeAction. If the host
          // doesn't expose canSetTime, we fall through to the
          // optimistic render as before.
          //
          // But suppress the eager failure when this same message
          // carries a Load button for a dataset that isn't on the
          // globe yet: the seek is deferred and re-evaluates (and
          // succeeds, or fails with a real reason) once the user taps
          // Load. Flagging "no dataset loaded" before they've had the
          // chance to load one is misleading — e.g. an Orbit
          // current-event card streams Load + Fly + Seek together, so
          // at app-start nothing is loaded yet but the seek will work
          // right after the Load tap. The load-dataset action always
          // streams before its sibling set-time, so it is already in
          // `docentMsg.actions` here.
          if (action.type === 'set-time' && callbacks.canSetTime) {
            const currentId = callbacks.getCurrentDataset()?.id
            const pendingLoad = docentMsg.actions.some(
              a => a.type === 'load-dataset' && a.datasetId !== currentId,
            )
            if (!pendingLoad) {
              const probe = callbacks.canSetTime(action.isoDate)
              if (!probe.ok) {
                action = { ...action, error: probe.message }
              }
            }
          }
          docentMsg.actions.push(action)
          // Globe-control actions are always deferred during streaming;
          // flushed at 'done' (immediate) or after dataset loads
          // (deferred). A set-time we already know will fail still
          // gets queued so it can re-evaluate after the user loads
          // a dataset that might satisfy it (different time-enabled
          // dataset → different success conditions).
          // `event-citation` is display-only (the load + fly/seek ride on
          // the sibling load-dataset / fly-to / set-time actions the
          // <<EVENT:ID>> marker expanded into), so it renders but is never
          // deferred for execution.
          if (
            action.type !== 'load-dataset'
            && action.type !== 'event-citation'
            // Display-only too: opening a panel is the user's click to
            // make, not something to replay when a dataset finishes
            // loading.
            && action.type !== 'show-analysis'
            // And a measurement is a statement, not an act. Deferring
            // it would mean replaying a reading of one frame against
            // whatever frame happened to be on screen later.
            && action.type !== 'measurement'
          ) {
            pendingGlobeActions.push(action)
          }
          updateStreamingMessage(docentMsg)
          scrollToBottom()
          break
        }

        case 'auto-load': {
          // Auto-load the top result immediately
          const autoAction = chunk.action
          if (autoAction.type === 'load-dataset') {
            callbacks.onLoadDataset(autoAction.datasetId)
            // No action names it, but its notice belongs under this
            // reply as an offered dataset's does (`chatNotice.ts`).
            docentMsg.noticeDatasetIds = [autoAction.datasetId]
            if (!docentMsg.text) {
              const altHint = chunk.alternatives.length > 0 ? t('chat.autoLoad.altHint') : ''
              docentMsg.text = t('chat.autoLoad.message', { title: autoAction.datasetTitle, altHint })
            }
          }
          if (!docentMsg.actions) docentMsg.actions = []
          for (const alt of chunk.alternatives) {
            docentMsg.actions.push(alt)
          }
          updateStreamingMessage(docentMsg)
          scrollToBottom()
          break
        }

        case 'rewrite':
          // Replace message text with validated version (invalid dataset IDs stripped)
          docentMsg.text = chunk.text
          updateStreamingMessage(docentMsg)
          break

        case 'done': {
          // Attach LLM context for RLHF feedback extraction (non-enumerable
          // so it won't be serialized to sessionStorage by saveSession)
          Object.defineProperty(docentMsg, 'llmContext', {
            value: chunk.llmContext ?? { systemPrompt: '', model: '', readingLevel: 'general', visionEnabled: false, fallback: true, historyCompressed: false },
            writable: true,
            configurable: true,
            enumerable: false,
          })
          if (chunk.fallback) docentMsg.offline = true
          // Replace <<LOAD:...>> markers with inline placeholders so buttons
          // render at the original location in the text, not grouped at the bottom.
          if (docentMsg.text) {
            docentMsg.text = docentMsg.text.replace(
              /<?<LOAD:([^>]+)>>?\n?/g,
              (_, id) => `[[LOAD:${id.trim()}]]`,
            ).trim()
            updateStreamingMessage(docentMsg)
          }
          // Not while a degraded reason is set: the badge already says
          // why the answer is offline (e.g. "quota reached"), and "Check
          // LLM settings" would send the operator after settings that
          // are fine.
          if (chunk.fallback && docentMsg.text && getDegradedReason() === null) {
            const hint = t(isLocalDev ? 'chat.fallback.localDev' : 'chat.fallback.production')
            docentMsg.text += `\n\n*${hint}*`
            updateStreamingMessage(docentMsg)
          }
          // Flush globe-control actions immediately if:
          // - no load-dataset action in this message, OR
          // - the only load-dataset actions reference the already-loaded dataset
          const loadActions = docentMsg.actions?.filter(a => a.type === 'load-dataset') ?? []
          const currentDataset = callbacks?.getCurrentDataset()
          const allAlreadyLoaded = loadActions.length > 0
            && loadActions.every(a => a.type === 'load-dataset' && a.datasetId === currentDataset?.id)
          // A measurement's camera move is about the frame already on
          // the globe, so it never waits on a Load button. Reported
          // live: the reading was right, the card rendered, and the
          // globe sat still because the same reply also recommended a
          // different dataset and the fly-to was queued behind it.
          flushMeasurementGlobeActions()
          if (loadActions.length === 0 || allAlreadyLoaded) {
            flushPendingGlobeActions()
          } else {
            // A load is pending, so the deferred set-time seek hasn't run —
            // it flushes once the user taps Load. Any set-time error stamped
            // by the streaming eager dry-check is therefore premature (the
            // seek will re-evaluate post-load). This also catches the case
            // the stream-time check can't: an inline `set_time` tool call
            // arrives *before* the turn-end load-dataset, so its eager check
            // saw no pending load. Clear those premature errors now that the
            // full action set is known; a genuine failure re-stamps after
            // load via executeGlobeAction.
            let cleared = false
            for (const a of docentMsg.actions ?? []) {
              if (a.type === 'set-time' && a.error) { delete a.error; cleared = true }
            }
            if (cleared) updateStreamingMessage(docentMsg)
          }
          break
        }
      }
    }
  } catch {
    if (!docentMsg.text) {
      docentMsg.text = t('chat.error.generic')
    }
    streamFinishReason = 'error'
  }

  hideTyping()
  isStreaming = false
  setSendEnabled(true)
  // Speak any remaining (final) sentence and let the queue drain, then
  // the short version of each data notice the voice has not said
  // lately (`docs/DATA_DISCLAIMER_PLAN.md` Phase 3a): a visitor talking
  // to Orbit hands-free may never look at the line.
  pumpSpeech(docentMsg.text, true, turnSpeakId, unspokenNotices(docentMsg))
  // Resume hands-free listening only once any spoken reply has finished
  // draining (ttsChain), so the open mic doesn't capture Orbit's voice.
  // When auto-speak is off, ttsChain is already resolved → immediate.
  // Restore the ducked dataset audio at the same point. Skip if a newer
  // turn has since taken the hold — it now owns the mic/ducking. Speech
  // the visitor asked for meanwhile (a speak button, a notice line) keeps
  // its own hold, and whichever of the two ends last releases.
  void ttsChain.finally(() => {
    if (turnHolding !== turnHold) return
    turnHolding = 0
    releaseVoiceIfIdle()
  })

  // Clean up empty actions array
  if (docentMsg.actions?.length === 0) delete docentMsg.actions

  // Tier B: stream-end metrics. response_complete + the
  // assistant-side orbit_turn fire here so they reflect the
  // actual round-trip the user perceived (includes streaming
  // tail). Token counts are emitted as `0` because llmProvider
  // doesn't yet surface usage data from OpenAI-compatible
  // providers — TODO: capture `usage.prompt_tokens` /
  // `completion_tokens` from the final SSE chunk and thread them
  // through to here so dashboards' `input_tokens > 0` filter
  // gains real signal.
  const cfgForStreamEnd = loadConfig()
  const streamDurationMs = Math.max(0, Date.now() - turnStartedAt)
  const docentMessages = messages.filter((m) => m.role === 'docent')
  const turnIndex = Math.max(0, docentMessages.findIndex((m) => m.id === docentMsg.id))
  emit({
    event_type: 'orbit_interaction',
    interaction: 'response_complete',
    subtype: streamFinishReason,
    model: modelInUse(cfgForStreamEnd),
    duration_ms: streamDurationMs,
    input_tokens: 0,
    output_tokens: 0,
  })
  emit({
    event_type: 'orbit_turn',
    turn_role: 'assistant',
    reading_level: cfgForStreamEnd.readingLevel ?? 'normal',
    model: modelInUse(cfgForStreamEnd),
    finish_reason: streamFinishReason,
    turn_index: turnIndex,
    duration_ms: streamDurationMs,
    input_tokens: 0,
    output_tokens: 0,
    content_length: docentMsg.text.length,
    // 1d/Y — surface how many LLM round-trips this turn took so
    // dashboards can monitor per-turn cost shifts since 1d/F
    // replaced the single-round [RELEVANT DATASETS] injection
    // with a tool-calling path that can take 2+ rounds.
    turn_rounds: docentMsg.llmContext?.roundsCount ?? 0,
  })

  // Orbit was withdrawn during this turn (a refusal, or the re-read):
  // the panel is gone and the withdrawal has been announced. Rendering,
  // saving an empty reply, or announcing "responded" over that would
  // each be wrong.
  if (!orbitAvailable) return

  // Re-render fully to wire action button events
  renderMessages()
  scrollToBottom()
  saveSession()
  callbacks.announce(t('chat.announce.docentResponded'))
}

function setSendEnabled(enabled: boolean): void {
  const btn = document.getElementById('chat-send') as HTMLButtonElement | null
  if (btn) btn.disabled = !enabled
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  if (input) input.disabled = !enabled
}

// --- Rendering ---

/** Render all messages into the chat container, or show the welcome screen if empty. */
function renderMessages(): void {
  const container = document.getElementById('chat-messages')
  if (!container) return

  if (messages.length === 0) {
    // Inline render — markdown-lite **bold** is parsed below in renderMarkdownLite
    // for chat messages, but the welcome block hard-codes its <strong> tags so
    // it can keep its specific p/strong markup. Escape the translation FIRST
    // so a translator-supplied "</p><script>" or HTML/event attribute can't
    // smuggle markup; then apply the **bold** → <strong> transform on the
    // already-escaped text. escapeHtml doesn't touch the asterisks so the
    // regex still matches the markdown markers.
    const intro = escapeHtml(t('chat.welcome.intro')).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    const hint = escapeHtml(t('chat.welcome.hint'))
    container.innerHTML = `<div class="chat-welcome">
      <div class="chat-welcome-icon" aria-hidden="true">&#x1F30D;</div>
      <p>${intro}</p>
      <p class="chat-welcome-hint">${hint}</p>
      <div class="chat-suggestions">
        <button class="chat-suggestion" data-query="${escapeAttr(t('chat.welcome.suggestions.seaLevel.query'))}">${escapeHtml(t('chat.welcome.suggestions.seaLevel.label'))}</button>
        <button class="chat-suggestion" data-query="${escapeAttr(t('chat.welcome.suggestions.ndvi.query'))}">${escapeHtml(t('chat.welcome.suggestions.ndvi.label'))}</button>
        <button class="chat-suggestion" data-query="${escapeAttr(t('chat.welcome.suggestions.hurricanes.query'))}">${escapeHtml(t('chat.welcome.suggestions.hurricanes.label'))}</button>
        <button class="chat-suggestion" data-query="${escapeAttr(t('chat.welcome.suggestions.arctic.query'))}">${escapeHtml(t('chat.welcome.suggestions.arctic.label'))}</button>
      </div>
    </div>`
    container.querySelectorAll<HTMLElement>('.chat-suggestion').forEach(btn => {
      btn.addEventListener('click', () => {
        const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
        if (input && btn.dataset.query) {
          input.value = btn.dataset.query
          handleSend()
        }
      })
    })
    return
  }

  keepingNoticeFocus(container, () => {
    container.innerHTML = messages.map(msg => renderMessage(msg)).join('')
  })
  wireActionButtons(container)
  wireFeedbackButtons(container)
  wireSpeakButtons(container)
}

/** The catalog by id, rebuilt only when the host hands back a new list. */
let datasetIndex: { source: readonly Dataset[]; byId: Map<string, Dataset> } | null = null

function datasetById(id: string): Dataset | undefined {
  // The host's own lookup where it gives one, so a measurement of a
  // preview draft shows the draft's notice, not none or the published
  // row's.
  if (callbacks?.getDatasetById) return callbacks.getDatasetById(id)
  const all = callbacks?.getDatasets() ?? []
  if (!datasetIndex || datasetIndex.source !== all) {
    datasetIndex = { source: all, byId: new Map(all.map(d => [d.id, d])) }
  }
  return datasetIndex.byId.get(id)
}

/** A reply's data notice lines (`chatNotice.ts`), read from the catalog
 *  as it is now, so a notice the operator changed shows as changed. */
function noticeGroupsOf(msg: ChatMessage): ChatNoticeGroup[] {
  return msg.role === 'docent' ? chatNoticeGroups(msg, datasetById) : []
}

/** A Load button's name, with the dataset's notice label when it
 *  carries one, as the "Right now" card's Load button says it. Written
 *  into the attribute with `escapeHtml`, not `escapeAttr`, which leaves
 *  `&` alone, so a label holding "&lt;" would be heard decoded while
 *  the line under the reply shows it as written. */
function loadAriaLabel(datasetId: string, title: string): string {
  const notice = datasetById(datasetId)?.dataNotice
  return notice
    ? t('dataNotice.loadWithLabel', { title, label: noticeLabel(notice) })
    : t('chat.action.load.aria', { title })
}

/** Render a single chat message as an HTML string with inline action buttons. */
function renderMessage(msg: ChatMessage): string {
  const roleClass = msg.role === 'user' ? 'chat-msg-user' : 'chat-msg-docent'
  const { html: textHtml, inlinedIds } = renderChatText(msg.text ?? '', msg.actions)
  const remaining = msg.actions?.filter(a => a.type !== 'load-dataset' || !inlinedIds.has(a.datasetId))
  const actionsHtml = remaining?.length ? renderActions(remaining) : ''
  const thumbsUpLabel = t('chat.feedback.thumbsUp')
  const thumbsDownLabel = t('chat.feedback.thumbsDown')
  const speakLabel = t('chat.voice.speakAria')
  const speakBtnHtml = canSpeakReplies()
    ? `<button class="chat-speak-btn" data-msg-id="${escapeAttr(msg.id)}" aria-label="${escapeAttr(speakLabel)}" title="${escapeAttr(speakLabel)}">&#x1F50A;&#xFE0E;</button>`
    : ''
  const ratingHtml = ratingsEnabled
    ? `<button class="chat-feedback-btn" data-feedback="thumbs-up" data-msg-id="${escapeAttr(msg.id)}" aria-label="${escapeAttr(thumbsUpLabel)}" aria-pressed="false" title="${escapeAttr(thumbsUpLabel)}">&#x1F44D;&#xFE0E;</button>
         <button class="chat-feedback-btn" data-feedback="thumbs-down" data-msg-id="${escapeAttr(msg.id)}" aria-label="${escapeAttr(thumbsDownLabel)}" aria-pressed="false" title="${escapeAttr(thumbsDownLabel)}">&#x1F44E;&#xFE0E;</button>`
    : ''
  const feedbackHtml = msg.role === 'docent' && msg.text && (speakBtnHtml || ratingHtml)
    ? `<div class="chat-feedback">
         ${speakBtnHtml}
         ${ratingHtml}
       </div>`
    : ''
  const noticesHtml = chatNoticesHtml(msg.id, noticeGroupsOf(msg))
  return `<div class="chat-msg ${roleClass}" data-msg-id="${escapeAttr(msg.id)}">
    <div class="chat-msg-text">${textHtml}</div>
    ${feedbackHtml}
    ${actionsHtml}
    ${noticesHtml}
  </div>`
}

/**
 * Update only the currently streaming message (avoids full re-render flicker).
 */
function updateStreamingMessage(msg: ChatMessage): void {
  const container = document.getElementById('chat-messages')
  if (!container) return

  const selector = `[data-msg-id="${CSS.escape(msg.id)}"]`
  let el = container.querySelector(selector)
  if (!el) {
    // Append it
    container.insertAdjacentHTML('beforeend', renderMessage(msg))
    el = container.querySelector(selector)
  } else {
    const { html, inlinedIds } = renderChatText(msg.text ?? '', msg.actions)
    const textEl = el.querySelector('.chat-msg-text')
    if (textEl) {
      textEl.innerHTML = html
    }
    // Update remaining (non-inlined) actions at the bottom
    const remaining = msg.actions?.filter(a => a.type !== 'load-dataset' || !inlinedIds.has(a.datasetId))
    const existingActions = el.querySelector('.chat-actions')
    if (remaining?.length) {
      const actionsHtml = renderActions(remaining)
      const notices = el.querySelector(':scope > .chat-notices')
      if (existingActions) {
        existingActions.outerHTML = actionsHtml
      } else if (notices) {
        // The notice lines stay last in the message.
        notices.insertAdjacentHTML('beforebegin', actionsHtml)
      } else {
        el.insertAdjacentHTML('beforeend', actionsHtml)
      }
    } else if (existingActions) {
      existingActions.remove()
    }
    // The notice lines follow the actions as they stream in, replaced
    // only when they change, not on every token (`replaceNoticeBlock`).
    replaceNoticeBlock(el, chatNoticesHtml(msg.id, noticeGroupsOf(msg)))
    wireActionButtons(el)
  }
}

/**
 * Render message text, converting [[LOAD:ID]] placeholders to inline action
 * buttons and stripping raw <<LOAD:...>> markers (visible during streaming).
 */
function renderChatText(
  text: string,
  actions?: ChatAction[],
): { html: string; inlinedIds: Set<string> } {
  // Strip raw markers that appear during streaming (all action types).
  // LOAD_FRAME must come before LOAD (the LOAD regex requires `:`
  // right after `LOAD` so it wouldn't match `<<LOAD_FRAME:...>>` —
  // verified — but stripping LOAD_FRAME first keeps the order
  // intent-obvious for future readers). Phase 3pg-review/C —
  // Copilot discussion_r3277396454: the LOAD_FRAME marker was
  // visibly flickering in the transcript during stream because
  // the renderer hadn't been taught to strip it yet.
  let clean = text.replace(/<?<LOAD_FRAME:[^>]+>>?\n?/g, '')
  clean = clean.replace(/<?<LOAD:[^>]+>>?\n?/g, '')
  clean = clean.replace(/<?<FLY:[^>]+>>?\n?/g, '')
  clean = clean.replace(/<?<TIME:[^>]+>>?\n?/g, '')
  clean = clean.replace(/<?<BOUNDS:[^>]+>>?\n?/g, '')
  clean = clean.replace(/<?<MARKER:[^>]+>>?\n?/g, '')
  clean = clean.replace(/<?<LABELS:[^>]+>>?\n?/g, '')
  clean = clean.replace(/<?<REGION:[^>]+>>?\n?/g, '')
  // Strip bare fly_to/set_time text patterns (LLM fallback)
  clean = clean.replace(/^.*\bfly_to\s*[:(\s]\s*[-\d.,\s]+\)?\s*$/gim, '')
  clean = clean.replace(/^.*\bset_time\s*[:(\s]\s*"?[^")\n]*"?\s*\)?\s*$/gim, '')
  clean = clean.replace(/\n{3,}/g, '\n\n')
  let html = renderMarkdownLite(escapeHtml(clean))

  // Replace [[LOAD:ID]] placeholders (set by 'done') with inline action buttons
  const inlinedIds = new Set<string>()
  const currentDatasetId = callbacks?.getCurrentDataset()?.id
  html = html.replace(/\[\[LOAD:([^\]]+)\]\]/g, (_, id) => {
    const action = actions?.find(a => a.type === 'load-dataset' && a.datasetId === id)
    if (!action || action.type !== 'load-dataset') return ''
    inlinedIds.add(id)
    // Show non-interactive "Loaded" badge if this dataset is already on the globe
    if (action.datasetId === currentDatasetId) {
      return `<span class="chat-action-btn chat-action-inline chat-action-loaded"><span class="chat-action-title">${escapeHtml(action.datasetTitle)}</span> <span class="chat-action-load">${escapeHtml(t('chat.action.loaded'))}</span></span>`
    }
    return `<button class="chat-action-btn chat-action-inline" data-dataset-id="${escapeAttr(action.datasetId)}" aria-label="${escapeHtml(loadAriaLabel(action.datasetId, action.datasetTitle))}"><span class="chat-action-title">${escapeHtml(action.datasetTitle)}</span> <span class="chat-action-load">${escapeHtml(t('chat.action.load'))}</span></button>`
  })

  return { html, inlinedIds }
}

/** Render a group of dataset action buttons as an HTML string. */
function renderActions(actions: ChatAction[]): string {
  const currentDatasetId = callbacks?.getCurrentDataset()?.id
  const items = actions.map(a => {
    if (a.type === 'load-dataset') {
      // Show non-interactive "Loaded" badge if this dataset is already on the globe
      if (a.datasetId === currentDatasetId) {
        return `<span class="chat-action-btn chat-action-loaded"><span class="chat-action-title">${escapeHtml(a.datasetTitle)}</span> <span class="chat-action-load">${escapeHtml(t('chat.action.loaded'))}</span></span>`
      }
      return `<button class="chat-action-btn" data-dataset-id="${escapeAttr(a.datasetId)}" aria-label="${escapeHtml(loadAriaLabel(a.datasetId, a.datasetTitle))}">
        <span class="chat-action-title">${escapeHtml(a.datasetTitle)}</span>
        <span class="chat-action-load">${escapeHtml(t('chat.action.load'))}</span>
      </button>`
    }
    if (a.type === 'fly-to') {
      const latLabel = Math.abs(a.lat).toFixed(1) + '\u00B0' + (a.lat >= 0 ? 'N' : 'S')
      const lonLabel = Math.abs(a.lon).toFixed(1) + '\u00B0' + (a.lon >= 0 ? 'E' : 'W')
      const flying = t('chat.action.flyingTo', { coords: `${latLabel}, ${lonLabel}` })
      return `<span class="chat-action-status" aria-label="${escapeAttr(flying)}">${escapeHtml(flying)}</span>`
    }
    if (a.type === 'set-time') {
      // Eager dry-check at stream time may have stamped an `error`
      // on the action — render that with the failure styling
      // immediately, matching what executeGlobeAction would write
      // post-execution. Same pre-translated message in both paths.
      if (a.error) {
        return `<span class="chat-action-status chat-action-status-err" aria-label="${escapeAttr(a.error)}">${escapeHtml(a.error)}</span>`
      }
      const seeking = t('chat.action.seekingTo', { date: a.isoDate })
      return `<span class="chat-action-status" aria-label="${escapeAttr(seeking)}">${escapeHtml(seeking)}</span>`
    }
    if (a.type === 'fit-bounds') {
      const label = a.label ?? t('chat.action.regionDefault')
      const navigating = t('chat.action.navigatingTo', { label })
      return `<span class="chat-action-status" aria-label="${escapeAttr(navigating)}">${escapeHtml(navigating)}</span>`
    }
    if (a.type === 'add-marker') {
      const label = a.label ?? `${a.lat.toFixed(1)}, ${a.lng.toFixed(1)}`
      const marker = t('chat.action.marker', { label })
      return `<span class="chat-action-status" aria-label="${escapeAttr(marker)}">${escapeHtml(marker)}</span>`
    }
    if (a.type === 'toggle-labels') {
      const labelsMsg = t(a.visible ? 'chat.action.labelsShown' : 'chat.action.labelsHidden')
      return `<span class="chat-action-status" aria-label="${escapeAttr(labelsMsg)}">${escapeHtml(labelsMsg)}</span>`
    }
    if (a.type === 'highlight-region') {
      const label = a.label ?? t('chat.action.regionDefault')
      const highlighted = t('chat.action.highlighted', { label })
      return `<span class="chat-action-status" aria-label="${escapeAttr(highlighted)}">${escapeHtml(highlighted)}</span>`
    }
    if (a.type === 'load-frame') {
      // Phase 3pg/C — single-frame load button. Display name is
      // pre-derived server-side (or by `resolveFrameQuery` on the
      // SPA side); render it verbatim so all consumers agree on
      // the label.
      return `<button class="chat-action-btn chat-action-frame" data-dataset-id="${escapeAttr(a.datasetId)}" data-frame-query="${escapeAttr(a.frameQuery)}" aria-label="${escapeAttr(t('chat.action.loadFrame.aria', { name: a.displayName }))}"><span class="chat-action-title">${escapeHtml(a.displayName)}</span> <span class="chat-action-load">${escapeHtml(t('chat.action.loadFrame'))}</span></button>`
    }
    if (a.type === 'show-analysis') {
      // Rendered only where the host wired the panel — a chip that
      // opens nothing is worse than no chip.
      if (!callbacks?.onShowAnalysis) return ''
      const label = a.scope === 'named' && a.regionName
        ? t('chat.action.analyzeRegion', { region: a.regionName })
        : a.scope === 'view'
          ? t('chat.action.analyzeView')
          : t('chat.action.analyzeDataset')
      return `<button class="chat-action-btn chat-action-analyze" data-analyze-scope="${escapeAttr(a.scope)}"${a.regionName ? ` data-analyze-region="${escapeAttr(a.regionName)}"` : ''} aria-label="${escapeAttr(t('chat.action.analyze.aria', { region: a.regionName ?? label }))}"><span class="chat-action-title">${escapeHtml(label)}</span></button>`
    }
    if (a.type === 'measurement') {
      // The reading as the tool returned it, not as the sentence above
      // retold it. Display-only and deliberately plain: this is the
      // one element in a chat bubble that is not the model's voice, so
      // it should not look like a control the user can press.
      //
      // Coordinates are formatted here from the signed floats rather
      // than parsed out of prose — the compass letters are for reading
      // and never round-trip back into anything.
      const place = Number.isFinite(a.lat) && Number.isFinite(a.lon)
        ? t('chat.measurement.at', {
            lat: `${Math.abs(a.lat!).toFixed(2)}°${a.lat! >= 0 ? 'N' : 'S'}`,
            lon: `${Math.abs(a.lon!).toFixed(2)}°${a.lon! >= 0 ? 'E' : 'W'}`,
          })
        : ''
      const meta = [place, a.frameTime, a.dataset].filter(Boolean).join(' · ')
      return `<div class="chat-measurement">
        <span class="chat-measurement-eyebrow">${escapeHtml(t('chat.measurement.eyebrow'))}</span>
        <p class="chat-measurement-value">${escapeHtml(a.valueText)}</p>
        ${meta ? `<p class="chat-measurement-meta">${escapeHtml(meta)}</p>` : ''}
      </div>`
    }
    if (a.type === 'event-citation') {
      // Cited current-event card. Display-only: the sibling load-dataset /
      // fly-to / set-time actions (expanded from the same <<EVENT:ID>>
      // marker) do the loading and globe move. The events client's
      // sanitizer already holds `sourceUrl` to http(s); it is parsed and
      // escaped here too (`escapeAttr` would leave `&` alone).
      const sourceHref = httpUrlOrNull(a.sourceUrl)
      const source = sourceHref
        ? `<a class="chat-event-source" href="${escapeHtml(sourceHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(a.sourceName)} ↗</a>`
        : `<span class="chat-event-source">${escapeHtml(a.sourceName)}</span>`
      return `<div class="chat-event-citation">
        <span class="chat-event-eyebrow">${escapeHtml(t('chat.event.eyebrow'))}</span>
        <p class="chat-event-title">${escapeHtml(a.title)}</p>
        ${source}
      </div>`
    }
    return ''
  }).join('')
  const loadActions = actions.filter(a => a.type === 'load-dataset')
  const browseFooter = loadActions.length >= 3 && callbacks?.onOpenBrowse
    ? `<button class="chat-browse-link">${escapeHtml(t('chat.action.compareInBrowse'))}</button>`
    : ''
  return `<div class="chat-actions">${items}${browseFooter}</div>`
}

/** Attach click handlers to action buttons within a rendered message container. */
function wireActionButtons(container: Element): void {
  container.querySelectorAll<HTMLElement>('.chat-action-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.datasetId
      // §A6 — the Analyze chip carries no dataset id, so it has to be
      // handled before the `load-dataset` path rather than falling
      // through it. Exclusive for the same reason the frame branch is:
      // an unbound host callback should be a quiet no-op, not a
      // surprise dataset load.
      const analyzeScope = btn.dataset.analyzeScope
      if (analyzeScope) {
        callbacks?.onShowAnalysis?.(
          analyzeScope as 'dataset' | 'view' | 'named',
          btn.dataset.analyzeRegion,
        )
        return
      }
      // Phase 3pg/C — frame-load buttons carry a `data-frame-query`
      // attribute and route through `onLoadFrame` instead. The
      // analytics + dataset-load bookkeeping below stays on the
      // load-dataset path; frame loads don't unload the parent
      // sequence so the "remove action card after load" behaviour
      // would also be wrong for them.
      //
      // The frame-query branch is exclusive: if `data-frame-query`
      // is set, we never fall through to `onLoadDataset` even when
      // `callbacks.onLoadFrame` is unbound. The fallback would load
      // the whole sequence — surprising behaviour the user didn't
      // ask for. Unbound `onLoadFrame` is a host-side opt-out
      // (e.g. a chat consumer that doesn't ship the frame loader);
      // the right answer is a quiet no-op, matching the doc comment
      // on `ChatCallbacks.onLoadFrame`.
      const frameQuery = btn.dataset.frameQuery
      if (id && frameQuery !== undefined) {
        if (callbacks?.onLoadFrame) {
          callbacks.onLoadFrame(id, frameQuery)
          callbacks.announce(t('chat.announce.loadingFrame'))
        }
        return
      }
      if (id && callbacks) {
        callbacks.onLoadDataset(id)
        callbacks.announce(t('chat.announce.loading'))
        // Tier B: chat → load correlation. `latency_ms` is the
        // time between the user's most recent message and this
        // click — long latencies suggest the user read the reply
        // carefully before acting; short ones suggest auto-load
        // or a confident click. `path='button_click'` since this
        // is the inline button branch (the bare-id fallback path
        // and the tool-call path land separately).
        const cfgForLoad = loadConfig()
        emit({
          event_type: 'orbit_interaction',
          interaction: 'action_executed',
          subtype: 'load_dataset',
          model: modelInUse(cfgForLoad),
          duration_ms: 0,
          input_tokens: 0,
          output_tokens: 0,
        })
        if (lastUserSendAt !== null) {
          emit({
            event_type: 'orbit_load_followed',
            dataset_id: id,
            path: 'button_click',
            latency_ms: Math.max(0, Date.now() - lastUserSendAt),
          })
        }

        // Track the click for implicit feedback
        const msgEl = btn.closest('.chat-msg')
        const msgId = msgEl?.getAttribute('data-msg-id')
        if (msgId) {
          const clicks = actionClickMap.get(msgId) ?? []
          clicks.push(id)
          actionClickMap.set(msgId, clicks)
        }

        // Remove action cards from this message after loading, keeping
        // the datasets they named for the reply's notice lines
        // (`chatNotice.ts`), which the strip alone would otherwise
        // carry for the one loaded.
        if (msgId) {
          const msg = messages.find(m => m.id === msgId)
          if (msg) {
            const named = noticedDatasetIds(msg)
            if (named.length > 0) msg.noticeDatasetIds = named
            delete msg.actions
          }
        }
        const actionsEl = btn.closest('.chat-actions')
        actionsEl?.remove()
        saveSession()
      }
    })
  })
  container.querySelectorAll<HTMLElement>('.chat-browse-link').forEach(btn => {
    btn.addEventListener('click', () => {
      const returnFocus = focusLeavingChat(true)
      hideChat(t('chat.announce.closed'))
      callbacks?.onOpenBrowse?.()
      // The visitor asked for the browser, so focus lands in it: on its
      // search, as the panel's own first open does, except where that
      // would raise a touch keyboard (`browseUI` holds back there too);
      // there, on its Orbit button beside the search.
      returnFocus?.([
        isMobile() ? null : document.getElementById('browse-search'),
        document.getElementById('browse-chat-btn'),
      ])
    })
  })
}

/**
 * Minimal markdown: **bold**, bullet lists, and newlines.
 */
/** Unicode superscripts, for the exponent in a unit. */
const SUPERSCRIPT_CHARS: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴',
  '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '-': '⁻', '−': '⁻', '+': '⁺',
}

/** All-or-nothing: an exponent we cannot render entirely is left alone
 *  rather than half-converted. */
function toSuperscript(exponent: string): string | null {
  let out = ''
  for (const ch of exponent) {
    const mapped = SUPERSCRIPT_CHARS[ch]
    if (!mapped) return null
    out += mapped
  }
  return out
}

/**
 * Render a unit exponent however the model chose to write it.
 *
 * §A6 answers quote units from the dataset's own sidecar — `kg m-2`,
 * plain text — and the model has taken to re-setting them in LaTeX
 * (`m$^{-2}$`), which this chat has no math renderer for, so the markup
 * reached the user raw.
 *
 * Fixed here rather than with another prompt rule, on the evidence of
 * this phase: rules about how to write a value have failed repeatedly,
 * and the notation is a rendering concern anyway. Whatever the model
 * picks, the reader sees units.
 *
 * Deliberately narrow. Only an exponent is converted, and only when
 * every character of it maps; `$` pairs that are not wrapping one are
 * untouched, so prices survive.
 */
function renderUnitExponents(line: string): string {
  return line
    // kg m$^{-2}$ — LaTeX inline math around the exponent alone.
    .replace(/\$\^\{([^}]{1,4})\}\$/g, (m, exp) => toSuperscript(exp) ?? m)
    // $\text{kg m}^{-2}$ and friends: math delimiters wrapping a unit.
    .replace(/\$([^$\n]{1,24}?)\^\{([^}]{1,4})\}\$/g, (m, base, exp) => {
      const sup = toSuperscript(exp)
      return sup ? `${base}${sup}` : m
    })
    // Bare TeX exponents, no delimiters.
    .replace(/\^\{([^}]{1,4})\}/g, (m, exp) => toSuperscript(exp) ?? m)
    .replace(/\^(-?\d{1,3})(?![\w^])/g, (m, exp) => toSuperscript(exp) ?? m)
}

function renderMarkdownLite(html: string): string {
  const lines = html.split('\n')
  const out: string[] = []
  let inList = false

  for (const rawLine of lines) {
    let line = renderUnitExponents(rawLine).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    // Convert markdown links [text](url) → clickable <a> (new tab)
    line = line.replace(
      /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    )
    // Convert bare URLs that aren't already inside an <a> tag. Split on
    // existing anchors to avoid wrapping URLs that are already linked
    // (e.g. when the markdown link text itself is a URL).
    line = line.split(/(<a\s[^>]*>.*?<\/a>)/g).map((segment, i) => {
      // Odd indices are the captured <a>...</a> groups — pass through
      if (i % 2 === 1) return segment
      return segment.replace(
        /(https?:\/\/[^\s<)]+)/g,
        '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>',
      )
    }).join('')
    const bulletMatch = line.match(/^• (.+)$/)

    if (bulletMatch) {
      if (!inList) { inList = true; out.push('<ul>') }
      out.push(`<li>${bulletMatch[1]}</li>`)
    } else {
      if (inList) { inList = false; out.push('</ul>') }
      out.push(line === '' ? '<br>' : line + '<br>')
    }
  }
  if (inList) out.push('</ul>')
  return out.join('')
}

// --- Trigger / info-panel coordination ---

/**
 * The dataset prompt's height above the trigger, the distance
 * between their two `bottom`s in `chat.css` (8.25rem and 4rem).
 */
const PROMPT_ABOVE_TRIGGER = '4.25rem'

/**
 * Sit the chat trigger above the info panel when it is shown, and the
 * dataset prompt above the trigger. The prompt once stayed at its
 * fixed height, so an info panel taller than the collapsed one (one
 * expanded, or a data notice opened on first contact, which happens
 * as the prompt appears) put it over the panel's first lines.
 */
function updateTriggerForInfoPanel(): void {
  const trigger = document.getElementById('chat-trigger')
  const prompt = document.getElementById('chat-dataset-prompt')
  const infoPanel = document.getElementById('info-panel')
  if (!trigger || !infoPanel) return
  // Sit the chat trigger above the info panel whenever it's visible —
  // not just when expanded. The collapsed state (header + picker row)
  // still has measurable height that the trigger needs to clear.
  if (!infoPanel.classList.contains('hidden')) {
    const rect = infoPanel.getBoundingClientRect()
    if (rect.height > 0) {
      // From where the panel's top is, not from its height: a tour
      // lifts a noticed panel above its controls, and a trigger placed
      // by height alone sat under it. For a panel at its usual place,
      // 0.75rem up, the two agree.
      const floor = trigger.parentElement?.getBoundingClientRect().bottom ?? window.innerHeight
      const above = Math.max(0, floor - rect.top)
      trigger.style.bottom = `${above}px`
      if (prompt) {
        prompt.style.bottom = `calc(${above}px + ${PROMPT_ABOVE_TRIGGER} * var(--ui-scale))`
      }
      placeChatPanel(infoPanel.classList.contains('info-panel--noticed') ? rect : null)
      return
    }
  }
  trigger.style.bottom = ''
  if (prompt) prompt.style.bottom = ''
  placeChatPanel(null)
}

/** Gap between a data notice's panel and Orbit's panel above it, px. */
const CHAT_ABOVE_NOTICE_GAP = 8

/**
 * The least height, in rem at the UI scale, in which Orbit is still
 * usable: its header, its input and a few lines of reply.
 */
const CHAT_MIN_USABLE_REM = 10

/**
 * Orbit's panel shares the info panel's corner and normally covers it:
 * opening one collapses the other's details. A data notice must stay
 * on screen (`docs/DATA_DISCLAIMER_PLAN.md`), so while the info panel
 * shows one, Orbit's panel sits above the panel's top edge instead.
 * It stops short of the top row of controls, the privacy badge and
 * Help, as the noticed panel does (`--notice-panel-top-room` in
 * `data-notice.css`): run up to the top, its Close button sat under
 * Help on a phone turned sideways.
 *
 * At a desktop width the stylesheet stacks Orbit's panel above its own
 * button, which sits on the info panel's top edge, so where there is
 * room it clears the button too. The button's height is read from its
 * style rather than its box, since it is still hidden when a dataset's
 * first load places this. Where clearing the button would leave too
 * little room, it covers the button, as a phone's stylesheet always
 * does. Where even that leaves too little room to use Orbit in (a
 * phone turned sideways with the notice open, or a page zoomed to
 * 400 %), it opens where the stylesheet places it, over the info
 * panel, as it does with no notice: an Orbit too short to read helps
 * nobody, and the notice is back when it closes. Null puts it back
 * where the stylesheet places it.
 */
function placeChatPanel(noticePanel: DOMRect | null): void {
  const panel = document.getElementById('chat-panel')
  if (!panel) return
  const room = noticePanel ? roomAboveNotice(noticePanel.top) : null
  if (room === null) {
    panel.classList.remove('chat-panel--above-notice')
    panel.style.bottom = ''
    panel.style.maxHeight = ''
    return
  }
  panel.classList.add('chat-panel--above-notice')
  panel.style.bottom = `${Math.max(0, window.innerHeight - room)}px`
  panel.style.maxHeight =
    `min(var(--component-chat-panel-max-height), calc(${room}px - var(--notice-panel-top-room)))`
}

/**
 * How far from the top of the screen Orbit's panel can reach down to,
 * above a noticed info panel whose top is at `noticeTop`, or null where
 * that leaves too little room to use Orbit in (`placeChatPanel`).
 */
function roomAboveNotice(noticeTop: number): number | null {
  const rootStyle = getComputedStyle(document.documentElement)
  const rootPx = parseFloat(rootStyle.fontSize) || 16
  const scale = parseFloat(rootStyle.getPropertyValue('--ui-scale')) || 1
  // The same room `--notice-panel-top-room` keeps, less the notched
  // inset, which only lowers the answer's precision near the floor.
  const topRoom = Math.max(4 * rootPx * scale, 60)
  const usable = CHAT_MIN_USABLE_REM * rootPx * scale
  let room = noticeTop - CHAT_ABOVE_NOTICE_GAP
  if (room - topRoom < usable) return null
  const trigger = document.getElementById('chat-trigger')
  if (trigger && window.matchMedia('(min-width: 769px)').matches) {
    const triggerHeight = parseFloat(getComputedStyle(trigger).height) || 0
    if (room - triggerHeight - topRoom >= usable) room -= triggerHeight
  }
  return room
}

/**
 * Whether Orbit's panel, opened now, would cover a data notice: the
 * info panel shows one, and too little height is left above it, so
 * the panel would open over it (`placeChatPanel`). `orbit=open` asks
 * before opening, since no parameter may cover a notice
 * (`docs/DATA_DISCLAIMER_PLAN.md`, question 20); a visitor who opens
 * Orbit there still gets the panel, over the notice until they close
 * it. The panel is measured as it stands: one a tour has expanded,
 * which opening Orbit would collapse, reads as leaving less room than
 * it would, which errs toward the button.
 */
export function chatWouldCoverNotice(): boolean {
  const infoPanel = document.getElementById('info-panel')
  if (!infoPanel || infoPanel.classList.contains('hidden')) return false
  if (!infoPanel.classList.contains('info-panel--noticed')) return false
  const rect = infoPanel.getBoundingClientRect()
  return rect.height > 0 && roomAboveNotice(rect.top) === null
}

/**
 * Close Orbit where it now covers a data notice the visitor has just
 * opened. Above a short notice there can be room for Orbit, and none
 * once the notice opens, so the text the visitor asked to read would
 * open under it (`placeChatPanel`). Orbit gives way as it does when
 * the visitor opens the dataset's details: closed to its button, with
 * the conversation and any text in its input kept (an unsaved
 * settings form is not: closing Orbit closes it), and focus left on the
 * notice's button (`docs/DATA_DISCLAIMER_PLAN.md`, question 26).
 * Opening Orbit again over the notice is still the visitor's choice.
 * It says why it closed, since the visitor did not ask it to.
 *
 * The button is shown in an embed too, as `offerChat` shows it: an
 * embed without `chat=1` hides it, yet Orbit can be open there, from
 * `orbit=open` or a catalog embed's chat button, and closing it would
 * otherwise take it away with the conversation in it. (The dataset
 * prompt is not a way in there: it follows the button, `embedHidesChat`.)
 */
export function yieldToNotice(): void {
  if (!isOpen || !chatWouldCoverNotice()) return
  document.body.classList.add('embed-show-chat')
  showChatTrigger()
  hideChat(t('chat.announce.yielded', { button: t('chat.trigger.aria') }))
}

/**
 * Offer Orbit rather than open it: show its button, in an embed too
 * (where `chat=1` would otherwise be needed for it), and leave `query`
 * in its input for when the visitor opens it. What `orbit=open` does
 * where opening would cover a data notice (`chatWouldCoverNotice`).
 * The input is sized when the panel opens: measured while it is
 * hidden, it reads as nothing.
 *
 * The button is the one offer: the dataset prompt beside it ("Ask the
 * Docent about …") goes, as opening the panel would have sent it, so
 * a link makes one offer, and the prompt cannot replace the link's
 * question with its own. A screen reader hears of the offer, since
 * nothing else tells it Orbit was asked for and left closed, and
 * focus stays where it is: moving it to the button, which follows the
 * info panel, would start the visitor past the notice. `defer` says
 * when to speak; the page passes one that waits for the notice to be
 * said, so the offer is heard after it.
 *
 * `body.embed-show-chat` is added outside an embed too, where nothing
 * reads it (`embed.css`); the Orbit smoke check waits on it as the
 * sign that the link's request was offered. `yieldToNotice` adds it
 * too, but only from the notice's `onToggle`, which only a visitor's
 * press fires, so no page load does.
 */
export function offerChat(query?: string, defer: (say: () => void) => void = (say) => say()): void {
  if (!orbitAvailable) return
  document.body.classList.add('embed-show-chat')
  dismissDatasetPrompt()
  showChatTrigger()
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  if (input && query) input.value = query
  const button = t('chat.trigger.aria')
  const message = query
    ? t('chat.announce.offeredWithQuestion', { button })
    : t('chat.announce.offered', { button })
  // Checked again when said: by then Orbit may be open, or gone, or
  // its button hidden by a return to the globe's home view.
  defer(() => {
    const shown = document.getElementById('chat-trigger')?.classList.contains('visible')
    if (orbitAvailable && !isOpen && shown) callbacks?.announce(message)
  })
}

// --- Contextual dataset prompt ---

/** Show a contextual prompt nudging the user to ask about the loaded dataset. */
function showDatasetPrompt(dataset: Dataset): void {
  dismissDatasetPrompt()
  const el = document.getElementById('chat-dataset-prompt')
  if (!el) return
  el.textContent = t('chat.datasetPrompt.cta', { title: dataset.title })
  el.classList.remove('hidden')
  el.onclick = () => {
    dismissDatasetPrompt()
    // The prompt goes as Orbit opens, so there is nothing to hand focus
    // back to, and whatever focus was left on did not open it.
    openChatFrom(null)
    const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
    if (input) {
      input.value = t('chat.datasetPrompt.tellMe', { title: dataset.title })
      input.style.height = 'auto'
      input.style.height = Math.min(input.scrollHeight, 96) + 'px'
    }
  }
  datasetPromptTimer = setTimeout(() => dismissDatasetPrompt(), 8000)
}

/** Dismiss the dataset prompt banner and clear its auto-hide timer. */
function dismissDatasetPrompt(): void {
  if (datasetPromptTimer !== null) {
    clearTimeout(datasetPromptTimer)
    datasetPromptTimer = null
  }
  const el = document.getElementById('chat-dataset-prompt')
  if (el) el.classList.add('hidden')
}

let thinkingTimer: ReturnType<typeof setTimeout> | undefined

/** Show the typing indicator in the chat panel. Its dots say nothing to a
 *  screen reader, so a wait of more than a moment is announced. */
function showTyping(): void {
  clearTimeout(thinkingTimer)
  thinkingTimer = setTimeout(() => callbacks?.announce(t('chat.announce.thinking')), 1500)
  const el = document.getElementById('chat-typing')
  if (el) el.classList.remove('hidden')
}

/** Hide the typing indicator. */
function hideTyping(): void {
  clearTimeout(thinkingTimer)
  const el = document.getElementById('chat-typing')
  if (el) el.classList.add('hidden')
}

/** Scroll the chat message container to the bottom. */
function scrollToBottom(): void {
  const container = document.getElementById('chat-messages')
  // A visitor on a reply's notice line, which a redraw just handed back
  // to them (`keepingNoticeFocus`), keeps their place: scrolling to the
  // bottom would carry their focus out of view.
  if (!container || noticeHasFocus(container)) return
  requestAnimationFrame(() => {
    // Asked again in the frame: the visitor may have moved onto a
    // notice line since the scroll was queued.
    if (noticeHasFocus(container)) return
    container.scrollTop = container.scrollHeight
  })
}

// --- Feedback ---

/** Feedback-tag MessageKey lists. The visible label resolves through
 * t() at render time so a locale switch + reload picks up new copy
 * without redeploying. The English source label is also passed
 * through to the backend (as the keyword translators see) so the
 * server-side feedback table stores a stable English-key per tag
 * regardless of the user's locale. */
const FEEDBACK_TAGS_NEGATIVE: MessageKey[] = [
  'chat.feedback.tag.wrongDataset',
  'chat.feedback.tag.inaccurateInfo',
  'chat.feedback.tag.tooLong',
  'chat.feedback.tag.offTopic',
  'chat.feedback.tag.misunderstood',
]

const FEEDBACK_TAGS_POSITIVE: MessageKey[] = [
  'chat.feedback.tag.greatRecommendation',
  'chat.feedback.tag.clearExplanation',
  'chat.feedback.tag.learnedSomething',
  'chat.feedback.tag.goodLevelOfDetail',
  'chat.feedback.tag.helpedMeExplore',
]

/** Check if viewport is narrow (mobile). */
function isMobileViewport(): boolean {
  return window.matchMedia('(max-width: 768px)').matches
}

/** Attach click handlers to feedback buttons within a rendered message container. */
function wireFeedbackButtons(container: Element): void {
  container.querySelectorAll<HTMLElement>('.chat-feedback-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const rating = btn.dataset.feedback as FeedbackRating | undefined
      const msgId = btn.dataset.msgId
      const feedbackRow = btn.closest<HTMLElement>('.chat-feedback')
      if (!rating || !msgId || !feedbackRow || feedbackRow.dataset.feedbackSubmitted === 'true') return

      feedbackRow.dataset.feedbackSubmitted = 'true'

      // Disable all buttons to prevent duplicate submissions
      feedbackRow.querySelectorAll<HTMLButtonElement>('.chat-feedback-btn').forEach(b => {
        b.disabled = true
        b.classList.add('chat-feedback-disabled')
        b.setAttribute('aria-pressed', b === btn ? 'true' : 'false')
      })
      // Highlight the selected one (stays disabled)
      btn.classList.add('chat-feedback-rated')
      btn.classList.remove('chat-feedback-disabled')

      submitInlineRating(msgId, rating, btn as HTMLButtonElement)
    })
  })
}

/** Build the base feedback payload for a given message. */
function buildFeedbackPayload(messageId: string, rating: FeedbackRating): FeedbackPayload {
  const ratedMessage = messages.find(m => m.id === messageId)
  const ctx = ratedMessage?.llmContext

  const msgIndex = messages.findIndex(m => m.id === messageId)
  const precedingUserMsg = msgIndex > 0 ? messages[msgIndex - 1] : null
  const userMessage = precedingUserMsg?.role === 'user' ? precedingUserMsg.text : undefined

  const docentMessages = messages.filter(m => m.role === 'docent')
  const turnIndex = docentMessages.findIndex(m => m.id === messageId)

  return {
    rating,
    comment: '',
    messageId,
    messages: messages.map(m => ({ id: m.id, role: m.role, text: m.text, timestamp: m.timestamp })),
    datasetId: callbacks?.getCurrentDataset()?.id ?? null,
    timestamp: Date.now(),
    systemPrompt: ctx?.systemPrompt,
    modelConfig: ctx ? {
      model: ctx.model,
      readingLevel: ctx.readingLevel,
      visionEnabled: ctx.visionEnabled,
    } : undefined,
    isFallback: ctx ? ctx.fallback : undefined,
    userMessage,
    turnIndex: turnIndex >= 0 ? turnIndex : undefined,
    historyCompressed: ctx?.historyCompressed,
    actionClicks: actionClickMap.get(messageId),
  }
}

/** Submit a single-click inline rating to the server, then show expansion. */
async function submitInlineRating(messageId: string, rating: FeedbackRating, btn: HTMLButtonElement): Promise<void> {
  if (!ratingsEnabled) return
  const payload = buildFeedbackPayload(messageId, rating)

  try {
    const res = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Unknown error' }))
      throw new Error((err as { error?: string }).error ?? `HTTP ${res.status}`)
    }
    btn.classList.add('chat-feedback-success')
    emit({
      event_type: 'feedback',
      context: 'ai_response',
      kind: rating === 'thumbs-up' ? 'thumbs_up' : 'thumbs_down',
      status: 'ok',
      rating: rating === 'thumbs-up' ? 1 : -1,
    })
    if (rating === 'thumbs-down') {
      // Tier B correction signal — pairs with the Tier A
      // `feedback` envelope above. Dashboards can use this to
      // identify the rated turn cheaply (turn_index) without
      // joining to the feedback table.
      const docentMessages = messages.filter((m) => m.role === 'docent')
      const turnIndex = docentMessages.findIndex((m) => m.id === messageId)
      if (turnIndex >= 0) {
        emit({
          event_type: 'orbit_correction',
          signal: 'thumbs_down',
          turn_index: turnIndex,
        })
      }
    }
    // The node's answer can land while the rating is in flight. Ask for
    // nothing more then, and claim nothing: the follow-up sheet would
    // collect what the node discards, and on a phone it would open
    // over a chat whose rating buttons are already gone.
    if (!ratingsEnabled) return
    callbacks?.announce(t('chat.announce.feedbackSubmitted'))
    // Show optional expansion for richer feedback
    showFeedbackExpansion(messageId, rating, btn)
  } catch {
    // Re-enable buttons on failure so user can retry
    const feedbackRow = btn.closest<HTMLElement>('.chat-feedback')
    if (feedbackRow) delete feedbackRow.dataset.feedbackSubmitted
    feedbackRow?.querySelectorAll<HTMLButtonElement>('.chat-feedback-btn').forEach(b => {
      b.disabled = false
      b.classList.remove('chat-feedback-disabled', 'chat-feedback-rated')
      b.removeAttribute('aria-pressed')
    })
    emit({
      event_type: 'feedback',
      context: 'ai_response',
      kind: rating === 'thumbs-up' ? 'thumbs_up' : 'thumbs_down',
      status: 'error',
      rating: rating === 'thumbs-up' ? 1 : -1,
    })
    callbacks?.announce(t('chat.announce.feedbackFailed'))
  }
}

/** Show the inline "tell us more" expansion (or bottom sheet on mobile). */
function showFeedbackExpansion(messageId: string, rating: FeedbackRating, btn: HTMLElement): void {
  // Remove any existing expansion
  dismissFeedbackExpansion()

  const isPositive = rating === 'thumbs-up'
  const placeholder = t(isPositive ? 'chat.feedback.placeholder.positive' : 'chat.feedback.placeholder.negative')
  const tags = isPositive ? FEEDBACK_TAGS_POSITIVE : FEEDBACK_TAGS_NEGATIVE

  // data-tag stores the canonical English label (server-side stable),
  // while the visible button text uses t() so it reflects the user's locale.
  const tagsHtml = tags.map(key => {
    const englishLabel = enMessages[key as keyof typeof enMessages] ?? key
    return `<button class="chat-feedback-tag" aria-pressed="false" data-tag="${escapeAttr(englishLabel)}">${escapeHtml(t(key))}</button>`
  }).join('')

  const expansionHtml = `
    <div class="chat-feedback-tags">${tagsHtml}</div>
    <textarea class="chat-feedback-comment" placeholder="${escapeAttr(placeholder)}" rows="2"></textarea>
    <div class="chat-feedback-expand-actions">
      <button class="chat-feedback-send">${escapeHtml(t('chat.feedback.send'))}</button>
      <button class="chat-feedback-dismiss" aria-label="${escapeAttr(t('chat.feedback.dismiss'))}">${escapeHtml(t('chat.feedback.dismiss'))}</button>
    </div>
  `

  const useMobile = isMobileViewport()

  if (useMobile) {
    // Bottom sheet anchored to chat panel
    const panel = document.getElementById('chat-panel')
    if (!panel) return
    const sheet = document.createElement('div')
    sheet.className = 'chat-feedback-sheet'
    sheet.id = 'chat-feedback-expansion'
    sheet.setAttribute('role', 'region')
    sheet.setAttribute('aria-label', t('chat.feedback.sheetAria'))
    sheet.dataset.messageId = messageId
    sheet.dataset.rating = rating
    sheet.innerHTML = `<div class="chat-feedback-sheet-handle" aria-hidden="true"></div>${expansionHtml}`
    panel.appendChild(sheet)
    // Trigger slide-up animation
    requestAnimationFrame(() => sheet.classList.add('chat-feedback-sheet-open'))
  } else {
    // Inline expansion below the message
    const msgEl = btn.closest('.chat-msg')
    if (!msgEl) return
    const expand = document.createElement('div')
    expand.className = 'chat-feedback-expand'
    expand.id = 'chat-feedback-expansion'
    expand.setAttribute('role', 'region')
    expand.setAttribute('aria-label', t('chat.feedback.sheetAria'))
    expand.dataset.messageId = messageId
    expand.dataset.rating = rating
    expand.innerHTML = expansionHtml
    msgEl.after(expand)
  }

  // Wire events
  const expansion = document.getElementById('chat-feedback-expansion')!
  wireExpansionEvents(expansion, messageId, rating)

  // Focus the first tag for keyboard users
  const firstTag = expansion.querySelector<HTMLElement>('.chat-feedback-tag')
  firstTag?.focus()
}

/** Wire up tag toggles, send, dismiss, and keyboard events on the expansion. */
function wireExpansionEvents(expansion: HTMLElement, messageId: string, rating: FeedbackRating): void {
  // Tag toggles
  expansion.querySelectorAll<HTMLElement>('.chat-feedback-tag').forEach(tag => {
    tag.addEventListener('click', () => {
      const pressed = tag.getAttribute('aria-pressed') === 'true'
      tag.setAttribute('aria-pressed', String(!pressed))
      tag.classList.toggle('chat-feedback-tag-selected', !pressed)
    })
  })

  // Send button
  expansion.querySelector('.chat-feedback-send')?.addEventListener('click', () => {
    submitFeedbackUpdate(expansion, messageId, rating)
  })

  // Dismiss button
  expansion.querySelector('.chat-feedback-dismiss')?.addEventListener('click', () => {
    dismissFeedbackExpansion()
  })

  // Escape key
  expansion.addEventListener('keydown', (e: Event) => {
    if ((e as KeyboardEvent).key === 'Escape') {
      dismissFeedbackExpansion()
    }
  })
}

/** Collect tags and comment from expansion, submit update to server. */
async function submitFeedbackUpdate(expansion: HTMLElement, messageId: string, rating: FeedbackRating): Promise<void> {
  if (!ratingsEnabled) { dismissFeedbackExpansion(); return }
  const tags: string[] = []
  expansion.querySelectorAll<HTMLElement>('.chat-feedback-tag[aria-pressed="true"]').forEach(tag => {
    if (tag.dataset.tag) tags.push(tag.dataset.tag)
  })
  const comment = (expansion.querySelector('.chat-feedback-comment') as HTMLTextAreaElement | null)?.value.trim() ?? ''

  if (!tags.length && !comment) {
    dismissFeedbackExpansion()
    return
  }

  const sendBtn = expansion.querySelector('.chat-feedback-send') as HTMLButtonElement | null
  if (sendBtn) sendBtn.disabled = true

  const payload = buildFeedbackPayload(messageId, rating)
  payload.comment = comment
  payload.tags = tags

  try {
    const res = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Unknown error' }))
      throw new Error((err as { error?: string }).error ?? `HTTP ${res.status}`)
    }
    callbacks?.announce(t('chat.announce.feedbackExtra'))
    dismissFeedbackExpansion()
  } catch {
    if (sendBtn) sendBtn.disabled = false
  }
}

/** Remove the feedback expansion or bottom sheet. */
function dismissFeedbackExpansion(): void {
  const el = document.getElementById('chat-feedback-expansion')
  if (!el) return
  if (el.classList.contains('chat-feedback-sheet')) {
    el.classList.remove('chat-feedback-sheet-open')
    el.addEventListener('transitionend', () => el.remove(), { once: true })
    // Fallback removal if transition doesn't fire
    setTimeout(() => el.remove(), 350)
  } else {
    el.remove()
  }
}

/**
 * Submit feedback programmatically (for testing).
 */
export function submitFeedback(messageId: string, rating: FeedbackRating): void {
  const btn = document.querySelector(`[data-feedback="${rating}"][data-msg-id="${messageId}"]`) as HTMLElement | null
  btn?.click()
}

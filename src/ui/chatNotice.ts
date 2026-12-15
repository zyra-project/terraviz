// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Orbit's data notice caveat (`docs/DATA_DISCLAIMER_PLAN.md`, Phase 3):
 * a line the app draws under any reply that offers, loads or measures
 * a dataset carrying an operator's notice.
 *
 * Drawn by the app, never asked of the model. A model told to add a
 * caveat sometimes does not; this line is there whenever the reply's
 * actions name a noticed dataset, on the local engine's replies too,
 * so it survives a disabled LLM and quota exhaustion. And the
 * operator's words (a peer's, once Phase 2 carries mirrored notices)
 * stay out of the prompt, where they would be external content in
 * model input: CONTRIBUTING.md §LLM Integrations.
 *
 * Which datasets a reply names is read from what the app itself put on
 * the reply, never from its prose: each Load and Load frame button, the
 * dataset the frame of a measurement card came from (`datasetId`, from
 * the frame's own options rather than from app state, for the reason
 * the card's `dataset` is), and `noticeDatasetIds`, which keeps the
 * ones no action names: a dataset the reply loaded by itself, and those
 * whose actions the chat removed when the visitor pressed Load. A reply
 * that only talks about a dataset gets no line. A "Loaded" badge is a
 * load action too, so its dataset gets one although the strip is
 * already showing that notice: saying it twice is the cheaper error.
 *
 * Each wording gets one line, naming the datasets that carry it, the
 * way the strip names a notice that is not the header's ("RESEARCH
 * PURPOSES ONLY · for HRRR Smoke"), with the same words, so nothing
 * new needs translating. Wordings are compared whole
 * (`wordingIdentity`), never by their short key, so two that share a
 * key are never drawn as one. The line is a disclosure button, as the
 * strip's is, and opens the full text **in the reply**, not the strip
 * the plan first described: an offered dataset is not on the globe, so
 * the strip holds no notice for it, and opening the strip under Orbit
 * is exactly what closes Orbit where there is no room for both
 * (question 26). The text is the operator's, verbatim, with its own
 * language and direction. It opens inside the chat's `role="log"`, so
 * a screen reader reads it out as it opens, which is what the press
 * asked for; with Speak replies aloud on, Orbit's voice reads it too
 * (`noticeSentences`, and `readNoticeAloud` in `chatUI.ts`, through
 * `wireChatNotices`'s `onToggle`).
 *
 * The chat redraws its messages wholesale, so which lines are open is
 * kept here, by reply and wording; focus on a line's button is put
 * back across a redraw (`keepingNoticeFocus`); and while a reply
 * streams, its block is replaced only when it changed
 * (`replaceNoticeBlock`), since replacing it on every token re-added it
 * to the live region, refocused a focused button, and dropped a press
 * that spanned the swap.
 */

import type { ChatMessage, Dataset } from '../types'
import type { DataNotice } from '../types/data-notice'
import { t } from '../i18n'
import {
  datasetPhraseNodes,
  forDatasetText,
  noticeIcon,
  noticeLabel,
  noticeLabelElement,
  operatorText,
  wordingIdentity,
} from './dataNoticeUI'

/** One wording under a reply, with the datasets that carry it. */
export interface ChatNoticeGroup {
  /** `wordingIdentity`: the same wording is one line. */
  key: string
  notice: DataNotice
  titles: string[]
}

/** What a reply's notice lines are drawn from. */
export type ChatNoticeSource = Pick<ChatMessage, 'actions' | 'noticeDatasetIds'>

/** What the lines need of a dataset. */
export type ChatNoticeDataset = Pick<Dataset, 'title' | 'dataNotice'>

const BLOCK_CLASS = 'chat-notices'
const TOGGLE_CLASS = 'chat-notice-toggle'

/** Lines a visitor opened, by `openKey`. */
const expanded = new Set<string>()

/** Logs already listening, so a second `initChatUI` cannot add a second
 *  listener, which would toggle every press twice and never open. */
const wired = new WeakSet<HTMLElement>()

/**
 * The datasets a reply offers, loads or measures, in the order the
 * reply names them, each once.
 */
export function noticedDatasetIds(msg: ChatNoticeSource): string[] {
  const ids: string[] = []
  const add = (id: string | undefined) => {
    if (id && !ids.includes(id)) ids.push(id)
  }
  for (const id of msg.noticeDatasetIds ?? []) add(id)
  for (const action of msg.actions ?? []) {
    if (action.type === 'load-dataset' || action.type === 'load-frame') add(action.datasetId)
    else if (action.type === 'measurement') add(action.datasetId)
  }
  return ids
}

/**
 * The reply's notices, a group per wording, in the order their first
 * dataset comes. A dataset the catalog no longer has, or one without a
 * notice, adds nothing.
 */
export function chatNoticeGroups(
  msg: ChatNoticeSource,
  lookup: (id: string) => ChatNoticeDataset | null | undefined,
): ChatNoticeGroup[] {
  const groups = new Map<string, ChatNoticeGroup>()
  for (const id of noticedDatasetIds(msg)) {
    const dataset = lookup(id)
    const notice = dataset?.dataNotice
    if (!dataset || !notice) continue
    const key = wordingIdentity(notice)
    const group = groups.get(key)
    if (!group) groups.set(key, { key, notice, titles: [dataset.title] })
    else if (!group.titles.includes(dataset.title)) group.titles.push(dataset.title)
  }
  return [...groups.values()]
}

/** Whether a line is open: kept by its reply and its whole wording. */
function openKey(msgId: string, key: string): string {
  return `${msgId}\u0000${key}`
}

/**
 * The button's name, set whole as the strip's is (`nameButton` in
 * `dataNoticeUI.ts`), with the visible words in it, in order (WCAG
 * 2.5.3): "RESEARCH PURPOSES ONLY, for HRRR Smoke. Read full notice".
 * A name is one string in one language, so the label's own `lang`
 * does not reach it; the visible label and the opened text keep it.
 */
function buttonName(group: ChatNoticeGroup, open: boolean): string {
  const action = open ? t('dataNotice.toggle.hide') : t('dataNotice.toggle.show')
  return `${shortNotice(group)}${t('dataNotice.nameSeparator')}${action}`
}

/** The notice's short version: its label and the datasets it is for,
 *  "RESEARCH PURPOSES ONLY, for HRRR Smoke". */
function shortNotice(group: ChatNoticeGroup): string {
  return `${noticeLabel(group.notice)}${t('dataNotice.listSeparator')}${forDatasetText(group.titles)}`
}

/**
 * What Orbit's voice says for a line: its short version, marked as a
 * notice so it is not heard as more of the answer ("Please note:
 * RESEARCH PURPOSES ONLY, for HRRR Smoke."). The operator's full text
 * is not read after an answer: a voice reading a paragraph of
 * conditions after every answer would be talked over or switched off,
 * and the line holds it for anyone who wants it, read aloud when they
 * open it (`noticeSentences`). Spoken as written, not through the
 * reply's spoken-form projection, which rewrites markdown and acronyms
 * and would rewrite the operator's label with them.
 */
export function spokenNotice(group: ChatNoticeGroup): string {
  return t('dataNotice.spokenInChat', { notice: shortNotice(group) })
}

/**
 * Said once after a reply's spoken notices: where the full text is,
 * naming the line's button by its visible words, so a listener who
 * was not looking knows what to look for, and a voice-control user
 * what to say.
 */
export function spokenNoticeWhere(): string {
  return t('dataNotice.spokenWhere', { action: t('dataNotice.toggle.show') })
}

/**
 * The reply's notice lines as markup, or `''` when it has none. Built
 * as elements and serialised, so the operator's words and the titles
 * are text and cannot become markup.
 */
export function chatNoticesHtml(msgId: string, groups: readonly ChatNoticeGroup[], doc: Document = document): string {
  if (groups.length === 0) return ''
  const root = doc.createElement('div')
  root.className = BLOCK_CLASS
  groups.forEach((group, i) => {
    const open = expanded.has(openKey(msgId, group.key))
    const textId = `chat-notice-${msgId}-${i}`

    const line = doc.createElement('div')
    line.className = 'chat-notice'

    const button = doc.createElement('button')
    button.type = 'button'
    button.className = TOGGLE_CLASS
    button.dataset.noticeMsg = msgId
    button.dataset.noticeIndex = String(i)
    button.setAttribute('aria-expanded', String(open))
    button.setAttribute('aria-controls', textId)
    button.setAttribute('aria-label', buttonName(group, open))

    const words = doc.createElement('span')
    words.className = 'chat-notice-words'
    const dataset = doc.createElement('span')
    dataset.className = 'chat-notice-dataset'
    const sep = doc.createElement('span')
    sep.setAttribute('aria-hidden', 'true')
    sep.textContent = '· '
    dataset.append(sep, ...datasetPhraseNodes(doc, group.titles))

    // The action flows after the words rather than in a column of its
    // own, so at large text sizes it moves to the next line instead of
    // squeezing the label into a column a few letters wide.
    const action = doc.createElement('span')
    action.className = 'chat-notice-action'
    action.textContent = open ? t('dataNotice.toggle.hide') : t('dataNotice.toggle.show')
    words.append(noticeLabelElement(doc, group.notice), ' ', dataset, ' ', action)

    button.append(noticeIcon(group.notice.icon, doc), words)

    // The rule beside the text follows the reply's direction, so it sits
    // on the same edge as the button's bar; the operator's words inside
    // carry their own language and direction.
    const text = doc.createElement('div')
    text.className = 'data-notice-card-text chat-notice-text'
    text.id = textId
    text.hidden = !open
    text.append(operatorText(doc, 'p', 'chat-notice-body', group.notice.text, group.notice.lang))

    line.append(button, text)
    root.append(line)
  })
  return root.outerHTML
}

/**
 * The longest piece of a notice handed to a voice at once, in UTF-16
 * units: well under the cloud voice's 2,000 a request
 * (`MAX_TTS_CHARS`), which refuses a longer one outright, and shorter
 * than a paragraph for a browser voice that can stop part way through
 * a long utterance (Chrome's; whether 300 is short enough for it at the
 * slowest speaking rate is unchecked). A peer's notice has no length
 * bound (`parseDataNoticeForReader`), so one sentence can outrun both.
 */
export const SPOKEN_PIECE_MAX = 300

/** The part of `Intl.Segmenter` used here; the project's TypeScript
 *  library predates it. */
type GraphemeSegmenter = new (locale?: string, options?: { granularity: 'grapheme' }) => {
  segment(input: string): Iterable<{ index: number }>
}

/** The last place at or before `max` where `text` may be cut without
 *  splitting a character as a reader sees it (a letter and its marks,
 *  an emoji and its parts). */
function graphemeCut(text: string, max: number): number {
  const Segmenter = (Intl as unknown as { Segmenter?: GraphemeSegmenter }).Segmenter
  if (typeof Segmenter === 'function') {
    let cut = 0
    for (const { index } of new Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
      if (index > max) break
      cut = index
    }
    if (cut > 0) return cut
  }
  // Without a segmenter, at least never between a surrogate pair's halves.
  const code = text.charCodeAt(max - 1)
  return code >= 0xd800 && code <= 0xdbff ? max - 1 : max
}

/** After the last clause mark (comma, semicolon, colon, dash, and their
 *  Arabic and East Asian forms) that a space or the end follows. */
const CLAUSE_END = /[,;:\u2013\u2014\u060C\u061B\u3001\uFF0C\uFF1B\uFF1A](?=\s|$)/g

/** Where to cut `head`, the text that fits a piece: after its last
 *  clause mark in the second half, where a voice already pauses, so the
 *  break sounds meant; else at its last space, never a no-break one,
 *  which holds a number together ("10 000 km²"); else 0. */
function pieceCut(head: string): number {
  let clause = 0
  for (const match of head.matchAll(CLAUSE_END)) clause = (match.index ?? 0) + 1
  if (clause > head.length / 2) return clause
  const space = head.search(/[^\S\u00A0\u2007\u202F][\S\u00A0\u2007\u202F]*$/)
  return space > 0 ? space : 0
}

/** `sentence` in pieces of at most `SPOKEN_PIECE_MAX`, verbatim: cut
 *  after a clause mark or at a space (`pieceCut`), or, in a script
 *  written without either, at the last whole character that fits. Each
 *  piece is spoken as an utterance of its own, so a voice ends it as it
 *  would a sentence. */
function spokenPieces(sentence: string): string[] {
  const pieces: string[] = []
  let rest = sentence
  while (rest.length > SPOKEN_PIECE_MAX) {
    const found = pieceCut(rest.slice(0, SPOKEN_PIECE_MAX + 1))
    const cut = found > 0 ? found : graphemeCut(rest, SPOKEN_PIECE_MAX)
    pieces.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) pieces.push(rest)
  return pieces
}

/**
 * The operator's full text in sentences, for Orbit's voice to read one
 * after another when a visitor opens its line. As written, not through
 * the reply's spoken-form projection, which rewrites markdown and
 * acronyms and would rewrite the operator's words with them. Broken
 * after a full stop, question or exclamation mark and the space after
 * it (the Arabic question mark, the Urdu full stop and the Devanagari
 * danda among them), after the Chinese and Japanese ones, which take no
 * space, and at line breaks; a sentence at a time, because a voice
 * handed a long paragraph whole can stop part way through (Chrome's
 * does). A full stop inside an abbreviation ("U.S. Government") breaks
 * there too, which only shortens a piece. A sentence longer than
 * `SPOKEN_PIECE_MAX` is cut into pieces that fit.
 */
export function noticeSentences(text: string): string[] {
  return text
    .replace(/([.!?\u061F\u06D4\u0964\u0965])\s+/g, '$1\n')
    .replace(/([\u3002\uFF01\uFF0E\uFF1F])\s*/g, '$1\n')
    .split(/\n+/)
    .map(sentence => sentence.trim())
    .filter(Boolean)
    .flatMap(spokenPieces)
}

/** A reply's groups as they are now, for a pressed line. */
type GroupsFor = (msgId: string) => readonly ChatNoticeGroup[]

/** Told of each line a press opens or closes, after it has. `line`
 *  names the pressed line (its reply and wording), the same on every
 *  press of it, so a listener can tell two replies' lines for one
 *  notice apart. */
type OnToggle = (group: ChatNoticeGroup, open: boolean, line: string) => void

/**
 * Opens and closes the lines in `container` by one listener on the
 * container, so it outlives every redraw. Wiring the same container
 * again does nothing. `onToggle` hears each press, in the press's own
 * task, so speech it starts counts as the press's on a browser that
 * needs a gesture for it (iOS Safari).
 */
export function wireChatNotices(container: HTMLElement, groupsFor: GroupsFor, onToggle?: OnToggle): void {
  if (wired.has(container)) return
  wired.add(container)
  container.addEventListener('click', (event) => {
    const target = event.target as Element | null
    const button = target?.closest?.(`.${TOGGLE_CLASS}`) as HTMLButtonElement | null
    if (!button || !container.contains(button)) return
    const msgId = button.dataset.noticeMsg
    const group = msgId === undefined ? undefined : groupsFor(msgId)[Number(button.dataset.noticeIndex)]
    if (msgId === undefined || !group) return
    const key = openKey(msgId, group.key)
    const open = !expanded.has(key)
    if (open) expanded.add(key)
    else expanded.delete(key)

    button.setAttribute('aria-expanded', String(open))
    button.setAttribute('aria-label', buttonName(group, open))
    const action = button.querySelector('.chat-notice-action')
    if (action) action.textContent = open ? t('dataNotice.toggle.hide') : t('dataNotice.toggle.show')
    const text = button.closest('.chat-notice')?.querySelector<HTMLElement>('.chat-notice-text')
    if (text) text.hidden = !open
    onToggle?.(group, open, key)
  })
}

/** Where focus is, if on a notice button inside `container`. */
function focusedLine(container: Element): { msg: string; index: string } | null {
  const active = container.ownerDocument.activeElement
  if (!(active instanceof HTMLElement) || !active.classList.contains(TOGGLE_CLASS) || !container.contains(active)) return null
  const { noticeMsg, noticeIndex } = active.dataset
  return noticeMsg !== undefined && noticeIndex !== undefined ? { msg: noticeMsg, index: noticeIndex } : null
}

/**
 * Runs a redraw of `container` and puts focus back on the notice
 * button that had it, which the redraw replaced, without scrolling to
 * it. Without it a visitor who had just opened a notice when the next
 * reply finished would fall to the page. Says whether it put focus
 * back, so the chat can leave the scroll where the visitor is.
 */
export function keepingNoticeFocus(container: Element, redraw: () => void): boolean {
  const focused = focusedLine(container)
  redraw()
  if (!focused) return false
  const again = container.querySelector<HTMLElement>(
    `.${TOGGLE_CLASS}[data-notice-msg="${CSS.escape(focused.msg)}"][data-notice-index="${CSS.escape(focused.index)}"]`,
  )
  if (!again) return false
  again.focus({ preventScroll: true })
  return true
}

/**
 * Puts `html` in place of the message's notice block, last in the
 * message, unless the block there already serialises to it. For a
 * reply still streaming, whose message is redrawn on every token.
 * Compared as serialised markup rather than remembered, so a block a
 * full redraw drew is recognised too; a press keeps the two equal,
 * since it changes the block and the open set together.
 */
export function replaceNoticeBlock(msgEl: Element, html: string): void {
  const existing = msgEl.querySelector(`:scope > .${BLOCK_CLASS}`)
  if (existing ? existing.outerHTML === html : !html) return
  keepingNoticeFocus(msgEl, () => {
    existing?.remove()
    if (html) msgEl.insertAdjacentHTML('beforeend', html)
  })
}

/** Whether focus is on a notice line inside `container`: the chat then
 *  leaves the scroll where the visitor is. */
export function noticeHasFocus(container: Element): boolean {
  const active = container.ownerDocument.activeElement
  return active instanceof Element && container.contains(active) && active.closest('.chat-notice') !== null
}

/** Forgets which lines are open: a cleared chat, and tests. */
export function resetChatNotices(): void {
  expanded.clear()
}

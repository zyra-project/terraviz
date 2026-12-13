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
 * the reply, never from its prose: each Load and Load frame button, a
 * dataset the reply loaded by itself (`autoLoadedDatasetId`), and the
 * dataset a measurement card's frame came from (`datasetId`, from the
 * frame's own options rather than from app state, for the reason the
 * card's `dataset` is). A reply that only talks about a dataset gets no
 * line. A "Loaded" badge is a load action too, so its dataset gets one
 * although the strip is already showing that notice: saying it twice
 * is the cheaper error.
 *
 * Each wording gets one line, naming the datasets that carry it, the
 * way the strip names a notice that is not the header's ("RESEARCH
 * PURPOSES ONLY · for HRRR Smoke"), with the same words, so nothing
 * new needs translating. The line is a disclosure button, as the
 * strip's is, and opens the full text **in the reply**, not the strip
 * the plan first described: an offered dataset is not on the globe, so
 * the strip holds no notice for it, and opening the strip under Orbit
 * is exactly what closes Orbit where there is no room for both
 * (question 26). The text is the operator's, verbatim, with its own
 * language and direction.
 *
 * The chat redraws its messages wholesale, so which lines are open is
 * kept here, by reply and wording, and so is focus on a line's button
 * across a redraw (`keepingNoticeFocus`).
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
  noticeWordingKey,
  operatorText,
} from './dataNoticeUI'

/** One wording under a reply, with the datasets that carry it. */
export interface ChatNoticeGroup {
  /** `noticeWordingKey`: the same wording is one line. */
  key: string
  notice: DataNotice
  titles: string[]
}

/** What a reply's notice lines are drawn from. */
export type ChatNoticeSource = Pick<ChatMessage, 'actions' | 'autoLoadedDatasetId'>

/** What the lines need of a dataset. */
export type ChatNoticeDataset = Pick<Dataset, 'title' | 'dataNotice'>

const TOGGLE_CLASS = 'chat-notice-toggle'

/** Lines a visitor opened, by `lineId`. */
const expanded = new Set<string>()

/**
 * The datasets a reply offers, loads or measures, in the order the
 * reply names them, each once.
 */
export function noticedDatasetIds(msg: ChatNoticeSource): string[] {
  const ids: string[] = []
  const add = (id: string | undefined) => {
    if (id && !ids.includes(id)) ids.push(id)
  }
  add(msg.autoLoadedDatasetId)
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
    const key = noticeWordingKey(notice)
    const group = groups.get(key)
    if (!group) groups.set(key, { key, notice, titles: [dataset.title] })
    else if (!group.titles.includes(dataset.title)) group.titles.push(dataset.title)
  }
  return [...groups.values()]
}

/** A line's identity: its reply and its wording. */
function lineId(msgId: string, key: string): string {
  return `${msgId}:${key}`
}

/**
 * The button's name, set whole as the strip's is (`nameButton` in
 * `dataNoticeUI.ts`), with the visible words in it, in order (WCAG
 * 2.5.3): "RESEARCH PURPOSES ONLY, for HRRR Smoke. Read full notice".
 */
function buttonName(group: ChatNoticeGroup, open: boolean): string {
  const lead = `${noticeLabel(group.notice)}${t('dataNotice.listSeparator')}${forDatasetText(group.titles)}`
  const action = open ? t('dataNotice.toggle.hide') : t('dataNotice.toggle.show')
  return `${lead}${t('dataNotice.nameSeparator')}${action}`
}

/**
 * The reply's notice lines as markup, or `''` when it has none. Built
 * as elements and serialised, so the operator's words and the titles
 * are text and cannot become markup.
 */
export function chatNoticesHtml(msgId: string, groups: readonly ChatNoticeGroup[], doc: Document = document): string {
  if (groups.length === 0) return ''
  const root = doc.createElement('div')
  root.className = 'chat-notices'
  groups.forEach((group, i) => {
    const id = lineId(msgId, group.key)
    const open = expanded.has(id)
    const textId = `chat-notice-${msgId}-${i}`

    const line = doc.createElement('div')
    line.className = 'chat-notice'

    const button = doc.createElement('button')
    button.type = 'button'
    button.className = TOGGLE_CLASS
    button.dataset.noticeId = id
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
    words.append(noticeLabelElement(doc, group.notice), ' ', dataset)

    const action = doc.createElement('span')
    action.className = 'chat-notice-action'
    action.textContent = open ? t('dataNotice.toggle.hide') : t('dataNotice.toggle.show')

    button.append(noticeIcon(group.notice.icon, doc), words, action)

    const text = operatorText(doc, 'p', 'data-notice-card-text chat-notice-text', group.notice.text, group.notice.lang)
    text.id = textId
    text.hidden = !open

    line.append(button, text)
    root.append(line)
  })
  return root.outerHTML
}

/** The groups a drawn line was built from, so a press can rename it. */
type GroupsFor = (msgId: string) => readonly ChatNoticeGroup[]

/**
 * Opens and closes the lines in `container` by one listener on the
 * container, so it outlives every redraw. `groupsFor` answers a reply's
 * groups as they are now, for the button's new name.
 */
export function wireChatNotices(container: HTMLElement, groupsFor: GroupsFor): void {
  container.addEventListener('click', (event) => {
    const target = event.target as Element | null
    const button = target?.closest?.(`.${TOGGLE_CLASS}`) as HTMLButtonElement | null
    if (!button || !container.contains(button)) return
    const id = button.dataset.noticeId
    if (!id) return
    const open = !expanded.has(id)
    if (open) expanded.add(id)
    else expanded.delete(id)

    button.setAttribute('aria-expanded', String(open))
    const action = button.querySelector('.chat-notice-action')
    if (action) action.textContent = open ? t('dataNotice.toggle.hide') : t('dataNotice.toggle.show')
    const textId = button.getAttribute('aria-controls')
    const text = textId ? button.ownerDocument.getElementById(textId) : null
    if (text) text.hidden = !open

    const msgId = id.slice(0, id.lastIndexOf(':'))
    const key = id.slice(id.lastIndexOf(':') + 1)
    const group = groupsFor(msgId).find(g => g.key === key)
    if (group) button.setAttribute('aria-label', buttonName(group, open))
  })
}

/**
 * Runs a redraw of `container` and puts focus back on the notice
 * button that had it, which the redraw replaced. Without it a visitor
 * who had just opened a notice when the next reply finished would
 * fall to the page.
 */
export function keepingNoticeFocus(container: ParentNode, redraw: () => void): void {
  const active = (container as Node).ownerDocument?.activeElement ?? null
  const focused = active instanceof HTMLElement && active.classList.contains(TOGGLE_CLASS) && container.contains(active)
    ? active.dataset.noticeId ?? null
    : null
  redraw()
  if (!focused) return
  const again = container.querySelector<HTMLElement>(`.${TOGGLE_CLASS}[data-notice-id="${CSS.escape(focused)}"]`)
  again?.focus()
}

/** Forgets which lines are open: a cleared chat, and tests. */
export function resetChatNotices(): void {
  expanded.clear()
}

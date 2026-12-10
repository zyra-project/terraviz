// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The data notice strip (`docs/DATA_DISCLAIMER_PLAN.md`, "The notice
 * strip" and Phase 1b): a slim row, the first child of `#info-panel`,
 * that shows the operator's notice for every dataset on screen that
 * carries one, with its full text one activation away.
 *
 * **One button, never replaced.** The whole row is a disclosure
 * button holding the icon, the operator's label, the panels it covers
 * and "Read full notice". Its accessible name is set whole, in the
 * order the words are shown ("RESEARCH PURPOSES ONLY, panels 2 and 3.
 * Read full notice"), so the visible text is in the name (WCAG 2.5.3);
 * with the header hidden, the dataset follows the panels. The plan put
 * the label beside a separate toggle. Inside the button, it needs no
 * second tab stop and no repeat of the label in the name. The button
 * is built once and only its contents change, so a repaint while it
 * has focus keeps focus where it was: the strip never moves focus.
 *
 * **What is shown.** A notice is shown while **any** visible panel's
 * dataset carries one, not only the panel the info panel describes
 * ("Multi-globe layouts"). Panels sharing a wording are grouped and
 * named ("panels 2 and 3"), one group a line, and each group's full
 * text sits under its label when expanded.
 *
 * **First contact.** The strip opens expanded when this browser has not
 * seen one of its wordings (label, text and language, hashed), and is
 * compact after that. What has been seen is kept in `localStorage`,
 * with an in-memory copy for the page, so storage that cannot be
 * written means expanded once per page load. That errs toward showing
 * the notice, the opposite of the privacy banner, which treats
 * unwritable storage as seen so as not to nag.
 *
 * **Announcement.** When a dataset with a notice comes on screen, its
 * notice is said once per wording per page in full ("HRRR Smoke has a
 * notice: …"), and after that by its label alone, through
 * the app-wide announcer; a repaint says nothing. While the loading
 * screen is up the page holds it, and says it as the screen fades, in
 * the frame the first-launch privacy notice is said in, and only for
 * a dataset still on screen.
 *
 * **One way to hide the info panel.** The strip is the panel's child,
 * so anything that hides the panel hides the notice. Every caller goes
 * through {@link effectiveInfoPanelMode} and {@link applyInfoPanelMode}:
 * a request to hide the panel becomes `strip` while a visible panel's
 * dataset carries a notice. `dataNoticeUI.test.ts` fails on any other
 * code that hides `#info-panel`.
 *
 * The operator's label and text are written with `textContent`, carry
 * the notice's own `lang` (`""` when it has none) and a direction from
 * {@link noticeDirection} (`rtl` for a right-to-left script, else
 * `auto`), and are never translated or cut. In an announcement they
 * are a run in their own language. The app's own words go through `t()`.
 */

import type { DataNotice, DataNoticeIcon } from '../types/data-notice'
import { interpolate, plural, t } from '../i18n'
import { formatList, formatNumber } from '../i18n/format'
import { announcePolite, publishLayoutPx, type Announcement, type AnnouncementPart } from './domUtils'

/** How the info panel is shown: the whole panel, the notice strip
 *  alone, or nothing. */
export type InfoPanelMode = 'full' | 'strip' | 'hidden'

/** A visible panel's dataset that carries a notice. */
export interface PanelNotice {
  /** Zero-based panel slot. */
  slot: number
  datasetId: string
  title: string
  notice: DataNotice
}

/** Panels whose datasets share one wording. */
export interface NoticeGroup {
  key: string
  notice: DataNotice
  /** Zero-based slots, ascending. */
  slots: number[]
  /** The datasets' titles, without repeats, in slot order. */
  titles: string[]
}

/**
 * The mode the info panel takes for a request, given the notices on
 * screen. A request to hide it becomes `strip` while any visible
 * panel's dataset carries a notice, and `strip` with none to show
 * becomes `hidden`. `full` stays `full`: the strip shows inside it.
 */
export function effectiveInfoPanelMode(
  requested: InfoPanelMode,
  noticed: readonly PanelNotice[],
): InfoPanelMode {
  if (noticed.length === 0) return requested === 'strip' ? 'hidden' : requested
  return requested === 'hidden' ? 'strip' : requested
}

/** The class `strip` mode puts on `#info-panel`, which the stylesheet
 *  reads to hide everything in it but the strip. */
export const INFO_PANEL_STRIP_CLASS = 'info-panel--strip'

/** The class on `#info-panel` while it shows a notice, which the
 *  stylesheet reads to lift it over a tour's own overlays. */
export const INFO_PANEL_NOTICED_CLASS = 'info-panel--noticed'

/**
 * Put `mode` on the info panel. The one place the app hides
 * `#info-panel`: every other caller asks for a mode and goes through
 * {@link effectiveInfoPanelMode} first. `noticed` says a visible
 * panel's dataset carries a notice, so the strip is showing.
 */
export function applyInfoPanelMode(panel: HTMLElement, mode: InfoPanelMode, noticed: boolean): void {
  panel.classList.toggle('hidden', mode === 'hidden')
  panel.classList.toggle(INFO_PANEL_STRIP_CLASS, mode === 'strip')
  panel.classList.toggle(INFO_PANEL_NOTICED_CLASS, mode !== 'hidden' && noticed)
}

/**
 * The identity of a wording: its label, text and language, joined by a
 * character none of them can hold. The icon is left out, since
 * redrawing an icon is not rewording a notice.
 */
function wordingIdentity(notice: DataNotice): string {
  return `${notice.lang ?? ''}\u0000${notice.label ?? ''}\u0000${notice.text}`
}

/**
 * A wording's short key, for the memory kept in storage: FNV-1a over
 * its identity, with the length. Grouping compares the identity
 * itself, so two wordings sharing a key are never shown as one.
 */
export function noticeWordingKey(notice: DataNotice): string {
  const source = wordingIdentity(notice)
  let hash = 0x811c9dc5
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${(hash >>> 0).toString(16).padStart(8, '0')}-${source.length.toString(36)}`
}

/** Notices grouped by wording, in the order their first panel comes. */
export function groupNotices(noticed: readonly PanelNotice[]): NoticeGroup[] {
  const groups = new Map<string, NoticeGroup>()
  for (const entry of [...noticed].sort((a, b) => a.slot - b.slot)) {
    const identity = wordingIdentity(entry.notice)
    const group = groups.get(identity)
    if (!group) {
      const key = noticeWordingKey(entry.notice)
      groups.set(identity, { key, notice: entry.notice, slots: [entry.slot], titles: [entry.title] })
      continue
    }
    if (!group.slots.includes(entry.slot)) group.slots.push(entry.slot)
    if (!group.titles.includes(entry.title)) group.titles.push(entry.title)
  }
  return [...groups.values()]
}

/** "panel 2", "panels 2 and 3", or null in a single-globe layout,
 *  where naming the panel says nothing. */
export function panelsText(slots: readonly number[], panelCount: number): string | null {
  if (panelCount <= 1 || slots.length === 0) return null
  const list = formatList(
    slots.map(slot => formatNumber(slot + 1)),
    { type: 'conjunction', style: 'long' },
  )
  return plural(slots.length, { one: 'dataNotice.panels.one', other: 'dataNotice.panels.other' }, { list })
}

/** The label a notice shows: the operator's, or the app's default for
 *  a notice that came without one. */
export function noticeLabel(notice: DataNotice): string {
  return notice.label ?? t('dataNotice.label.default')
}

/**
 * A translated sentence with the operator's words where its `{slot}`
 * placeholder stands, each a run in the notice's own language when it
 * declares one. The template is split on its own placeholder before
 * anything is put in it, so a title can never be mistaken for it. A
 * translation that lost the placeholder still says the words, after
 * its sentence, and one that repeats it says them at each place, both
 * in their language: the first contact is said once, and a sentence
 * that dropped the notice would spend it.
 */
export function withOperatorRun(
  template: string,
  slot: 'text' | 'label',
  params: Readonly<Record<string, string>>,
  words: string,
  lang: string | null,
): Announcement {
  const split = template.split(`{${slot}}`)
  const pieces = (split.length > 1 ? split : [`${template} `, '']).map(piece => interpolate(piece, params))
  if (!lang) return pieces.join(words)
  const parts: Array<string | AnnouncementPart> = []
  pieces.forEach((piece, i) => {
    if (i > 0) parts.push({ text: words, lang })
    if (piece) parts.push(piece)
  })
  return parts
}

/**
 * What is said when a dataset with a notice comes on screen: the full
 * text the first time this page meets the wording, the label after.
 * The sentence is the page's; the operator's words in it are read in
 * the notice's own language (WCAG 3.1.2), and the app's default label
 * in the page's.
 */
export function noticeAnnouncement(entry: PanelNotice, announced: ReadonlySet<string>): Announcement {
  const { notice } = entry
  const params = { title: entry.title }
  if (announced.has(noticeWordingKey(notice))) {
    return withOperatorRun(t('dataNotice.announce.label'), 'label', params, noticeLabel(notice), notice.label !== null ? notice.lang : null)
  }
  return withOperatorRun(t('dataNotice.announce.full'), 'text', params, notice.text, notice.lang)
}

// --- Memory of the wordings this browser has seen --------------------

export const DATA_NOTICE_SEEN_STORAGE_KEY = 'sos-data-notice-seen'

/** Bumped when what "seen" means changes, so every browser sees every
 *  notice in full again. */
const SEEN_VERSION = 1

/** Kept to the most recent, so the list cannot grow without bound on a
 *  node whose notices are reworded often. */
const SEEN_MAX = 200

export interface SeenStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface SeenMemory {
  has(key: string): boolean
  mark(keys: readonly string[]): void
}

/** What this browser has seen, with the page's own memory standing in
 *  for storage that cannot be read or written. */
export function createSeenMemory(storage: SeenStorage | null): SeenMemory {
  const page = new Set<string>()
  const entry = (key: string) => `${key}@${SEEN_VERSION}`
  const read = (): string[] => {
    if (!storage) return []
    try {
      const parsed: unknown = JSON.parse(storage.getItem(DATA_NOTICE_SEEN_STORAGE_KEY) ?? '[]')
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
    } catch {
      return []
    }
  }
  return {
    has(key) {
      return page.has(key) || read().includes(entry(key))
    },
    mark(keys) {
      for (const key of keys) page.add(key)
      if (!storage) return
      const stored = read().filter(value => !keys.some(key => value === entry(key)))
      stored.push(...keys.map(entry))
      try {
        storage.setItem(DATA_NOTICE_SEEN_STORAGE_KEY, JSON.stringify(stored.slice(-SEEN_MAX)))
      } catch {
        // Kept for this page: expanded again on the next one.
      }
    },
  }
}

function defaultStorage(): SeenStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

// --- Icons ----------------------------------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg'

/** Each icon's shapes, drawn on a 24 px grid in `currentColor`, so
 *  forced colours repaint them with the text. Strokes first, then any
 *  dots, which are filled. */
const ICON_SHAPES: Record<DataNoticeIcon, { strokes: string[]; dots: Array<[number, number, number]>; ring?: boolean }> = {
  research: {
    strokes: ['M8.5 3h7', 'M10 3v6.2L4.6 18.4A1.8 1.8 0 0 0 6.2 21h11.6a1.8 1.8 0 0 0 1.6-2.6L14 9.2V3', 'M7.4 15h9.2'],
    dots: [],
  },
  notice: { strokes: ['M12 7.5V13'], dots: [[12, 16.6, 1.2]], ring: true },
  info: { strokes: ['M12 11v5.5'], dots: [[12, 7.6, 1.2]], ring: true },
}

/** The notice's icon as inline SVG, hidden from assistive technology:
 *  the label always says what the notice is. */
export function noticeIcon(icon: DataNoticeIcon, doc: Document = document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  svg.setAttribute('class', `data-notice-icon data-notice-icon--${icon}`)
  const shapes = ICON_SHAPES[icon]
  const stroke = (el: Element) => {
    el.setAttribute('fill', 'none')
    el.setAttribute('stroke', 'currentColor')
    el.setAttribute('stroke-width', '2')
    el.setAttribute('stroke-linecap', 'round')
    el.setAttribute('stroke-linejoin', 'round')
  }
  if (shapes.ring) {
    const ring = doc.createElementNS(SVG_NS, 'circle')
    ring.setAttribute('cx', '12')
    ring.setAttribute('cy', '12')
    ring.setAttribute('r', '9')
    stroke(ring)
    svg.appendChild(ring)
  }
  for (const d of shapes.strokes) {
    const path = doc.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    stroke(path)
    svg.appendChild(path)
  }
  for (const [cx, cy, r] of shapes.dots) {
    const dot = doc.createElementNS(SVG_NS, 'circle')
    dot.setAttribute('cx', String(cx))
    dot.setAttribute('cy', String(cy))
    dot.setAttribute('r', String(r))
    dot.setAttribute('fill', 'currentColor')
    svg.appendChild(dot)
  }
  return svg
}

/**
 * Scripts written right to left, by ISO 15924 code: the living ones
 * and the historic ones a dataset about inscriptions or manuscripts
 * might quote.
 */
const RTL_SCRIPTS = new Set([
  'Adlm', 'Arab', 'Aran', 'Gara', 'Hebr', 'Mand', 'Mend', 'Nkoo', 'Rohg', 'Samr',
  'Syrc', 'Syre', 'Syrj', 'Syrn', 'Thaa', 'Yezi',
  'Armi', 'Avst', 'Chrs', 'Cprt', 'Elym', 'Hatr', 'Hung', 'Khar', 'Lydi', 'Mani',
  'Merc', 'Mero', 'Narb', 'Nbat', 'Orkh', 'Ougr', 'Palm', 'Phli', 'Phlp', 'Phlv',
  'Phnx', 'Prti', 'Sarb', 'Sogd', 'Sogo',
])

/**
 * The direction a notice's words run. `rtl` when the language the
 * operator declared is written right to left, since `auto` reads the
 * first strong letter and a notice in Arabic that opens with a product
 * name ("HRRR-Smoke …") is still a right-to-left paragraph. Otherwise
 * `auto`, never `ltr`: a notice saved without a language is stored as
 * `en`, so a declared left-to-right language is no proof the words are,
 * and `auto` draws a Hebrew notice saved that way the right way round.
 */
export function noticeDirection(lang: string | null): 'rtl' | 'auto' {
  if (!lang) return 'auto'
  try {
    const script = new Intl.Locale(lang).maximize().script
    return script && RTL_SCRIPTS.has(script) ? 'rtl' : 'auto'
  } catch {
    return 'auto'
  }
}

/** The operator's words, as written: `textContent`, the notice's own
 *  language, and that language's direction. */
export function operatorText(doc: Document, tag: string, className: string, text: string, lang: string | null): HTMLElement {
  const el = doc.createElement(tag)
  el.className = className
  el.textContent = text
  el.setAttribute('lang', lang ?? '')
  el.setAttribute('dir', noticeDirection(lang))
  return el
}

/**
 * A notice's label as an element: the operator's words in their own
 * language and direction, or, for a notice without one, the app's
 * default label in the page's language, which the notice's `lang`
 * would mislabel.
 */
export function noticeLabelElement(doc: Document, notice: DataNotice): HTMLElement {
  if (notice.label !== null) return operatorText(doc, 'span', 'data-notice-label', notice.label, notice.lang)
  const el = doc.createElement('span')
  el.className = 'data-notice-label'
  el.textContent = t('dataNotice.label.default')
  return el
}

// --- Catalog markers -------------------------------------------------

/**
 * A dataset's name on a catalog surface, with its notice's label when
 * it carries one ("HRRR Smoke, notice: RESEARCH PURPOSES ONLY"): for a
 * card's or a timeline row's accessible name, and a tooltip. (The
 * "Right now" card names its Load button instead, with
 * `dataNotice.loadWithLabel`.) The label is how a visitor tells a
 * research run from an operational product before loading either.
 */
export function titleWithNotice(title: string, notice: DataNotice | null | undefined): string {
  return notice ? t('dataNotice.titleWithLabel', { title, label: noticeLabel(notice) }) : title
}

/**
 * A notice as a small marker for a catalog surface, as markup: the icon
 * and the label, written as text and serialised, so the operator's
 * words cannot become markup. `className` names the surface's own
 * marker class; the stylesheet never cuts the label.
 */
export function noticeMarkerHtml(notice: DataNotice, className: string, doc: Document = document): string {
  const marker = doc.createElement('span')
  marker.className = `data-notice-marker ${className}`
  marker.append(noticeIcon(notice.icon, doc), noticeLabelElement(doc, notice))
  return marker.outerHTML
}

/**
 * A notice's full text for a catalog card's details, as markup, in the
 * notice's own language and direction.
 */
export function noticeTextHtml(notice: DataNotice, className: string, doc: Document = document): string {
  const p = operatorText(doc, 'p', `data-notice-card-text ${className}`, notice.text, notice.lang)
  return p.outerHTML
}

function srOnly(doc: Document, text: string): HTMLElement {
  const el = doc.createElement('span')
  el.className = 'sr-only'
  el.textContent = text
  return el
}

// --- The strip ------------------------------------------------------

export interface DataNoticeStripState {
  /** Every visible panel's dataset that carries a notice. */
  notices: readonly PanelNotice[]
  /** Panels in the layout (1, 2 or 4). */
  panelCount: number
  /** The mode the info panel is in. In `strip` its header is hidden,
   *  so the button's name carries the dataset's title. */
  mode: InfoPanelMode
}

export interface DataNoticeStripDeps {
  /** Defaults to `localStorage`; null for none. */
  storage?: SeenStorage | null
  /** Defaults to the app-wide announcer. */
  announce?: (message: Announcement) => void
  /** Start with announcements held, as the page does while its
   *  loading screen is up at boot. */
  held?: boolean
  doc?: Document
}

export interface DataNoticeStrip {
  readonly element: HTMLElement
  update(state: DataNoticeStripState): void
  /** Whether the full text is showing. */
  readonly expanded: boolean
  /**
   * Hold announcements while something else has the screen. The page
   * holds them while its loading screen is up: a notice said then is
   * said under the screen's own status line, for a dataset nobody can
   * see yet, and the dataset may be replaced before the screen goes.
   */
  holdAnnouncements(): void
  /**
   * Say what came on screen while held and is on screen still, in
   * panel order. A dataset that came and went while held is not said.
   */
  releaseAnnouncements(): void
}

export const DATA_NOTICE_TEXT_ID = 'data-notice-text'

export function createDataNoticeStrip(deps: DataNoticeStripDeps = {}): DataNoticeStrip {
  const doc = deps.doc ?? document
  const memory = createSeenMemory(deps.storage === undefined ? defaultStorage() : deps.storage)
  const announce = deps.announce ?? announcePolite
  /** Wordings this page has said in full. */
  const announced = new Set<string>()
  let held = deps.held ?? false
  /** Entries that came on screen while held, by `entryKey`. */
  const pending = new Set<string>()
  const entryKey = (n: PanelNotice): string => `${n.slot}\u0000${n.datasetId}`
  const say = (entry: PanelNotice): void => {
    announce(noticeAnnouncement(entry, announced))
    announced.add(noticeWordingKey(entry.notice))
  }

  const root = doc.createElement('div')
  root.id = 'data-notice'
  root.className = 'data-notice hidden'

  const button = doc.createElement('button')
  button.type = 'button'
  button.className = 'data-notice-toggle'
  button.setAttribute('aria-expanded', 'false')
  button.setAttribute('aria-controls', DATA_NOTICE_TEXT_ID)

  const labels = doc.createElement('span')
  labels.className = 'data-notice-labels'
  const action = doc.createElement('span')
  action.className = 'data-notice-action'
  const actionText = doc.createElement('span')
  actionText.className = 'data-notice-action-text'
  const actionArrow = doc.createElement('span')
  actionArrow.className = 'data-notice-action-arrow'
  actionArrow.setAttribute('aria-hidden', 'true')
  actionArrow.textContent = '▸'
  action.append(actionText, actionArrow)
  button.append(labels, action)

  const text = doc.createElement('div')
  text.id = DATA_NOTICE_TEXT_ID
  text.className = 'data-notice-text'
  text.hidden = true

  root.append(button, text)
  // The strip's floor in a height-capped panel (`data-notice.css`): its
  // button's height, which follows the label's wrapping and the font
  // size. The strip lives as long as the page, so this is never stopped.
  if (doc === document) publishLayoutPx(button, '--data-notice-button-height', box => box.height)

  let expanded = false
  let groupKeys = ''
  let shownEntries = new Set<string>()
  let last: DataNoticeStripState | null = null
  /** The button's name up to its action, built by `render`. */
  let nameLead = ''

  /**
   * The button's name, set whole rather than gathered from its content:
   * the visually hidden separators that gathering needed are positioned
   * out of the flow, and Chrome pads each with spaces ("ONLY . Hide").
   * It reads the label, the panels and, with the header hidden, the
   * dataset, then the action, so the visible words are all in it, in
   * order (WCAG 2.5.3).
   */
  const nameButton = () => {
    const action = expanded ? t('dataNotice.toggle.hide') : t('dataNotice.toggle.show')
    button.setAttribute('aria-label', nameLead ? `${nameLead}${t('dataNotice.nameSeparator')}${action}` : action)
  }

  const setExpanded = (value: boolean) => {
    // Closing hides the text; a visitor reading in it keeps their place
    // on the button rather than falling to the page.
    if (!value && text.contains(doc.activeElement)) button.focus()
    expanded = value
    button.setAttribute('aria-expanded', String(value))
    root.classList.toggle('data-notice--expanded', value)
    text.hidden = !value
    actionText.textContent = value ? t('dataNotice.toggle.hide') : t('dataNotice.toggle.show')
    actionArrow.textContent = value ? '▾' : '▸'
    nameButton()
    if (value) requestScrollCheck()
  }

  /** The text scrolls inside its `max-height`; when it does, it takes
   *  focus so a keyboard can scroll it, and a name so that stop is not
   *  anonymous. */
  const requestScrollCheck = () => {
    const raf = doc.defaultView?.requestAnimationFrame
    const check = () => {
      const scrolls = !text.hidden && text.scrollHeight > text.clientHeight + 1
      if (scrolls) {
        text.tabIndex = 0
        text.setAttribute('role', 'region')
        text.setAttribute('aria-label', t('dataNotice.text.aria'))
      } else {
        text.removeAttribute('tabindex')
        text.removeAttribute('role')
        text.removeAttribute('aria-label')
      }
    }
    if (raf) raf(check)
    else check()
  }
  // Whether the text scrolls changes with the space it is given too: a
  // resize, a zoom, the panel's height cap.
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => requestScrollCheck()).observe(text)

  button.addEventListener('click', () => setExpanded(!expanded))

  /** The panels a wording is on, after its label: "· panels 2 and 3",
   *  wrapping as one phrase so the dot never ends a line alone, with
   *  ", panels 2 and 3" for a screen reader reading the text. */
  const appendPanels = (words: HTMLElement, panels: string | null, separator: string): void => {
    if (!panels) return
    const sep = doc.createElement('span')
    sep.setAttribute('aria-hidden', 'true')
    sep.textContent = '· '
    const panelsEl = doc.createElement('span')
    panelsEl.className = 'data-notice-panels'
    panelsEl.append(srOnly(doc, separator), sep, panels)
    words.append(' ', panelsEl)
  }

  const render = (state: DataNoticeStripState, groups: NoticeGroup[]) => {
    const separator = t('dataNotice.listSeparator')
    const strip = state.mode === 'strip'
    const names: string[] = []
    labels.replaceChildren()
    for (const group of groups) {
      const panels = panelsText(group.slots, state.panelCount)
      // With the header hidden the name says which dataset this is,
      // after the label, so the name starts with the words on the
      // button (WCAG 2.5.3's advice).
      const dataset = strip ? t('dataNotice.forDataset', { title: formatList(group.titles) }) : ''
      names.push([noticeLabel(group.notice), panels, dataset].filter(Boolean).join(separator))
      const item = doc.createElement('span')
      item.className = 'data-notice-label-item'
      const words = doc.createElement('span')
      words.className = 'data-notice-words'
      words.append(noticeLabelElement(doc, group.notice))
      appendPanels(words, panels, separator)
      item.append(noticeIcon(group.notice.icon, doc), words)
      labels.append(item)
    }
    // One wording a sentence: "RESEARCH PURPOSES ONLY, panel 1.
    // Provisional, panels 2 and 3. Read full notice".
    nameLead = names.join(t('dataNotice.nameSeparator'))
    nameButton()

    text.replaceChildren()
    // With one wording the button above already names it and its
    // panels; a head would only repeat them.
    const headed = groups.length > 1
    for (const group of groups) {
      const entry = doc.createElement('div')
      entry.className = 'data-notice-entry'
      if (headed) {
        const head = doc.createElement('p')
        head.className = 'data-notice-entry-head'
        const words = doc.createElement('span')
        words.className = 'data-notice-words'
        words.append(noticeLabelElement(doc, group.notice))
        appendPanels(words, panelsText(group.slots, state.panelCount), separator)
        head.append(noticeIcon(group.notice.icon, doc), words)
        entry.append(head)
      }
      entry.append(operatorText(doc, 'p', 'data-notice-body', group.notice.text, group.notice.lang))
      text.append(entry)
    }
  }

  return {
    element: root,
    get expanded() {
      return expanded
    },
    holdAnnouncements() {
      held = true
    },
    releaseAnnouncements() {
      held = false
      const onScreen = last ? [...last.notices].sort((a, b) => a.slot - b.slot) : []
      for (const entry of onScreen) {
        const key = entryKey(entry)
        if (pending.has(key) && shownEntries.has(key)) say(entry)
      }
      pending.clear()
    },
    update(state) {
      const visible = state.mode !== 'hidden' && state.notices.length > 0
      root.classList.toggle('hidden', !visible)
      const groups = visible ? groupNotices(state.notices) : []
      const keys = groups.map(g => g.key)

      // Announce what came on screen, never what was repainted.
      const nowShown = new Set(state.notices.map(entryKey))
      if (visible) {
        for (const entry of [...state.notices].sort((a, b) => a.slot - b.slot)) {
          if (shownEntries.has(entryKey(entry))) continue
          if (held) pending.add(entryKey(entry))
          else say(entry)
        }
      }
      shownEntries = visible ? nowShown : new Set()

      if (!visible) {
        groupKeys = ''
        last = state
        if (expanded) setExpanded(false)
        return
      }

      const renderChanged =
        !last ||
        last.mode !== state.mode ||
        last.panelCount !== state.panelCount ||
        JSON.stringify(last.notices.map(n => [n.slot, n.title, wordingIdentity(n.notice), n.notice.icon])) !==
          JSON.stringify(state.notices.map(n => [n.slot, n.title, wordingIdentity(n.notice), n.notice.icon]))
      if (renderChanged) render(state, groups)
      last = state

      const nextKeys = keys.join('|')
      if (nextKeys !== groupKeys) {
        groupKeys = nextKeys
        const unseen = keys.some(key => !memory.has(key))
        // First contact opens it; a change to wordings already seen
        // closes it, since what was open no longer is what shows.
        setExpanded(unseen)
        // Marked as soon as it opens, even under the loading screen:
        // the strip stays open for the rest of this page, so the visitor
        // meets it open whenever the screen lifts.
        if (unseen) memory.mark(keys)
      } else {
        // Same wordings: keep the visitor's choice, but refresh the
        // action's words, which a locale change would have changed.
        setExpanded(expanded)
      }
    },
  }
}

/**
 * While a tour runs, publish how far from the bottom of the screen the
 * tour's controls and the playback controls reach
 * (`--tour-controls-top`, `--tour-playback-top`), so on a small screen
 * the strip docks above both rather than under them (`data-notice.css`).
 * Measured, since both follow the browser's font size and the playback
 * controls come and go with the dataset. Then how far a panel showing a
 * notice reaches (`--tour-notice-top`), which a phone's caption sheet
 * stands above (`tourUI.showTourTextBox`): opened on first contact, the
 * notice covered the whole caption on a phone held upright. The panel
 * moves when either set of controls changes size, so it is measured
 * again then, and measured last, after they have published. Returns
 * the stop.
 */
export function watchTourDock(doc: Document = document): () => void {
  const view = doc.defaultView ?? window
  const fromBottom = (box: DOMRect) => view.innerHeight - box.top
  const stops: Array<() => void> = []
  const controls = doc.getElementById('tour-controls')
  const playback = doc.getElementById('playback-controls')
  const panel = doc.getElementById('info-panel')
  if (controls) stops.push(publishLayoutPx(controls, '--tour-controls-top', fromBottom))
  if (playback) stops.push(publishLayoutPx(playback, '--tour-playback-top', fromBottom))
  if (panel) {
    const movedBy = [controls, playback].filter((el): el is HTMLElement => el !== null)
    stops.push(publishLayoutPx(
      panel,
      '--tour-notice-top',
      box => (panel.classList.contains(INFO_PANEL_NOTICED_CLASS) ? fromBottom(box) : null),
      movedBy,
    ))
  }
  return () => {
    for (const stop of stops) stop()
  }
}

/** Put the strip in the info panel as its first child, above the
 *  header: a sibling, since the header is itself a button. */
export function mountDataNoticeStrip(panel: HTMLElement, strip: DataNoticeStrip): void {
  if (strip.element.parentElement !== panel || panel.firstElementChild !== strip.element) {
    panel.insertBefore(strip.element, panel.firstChild)
  }
}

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
 * has focus keeps focus where it was. The strip moves focus only to
 * keep it on the page: from the text to the button, when the text
 * closes or stops scrolling and so stops being a place focus can be.
 *
 * **What is shown.** A notice is shown while **any** visible panel's
 * dataset carries one, not only the panel the info panel describes
 * ("Multi-globe layouts"). Panels sharing a wording are grouped and
 * named ("panels 2 and 3"), one group a line, and each group's full
 * text sits under its label when expanded. A panel answers for the
 * dataset it was asked for and, while a load is in flight or after one
 * failed, for the earlier picture still on it ({@link noticesOnScreen}).
 * The header names only the first, so while a picture lingers the
 * strip names each notice's dataset after its label, on screen and in
 * the button's name and the headings; in `strip` mode, where the
 * header is hidden and so names nothing to confuse, only a screen
 * reader hears the dataset. A lingering picture
 * is one the visitor has moved on from, so its notice is never said
 * and never opens or closes the strip, even when a superseded load
 * paints it late.
 *
 * **First contact.** The strip opens expanded when this browser has not
 * seen one of its wordings (label, text and language, hashed), and is
 * compact after that. What has been seen is kept in `localStorage`,
 * with an in-memory copy for the page, so storage that cannot be
 * written means expanded once per page load. That errs toward showing
 * the notice, the opposite of the privacy banner, which treats
 * unwritable storage as seen so as not to nag. A wording that opens
 * under the loading screen is remembered once the screen lifts on it,
 * not before. Only a wording arriving decides again: one leaving, as a
 * lingering picture gives way to the one loaded, keeps the strip as it
 * was, so a first contact does not shut as the new picture lands.
 *
 * **Announcement.** When a dataset with a notice comes on screen, its
 * notice is said once per wording per page in full ("HRRR Smoke has a
 * notice: …"), and after that by its label alone, through
 * the app-wide announcer; a repaint says nothing. Notices that come on
 * screen together are one announcement, a line each and a dataset on
 * several panels once, so four globes cannot push other announcements
 * out. While the loading screen is up
 * the page holds them, and says them as the screen fades, in the frame
 * the first-launch privacy notice is said in, and only for datasets
 * still on screen.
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
import { formatList, formatListParts, formatNumber } from '../i18n/format'
import { announcePoliteLines, publishLayoutPx, type Announcement, type AnnouncementPart } from './domUtils'
import { logger } from '../utils/logger'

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
  /** Set for the dataset whose picture is still on a panel that has
   *  moved on to another ({@link noticesOnScreen}). The info panel's
   *  header names the other one, so the strip names this one. */
  lingering?: true
}

/** The parts of a dataset a notice needs. */
export interface NoticedDataset {
  id: string
  title: string
  dataNotice?: DataNotice
}

/**
 * The two datasets a panel can answer for: the one it was asked to
 * show, and the one whose picture is on it. They differ while a load
 * is in flight and after one fails, since the earlier picture stays
 * up until another replaces it.
 */
export interface PanelDatasets {
  requested: NoticedDataset | null | undefined
  shown: NoticedDataset | null | undefined
}

/**
 * Every notice the panels answer for, in panel order: the requested
 * dataset's and, when it differs, the one still on the globe. Read from
 * the request alone, a load that failed took the notice off a picture
 * still showing.
 */
export function noticesOnScreen(panels: readonly (PanelDatasets | null | undefined)[]): PanelNotice[] {
  const notices: PanelNotice[] = []
  panels.forEach((panel, slot) => {
    if (!panel) return
    const { requested, shown } = panel
    if (requested?.dataNotice) {
      notices.push({ slot, datasetId: requested.id, title: requested.title, notice: requested.dataNotice })
    }
    if (shown?.dataNotice && shown.id !== requested?.id) {
      notices.push({ slot, datasetId: shown.id, title: shown.title, notice: shown.dataNotice, lingering: true })
    }
  })
  return notices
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

/**
 * The words of "for {title}" around its titles: the translation split
 * on its own placeholder before any title is in it, as
 * `withOperatorRun` does, so a title never passes through the
 * translation. One that lost the placeholder still names the titles,
 * after its words, and one that repeats it names them at each place.
 * The screen, the hidden copy and the button's name all read these
 * same pieces, so they cannot disagree.
 */
function forDatasetPieces(): string[] {
  const template = t('dataNotice.forDataset')
  const split = template.split('{title}')
  return split.length > 1 ? split : [`${template} `, '']
}

/** "for {title}" as text: the button's name and the hidden copy. */
function forDatasetText(titles: readonly string[]): string {
  return forDatasetPieces().join(formatList(titles))
}

/**
 * "for {title}" as nodes, each title in its own `<bdi>`. Drawn on
 * screen, a title written in the other direction from the sentence, or
 * one opening with digits, was reordered with the words around it: an
 * English "2024 Atlantic Hurricane Season" in an Arabic sentence read
 * its year last. The list is written from the list formatter's own
 * pieces: the titles become elements, and the joining words are
 * exactly those `formatList` gives the button's name. Joining
 * placeholders in the titles' place would not be: a language can
 * choose its "and" by the word after it (Spanish "e" before
 * "Islandia", "y" before a placeholder), and the screen would read
 * differently from the name (WCAG 2.5.3).
 *
 * `<bdi>`, not `isolate()` from `src/i18n/rtl.ts`: the two isolate
 * the same way, but these words are DOM text held to an accessible
 * name, and `isolate()`'s control characters would be in the one and
 * not the other.
 */
function datasetPhraseNodes(doc: Document, titles: readonly string[]): (string | HTMLElement)[] {
  const parts = formatListParts(titles)
  const nodes: (string | HTMLElement)[] = []
  forDatasetPieces().forEach((words, i) => {
    if (i > 0) {
      for (const part of parts) {
        if (part.type === 'literal') {
          nodes.push(part.value)
          continue
        }
        const bdi = doc.createElement('bdi')
        bdi.textContent = part.value
        nodes.push(bdi)
      }
    }
    if (words) nodes.push(words)
  })
  return nodes
}

function srOnly(doc: Document, text: string): HTMLElement {
  const el = doc.createElement('span')
  el.className = 'sr-only'
  el.textContent = text
  return el
}

// --- The strip ------------------------------------------------------

export interface DataNoticeStripState {
  /** Every notice the visible panels answer for: each one's dataset
   *  and, while it differs, the one whose picture is still on it
   *  ({@link noticesOnScreen}). */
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
  /** Defaults to the app-wide announcer. Called once for everything
   *  one update or release brings on screen, a line each. */
  announce?: (lines: readonly Announcement[]) => void
  /** Start with announcements held, as the page does while its
   *  loading screen is up at boot. */
  held?: boolean
  /** Called after the visitor opens or closes the full text with the
   *  button, with whether it is now open. Never for the strip opening
   *  itself on first contact: the page uses it to clear what would
   *  cover the text the visitor asked for. */
  onToggle?: (expanded: boolean) => void
  /** A preview outside the info panel (the portal's notice previews,
   *  `src/ui/publisher/components/data-notice-card.ts`): the strip
   *  publishes no layout variable, since no panel's height cap reads
   *  it there and the page holds several over its life. */
  preview?: boolean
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
   * panel order, as one announcement. A dataset that came and went
   * while held is not said, and its wording is not remembered as seen.
   */
  releaseAnnouncements(): void
  /**
   * Run `fn` once what this strip holds has been said: now, when it is
   * not holding announcements, or else just after the next release,
   * even if nothing is waiting to be said. What `fn` says is then
   * heard after the notice, not ahead of it. One that throws is logged
   * and does not stop the rest: the release runs inside the loading
   * screen's hide timer.
   */
  afterRelease(fn: () => void): void
}

/** One `afterRelease` callback, logged rather than thrown if it
 *  fails, whether it runs now or at a release. */
function runAfterRelease(fn: () => void): void {
  try {
    fn()
  } catch (err) {
    logger.warn('[dataNotice] afterRelease callback failed:', err)
  }
}

export const DATA_NOTICE_TEXT_ID = 'data-notice-text'

export function createDataNoticeStrip(deps: DataNoticeStripDeps = {}): DataNoticeStrip {
  const doc = deps.doc ?? document
  const memory = createSeenMemory(deps.storage === undefined ? defaultStorage() : deps.storage)
  const announce = deps.announce ?? announcePoliteLines
  /** Wordings this page has said in full. */
  const announced = new Set<string>()
  let held = deps.held ?? false
  /** Entries that came on screen while held, by `entryKey`. */
  const pending = new Set<string>()
  /** What waits to run until the held announcements are said. */
  const afterReleaseQueue: (() => void)[] = []
  const entryKey = (n: PanelNotice): string => `${n.slot}\u0000${n.datasetId}`
  /** Says what came on screen as one announcement, a line each, so a
   *  layout bringing four notices at once takes one of the announcer's
   *  four places rather than all of them. A wording said twice in it is
   *  in full the first time and by its label after, and a dataset on
   *  several panels is said once. */
  const say = (entries: readonly PanelNotice[]): void => {
    const lines: Announcement[] = []
    const said = new Set<string>()
    for (const entry of entries) {
      const key = `${entry.title}\u0000${wordingIdentity(entry.notice)}`
      if (said.has(key)) continue
      said.add(key)
      lines.push(noticeAnnouncement(entry, announced))
      announced.add(noticeWordingKey(entry.notice))
    }
    if (lines.length > 0) announce(lines)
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
  if (doc === document && !deps.preview) publishLayoutPx(button, '--data-notice-button-height', box => box.height)

  let expanded = false
  /** The wordings on screen when the strip last decided whether to open. */
  let groupKeys: readonly string[] = []
  /** The wordings on screen, by `NoticeGroup.key`. */
  let shownKeys: string[] = []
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
        // A text that no longer scrolls is no longer a stop, so a
        // visitor in it would fall to the page: hand them the button.
        if (doc.activeElement === text) button.focus()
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

  button.addEventListener('click', () => {
    setExpanded(!expanded)
    deps.onToggle?.(expanded)
  })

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

  /** The dataset a wording applies to, after its label and panels:
   *  visible ("· for Experimental Smoke Forecast") while a picture
   *  lingers under a header naming another dataset, which would
   *  otherwise point a sighted visitor at the wrong one, and for a
   *  screen reader alone when the header is hidden (`strip`), where
   *  nothing on screen names a dataset to confuse it with
   *  (`docs/DATA_DISCLAIMER_PLAN.md`, question 21). The dot is held to
   *  the phrase so it never ends a line alone, and each title shown is
   *  isolated (`datasetPhraseNodes`). */
  const appendDataset = (words: HTMLElement, titles: readonly string[], separator: string, visible: boolean): void => {
    if (!visible) {
      words.append(srOnly(doc, `${separator}${forDatasetText(titles)}`))
      return
    }
    const sep = doc.createElement('span')
    sep.setAttribute('aria-hidden', 'true')
    sep.textContent = '·\u00a0'
    const datasetEl = doc.createElement('span')
    datasetEl.className = 'data-notice-dataset'
    datasetEl.append(srOnly(doc, separator), sep, ...datasetPhraseNodes(doc, titles))
    words.append(' ', datasetEl)
  }

  /** What of a notice the strip draws: a change to any of it redraws.
   *  A picture starting to linger changes nothing else, but the strip
   *  then names the datasets. */
  const drawn = (n: PanelNotice) => [n.slot, n.title, wordingIdentity(n.notice), n.notice.icon, n.lingering === true]

  const render = (state: DataNoticeStripState, groups: NoticeGroup[]) => {
    const separator = t('dataNotice.listSeparator')
    // The header names one dataset, or none in `strip`; the strip names
    // them itself when the header is hidden or a notice belongs to a
    // picture it does not describe.
    const lingering = state.notices.some(n => n.lingering)
    const named = state.mode === 'strip' || lingering
    // On screen only where a header names another dataset.
    const shownNamed = lingering && state.mode !== 'strip'
    const names: string[] = []
    labels.replaceChildren()
    for (const group of groups) {
      const panels = panelsText(group.slots, state.panelCount)
      // The name says which dataset this is after the label, so it
      // starts with the words on the button (WCAG 2.5.3's advice).
      const dataset = named ? forDatasetText(group.titles) : ''
      names.push([noticeLabel(group.notice), panels, dataset].filter(Boolean).join(separator))
      const item = doc.createElement('span')
      item.className = 'data-notice-label-item'
      const words = doc.createElement('span')
      words.className = 'data-notice-words'
      words.append(noticeLabelElement(doc, group.notice))
      appendPanels(words, panels, separator)
      // The button's name is set whole (`nameButton`), so only the
      // visible form is drawn in it.
      if (shownNamed) appendDataset(words, group.titles, separator, true)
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
        if (named) appendDataset(words, group.titles, separator, shownNamed)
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
      say(onScreen.filter(entry => pending.has(entryKey(entry)) && shownEntries.has(entryKey(entry))))
      pending.clear()
      // The visitor meets now what the screen covered; a wording that
      // came and went under it was never seen.
      if (shownKeys.some(key => !memory.has(key))) memory.mark(shownKeys)
      for (const fn of afterReleaseQueue.splice(0)) runAfterRelease(fn)
    },
    afterRelease(fn) {
      if (held) afterReleaseQueue.push(fn)
      else runAfterRelease(fn)
    },
    update(state) {
      const visible = state.mode !== 'hidden' && state.notices.length > 0
      root.classList.toggle('hidden', !visible)
      const groups = visible ? groupNotices(state.notices) : []
      const keys = groups.map(g => g.key)

      // Announce what came on screen, never what was repainted. A
      // lingering picture is one the visitor has moved on from: shown
      // and named, but never news, even when a superseded load paints
      // it late.
      const nowShown = new Set(state.notices.map(entryKey))
      if (visible) {
        const arrived = [...state.notices]
          .sort((a, b) => a.slot - b.slot)
          .filter(entry => !entry.lingering && !shownEntries.has(entryKey(entry)))
        if (held) for (const entry of arrived) pending.add(entryKey(entry))
        else say(arrived)
      }
      shownEntries = visible ? nowShown : new Set()
      shownKeys = keys

      if (!visible) {
        groupKeys = []
        last = state
        if (expanded) setExpanded(false)
        return
      }

      const renderChanged =
        !last ||
        last.mode !== state.mode ||
        last.panelCount !== state.panelCount ||
        JSON.stringify(last.notices.map(drawn)) !== JSON.stringify(state.notices.map(drawn))
      if (renderChanged) render(state, groups)
      last = state

      // Only a wording arriving with a dataset asked for decides again.
      // One leaving, as the earlier picture gives way to the one being
      // loaded, leaves the rest of what was open showing, and closing it
      // then would shut a first contact a moment after it opened; one
      // on a lingering picture is not news (above).
      const arrivedKey = state.notices.some(n => !n.lingering && !groupKeys.includes(noticeWordingKey(n.notice)))
      groupKeys = keys
      if (arrivedKey) {
        const unseen = keys.some(key => !memory.has(key))
        // First contact opens it; a change to wordings already seen
        // closes it, since what was open no longer is what shows.
        setExpanded(unseen)
        // Marked as soon as it opens, unless the loading screen covers
        // it: a wording that came and went under the screen was never
        // seen, so release marks what is on screen then instead.
        if (unseen && !held) memory.mark(keys)
      } else {
        // Same wordings or fewer: keep the visitor's choice, but refresh
        // the action's words, which a locale change would have changed.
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

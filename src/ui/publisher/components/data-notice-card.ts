// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The portal's data-notice surfaces (`docs/DATA_DISCLAIMER_PLAN.md`
 * §Publisher portal, Phase 1c).
 *
 * **The preview is the public app's own strip.** Every preview here is
 * a `createDataNoticeStrip` from `src/ui/dataNoticeUI.ts`, given the
 * notice as a visitor's panel would be, so what an admin approves is
 * what visitors get, collapsed and expanded, icon and language
 * included. It is built with no seen-storage and no announcer, so it
 * opens expanded (a first contact) and says nothing, and as a
 * `preview`, so it publishes none of the info panel's layout.
 */

import { createDataNoticeStrip, noticeIcon, operatorText, type DataNoticeStrip } from '../../dataNoticeUI'
import {
  DATA_NOTICE_ASSIGN_MAX,
  DATA_NOTICE_ICONS,
  DATA_NOTICE_LABEL_MAX_LEN,
  DATA_NOTICE_LANG_MAX_LEN,
  DATA_NOTICE_TEXT_MAX_LEN,
  DEFAULT_DATA_NOTICE_ICON,
  DEFAULT_DATA_NOTICE_LANG,
  dataNoticeIconOrDefault,
  validateDataNoticeFields,
  type DataNotice,
  type DataNoticeIcon,
} from '../../../types/data-notice'
import { cleanDisplayLineInput } from '../../../types/node-profile-lines'
import { plural, t, type MessageKey } from '../../../i18n'
import { handleSessionError, publisherSend, type PublisherValidationError } from '../api'
import {
  DATA_NOTICES_ENDPOINT,
  entryAsNotice,
  fetchDataNoticeLibrary,
  type DataNoticeLibrary,
} from '../data-notice-library'
import type { DataNoticeEntry, DataNoticeInput, DataNoticeOptions, NodeSettingsResponse, PublisherDataset } from '../types'
import { filterDatasetsByTitle, loadDatasetsForNotices } from './events/dataset-search'

/** A preview strip that can be handed a new notice without rebuilding,
 *  so a re-render keeps whether it is open and where focus is. */
export interface NoticePreview {
  readonly element: HTMLElement
  show(notice: DataNotice, title: string): void
}

/**
 * A preview of the strip as a visitor sees it on one panel. The strip
 * is created once: {@link NoticePreview.show} updates it in place,
 * which opens it again only for a wording it has not shown.
 */
export function createNoticePreview(): NoticePreview {
  const strip: DataNoticeStrip = createDataNoticeStrip({ storage: null, announce: () => {}, preview: true })
  const wrap = document.createElement('div')
  wrap.className = 'publisher-notice-preview'
  wrap.appendChild(strip.element)
  return {
    element: wrap,
    show(notice, title) {
      strip.update({
        notices: [{ slot: 0, datasetId: 'preview', title, notice }],
        panelCount: 1,
        mode: 'full',
      })
    },
  }
}

// ----- The library card on /publish/node-profile -----

export interface DataNoticeCardOptions {
  library: DataNoticeLibrary
  /** Admins edit; everyone else who reaches the page sees the library
   *  read-only. The API enforces the same (`isAdmin` on every write),
   *  so the read-only view is a courtesy rather than the control. */
  canEdit: boolean
  fetchFn?: typeof fetch
  navigate?: (url: string) => void
  /** SPA navigation for the usage links; plain links without it. */
  routerNavigate?: (path: string) => void
  /** Delete confirmation; defaults to `window.confirm`. */
  confirm?: (message: string) => boolean
}

const SETTINGS_ENDPOINT = '/api/v1/publish/node-settings'
const ASSIGN_ENDPOINT = `${DATA_NOTICES_ENDPOINT}/assign`
/** The most search results the drawer lists at once. */
const DRAWER_RESULTS_MAX = 50

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  Object.assign(node, props)
  for (const c of children) node.append(c)
  return node
}

let cardCount = 0

/** The datasets list filtered to one choice (`?notice=`), all
 *  lifecycles, as the usage counts link to it. */
export function noticeListHref(choice: string): string {
  return `/publish/datasets?notice=${encodeURIComponent(choice)}`
}

/** What an admin is editing: an entry, or a new one. */
interface Draft {
  id: string | null
  label: string
  text: string
  lang: string
  icon: DataNoticeIcon
  isDefault: boolean
}

function draftFrom(entry: DataNoticeEntry | null, library: DataNoticeLibrary): Draft {
  if (!entry) {
    return {
      id: null,
      label: '',
      text: '',
      lang: DEFAULT_DATA_NOTICE_LANG,
      // The plan's choice for a new entry: Circled exclamation.
      icon: DEFAULT_DATA_NOTICE_ICON,
      // The first entry is the default unless the admin says otherwise.
      isDefault: library.notices.length === 0,
    }
  }
  return {
    id: entry.id,
    label: entry.label,
    text: entry.text,
    lang: entry.lang,
    icon: dataNoticeIconOrDefault(entry.icon),
    isDefault: entry.isDefault,
  }
}

/** Whether the draft still holds what a save sent, read the way the
 *  save cleaned it, so a save that answers knows whether the admin typed
 *  on while it was out. */
function sameAsSent(draft: Draft, sent: DataNoticeInput): boolean {
  return (
    cleanDisplayLineInput(draft.label) === sent.label &&
    cleanDisplayLineInput(draft.text) === sent.text &&
    (draft.lang.trim() || DEFAULT_DATA_NOTICE_LANG) === sent.lang &&
    draft.icon === sent.icon &&
    draft.isDefault === sent.isDefault
  )
}

/** The fields the editor draws an error under. */
const EDITOR_FIELDS: ReadonlySet<string> = new Set(['label', 'text', 'lang'])

/** The `error` code of a `{ error, message }` refusal body, if any. */
function conflictCode(body: string | undefined): string | null {
  if (!body) return null
  try {
    const parsed = JSON.parse(body) as { error?: unknown }
    return typeof parsed.error === 'string' ? parsed.error : null
  } catch {
    return null
  }
}

const ICON_LABEL_KEYS: Record<DataNoticeIcon, MessageKey> = {
  research: 'publisher.dataNotices.icon.research',
  notice: 'publisher.dataNotices.icon.notice',
  info: 'publisher.dataNotices.icon.info',
}

/** Where a field's error says its limit. */
const FIELD_MAX: Record<string, number> = {
  label: DATA_NOTICE_LABEL_MAX_LEN,
  text: DATA_NOTICE_TEXT_MAX_LEN,
  lang: DATA_NOTICE_LANG_MAX_LEN,
}

/** How long the drawer's result count waits for typing to pause before
 *  it is said, so a screen reader hears one count, not one a keystroke. */
const RESULTS_SAY_DELAY_MS = 400

/** The assign drawer's state, kept by the card rather than the drawer's
 *  DOM, so a repaint for anything else (a save, a delete) redraws the
 *  drawer as the admin left it: the choice, the search, the ticks and
 *  the list already read. */
interface DrawerState {
  entryId: string
  /** The entry's id, or `none`. */
  choice: string
  search: string
  onlyUndecided: boolean
  picks: Map<string, PublisherDataset>
  /** The datasets read, or null before the first read lands. */
  all: PublisherDataset[] | null
  /** The read stopped at its page cap with rows still unread. */
  truncated: boolean
  failed: boolean
  /** Which list `all` holds (the undecided ones, or every one). */
  loadedUndecided: boolean | null
  /** Bumped by every read, so a slow one that answers after a newer
   *  one is dropped rather than painted over it. */
  readSeq: number
}

/** The open editor and drawer, which a late answer must not pull the
 *  admin out of. */
const REGION_SELECTOR = '.publisher-nodeprofile-notice-editor, .publisher-nodeprofile-notice-drawer'

/**
 * The notice library card (`docs/DATA_DISCLAIMER_PLAN.md` §Publisher
 * portal): the node's choice for undecided datasets, the entries with
 * their usage, an editor with counters, the live preview, and the
 * *Assign to datasets…* drawer. Each part saves on its own, as the
 * Embedding card does, so nothing here waits on the profile's Save.
 *
 * *Show datasets with a notice on the output page* (1d) is the node's
 * `output` option, which the output page and the exhibit reads enforce.
 * It and the undecided option are one setting on the wire, replaced
 * whole, so each saves with the other's **stored** value, never its pick
 * on screen, and each is refused when the stored options could not be
 * read.
 *
 * **State and focus.** Everything the admin has in hand (the draft, the
 * drawer, the undecided pick) is the card's, not the DOM's, and every
 * write in flight is flagged card-wide, so a repaint neither loses work
 * nor offers a second send. A repaint puts focus back on the control
 * that had it. A write that finishes moves focus to where its flow
 * ends (the entry's own button, the heading after a delete) unless the
 * admin has since moved into another editor or drawer, and only then
 * says its message, in a status line outside the repainted part, so
 * the focus move does not talk over it.
 */
export function buildDataNoticeCard(options: DataNoticeCardOptions): HTMLElement {
  const id = `nodeprofile-notices-${++cardCount}`
  let library = options.library
  const fetchFn = options.fetchFn
  /** The entry being edited (or a new one), and the open drawer. */
  let editing: Draft | null = null
  let editorErrors: PublisherValidationError[] = []
  let drawerState: DrawerState | null = null
  /** The undecided option as picked but not yet saved. */
  let undecidedPick: 'none' | 'default' | null = null
  /** The output-page switch as set but not yet saved. */
  let outputPick: 'allow' | 'refuse' | null = null
  /** Writes in flight. Card-wide, since a repaint builds fresh buttons
   *  that a per-button flag would not stop. */
  // `options` covers both option saves, the undecided choice and the
  // output switch: each sends the other's stored value and the node
  // replaces `dataNotices` whole, so a second save sent while the first
  // was out would put back what the first changed.
  const inFlight = { editor: false, options: false, assign: false, deletes: new Set<string>() }
  const OPTION_SAVES = () => [`#${id}-undecided-save`, `#${id}-output-save`]
  const markOptionSaves = (busy: boolean): void => {
    for (const sel of OPTION_SAVES()) {
      const b = card.querySelector(sel)
      if (busy) b?.setAttribute('aria-disabled', 'true')
      else b?.removeAttribute('aria-disabled')
    }
  }
  let resultsTimer: ReturnType<typeof setTimeout> | null = null
  /** The drawer's result count. One node for the card's life, moved
   *  into each repaint's drawer, so a repaint for anything else is not
   *  a new live region with the same count to say again. */
  const resultsStatus = el('p', { className: 'publisher-nodeprofile-hint', id: `${id}-drawer-results-status`, role: 'status' })
  const preview = createNoticePreview()
  /** Said in the preview's place while the editor's text is empty. */
  const previewEmpty = el('p', {
    className: 'publisher-nodeprofile-hint',
    textContent: t('publisher.dataNotices.preview.empty'),
  })

  const card = el('section', {
    className: 'publisher-card publisher-glass publisher-nodeprofile-notices',
    id,
  })
  card.setAttribute('aria-labelledby', `${id}-heading`)
  const heading = el('h2', {
    className: 'publisher-card-heading',
    id: `${id}-heading`,
    textContent: t('publisher.dataNotices.heading'),
  })
  heading.tabIndex = -1
  // Outside the part each repaint replaces, so it is one element a
  // screen reader keeps listening to, and near the top, so a message is
  // seen without scrolling past the list.
  const status = el('div', { className: 'publisher-nodeprofile-status', role: 'status' })
  const body = el('div', { className: 'publisher-nodeprofile-notices-body' })
  card.append(
    heading,
    el('p', { className: 'publisher-nodeprofile-hint', textContent: t('publisher.dataNotices.intro') }),
    status,
    body,
  )

  /** Whether the status holds the editor's "fix the marked fields",
   *  which goes once the last marked field is typed in. */
  let fieldsSaid = false
  const say = (message: string, error = false): void => {
    status.textContent = message
    status.classList.toggle('publisher-nodeprofile-status-error', error)
    fieldsSaid = false
  }
  const sayFields = (): void => {
    say(t('publisher.dataNotices.error.fields'), true)
    fieldsSaid = true
  }

  /** A usage link. `linkId` lets a repaint put focus back on it. */
  const link = (href: string, text: string, linkId: string): HTMLAnchorElement => {
    const a = el('a', { href, textContent: text, className: 'publisher-nodeprofile-notice-usage-link', id: linkId })
    if (options.routerNavigate) {
      a.addEventListener('click', e => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        options.routerNavigate!(href)
      })
    }
    return a
  }

  /** Read the library again after a write, so usage and the default
   *  are the server's. A failed read keeps what the card had; a read
   *  whose settings failed keeps the options it had read before. */
  const reload = async (): Promise<boolean> => {
    const fresh = await fetchDataNoticeLibrary({ fetchFn })
    if (!fresh) return false
    library =
      fresh.optionsRead === false && library.optionsRead !== false
        ? { ...fresh, options: library.options, optionsRead: library.optionsRead }
        : fresh
    return true
  }

  /** What a successful options save stored, kept before the reload that
   *  follows it: a reload that fails, or reads no settings, keeps the
   *  options the card has, and those must be the saved ones, or the
   *  redrawn controls show the old setting and the next save of the
   *  other option sends it back. The response's own copy when it has a
   *  well-formed one, else what was sent. */
  const keepSaved = (sent: DataNoticeOptions, stored: DataNoticeOptions | undefined): void => {
    const saved =
      stored && (stored.undecided === 'none' || stored.undecided === 'default') && (stored.output === 'allow' || stored.output === 'refuse')
        ? { undecided: stored.undecided, output: stored.output }
        : sent
    library = { ...library, options: saved, optionsRead: true }
  }

  const sessionOr = (res: { ok: false; kind: string }, fallback: string): void => {
    if (res.kind === 'session' && handleSessionError({ navigate: options.navigate }) === 'navigating') return
    say(res.kind === 'session' ? t('publisher.nodeProfile.error.session') : fallback, true)
  }

  // ----- Focus -----

  /** Whether the admin has moved on from the write that just finished:
   *  focus sits outside the card (another card, the nav), or in an open
   *  editor or drawer that is none of the write's own (`own`: a draft,
   *  or a drawer's state). Focus on the page's body has nowhere to stay
   *  (the element that held it was removed), so that is not elsewhere.
   *  Read before the write changes the state, so its own editor or
   *  drawer still counts as its own. */
  const focusIsElsewhere = (...own: (Draft | DrawerState | null)[]): boolean => {
    const active = document.activeElement
    if (!(active instanceof HTMLElement) || active === document.body) return false
    if (!card.contains(active)) return true
    if (!body.contains(active)) return false
    const region = active.closest(REGION_SELECTOR)
    if (!region) return false
    return region.classList.contains('publisher-nodeprofile-notice-editor')
      ? !own.includes(editing)
      : !own.includes(drawerState)
  }

  /** Focus the first of `ids` the card holds, else the heading. */
  const focusFirst = (...ids: string[]): void => {
    for (const target of ids) {
      const node = card.querySelector<HTMLElement>(`#${CSS.escape(target)}`)
      if (node) {
        node.focus()
        return
      }
    }
    heading.focus()
  }

  /** Repaint, then (unless `elsewhere`) focus where the flow ends, then
   *  say its message. */
  const finish = (
    elsewhere: boolean,
    focus: string[],
    message?: { text: string; error?: boolean },
  ): void => {
    render()
    if (!elsewhere) focusFirst(...focus)
    if (message) say(message.text, message.error)
  }

  const entryButtonId = (action: 'edit' | 'assign' | 'delete', entryId: string): string => `${id}-${action}-${entryId}`

  // ----- The undecided option -----
  const undecidedSection = (): HTMLElement => {
    const hasDefault = library.notices.some(n => n.isDefault)
    const count = library.undecidedDatasets
    const countText = plural(
      count,
      { one: 'publisher.dataNotices.undecided.count.one', other: 'publisher.dataNotices.undecided.count.other' },
      { count },
    )
    const section = el('div', { className: 'publisher-nodeprofile-notice-undecided' })
    if (!options.canEdit) {
      section.append(
        el('p', {
          className: 'publisher-nodeprofile-hint',
          textContent:
            library.options.undecided === 'default'
              ? t('publisher.dataNotices.undecided.readOnlyDefault', { count: countText })
              : t('publisher.dataNotices.undecided.readOnlyNone', { count: countText }),
        }),
      )
      return section
    }
    const picked = undecidedPick ?? library.options.undecided
    const fieldset = el('fieldset', { className: 'publisher-nodeprofile-embed-modes' })
    fieldset.append(
      el('legend', { className: 'publisher-field-label', textContent: t('publisher.dataNotices.undecided.legend') }),
      el('p', { className: 'publisher-nodeprofile-hint', id: `${id}-undecided-help`, textContent: t('publisher.dataNotices.undecided.help') }),
      el('p', { className: 'publisher-nodeprofile-hint', id: `${id}-undecided-count` }, [
        count > 0 ? link(noticeListHref('undecided'), countText, `${id}-undecided-link`) : countText,
      ]),
    )
    const describedBy = [`${id}-undecided-help`, `${id}-undecided-count`]
    const radios: HTMLInputElement[] = []
    for (const value of ['none', 'default'] as const) {
      const radio = el('input', {
        type: 'radio',
        name: `${id}-undecided`,
        value,
        id: `${id}-undecided-${value}`,
        className: 'publisher-nodeprofile-embed-radio',
        checked: picked === value,
      })
      // Turning it on needs a default entry (409 no_default_notice):
      // said beside the choice rather than refused after a save.
      if (value === 'default' && !hasDefault && picked !== 'default') {
        radio.disabled = true
        radio.setAttribute('aria-describedby', `${id}-undecided-needs-default`)
      }
      radio.addEventListener('change', () => {
        if (radio.checked) undecidedPick = value
      })
      radios.push(radio)
      fieldset.append(
        el('div', { className: 'publisher-nodeprofile-feature-row' }, [
          radio,
          el('label', {
            className: 'publisher-nodeprofile-feature-name',
            htmlFor: radio.id,
            textContent:
              value === 'none' ? t('publisher.dataNotices.undecided.none') : t('publisher.dataNotices.undecided.default'),
          }),
        ]),
      )
    }
    if (!hasDefault) {
      fieldset.append(
        el('p', {
          className: 'publisher-nodeprofile-hint',
          id: `${id}-undecided-needs-default`,
          textContent: t('publisher.dataNotices.undecided.needsDefault'),
        }),
      )
      describedBy.push(`${id}-undecided-needs-default`)
    }
    fieldset.setAttribute('aria-describedby', describedBy.join(' '))
    const save = el('button', {
      type: 'button',
      id: `${id}-undecided-save`,
      className: 'publisher-button publisher-button-secondary publisher-nodeprofile-notice-undecided-save',
      textContent: t('publisher.dataNotices.undecided.save'),
    })
    if (inFlight.options) save.setAttribute('aria-disabled', 'true')
    save.addEventListener('click', () => {
      if (inFlight.options) return
      // `output` goes back as stored, so it must have been read.
      if (library.optionsRead === false) {
        say(t('publisher.dataNotices.error.optionsUnread'), true)
        return
      }
      const chosen = radios.find(r => r.checked)?.value === 'default' ? 'default' : 'none'
      inFlight.options = true
      markOptionSaves(true)
      say('')
      // Replaced whole: `output` goes back as stored (1d's setting).
      const sent: DataNoticeOptions = { undecided: chosen, output: library.options.output }
      void publisherSend<NodeSettingsResponse>(SETTINGS_ENDPOINT, { dataNotices: sent }, { method: 'PUT', fetchFn })
        .then(async res => {
          const conflict = !res.ok && res.kind === 'server' && res.status === 409
          if (res.ok) keepSaved(sent, res.data?.dataNotices)
          // The library read first, with the save still flagged: until
          // it lands the old buttons are still drawn and must not send.
          if (res.ok || conflict) await reload()
          inFlight.options = false
          // Read after the reload, which is the last wait before the
          // repaint, so a move the admin made during it counts.
          const elsewhere = focusIsElsewhere(null)
          if (res.ok) {
            // A pick made while the save was out is the admin's next
            // choice, not this one: it stays.
            if (undecidedPick === chosen) undecidedPick = null
            finish(elsewhere, [`${id}-undecided-${chosen}`], { text: t('publisher.dataNotices.saved') })
            return
          }
          if (conflict) {
            finish(elsewhere, [`${id}-undecided-save`], { text: t('publisher.dataNotices.error.noDefault'), error: true })
            return
          }
          markOptionSaves(false)
          sessionOr(res, t('publisher.nodeProfile.error.generic'))
        })
    })
    section.append(fieldset, save)
    return section
  }

  // ----- The output page -----
  const outputSection = (): HTMLElement => {
    const section = el('div', { className: 'publisher-nodeprofile-notice-output' })
    if (!options.canEdit) {
      section.append(
        el('p', {
          className: 'publisher-nodeprofile-hint',
          // Unread, the stored value is the default, which says nothing.
          textContent:
            library.optionsRead === false
              ? t('publisher.dataNotices.output.readOnlyUnread')
              : library.options.output === 'refuse'
                ? t('publisher.dataNotices.output.readOnlyRefuse')
                : t('publisher.dataNotices.output.readOnlyAllow'),
        }),
      )
      return section
    }
    const picked = outputPick ?? library.options.output
    const box = el('input', {
      type: 'checkbox',
      id: `${id}-output`,
      className: 'publisher-nodeprofile-feature-toggle',
      checked: picked === 'allow',
    })
    // Unread, the box shows the default, which may not be the node's.
    const unread = library.optionsRead === false
    box.setAttribute('aria-describedby', unread ? `${id}-output-help ${id}-output-unread` : `${id}-output-help`)
    box.addEventListener('change', () => {
      outputPick = box.checked ? 'allow' : 'refuse'
    })
    const save = el('button', {
      type: 'button',
      id: `${id}-output-save`,
      className: 'publisher-button publisher-button-secondary',
      textContent: t('publisher.dataNotices.output.save'),
    })
    if (inFlight.options) save.setAttribute('aria-disabled', 'true')
    save.addEventListener('click', () => {
      if (inFlight.options) return
      // `undecided` goes back as stored, so it must have been read.
      if (library.optionsRead === false) {
        say(t('publisher.dataNotices.error.optionsUnread'), true)
        return
      }
      const chosen = box.checked ? 'allow' : 'refuse'
      inFlight.options = true
      markOptionSaves(true)
      say('')
      // Replaced whole: `undecided` goes back as stored.
      const sent: DataNoticeOptions = { undecided: library.options.undecided, output: chosen }
      void publisherSend<NodeSettingsResponse>(SETTINGS_ENDPOINT, { dataNotices: sent }, { method: 'PUT', fetchFn })
        .then(async res => {
          // A stored "show the default" with no default to show, which
          // the node refuses whatever else is sent.
          const conflict = !res.ok && res.kind === 'server' && res.status === 409
          if (res.ok) keepSaved(sent, res.data?.dataNotices)
          if (res.ok || conflict) await reload()
          inFlight.options = false
          const elsewhere = focusIsElsewhere(null)
          if (res.ok) {
            if (outputPick === chosen) outputPick = null
            // The button, not the box: the box's long description would
            // be read again ahead of the status (VoiceOver can cut it).
            finish(elsewhere, [`${id}-output-save`], { text: t('publisher.dataNotices.output.saved') })
            return
          }
          if (conflict) {
            finish(elsewhere, [`${id}-output-save`], { text: t('publisher.dataNotices.output.error.noDefault'), error: true })
            return
          }
          markOptionSaves(false)
          sessionOr(res, t('publisher.nodeProfile.error.generic'))
        })
    })
    section.append(
      el('div', { className: 'publisher-nodeprofile-feature-row' }, [
        box,
        el('label', {
          className: 'publisher-nodeprofile-feature-name',
          htmlFor: box.id,
          textContent: t('publisher.dataNotices.output.label'),
        }),
      ]),
      el('p', { className: 'publisher-nodeprofile-hint', id: `${id}-output-help`, textContent: t('publisher.dataNotices.output.help') }),
      ...(unread
        ? [el('p', { className: 'publisher-nodeprofile-hint', id: `${id}-output-unread`, textContent: t('publisher.dataNotices.output.readOnlyUnread') })]
        : []),
      save,
    )
    return section
  }

  // ----- One entry -----
  const entryRow = (entry: DataNoticeEntry): HTMLElement => {
    const li = el('li', { className: 'publisher-nodeprofile-notice-entry' })
    li.dataset.noticeId = entry.id
    const headingId = `${id}-entry-${entry.id}`
    const head = el('div', { className: 'publisher-nodeprofile-notice-entry-head' })
    head.append(noticeIcon(dataNoticeIconOrDefault(entry.icon)))
    const label = el('h3', { className: 'publisher-nodeprofile-notice-label', id: headingId })
    // Focusable from script, for a flow that ends on this entry.
    label.tabIndex = -1
    label.append(operatorText(document, 'span', 'publisher-nodeprofile-notice-label-text', entry.label, entry.lang || null))
    head.append(label)
    if (entry.isDefault) {
      head.append(el('span', { className: 'publisher-badge', textContent: t('publisher.dataNotices.entry.default') }))
    }
    li.append(head)
    const problemId = `${id}-problem-${entry.id}`
    if (entry.problem) {
      li.append(
        el('p', {
          className: 'publisher-nodeprofile-embed-problem',
          id: problemId,
          textContent:
            entry.problem === 'unreadable'
              ? t('publisher.dataNotices.entry.problemUnreadable')
              : entry.problem === 'unknown-icon'
                ? t('publisher.dataNotices.entry.problemIcon')
                : t('publisher.dataNotices.entry.problemOther'),
        }),
      )
    }
    li.append(operatorText(document, 'p', 'publisher-nodeprofile-notice-text', entry.text, entry.lang || null))

    // Usage: "Assigned to 12 datasets", and for the default while the
    // node shows it on undecided datasets, a second line saying so.
    // Two lines rather than one joined sentence, so each translates
    // whole.
    const usage = el('p', { className: 'publisher-nodeprofile-hint publisher-nodeprofile-notice-usage' })
    const assigned = plural(
      entry.usage,
      { one: 'publisher.dataNotices.entry.assigned.one', other: 'publisher.dataNotices.entry.assigned.other' },
      { count: entry.usage },
    )
    usage.append(entry.usage > 0 ? link(noticeListHref(entry.id), assigned, `${id}-usage-${entry.id}`) : assigned)
    li.append(usage)
    if (entry.isDefault && library.options.undecided === 'default' && library.undecidedDatasets > 0) {
      const shown = plural(
        library.undecidedDatasets,
        { one: 'publisher.dataNotices.entry.shownUndecided.one', other: 'publisher.dataNotices.entry.shownUndecided.other' },
        { count: library.undecidedDatasets },
      )
      li.append(el('p', { className: 'publisher-nodeprofile-hint publisher-nodeprofile-notice-usage' }, [
        link(noticeListHref('undecided'), shown, `${id}-shown-${entry.id}`),
      ]))
    }

    if (!options.canEdit) return li
    const actions = el('div', { className: 'publisher-nodeprofile-notice-actions' })
    const edit = el('button', {
      type: 'button',
      id: entryButtonId('edit', entry.id),
      className: 'publisher-button publisher-button-secondary',
      textContent: t('publisher.dataNotices.entry.edit'),
    })
    edit.setAttribute('aria-describedby', headingId)
    edit.addEventListener('click', () => {
      editing = draftFrom(entry, library)
      editorErrors = []
      drawerState = null
      render()
      focusFirst(`${id}-label`)
    })

    const open = drawerState?.entryId === entry.id
    const assign = el('button', {
      type: 'button',
      id: entryButtonId('assign', entry.id),
      className: 'publisher-button publisher-button-secondary',
      textContent: t('publisher.dataNotices.entry.assign'),
    })
    assign.setAttribute('aria-expanded', String(open))
    if (open) assign.setAttribute('aria-controls', `${id}-drawer`)
    // An entry visitors cannot be shown is not offered for assigning,
    // but stays in the tab order, described by why.
    const unassignable = entry.problem === 'unreadable'
    if (unassignable) {
      assign.setAttribute('aria-disabled', 'true')
      assign.setAttribute('aria-describedby', `${headingId} ${problemId}`)
    } else {
      assign.setAttribute('aria-describedby', headingId)
    }
    assign.addEventListener('click', () => {
      if (unassignable) return
      if (drawerState?.entryId === entry.id) {
        drawerState = null
        render()
        focusFirst(entryButtonId('assign', entry.id))
        return
      }
      drawerState = {
        entryId: entry.id,
        choice: entry.id,
        search: '',
        onlyUndecided: library.undecidedDatasets > 0,
        picks: new Map(),
        all: null,
        truncated: false,
        failed: false,
        loadedUndecided: null,
        readSeq: 0,
      }
      editing = null
      render()
      focusFirst(`${id}-drawer-heading`)
      void loadDrawer(drawerState)
    })

    const remove = el('button', {
      type: 'button',
      id: entryButtonId('delete', entry.id),
      className: 'publisher-button publisher-button-secondary publisher-nodeprofile-notice-delete',
      textContent: t('publisher.dataNotices.entry.delete'),
    })
    // Delete is refused while a dataset uses the entry, or while it is
    // the default undecided datasets show: said up front, beside it.
    const blockedBy =
      entry.usage > 0
        ? plural(
            entry.usage,
            { one: 'publisher.dataNotices.entry.inUse.one', other: 'publisher.dataNotices.entry.inUse.other' },
            { count: entry.usage },
          )
        : entry.isDefault && library.options.undecided === 'default'
          ? t('publisher.dataNotices.entry.defaultInUse')
          : null
    if (blockedBy) {
      remove.disabled = true
      const why = el('span', {
        className: 'publisher-nodeprofile-hint',
        id: `${id}-delete-why-${entry.id}`,
        textContent: blockedBy,
      })
      remove.setAttribute('aria-describedby', `${headingId} ${why.id}`)
      actions.append(edit, assign, remove, why)
    } else {
      remove.setAttribute('aria-describedby', headingId)
      if (inFlight.deletes.has(entry.id)) remove.setAttribute('aria-disabled', 'true')
      remove.addEventListener('click', () => {
        if (inFlight.deletes.has(entry.id)) return
        const confirmFn = options.confirm ?? ((message: string) => window.confirm(message))
        if (!confirmFn(t('publisher.dataNotices.entry.deleteConfirm', { label: entry.label }))) return
        inFlight.deletes.add(entry.id)
        remove.setAttribute('aria-disabled', 'true')
        void publisherSend<{ deleted: boolean }>(
          `${DATA_NOTICES_ENDPOINT}/${encodeURIComponent(entry.id)}`,
          undefined,
          { method: 'DELETE', fetchFn },
        ).then(async res => {
          const gone = res.ok || res.kind === 'not_found'
          const conflict = !res.ok && res.kind === 'server' && res.status === 409
          // The read first, with the delete still flagged (see the
          // undecided save).
          if (gone || conflict) await reload()
          inFlight.deletes.delete(entry.id)
          // The entry's own editor or drawer is the delete's own: it
          // closes with the entry, so focus there is not elsewhere.
          const elsewhere = focusIsElsewhere(
            null,
            editing?.id === entry.id ? editing : null,
            drawerState?.entryId === entry.id ? drawerState : null,
          )
          if (gone) {
            // Gone either way, whatever the read said.
            library = { ...library, notices: library.notices.filter(n => n.id !== entry.id) }
            if (editing?.id === entry.id) editing = null
            if (drawerState?.entryId === entry.id) drawerState = null
            finish(elsewhere, [`${id}-heading`], { text: t('publisher.dataNotices.deleted', { label: entry.label }) })
            return
          }
          if (conflict) {
            finish(elsewhere, [headingId], {
              text:
                conflictCode(res.body) === 'default_in_use'
                  ? t('publisher.dataNotices.error.deleteDefaultInUse')
                  : t('publisher.dataNotices.error.inUse'),
              error: true,
            })
            return
          }
          card.querySelector(`#${entryButtonId('delete', entry.id)}`)?.removeAttribute('aria-disabled')
          sessionOr(res, t('publisher.nodeProfile.error.generic'))
        })
      })
      actions.append(edit, assign, remove)
    }
    li.append(actions)
    // The drawer opens under the entry it assigns, so it follows its
    // button in reading order.
    if (open && drawerState) li.append(drawer(entry, drawerState))
    return li
  }

  // ----- The editor -----
  const editor = (draft: Draft): HTMLElement => {
    const form = el('div', { className: 'publisher-nodeprofile-notice-editor' })
    form.setAttribute('role', 'group')
    form.setAttribute('aria-labelledby', `${id}-editor-heading`)
    form.append(
      el('h3', {
        className: 'publisher-nodeprofile-notice-editor-heading',
        id: `${id}-editor-heading`,
        textContent: draft.id ? t('publisher.dataNotices.editor.headingEdit') : t('publisher.dataNotices.editor.headingNew'),
      }),
    )
    if (draft.id) {
      form.append(el('p', { className: 'publisher-form-help', textContent: t('publisher.dataNotices.editor.everywhere') }))
    }
    const errorFor = (field: string): PublisherValidationError | undefined => editorErrors.find(e => e.field === field)

    /** Draws a field's error, and takes it away as soon as the field is
     *  typed in again. */
    const withError = (
      wrap: HTMLElement,
      input: HTMLInputElement | HTMLTextAreaElement,
      field: string,
      described: string[],
    ): void => {
      const error = errorFor(field)
      if (error) {
        input.setAttribute('aria-invalid', 'true')
        const err = el('p', { className: 'publisher-form-error', id: `${id}-${field}-err`, textContent: fieldErrorText(error) })
        wrap.append(err)
        input.addEventListener(
          'input',
          () => {
            editorErrors = editorErrors.filter(e => e.field !== field)
            input.removeAttribute('aria-invalid')
            err.remove()
            input.setAttribute('aria-describedby', described.join(' '))
            if (editorErrors.length === 0 && fieldsSaid) say('')
          },
          { once: true },
        )
        input.setAttribute('aria-describedby', [...described, err.id].join(' '))
      } else {
        input.setAttribute('aria-describedby', described.join(' '))
      }
    }

    /** A text field with a live counter in UTF-16 units, the unit the
     *  server's bounds use. */
    const counted = (field: 'label' | 'text', max: number): HTMLElement => {
      const inputId = `${id}-${field}`
      const wrap = el('div', { className: 'publisher-form-field' })
      wrap.append(
        el('label', {
          className: 'publisher-form-label',
          htmlFor: inputId,
          textContent: field === 'label' ? t('publisher.dataNotices.editor.label') : t('publisher.dataNotices.editor.text'),
        }),
      )
      const input =
        field === 'label'
          ? el('input', { type: 'text', id: inputId, className: 'publisher-form-input', value: draft.label })
          : el('textarea', { id: inputId, className: 'publisher-form-input', rows: 5, value: draft.text })
      input.lang = draft.lang
      input.setAttribute('aria-required', 'true')
      const counter = el('p', { className: 'publisher-form-help publisher-nodeprofile-notice-counter', id: `${inputId}-count` })
      const help = el('p', {
        className: 'publisher-form-help',
        id: `${inputId}-help`,
        textContent: field === 'label' ? t('publisher.dataNotices.editor.labelHelp') : t('publisher.dataNotices.editor.textHelp'),
      })
      const count = (): void => {
        const n = cleanDisplayLineInput(input.value).length
        const over = n > max
        // Over the limit is said in words, not only by the colour.
        counter.textContent = over
          ? t('publisher.dataNotices.editor.counterOver', { count: String(n), max: String(max), over: String(n - max) })
          : t('publisher.dataNotices.editor.counter', { count: String(n), max: String(max) })
        counter.classList.toggle('publisher-nodeprofile-notice-counter-over', over)
      }
      input.addEventListener('input', () => {
        if (field === 'label') draft.label = input.value
        else draft.text = input.value
        count()
        showPreview(draft)
      })
      count()
      wrap.append(input, help, counter)
      withError(wrap, input, field, [help.id, counter.id])
      return wrap
    }
    form.append(counted('label', DATA_NOTICE_LABEL_MAX_LEN), counted('text', DATA_NOTICE_TEXT_MAX_LEN))

    // Language: optional, the screen-reader voice for the operator's words.
    const langWrap = el('div', { className: 'publisher-form-field' })
    const langInput = el('input', { type: 'text', id: `${id}-lang`, className: 'publisher-form-input', value: draft.lang })
    langInput.dir = 'ltr'
    langInput.spellcheck = false
    langInput.addEventListener('input', () => {
      draft.lang = langInput.value
      showPreview(draft)
    })
    const langHelp = el('p', { className: 'publisher-form-help', id: `${id}-lang-help`, textContent: t('publisher.dataNotices.editor.langHelp') })
    langWrap.append(
      el('label', { className: 'publisher-form-label', htmlFor: langInput.id, textContent: t('publisher.dataNotices.editor.lang') }),
      langInput,
      langHelp,
    )
    withError(langWrap, langInput, 'lang', [langHelp.id])
    form.append(langWrap)

    // Icon: three choices, each shown as it draws.
    const icons = el('fieldset', { className: 'publisher-nodeprofile-notice-icons' })
    icons.append(el('legend', { className: 'publisher-field-label', textContent: t('publisher.dataNotices.editor.icon') }))
    for (const icon of DATA_NOTICE_ICONS) {
      const radio = el('input', {
        type: 'radio',
        name: `${id}-icon`,
        value: icon,
        id: `${id}-icon-${icon}`,
        checked: draft.icon === icon,
      })
      radio.addEventListener('change', () => {
        if (!radio.checked) return
        draft.icon = icon
        showPreview(draft)
      })
      const sample = el('span', { className: 'publisher-nodeprofile-notice-icon-sample data-notice' })
      sample.append(noticeIcon(icon))
      icons.append(
        el('div', { className: 'publisher-nodeprofile-feature-row' }, [
          radio,
          el('label', { htmlFor: radio.id, className: 'publisher-nodeprofile-feature-name' }, [sample, ` ${t(ICON_LABEL_KEYS[icon])}`]),
        ]),
      )
    }
    form.append(icons)

    // Default: preselected in the dataset form; shown on undecided
    // datasets while the node's option is on.
    const defaultBox = el('input', { type: 'checkbox', id: `${id}-default`, checked: draft.isDefault })
    defaultBox.addEventListener('change', () => {
      draft.isDefault = defaultBox.checked
    })
    const defaultHelp = el('p', { className: 'publisher-form-help', id: `${id}-default-help`, textContent: t('publisher.dataNotices.editor.defaultHelp') })
    defaultBox.setAttribute('aria-describedby', defaultHelp.id)
    form.append(
      el('div', { className: 'publisher-nodeprofile-feature-row' }, [
        defaultBox,
        el('label', { htmlFor: defaultBox.id, className: 'publisher-nodeprofile-feature-name', textContent: t('publisher.dataNotices.editor.default') }),
      ]),
      defaultHelp,
    )

    const save = el('button', {
      type: 'button',
      id: `${id}-save`,
      className: 'publisher-button publisher-button-primary publisher-nodeprofile-notice-save',
      textContent: t('publisher.dataNotices.editor.save'),
    })
    if (inFlight.editor) save.setAttribute('aria-disabled', 'true')
    const cancel = el('button', {
      type: 'button',
      id: `${id}-cancel`,
      className: 'publisher-button publisher-button-secondary',
      textContent: t('publisher.dataNotices.editor.cancel'),
    })
    cancel.addEventListener('click', () => {
      const back = draft.id
      editing = null
      editorErrors = []
      render()
      focusFirst(...(back ? [entryButtonId('edit', back)] : []), `${id}-add`)
    })
    save.addEventListener('click', () => {
      if (inFlight.editor) return
      const body: DataNoticeInput = {
        // What was typed, cleaned the way the strip can show it: a
        // pasted line break becomes a space (`cleanDisplayLineInput`).
        label: cleanDisplayLineInput(draft.label),
        text: cleanDisplayLineInput(draft.text),
        lang: draft.lang.trim() || DEFAULT_DATA_NOTICE_LANG,
        icon: draft.icon,
        isDefault: draft.isDefault,
      }
      // The shared rules first, so an over-long field is said here.
      const local = validateDataNoticeFields(body as unknown as Record<string, unknown>)
      if (!local.ok) {
        editorErrors = local.errors
        render()
        focusFirstError()
        sayFields()
        return
      }
      const mine = draft
      inFlight.editor = true
      save.setAttribute('aria-disabled', 'true')
      say('')
      const path = draft.id ? `${DATA_NOTICES_ENDPOINT}/${encodeURIComponent(draft.id)}` : DATA_NOTICES_ENDPOINT
      void publisherSend<{ notice: DataNoticeEntry }>(path, body, { method: draft.id ? 'PUT' : 'POST', fetchFn })
        .then(async res => {
          const code = !res.ok && res.kind === 'server' && res.status === 409 ? conflictCode(res.body) : null
          // The read first, with the save still flagged (see the
          // undecided save): a saved entry, one that went away, or a
          // default another admin moved.
          const readOk = res.ok || res.kind === 'not_found' || code === 'default_conflict' ? await reload() : false
          inFlight.editor = false
          // Read after the last wait and before the state changes: this
          // editor still counts as the save's own while `editing` is its
          // draft, and an editor the admin opened meanwhile is not.
          const elsewhere = focusIsElsewhere(mine)
          const stillMine = editing === mine
          if (res.ok) {
            const saved = res.data.notice
            // A read that landed is the server's word, and newer than this
            // answer: another admin may have deleted the entry or moved the
            // default since. The answer, the entry as stored, stands in
            // only when the read failed.
            if (!readOk) {
              const others = saved.isDefault
                ? library.notices.filter(n => n.id !== saved.id).map(n => (n.isDefault ? { ...n, isDefault: false } : n))
                : library.notices.filter(n => n.id !== saved.id)
              const at = library.notices.findIndex(n => n.id === saved.id)
              const notices = at >= 0 ? library.notices.map(n => (n.id === saved.id ? saved : others.find(o => o.id === n.id)!)) : [...others, saved]
              library = { ...library, notices }
            }
            if (stillMine && !sameAsSent(mine, body)) {
              // Typed into while the save was out: the editor stays, with
              // what is not saved yet, now editing the saved entry, so its
              // next save updates it rather than adding another.
              mine.id = saved.id
              editorErrors = []
              render()
              say(t('publisher.dataNotices.savedStillEditing'))
              return
            }
            if (stillMine) {
              editing = null
              editorErrors = []
            }
            finish(elsewhere, [entryButtonId('edit', saved.id), `${id}-add`], { text: t('publisher.dataNotices.saved') })
            return
          }
          if (res.kind === 'validation') {
            // Errors on a field the editor shows land under it; any
            // other (a malformed body's `_root`) is said in the status.
            const fields = res.errors.filter(e => EDITOR_FIELDS.has(e.field))
            const other = res.errors.find(e => !EDITOR_FIELDS.has(e.field))
            if (stillMine) editorErrors = fields
            render()
            if (!elsewhere && stillMine) {
              if (fields.length > 0) focusFirstError()
              else focusFirst(`${id}-save`)
            }
            if (other && fields.length === 0) say(fieldErrorText(other), true)
            else sayFields()
            return
          }
          if (res.kind === 'server' && res.status === 409) {
            // Another admin moved the default: the read above shows
            // where it is now.
            finish(elsewhere || !stillMine, [`${id}-save`], {
              text: code === 'default_conflict' ? t('publisher.dataNotices.error.defaultConflict') : t('publisher.dataNotices.error.defaultInUse'),
              error: true,
            })
            return
          }
          if (res.kind === 'not_found') {
            if (stillMine) editing = null
            finish(elsewhere, [`${id}-heading`], { text: t('publisher.dataNotices.error.gone'), error: true })
            return
          }
          card.querySelector(`#${id}-save`)?.removeAttribute('aria-disabled')
          sessionOr(res, t('publisher.nodeProfile.error.generic'))
        })
    })
    form.append(el('div', { className: 'publisher-nodeprofile-actions' }, [save, cancel]))
    return form
  }

  const fieldErrorText = (error: PublisherValidationError): string => {
    switch (error.code) {
      case 'required':
        return t('publisher.dataNotices.error.required')
      case 'too_long':
        return FIELD_MAX[error.field]
          ? t('publisher.dataNotices.error.tooLong', { max: String(FIELD_MAX[error.field]) })
          : error.message
      case 'invalid_characters':
        return t('publisher.dataNotices.error.characters')
      case 'label_taken':
        return t('publisher.dataNotices.error.labelTaken')
      default:
        return error.field === 'lang' ? t('publisher.dataNotices.error.lang') : error.message
    }
  }

  const focusFirstError = (): void => {
    const first = editorErrors[0]
    if (first) focusFirst(`${id}-${first.field}`)
  }

  // ----- The preview -----
  const showPreview = (draft: Pick<Draft, 'label' | 'text' | 'lang' | 'icon'> | null): void => {
    const text = draft ? cleanDisplayLineInput(draft.text) : ''
    if (!draft || text === '') {
      preview.element.hidden = true
      previewEmpty.hidden = !editing
      return
    }
    preview.element.hidden = false
    previewEmpty.hidden = true
    preview.show(
      entryAsNotice({ label: cleanDisplayLineInput(draft.label), text, lang: draft.lang.trim(), icon: draft.icon }),
      t('publisher.dataNotices.preview.dataset'),
    )
  }

  // ----- The assign drawer -----

  /** Read the drawer's list (the undecided datasets, or every one),
   *  unless it already holds that list. */
  const loadDrawer = async (st: DrawerState): Promise<void> => {
    const undecidedOnly = st.onlyUndecided
    if (st.all && st.loadedUndecided === undecidedOnly) {
      paintResults()
      return
    }
    const seq = ++st.readSeq
    st.all = null
    st.failed = false
    paintResults()
    const loaded = await loadDatasetsForNotices(fetchFn, options.navigate, undecidedOnly ? 'undecided' : undefined)
    // A closed drawer, or a newer read, owns what is painted now.
    if (drawerState !== st || seq !== st.readSeq) return
    if (!loaded) {
      st.failed = true
    } else {
      st.all = loaded.datasets
      st.truncated = loaded.truncated
      st.loadedUndecided = undecidedOnly
    }
    paintResults()
  }

  /** Say the result count once typing pauses, and only when it changed. */
  const sayResults = (text: string, now = false): void => {
    if (resultsTimer) clearTimeout(resultsTimer)
    resultsTimer = null
    const apply = (): void => {
      if (resultsStatus.textContent !== text) resultsStatus.textContent = text
    }
    if (now) apply()
    else resultsTimer = setTimeout(apply, RESULTS_SAY_DELAY_MS)
  }

  /** Paint the open drawer's results into the drawer now on the page,
   *  in place, so the search box keeps focus as the admin types. */
  const paintResults = (): void => {
    const st = drawerState
    const results = card.querySelector<HTMLElement>(`#${id}-drawer-results`)
    if (!st || !results) return
    const note = card.querySelector<HTMLElement>(`#${id}-drawer-truncated`)
    if (note) note.hidden = !(st.all && st.truncated)
    if (st.failed) {
      results.replaceChildren()
      sayResults(t('publisher.dataNotices.drawer.loadFailed'), true)
      return
    }
    if (!st.all) {
      results.replaceChildren()
      sayResults(t('publisher.dataNotices.drawer.loading'), true)
      return
    }
    const all = st.all
    const matches = st.search.trim() === ''
      ? all.slice(0, DRAWER_RESULTS_MAX)
      : filterDatasetsByTitle(all, st.search, new Set(), DRAWER_RESULTS_MAX)
    results.replaceChildren(
      ...matches.map(d => {
        const box = el('input', { type: 'checkbox', id: `${id}-pick-${d.id}`, checked: st.picks.has(d.id) })
        box.addEventListener('change', () => {
          // One assignment names at most the server's cap: the tick past
          // it is refused here, and said, rather than by the server.
          if (box.checked && !st.picks.has(d.id) && st.picks.size >= DATA_NOTICE_ASSIGN_MAX) {
            box.checked = false
            sayResults(t('publisher.dataNotices.drawer.tooMany', { max: String(DATA_NOTICE_ASSIGN_MAX) }), true)
            return
          }
          if (box.checked) st.picks.set(d.id, d)
          else st.picks.delete(d.id)
          updateAssign()
        })
        return el('li', { className: 'publisher-nodeprofile-feature-row' }, [
          box,
          el('label', { htmlFor: box.id, className: 'publisher-nodeprofile-feature-name', textContent: d.title }),
        ])
      }),
    )
    // How many the search matched, past the cap on what is listed.
    const matched = st.search.trim() === '' ? all.length : filterDatasetsByTitle(all, st.search, new Set(), all.length).length
    sayResults(
      matched > matches.length
        ? plural(
            matched,
            { one: 'publisher.dataNotices.drawer.resultsCapped.one', other: 'publisher.dataNotices.drawer.resultsCapped.other' },
            { count: matched, shown: matches.length },
          )
        : plural(
            matches.length,
            { one: 'publisher.dataNotices.drawer.results.one', other: 'publisher.dataNotices.drawer.results.other' },
            { count: matches.length },
          ),
    )
  }

  /** The drawer's Assign button, as many as are ticked. Never
   *  `disabled`, which would drop focus from it mid-send. */
  const updateAssign = (): void => {
    const st = drawerState
    const btn = card.querySelector<HTMLButtonElement>(`#${id}-drawer-assign`)
    if (!st || !btn) return
    btn.textContent = plural(
      st.picks.size,
      { one: 'publisher.dataNotices.drawer.assign.one', other: 'publisher.dataNotices.drawer.assign.other' },
      { count: st.picks.size },
    )
    if (st.picks.size === 0 || inFlight.assign) btn.setAttribute('aria-disabled', 'true')
    else btn.removeAttribute('aria-disabled')
    // Why it does nothing yet, said beside it and read with it.
    const help = card.querySelector<HTMLElement>(`#${id}-drawer-assign-help`)
    if (help) help.hidden = st.picks.size > 0
    if (st.picks.size === 0) btn.setAttribute('aria-describedby', `${id}-drawer-assign-help`)
    else btn.removeAttribute('aria-describedby')
  }

  const drawer = (entry: DataNoticeEntry, st: DrawerState): HTMLElement => {
    const region = el('div', { className: 'publisher-nodeprofile-notice-drawer', id: `${id}-drawer` })
    region.setAttribute('role', 'region')
    region.setAttribute('aria-labelledby', `${id}-drawer-heading`)
    const drawerHeading = el('h4', {
      id: `${id}-drawer-heading`,
      className: 'publisher-nodeprofile-notice-editor-heading',
      textContent: t('publisher.dataNotices.drawer.heading', { label: entry.label }),
    })
    // Where focus lands as the drawer opens, so its heading is heard first.
    drawerHeading.tabIndex = -1
    region.append(
      drawerHeading,
      el('p', { className: 'publisher-nodeprofile-hint', textContent: t('publisher.dataNotices.drawer.intro') }),
    )

    // What to assign: this entry, or No notice.
    const choice = el('select', { id: `${id}-drawer-choice`, className: 'publisher-form-input' })
    const entryOption = el('option', { value: entry.id, textContent: entry.label })
    if (entry.lang) entryOption.lang = entry.lang
    choice.append(entryOption, el('option', { value: 'none', textContent: t('publisher.datasetForm.dataNotice.none') }))
    choice.value = st.choice
    choice.addEventListener('change', () => {
      st.choice = choice.value
    })
    region.append(
      el('div', { className: 'publisher-form-field' }, [
        el('label', { className: 'publisher-form-label', htmlFor: choice.id, textContent: t('publisher.dataNotices.drawer.choice') }),
        choice,
      ]),
    )

    const search = el('input', {
      type: 'search',
      id: `${id}-drawer-search`,
      className: 'publisher-form-input',
      placeholder: t('publisher.dataNotices.drawer.searchPlaceholder'),
      value: st.search,
    })
    search.addEventListener('input', () => {
      st.search = search.value
      paintResults()
    })
    const onlyUndecided = el('input', { type: 'checkbox', id: `${id}-drawer-undecided`, checked: st.onlyUndecided })
    onlyUndecided.addEventListener('change', () => {
      st.onlyUndecided = onlyUndecided.checked
      void loadDrawer(st)
    })
    region.append(
      el('div', { className: 'publisher-form-field' }, [
        el('label', { className: 'publisher-form-label', htmlFor: search.id, textContent: t('publisher.dataNotices.drawer.search') }),
        search,
      ]),
      el('div', { className: 'publisher-nodeprofile-feature-row' }, [
        onlyUndecided,
        el('label', {
          htmlFor: onlyUndecided.id,
          className: 'publisher-nodeprofile-feature-name',
          textContent: t('publisher.dataNotices.drawer.onlyUndecided'),
        }),
      ]),
    )

    const truncated = el('p', {
      className: 'publisher-nodeprofile-hint',
      id: `${id}-drawer-truncated`,
      textContent: t('publisher.dataNotices.drawer.truncated'),
    })
    truncated.hidden = !(st.all && st.truncated)
    const results = el('ul', { className: 'publisher-nodeprofile-notice-results', id: `${id}-drawer-results` })
    results.setAttribute('aria-label', t('publisher.dataNotices.drawer.resultsAria'))
    const assignBtn = el('button', {
      type: 'button',
      id: `${id}-drawer-assign`,
      className: 'publisher-button publisher-button-primary publisher-nodeprofile-notice-assign',
    })

    assignBtn.addEventListener('click', () => {
      if (st.picks.size === 0 || inFlight.assign) return
      const noticeId = st.choice === 'none' ? null : st.choice
      inFlight.assign = true
      updateAssign()
      void publisherSend<{ assigned: number }>(
        ASSIGN_ENDPOINT,
        { datasetIds: [...st.picks.keys()], noticeId },
        { method: 'POST', fetchFn },
      ).then(async res => {
        // The read first, with the assign still flagged (see the
        // undecided save).
        // Over the cap is the one refusal that says nothing went away:
        // the picks stay, and nothing is read again.
        const tooMany = !res.ok && res.kind === 'validation' && res.errors.some(e => e.code === 'too_many')
        if (res.ok || (res.kind === 'validation' && !tooMany)) await reload()
        inFlight.assign = false
        const elsewhere = focusIsElsewhere(st)
        if (tooMany) {
          updateAssign()
          say(t('publisher.dataNotices.drawer.tooMany', { max: String(DATA_NOTICE_ASSIGN_MAX) }), true)
          return
        }
        if (res.ok) {
          const assigned = res.data.assigned
          if (drawerState === st) drawerState = null
          finish(elsewhere, [entryButtonId('assign', entry.id)], {
            text: plural(
              assigned,
              noticeId === null
                ? { one: 'publisher.dataNotices.drawer.doneNone.one', other: 'publisher.dataNotices.drawer.doneNone.other' }
                : { one: 'publisher.dataNotices.drawer.done.one', other: 'publisher.dataNotices.drawer.done.other' },
              { count: assigned },
            ),
          })
          return
        }
        if (res.kind === 'validation') {
          // Nothing was assigned: a dataset or the notice went away.
          // Start the drawer again from what the server holds now.
          st.picks.clear()
          st.all = null
          st.loadedUndecided = null
          finish(elsewhere || drawerState !== st, [`${id}-drawer-search`], {
            text: t('publisher.dataNotices.drawer.refused'),
            error: true,
          })
          if (drawerState === st) void loadDrawer(st)
          return
        }
        updateAssign()
        sessionOr(res, t('publisher.nodeProfile.error.generic'))
      })
    })

    const close = el('button', {
      type: 'button',
      id: `${id}-drawer-close`,
      className: 'publisher-button publisher-button-secondary',
      textContent: t('publisher.dataNotices.drawer.close'),
    })
    close.addEventListener('click', () => {
      drawerState = null
      render()
      focusFirst(entryButtonId('assign', entry.id))
    })
    const assignHelp = el('p', {
      className: 'publisher-nodeprofile-hint',
      id: `${id}-drawer-assign-help`,
      textContent: t('publisher.dataNotices.drawer.assignNeedsPick'),
    })
    region.append(
      truncated,
      resultsStatus,
      results,
      assignHelp,
      el('div', { className: 'publisher-nodeprofile-actions' }, [assignBtn, close]),
    )
    return region
  }

  // ----- The whole card -----
  const parts = (): HTMLElement[] => {
    const out: HTMLElement[] = []
    if (!options.canEdit) {
      out.push(el('p', { className: 'publisher-nodeprofile-hint', textContent: t('publisher.dataNotices.readOnly') }))
    }
    if (library.notices.length > 0) out.push(undecidedSection(), outputSection())
    if (drawerState && !library.notices.some(n => n.id === drawerState!.entryId)) drawerState = null

    if (library.notices.length === 0) {
      out.push(el('p', { className: 'publisher-nodeprofile-hint', textContent: t('publisher.dataNotices.empty') }))
    } else {
      out.push(el('ul', { className: 'publisher-nodeprofile-notice-list' }, library.notices.map(entryRow)))
    }
    if (options.canEdit) {
      if (editing) {
        out.push(editor(editing))
      } else {
        const add = el('button', {
          type: 'button',
          id: `${id}-add`,
          className: 'publisher-button publisher-button-secondary',
          textContent: t('publisher.dataNotices.add'),
        })
        add.addEventListener('click', () => {
          editing = draftFrom(null, library)
          editorErrors = []
          drawerState = null
          render()
          focusFirst(`${id}-label`)
        })
        out.push(el('div', { className: 'publisher-nodeprofile-actions' }, [add]))
      }
    }
    // The preview shows what is being written, else the default entry
    // (or the first), so anyone on the page sees what visitors get.
    const shown = editing ?? library.notices.find(n => n.isDefault) ?? library.notices[0] ?? null
    const previewWrap = el('div', { className: 'publisher-nodeprofile-notice-preview' }, [
      el('p', { className: 'publisher-form-notice-preview-heading', textContent: t('publisher.dataNotices.preview.heading') }),
      preview.element,
      previewEmpty,
    ])
    showPreview(shown ? { ...shown, icon: dataNoticeIconOrDefault(shown.icon) } : null)
    // Open while the editor is, so the preview is there as the admin
    // starts typing; otherwise only when there is a notice to show.
    previewWrap.hidden = !editing && preview.element.hidden
    out.push(previewWrap)
    return out
  }

  /** Repaint everything below the status line, putting focus back on
   *  the control that had it (and a text field's caret where it was). */
  const render = (): void => {
    const active = document.activeElement
    const keep = active instanceof HTMLElement && body.contains(active) && active.id ? active.id : null
    const caret =
      active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && (active.type === 'text' || active.type === 'search'))
        ? [active.selectionStart, active.selectionEnd]
        : null
    body.replaceChildren(...parts())
    updateAssign()
    paintResults()
    if (!keep) return
    const again = body.querySelector<HTMLElement>(`#${CSS.escape(keep)}`)
    if (!again) return
    again.focus()
    if (caret && (again instanceof HTMLInputElement || again instanceof HTMLTextAreaElement)) {
      again.setSelectionRange(caret[0], caret[1])
    }
  }

  render()
  return card
}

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
  DATA_NOTICE_ICONS,
  DATA_NOTICE_LABEL_MAX_LEN,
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
import type { DataNoticeEntry, DataNoticeInput, NodeSettingsResponse, PublisherDataset } from '../types'
import { filterDatasetsByTitle, loadDatasetsForSearch } from './events/dataset-search'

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

/**
 * The notice library card (`docs/DATA_DISCLAIMER_PLAN.md` §Publisher
 * portal): the node's choice for undecided datasets, the entries with
 * their usage, an editor with counters, the live preview, and the
 * *Assign to datasets…* drawer. Each part saves on its own, as the
 * Embedding card does, so nothing here waits on the profile's Save.
 *
 * *Show datasets with a notice on the output page* is not here yet:
 * the output page reads it only from 1d, and a switch that does
 * nothing would mislead (the maintainer, 2026-12-12). A save of the
 * undecided option sends the stored `output` back unchanged.
 */
export function buildDataNoticeCard(options: DataNoticeCardOptions): HTMLElement {
  const id = `nodeprofile-notices-${++cardCount}`
  let library = options.library
  const fetchFn = options.fetchFn
  /** The entry being edited (or `new`), and the one whose drawer is open. */
  let editing: Draft | null = null
  let assigning: DataNoticeEntry | null = null
  let editorErrors: PublisherValidationError[] = []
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
  const status = el('div', { className: 'publisher-nodeprofile-status', role: 'status' })

  const say = (message: string, error = false): void => {
    status.textContent = message
    status.classList.toggle('publisher-nodeprofile-status-error', error)
  }

  const link = (href: string, text: string): HTMLAnchorElement => {
    const a = el('a', { href, textContent: text, className: 'publisher-nodeprofile-notice-usage-link' })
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
   *  are the server's. A failed read keeps what the write returned. */
  const reload = async (): Promise<void> => {
    const fresh = await fetchDataNoticeLibrary({ fetchFn })
    if (fresh) library = fresh
  }

  const sessionOr = (res: { ok: false; kind: string }, fallback: string): void => {
    if (res.kind === 'session' && handleSessionError({ navigate: options.navigate }) === 'navigating') return
    say(res.kind === 'session' ? t('publisher.nodeProfile.error.session') : fallback, true)
  }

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
    const fieldset = el('fieldset', { className: 'publisher-nodeprofile-embed-modes' })
    fieldset.append(
      el('legend', { className: 'publisher-field-label', textContent: t('publisher.dataNotices.undecided.legend') }),
      el('p', { className: 'publisher-nodeprofile-hint', id: `${id}-undecided-count` }, [
        count > 0 ? link(noticeListHref('undecided'), countText) : countText,
      ]),
    )
    const radios: HTMLInputElement[] = []
    for (const value of ['none', 'default'] as const) {
      const radio = el('input', {
        type: 'radio',
        name: `${id}-undecided`,
        value,
        id: `${id}-undecided-${value}`,
        className: 'publisher-nodeprofile-embed-radio',
        checked: library.options.undecided === value,
      })
      radio.setAttribute('aria-describedby', `${id}-undecided-count`)
      // Turning it on needs a default entry (409 no_default_notice):
      // said beside the choice rather than refused after a save.
      if (value === 'default' && !hasDefault && library.options.undecided !== 'default') {
        radio.disabled = true
        radio.setAttribute('aria-describedby', `${id}-undecided-count ${id}-undecided-needs-default`)
      }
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
    }
    const save = el('button', {
      type: 'button',
      className: 'publisher-button publisher-button-secondary publisher-nodeprofile-notice-undecided-save',
      textContent: t('publisher.dataNotices.undecided.save'),
    })
    let busy = false
    save.addEventListener('click', () => {
      if (busy) return
      const chosen = radios.find(r => r.checked)?.value === 'default' ? 'default' : 'none'
      busy = true
      save.setAttribute('aria-disabled', 'true')
      say('')
      void publisherSend<NodeSettingsResponse>(
        SETTINGS_ENDPOINT,
        // Replaced whole: `output` goes back as stored (1d's setting).
        { dataNotices: { undecided: chosen, output: library.options.output } },
        { method: 'PUT', fetchFn },
      )
        .then(async res => {
          if (res.ok) {
            await reload()
            render()
            say(t('publisher.dataNotices.saved'))
            card.querySelector<HTMLInputElement>(`#${id}-undecided-${chosen}`)?.focus()
            return
          }
          if (res.kind === 'server' && res.status === 409) {
            say(t('publisher.dataNotices.error.noDefault'), true)
            return
          }
          sessionOr(res, t('publisher.nodeProfile.error.generic'))
        })
        .finally(() => {
          busy = false
          save.removeAttribute('aria-disabled')
        })
    })
    section.append(fieldset, save)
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
    label.append(operatorText(document, 'span', 'publisher-nodeprofile-notice-label-text', entry.label, entry.lang || null))
    head.append(label)
    if (entry.isDefault) {
      head.append(el('span', { className: 'publisher-badge', textContent: t('publisher.dataNotices.entry.default') }))
    }
    li.append(head)
    if (entry.problem) {
      li.append(
        el('p', {
          className: 'publisher-nodeprofile-embed-problem',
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
    usage.append(entry.usage > 0 ? link(noticeListHref(entry.id), assigned) : assigned)
    if (entry.isDefault && library.options.undecided === 'default' && library.undecidedDatasets > 0) {
      const shown = plural(
        library.undecidedDatasets,
        { one: 'publisher.dataNotices.entry.shownUndecided.one', other: 'publisher.dataNotices.entry.shownUndecided.other' },
        { count: library.undecidedDatasets },
      )
      li.append(usage, el('p', { className: 'publisher-nodeprofile-hint publisher-nodeprofile-notice-usage' }, [
        link(noticeListHref('undecided'), shown),
      ]))
    } else {
      li.append(usage)
    }

    if (options.canEdit) {
      const actions = el('div', { className: 'publisher-nodeprofile-notice-actions' })
      const edit = el('button', {
        type: 'button',
        className: 'publisher-button publisher-button-secondary',
        textContent: t('publisher.dataNotices.entry.edit'),
      })
      edit.setAttribute('aria-describedby', headingId)
      edit.addEventListener('click', () => {
        editing = draftFrom(entry, library)
        editorErrors = []
        assigning = null
        render()
        card.querySelector<HTMLInputElement>(`#${id}-label`)?.focus()
      })
      const assign = el('button', {
        type: 'button',
        className: 'publisher-button publisher-button-secondary',
        textContent: t('publisher.dataNotices.entry.assign'),
      })
      assign.setAttribute('aria-describedby', headingId)
      assign.setAttribute('aria-expanded', String(assigning?.id === entry.id))
      assign.setAttribute('aria-controls', `${id}-drawer`)
      assign.disabled = entry.problem === 'unreadable'
      assign.addEventListener('click', () => {
        assigning = assigning?.id === entry.id ? null : entry
        editing = null
        render()
        card.querySelector<HTMLElement>(`#${id}-drawer-search`)?.focus()
      })
      const remove = el('button', {
        type: 'button',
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
        remove.addEventListener('click', () => {
          const confirmFn = options.confirm ?? ((message: string) => window.confirm(message))
          if (!confirmFn(t('publisher.dataNotices.entry.deleteConfirm', { label: entry.label }))) return
          void publisherSend<{ deleted: boolean }>(
            `${DATA_NOTICES_ENDPOINT}/${encodeURIComponent(entry.id)}`,
            undefined,
            { method: 'DELETE', fetchFn },
          ).then(async res => {
            if (res.ok || (!res.ok && res.kind === 'not_found')) {
              await reload()
              if (!res.ok) library = { ...library, notices: library.notices.filter(n => n.id !== entry.id) }
              render()
              say(t('publisher.dataNotices.deleted', { label: entry.label }))
              card.querySelector<HTMLElement>(`#${id}-heading`)?.focus()
              return
            }
            if (res.kind === 'server' && res.status === 409) {
              await reload()
              render()
              say(t('publisher.dataNotices.error.inUse'), true)
              return
            }
            sessionOr(res, t('publisher.nodeProfile.error.generic'))
          })
        })
        actions.append(edit, assign, remove)
      }
      li.append(actions)
    }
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
    const errorFor = (field: string): PublisherValidationError | undefined => editorErrors.find(e => e.field === field)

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
      const counter = el('p', { className: 'publisher-form-help publisher-nodeprofile-notice-counter', id: `${inputId}-count` })
      const help = el('p', {
        className: 'publisher-form-help',
        id: `${inputId}-help`,
        textContent: field === 'label' ? t('publisher.dataNotices.editor.labelHelp') : t('publisher.dataNotices.editor.textHelp'),
      })
      const described = [help.id, counter.id]
      const count = (): void => {
        const n = cleanDisplayLineInput(input.value).length
        counter.textContent = t('publisher.dataNotices.editor.counter', { count: String(n), max: String(max) })
        counter.classList.toggle('publisher-nodeprofile-notice-counter-over', n > max)
      }
      input.addEventListener('input', () => {
        if (field === 'label') draft.label = input.value
        else draft.text = input.value
        count()
        showPreview(draft)
      })
      count()
      wrap.append(input, help, counter)
      const error = errorFor(field)
      if (error) {
        input.setAttribute('aria-invalid', 'true')
        const err = el('p', { className: 'publisher-form-error', id: `${inputId}-err`, textContent: fieldErrorText(error) })
        described.push(err.id)
        wrap.append(err)
      }
      input.setAttribute('aria-describedby', described.join(' '))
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
    const langDescribed = [langHelp.id]
    langWrap.append(
      el('label', { className: 'publisher-form-label', htmlFor: langInput.id, textContent: t('publisher.dataNotices.editor.lang') }),
      langInput,
      langHelp,
    )
    const langError = errorFor('lang')
    if (langError) {
      langInput.setAttribute('aria-invalid', 'true')
      const err = el('p', { className: 'publisher-form-error', id: `${id}-lang-err`, textContent: fieldErrorText(langError) })
      langDescribed.push(err.id)
      langWrap.append(err)
    }
    langInput.setAttribute('aria-describedby', langDescribed.join(' '))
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
      className: 'publisher-button publisher-button-primary publisher-nodeprofile-notice-save',
      textContent: t('publisher.dataNotices.editor.save'),
    })
    const cancel = el('button', {
      type: 'button',
      className: 'publisher-button publisher-button-secondary',
      textContent: t('publisher.dataNotices.editor.cancel'),
    })
    cancel.addEventListener('click', () => {
      const back = draft.id
      editing = null
      editorErrors = []
      render()
      focusEntryOrAdd(back)
    })
    let busy = false
    save.addEventListener('click', () => {
      if (busy) return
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
        return
      }
      busy = true
      save.setAttribute('aria-disabled', 'true')
      say('')
      const path = draft.id ? `${DATA_NOTICES_ENDPOINT}/${encodeURIComponent(draft.id)}` : DATA_NOTICES_ENDPOINT
      void publisherSend<{ notice: DataNoticeEntry }>(path, body, { method: draft.id ? 'PUT' : 'POST', fetchFn })
        .then(async res => {
          if (res.ok) {
            editing = null
            editorErrors = []
            await reload()
            if (!library.notices.some(n => n.id === res.data.notice.id)) {
              library = { ...library, notices: [...library.notices, res.data.notice] }
            }
            render()
            say(t('publisher.dataNotices.saved'))
            focusEntryOrAdd(res.data.notice.id)
            return
          }
          if (res.kind === 'validation') {
            // Errors on a field the editor shows land under it; any
            // other (a malformed body's `_root`) is said in the status.
            editorErrors = res.errors.filter(e => EDITOR_FIELDS.has(e.field))
            const other = res.errors.find(e => !EDITOR_FIELDS.has(e.field))
            render()
            focusFirstError()
            say(other && editorErrors.length === 0 ? fieldErrorText(other) : t('publisher.dataNotices.error.fields'), true)
            return
          }
          if (res.kind === 'server' && res.status === 409) {
            say(
              conflictCode(res.body) === 'default_conflict'
                ? t('publisher.dataNotices.error.defaultConflict')
                : t('publisher.dataNotices.error.defaultInUse'),
              true,
            )
            return
          }
          if (res.kind === 'not_found') {
            editing = null
            await reload()
            render()
            say(t('publisher.dataNotices.error.gone'), true)
            return
          }
          sessionOr(res, t('publisher.nodeProfile.error.generic'))
        })
        .finally(() => {
          busy = false
          save.removeAttribute('aria-disabled')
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
        return t('publisher.dataNotices.error.tooLong')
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
    if (!first) return
    card.querySelector<HTMLElement>(`#${id}-${first.field}`)?.focus()
  }

  const focusEntryOrAdd = (entryId: string | null): void => {
    const target = entryId
      ? card.querySelector<HTMLElement>(`[data-notice-id="${CSS.escape(entryId)}"] button`)
      : card.querySelector<HTMLElement>(`#${id}-add`)
    ;(target ?? card.querySelector<HTMLElement>(`#${id}-add`))?.focus()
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
  const drawer = (entry: DataNoticeEntry): HTMLElement => {
    const region = el('div', { className: 'publisher-nodeprofile-notice-drawer', id: `${id}-drawer` })
    region.setAttribute('role', 'region')
    region.setAttribute('aria-labelledby', `${id}-drawer-heading`)
    region.append(
      el('h3', {
        id: `${id}-drawer-heading`,
        className: 'publisher-nodeprofile-notice-editor-heading',
        textContent: t('publisher.dataNotices.drawer.heading', { label: entry.label }),
      }),
      el('p', { className: 'publisher-nodeprofile-hint', textContent: t('publisher.dataNotices.drawer.intro') }),
    )

    // What to assign: this entry, or No notice.
    const choice = el('select', { id: `${id}-drawer-choice`, className: 'publisher-form-input' })
    choice.append(
      el('option', { value: entry.id, textContent: entry.label }),
      el('option', { value: 'none', textContent: t('publisher.datasetForm.dataNotice.none') }),
    )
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
    })
    const onlyUndecided = el('input', { type: 'checkbox', id: `${id}-drawer-undecided`, checked: library.undecidedDatasets > 0 })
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

    const resultsStatus = el('p', { className: 'publisher-nodeprofile-hint', role: 'status' })
    const results = el('ul', { className: 'publisher-nodeprofile-notice-results' })
    results.setAttribute('aria-label', t('publisher.dataNotices.drawer.resultsAria'))
    const selected = new Map<string, PublisherDataset>()
    const assignBtn = el('button', {
      type: 'button',
      className: 'publisher-button publisher-button-primary publisher-nodeprofile-notice-assign',
    })
    const updateAssign = (): void => {
      assignBtn.textContent = plural(
        selected.size,
        { one: 'publisher.dataNotices.drawer.assign.one', other: 'publisher.dataNotices.drawer.assign.other' },
        { count: selected.size },
      )
      assignBtn.disabled = selected.size === 0
    }
    updateAssign()

    let all: PublisherDataset[] | null = null
    let loadedUndecided: boolean | null = null
    const paint = (): void => {
      if (!all) return
      const matches = search.value.trim() === ''
        ? all.slice(0, DRAWER_RESULTS_MAX)
        : filterDatasetsByTitle(all, search.value, new Set(), DRAWER_RESULTS_MAX)
      results.replaceChildren(
        ...matches.map(d => {
          const box = el('input', { type: 'checkbox', id: `${id}-pick-${d.id}`, checked: selected.has(d.id) })
          box.addEventListener('change', () => {
            if (box.checked) selected.set(d.id, d)
            else selected.delete(d.id)
            updateAssign()
          })
          return el('li', { className: 'publisher-nodeprofile-feature-row' }, [
            box,
            el('label', { htmlFor: box.id, className: 'publisher-nodeprofile-feature-name', textContent: d.title }),
          ])
        }),
      )
      resultsStatus.textContent = plural(
        matches.length,
        { one: 'publisher.dataNotices.drawer.results.one', other: 'publisher.dataNotices.drawer.results.other' },
        { count: matches.length },
      )
    }
    const load = async (): Promise<void> => {
      const undecidedOnly = onlyUndecided.checked
      if (loadedUndecided === undecidedOnly && all) return paint()
      resultsStatus.textContent = t('publisher.dataNotices.drawer.loading')
      const loaded = await loadDatasetsForSearch(fetchFn, options.navigate, undecidedOnly ? { notice: 'undecided' } : {})
      if (!loaded) {
        resultsStatus.textContent = t('publisher.dataNotices.drawer.loadFailed')
        return
      }
      all = loaded
      loadedUndecided = undecidedOnly
      paint()
    }
    search.addEventListener('input', () => paint())
    onlyUndecided.addEventListener('change', () => void load())
    void load()

    assignBtn.addEventListener('click', () => {
      if (selected.size === 0) return
      const noticeId = choice.value === 'none' ? null : choice.value
      assignBtn.disabled = true
      void publisherSend<{ assigned: number }>(
        ASSIGN_ENDPOINT,
        { datasetIds: [...selected.keys()], noticeId },
        { method: 'POST', fetchFn },
      ).then(async res => {
        if (res.ok) {
          const assigned = res.data.assigned
          selected.clear()
          assigning = null
          await reload()
          render()
          say(
            plural(
              assigned,
              { one: 'publisher.dataNotices.drawer.done.one', other: 'publisher.dataNotices.drawer.done.other' },
              { count: assigned },
            ),
          )
          focusEntryOrAdd(entry.id)
          return
        }
        updateAssign()
        if (res.kind === 'validation') {
          say(t('publisher.dataNotices.drawer.refused'), true)
          return
        }
        sessionOr(res, t('publisher.nodeProfile.error.generic'))
      })
    })

    const close = el('button', {
      type: 'button',
      className: 'publisher-button publisher-button-secondary',
      textContent: t('publisher.dataNotices.drawer.close'),
    })
    close.addEventListener('click', () => {
      assigning = null
      render()
      focusEntryOrAdd(entry.id)
    })
    region.append(resultsStatus, results, el('div', { className: 'publisher-nodeprofile-actions' }, [assignBtn, close]))
    return region
  }

  // ----- The whole card -----
  const render = (): void => {
    const heading = el('h2', {
      className: 'publisher-card-heading',
      id: `${id}-heading`,
      textContent: t('publisher.dataNotices.heading'),
    })
    heading.tabIndex = -1
    const parts: HTMLElement[] = [
      heading,
      el('p', { className: 'publisher-nodeprofile-hint', textContent: t('publisher.dataNotices.intro') }),
    ]
    if (!options.canEdit) {
      parts.push(el('p', { className: 'publisher-nodeprofile-hint', textContent: t('publisher.dataNotices.readOnly') }))
    }
    if (library.notices.length > 0) parts.push(undecidedSection())

    if (library.notices.length === 0) {
      parts.push(el('p', { className: 'publisher-nodeprofile-hint', textContent: t('publisher.dataNotices.empty') }))
    } else {
      parts.push(el('ul', { className: 'publisher-nodeprofile-notice-list' }, library.notices.map(entryRow)))
    }
    if (assigning) {
      const current = library.notices.find(n => n.id === assigning!.id)
      if (current) parts.push(drawer(current))
      else assigning = null
    }
    if (options.canEdit) {
      if (editing) {
        parts.push(editor(editing))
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
          assigning = null
          render()
          card.querySelector<HTMLInputElement>(`#${id}-label`)?.focus()
        })
        parts.push(el('div', { className: 'publisher-nodeprofile-actions' }, [add]))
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
    parts.push(previewWrap, status)
    card.replaceChildren(...parts)
  }

  render()
  return card
}

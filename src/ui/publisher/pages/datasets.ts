// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /publish/datasets — list of datasets visible to the caller.
 *
 * Read-only in 3pb. Three tabs filter by lifecycle (Drafts /
 * Published / Retracted), driven by a `?status=` query param so
 * the current tab is bookmarkable. A "Load more" button at the
 * bottom paginates via the server's cursor (the list endpoint
 * returns `next_cursor: string | null`; clicking the button
 * appends the next page in place).
 *
 * A `?notice=` filter (an entry id, `none` or `undecided`) narrows the
 * list to one data-notice choice (`docs/DATA_DISCLAIMER_PLAN.md`
 * §Publisher portal). With it and no `?status=`, the list covers every
 * lifecycle under an *All* tab, which is what the notice library's
 * usage links open: *Not decided* is the triage worklist, and a draft
 * needs a decision before it can publish as much as a live row does.
 * The Data notice column and filter appear only on a node whose
 * library holds an entry.
 *
 * Empty states are tab-specific. Server errors / session errors
 * route through the shared `publisherGet` helper so the page
 * inherits the portal-wide auth handling without reimplementing
 * it (see `../api.ts` and the 3pb/A commit).
 */

import { fetchFeatures, renderFeatureDisabledCard } from '../features'
import { t } from '../../../i18n'
import { plural } from '../../../i18n'
import { clearWarmupFlag, handleSessionError, publisherGet, publisherSend,
} from '../api'
import { buildErrorCard, type ErrorCardDetails } from '../components/error-card'
import { roleCan } from '../../../types/publisher-roles'
import type {
  DatasetLifecycle,
  ListDatasetsResponse,
  PublisherDataset,
} from '../types'
import { dataNoticeChoiceOf, lifecycleOf } from '../types'
import { fetchDataNoticeLibrary, noticeChoiceText, type DataNoticeLibrary } from '../data-notice-library'
import { operatorText } from '../../dataNoticeUI'
import { announcePolite } from '../../domUtils'

const ME_ENDPOINT = '/api/v1/publish/me'

export interface DatasetsPageOptions {
  fetchFn?: typeof fetch
  /** Confirmation hook — defaults to `window.confirm`. Tests
   *  inject a stub (the tours-list convention). */
  confirm?: (message: string) => boolean
  sleep?: (ms: number) => Promise<void>
  navigate?: (url: string) => void
  /** History-API router-navigate fn the page uses to switch
   *  status tabs without a full page reload. Optional — when
   *  absent the tab anchors fall through to the browser's
   *  default navigation. Tests can stub it. */
  routerNavigate?: (path: string) => void
  /** Fire the best-effort per-lifecycle count probe that fills the
   *  tab labels. Default true; tests that assert exact fetch call
   *  counts set it false to keep the probe out of the way. */
  fetchCounts?: boolean
  /** Separate fetch seam for the create-gate's `/me` probe. Kept
   *  distinct from `fetchFn` so the list-call-count assertions (which
   *  chain `mockResolvedValueOnce` on `fetchFn`) are never perturbed by
   *  the role lookup. Defaults to the standard authed fetch. */
  meFetchFn?: typeof fetch
  /** Fetch for the data-notice library read. Defaults to the library
   *  module's own seam, which `primeFeatures` answers in tests, so the
   *  list-call-count assertions never see it. */
  noticeFetchFn?: typeof fetch
}

const DATASETS_ENDPOINT = '/api/v1/publish/datasets'
const STATUSES: ReadonlyArray<{ value: DatasetLifecycle; labelKey: TabLabelKey }> = [
  { value: 'draft', labelKey: 'publisher.datasets.tab.drafts' },
  { value: 'published', labelKey: 'publisher.datasets.tab.published' },
  { value: 'retracted', labelKey: 'publisher.datasets.tab.retracted' },
]

type TabLabelKey =
  | 'publisher.datasets.tab.all'
  | 'publisher.datasets.tab.drafts'
  | 'publisher.datasets.tab.published'
  | 'publisher.datasets.tab.retracted'

/** Read the `?notice=` query param: an entry id, `none`, `undecided`,
 *  or null for no notice filter. Any other value is sent on as it is,
 *  and the server's 400 shows: a typo in a bookmark or a hand-edited
 *  address is said, not dropped in favour of a list it did not ask for.
 *  The server alone says what a filter can be. */
function currentNotice(): string | null {
  return new URLSearchParams(window.location.search).get('notice') || null
}

/** The `?status=` query param, if it names a lifecycle. */
function explicitStatus(): DatasetLifecycle | null {
  const raw = new URLSearchParams(window.location.search).get('status')
  return raw === 'draft' || raw === 'published' || raw === 'retracted' ? raw : null
}

/** Read the `?status=` query param from the current URL and
 *  default to 'draft' on missing / invalid values, or to every
 *  lifecycle (null, the All tab) when a notice filter is set. */
function currentStatus(notice: string | null): DatasetLifecycle | null {
  return explicitStatus() ?? (notice ? null : 'draft')
}

/** The control to focus once the page has drawn again after a
 *  navigation this page started (the notice filter's Apply), so focus
 *  comes back to where the admin was rather than to the page. Taken
 *  and cleared as the next page load starts, whatever it ends in, so
 *  it never outlives that load. */
let focusAfterNavigation: string | null = null

/** The page's own address for a tab and a notice filter. */
export function datasetsListPath(status: DatasetLifecycle | null, notice: string | null): string {
  const params = new URLSearchParams()
  if (status) params.set('status', status)
  if (notice) params.set('notice', notice)
  const qs = params.toString()
  return `/publish/datasets${qs ? `?${qs}` : ''}`
}

function buildListUrl(status: DatasetLifecycle | null, notice: string | null, cursor: string | null): string {
  const params = new URLSearchParams()
  if (status) params.set('status', status)
  if (notice) params.set('notice', notice)
  // Request the server's max page size (200) so a publisher's whole tab
  // loads in one request in the common case — the client-side search
  // box then filters the full set instantly. Catalogs beyond 200 still
  // paginate via the cursor + Load more.
  params.set('limit', '200')
  if (cursor) params.set('cursor', cursor)
  return `${DATASETS_ENDPOINT}?${params.toString()}`
}

function renderLoading(content: HTMLElement): void {
  const shell = document.createElement('main')
  shell.className = 'publisher-shell'
  shell.setAttribute('aria-busy', 'true')
  const status = document.createElement('p')
  status.className = 'publisher-loading'
  status.setAttribute('role', 'status')
  status.textContent = t('publisher.datasets.loading')
  shell.appendChild(status)
  content.replaceChildren(shell)
}

function renderError(
  content: HTMLElement,
  kind: 'session' | 'server' | 'network',
  details: ErrorCardDetails = {},
): void {
  const shell = document.createElement('main')
  shell.className = 'publisher-shell'
  shell.appendChild(buildErrorCard(kind, details))
  content.replaceChildren(shell)
}

function renderTabs(
  active: DatasetLifecycle | null,
  onSelect: (status: DatasetLifecycle | null) => void,
  counts?: Partial<Record<DatasetLifecycle, number>> | null,
  notice: string | null = null,
): HTMLElement {
  const tablist = document.createElement('div')
  tablist.className = 'publisher-tabs'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', t('publisher.datasets.tabs.aria'))

  // *All* exists only under a notice filter, where every lifecycle is
  // the useful default; without one, the list keeps its three tabs.
  const tabs: ReadonlyArray<{ value: DatasetLifecycle | null; labelKey: TabLabelKey }> = notice
    ? [{ value: null, labelKey: 'publisher.datasets.tab.all' }, ...STATUSES]
    : STATUSES
  for (const status of tabs) {
    const a = document.createElement('a')
    // An id, so a repaint (the counts landing) puts focus back on it.
    a.id = `publisher-datasets-tab-${status.value ?? 'all'}`
    // A tab keeps the notice filter; the filter keeps the tab.
    a.href = datasetsListPath(status.value ?? null, notice)
    a.className = 'publisher-tab'
    a.setAttribute('role', 'tab')
    a.setAttribute('aria-selected', status.value === active ? 'true' : 'false')
    if (status.value === active) a.classList.add('publisher-tab-active')
    a.appendChild(document.createTextNode(t(status.labelKey)))
    // Fold the deck's lifecycle counts into the tab labels once the
    // best-effort count probe resolves.
    const n = status.value ? counts?.[status.value] : undefined
    if (typeof n === 'number') {
      const badge = document.createElement('span')
      badge.className = 'publisher-tab-count'
      badge.textContent = String(n)
      a.appendChild(badge)
    }
    a.addEventListener('click', e => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      e.preventDefault()
      onSelect(status.value)
    })
    tablist.appendChild(a)
  }
  return tablist
}

function renderEmpty(status: DatasetLifecycle | null, notice: string | null): HTMLElement {
  const card = document.createElement('section')
  card.className = 'publisher-card publisher-glass publisher-empty'
  const msg = document.createElement('p')
  msg.className = 'publisher-empty-message'
  msg.textContent = notice
    ? t('publisher.datasets.empty.notice')
    : status === 'draft'
      ? t('publisher.datasets.empty.drafts')
      : status === 'published'
        ? t('publisher.datasets.empty.published')
        : t('publisher.datasets.empty.retracted')
  card.appendChild(msg)
  return card
}

function formatDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

function renderTable(
  datasets: PublisherDataset[],
  routerNavigate: ((path: string) => void) | undefined,
  fetchFn?: typeof fetch,
  confirmFn: (message: string) => boolean = message => window.confirm(message),
  noticeLibrary: DataNoticeLibrary | null = null,
  keepRowsOnRetract = false,
  /** A row's write landed: it was retracted, or (`removed`) it left
   *  this tab. `d`, the page's own copy, already says so. */
  onChanged: (d: PublisherDataset, removed: boolean) => void = () => {},
): HTMLElement {
  const showNotice = noticeLibrary !== null && noticeLibrary.notices.length > 0
  const tableWrap = document.createElement('div')
  tableWrap.className = 'publisher-table-wrap publisher-glass'

  const table = document.createElement('table')
  table.className = 'publisher-table'

  const thead = document.createElement('thead')
  const headerRow = document.createElement('tr')
  // Deck layout (no standalone Status column) — the lifecycle badge
  // sits under the title in the Title cell.
  const headerKeys: ReadonlyArray<TableHeaderKey> = [
    'publisher.datasets.col.thumbnail',
    'publisher.datasets.col.title',
    'publisher.datasets.col.slug',
    'publisher.datasets.col.format',
    ...(showNotice ? (['publisher.datasets.col.notice'] as const) : []),
    'publisher.datasets.col.updated',
    'publisher.datasets.col.actions',
  ]
  for (const key of headerKeys) {
    const th = document.createElement('th')
    th.scope = 'col'
    th.textContent = t(key)
    headerRow.appendChild(th)
  }
  thead.appendChild(headerRow)
  table.appendChild(thead)

  const tbody = document.createElement('tbody')
  // The All tab (a notice filter over every lifecycle) keeps a row that
  // changes lifecycle and draws it again, since it still belongs there;
  // a lifecycle tab drops it.
  const keepRows = keepRowsOnRetract
  const buildRow = (d: PublisherDataset): HTMLTableRowElement => {
    const tr = document.createElement('tr')
    // Each control's id is the row's, so a repaint (the counts or the
    // role landing, Load more) puts focus back on the one that had it.
    const rowId = `publisher-datasets-row-${d.id}`
    // Haystack for the client-side search box (title + slug, lowered).
    tr.dataset.search = `${d.title} ${d.slug}`.toLowerCase()

    // Thumbnail cell — a small preview when the row has a resolved
    // thumbnail, empty otherwise.
    const thumbCell = document.createElement('td')
    thumbCell.className = 'publisher-cell-thumb'
    if (d.thumbnail_url) {
      const img = document.createElement('img')
      img.className = 'publisher-table-thumb'
      img.src = d.thumbnail_url
      img.alt = '' // decorative — the title is in the adjacent cell
      img.loading = 'lazy'
      thumbCell.appendChild(img)
    }
    tr.appendChild(thumbCell)

    const titleCell = document.createElement('td')
    // Title + lifecycle badge stacked (deck layout — the badge lives
    // under the title rather than in a standalone Status column).
    const titleStack = document.createElement('div')
    titleStack.className = 'publisher-cell-title'
    const titleLink = document.createElement('a')
    const detailHref = `/publish/datasets/${encodeURIComponent(d.id)}`
    titleLink.href = detailHref
    titleLink.id = `${rowId}-title`
    titleLink.className = 'publisher-row-link'
    titleLink.textContent = d.title
    if (routerNavigate) {
      // Plain left-click → SPA navigation through the portal
      // router (skips the lazy-chunk reload). Modifier-click and
      // middle-click fall through so cmd-click still opens a new
      // tab. Same pattern the Edit button on the detail page uses.
      titleLink.addEventListener('click', event => {
        if (
          event.button === 0 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey
        ) {
          event.preventDefault()
          routerNavigate(detailHref)
        }
      })
    }
    titleStack.appendChild(titleLink)

    const status = lifecycleOf(d)
    const statusBadge = document.createElement('span')
    statusBadge.className = 'publisher-badge publisher-badge-status'
    statusBadge.dataset.status =
      status === 'draft' ? 'pending' : status === 'retracted' ? 'suspended' : 'active'
    statusBadge.textContent =
      status === 'draft'
        ? t('publisher.datasets.status.draft')
        : status === 'published'
          ? t('publisher.datasets.status.published')
          : t('publisher.datasets.status.retracted')
    titleStack.appendChild(statusBadge)

    titleCell.appendChild(titleStack)
    tr.appendChild(titleCell)

    const slugCell = document.createElement('td')
    slugCell.className = 'publisher-cell-slug'
    slugCell.textContent = d.slug
    tr.appendChild(slugCell)

    const formatCell = document.createElement('td')
    formatCell.className = 'publisher-cell-format'
    formatCell.textContent = d.format
    tr.appendChild(formatCell)

    if (showNotice) {
      // The row's choice in words. A row from a server that sends no
      // notice fields (null choice) leaves the cell empty rather than
      // claiming it is undecided.
      const noticeCell = document.createElement('td')
      noticeCell.className = 'publisher-cell-notice'
      const choice = dataNoticeChoiceOf(d)
      if (choice) {
        // An entry's label is the operator's words, in the notice's
        // own language; the other choices are portal copy.
        const entry = noticeLibrary!.notices.find(n => n.id === choice)
        if (entry) noticeCell.append(operatorText(document, 'span', 'publisher-cell-notice-label', entry.label, entry.lang || null))
        else noticeCell.textContent = noticeChoiceText(choice, noticeLibrary!)
        noticeCell.dataset.notice = choice
      }
      tr.appendChild(noticeCell)
    }

    const updatedCell = document.createElement('td')
    updatedCell.className = 'publisher-cell-updated'
    updatedCell.textContent = formatDate(d.updated_at)
    tr.appendChild(updatedCell)

    // Actions: for a row the caller can mutate, Edit (all rows) +
    // Retract (published) / Delete (drafts & retracted). Live rows
    // must be retracted before they can be deleted, which the API
    // enforces with a 409 regardless of what the UI shows. The whole
    // catalog is visible to every publisher, but writes stay
    // owner-scoped — a row the caller can't mutate (`can_edit ===
    // false`) shows only a View link. `can_edit` absent (older
    // payload / fixture) is treated as editable; the server is the
    // authoritative gate regardless of what the UI shows.
    const actionsCell = document.createElement('td')
    actionsCell.className = 'publisher-cell-actions'
    const statusSpan = document.createElement('span')
    statusSpan.className = 'publisher-row-action-status'

    const canEdit = d.can_edit !== false
    if (!canEdit) {
      const detailHrefRO = `/publish/datasets/${encodeURIComponent(d.id)}`
      const viewLink = document.createElement('a')
      viewLink.href = detailHrefRO
      viewLink.id = `${rowId}-view`
      viewLink.className = 'publisher-row-action publisher-row-view'
      viewLink.textContent = t('publisher.datasets.action.view')
      viewLink.setAttribute('aria-label', t('publisher.datasets.action.view.aria', { title: d.title }))
      if (routerNavigate) {
        viewLink.addEventListener('click', event => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          routerNavigate(detailHrefRO)
        })
      }
      actionsCell.appendChild(viewLink)
      tr.appendChild(actionsCell)
      return tr
    }

    const editHref = `/publish/datasets/${encodeURIComponent(d.id)}/edit`
    const editLink = document.createElement('a')
    editLink.href = editHref
    editLink.id = `${rowId}-edit`
    editLink.className = 'publisher-row-action publisher-row-edit'
    editLink.textContent = t('publisher.datasets.action.edit')
    editLink.setAttribute('aria-label', t('publisher.datasets.action.edit.aria', { title: d.title }))
    if (routerNavigate) {
      editLink.addEventListener('click', event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        routerNavigate(editHref)
      })
    }
    actionsCell.appendChild(editLink)

    if (status === 'published') {
      // Retract is a publish-tier action — hidden for a caller who
      // can't publish this row (e.g. a contributor whose draft an editor
      // published). No Delete on a live row either; it must be retracted
      // first, which such a caller can't do.
      if (d.can_publish !== false) {
        const retractBtn = document.createElement('button')
        retractBtn.type = 'button'
        retractBtn.id = `${rowId}-retract`
        retractBtn.className = 'publisher-row-action publisher-row-retract'
        retractBtn.textContent = t('publisher.datasets.action.retract')
        retractBtn.setAttribute('aria-label', t('publisher.datasets.action.retract.aria', { title: d.title }))
        retractBtn.addEventListener('click', () => {
          if (!confirmFn(t('publisher.datasets.retract.confirm', { title: d.title }))) return
          retractBtn.disabled = true
          statusSpan.textContent = ''
          // Clear any error styling from a prior failed attempt so a
          // retry doesn't inherit the red status text.
          statusSpan.classList.remove('publisher-row-action-status-error')
          void publisherSend<{ dataset: unknown }>(
            `/api/v1/publish/datasets/${encodeURIComponent(d.id)}/retract`,
            {},
            { method: 'POST', fetchFn },
          ).then(result => {
            if (!result.ok) {
              retractBtn.disabled = false
              statusSpan.textContent = t('publisher.datasets.retract.failed')
              statusSpan.classList.add('publisher-row-action-status-error')
              return
            }
            // The row's own result, said whichever tab it was on.
            announcePolite(t('publisher.datasets.retract.done', { title: d.title }))
            // The page's own copy of the row changes first (`d` is that
            // copy), so any later repaint draws it as it now is.
            const returned = (result.data as { dataset?: { retracted_at?: unknown } } | null)?.dataset
            d.retracted_at = typeof returned?.retracted_at === 'string' ? returned.retracted_at : new Date().toISOString()
            // A row a repaint has since replaced is left to that repaint's
            // owner (`onChanged`) to draw again.
            if (!keepRows) {
              // No longer published — drop it from the Published tab.
              tr.remove()
              onChanged(d, true)
              return
            }
            if (tr.isConnected) {
              // Still on the All tab, now as a retracted row: its badge
              // and its actions (Delete, now) are drawn again. Focus moves
              // to the action that took Retract's place only if it was
              // still in this row, or was lost; an admin who has moved to
              // the search box or the filter stays there.
              const active = document.activeElement
              const focusWasHere = !active || active === document.body || tr.contains(active)
              const again = buildRow(d)
              tr.replaceWith(again)
              if (focusWasHere) {
                ;(again.querySelector<HTMLElement>('.publisher-row-delete') ?? again.querySelector<HTMLElement>('.publisher-row-edit'))?.focus()
              }
            }
            onChanged(d, false)
          })
        })
        actionsCell.appendChild(retractBtn)
      }
    } else {
      const deleteBtn = document.createElement('button')
      deleteBtn.type = 'button'
      deleteBtn.id = `${rowId}-delete`
      deleteBtn.className = 'publisher-row-action publisher-row-delete'
      deleteBtn.textContent = t('publisher.datasets.action.delete')
      deleteBtn.setAttribute('aria-label', t('publisher.datasets.action.delete.aria', { title: d.title }))
      deleteBtn.addEventListener('click', () => {
        if (!confirmFn(t('publisher.datasets.delete.confirm', { title: d.title }))) return
        deleteBtn.disabled = true
        statusSpan.textContent = ''
        // Clear any error styling from a prior failed attempt so a
        // retry doesn't inherit the red status text.
        statusSpan.classList.remove('publisher-row-action-status-error')
        void publisherSend<{ deleted_id: string }>(
          `/api/v1/publish/datasets/${encodeURIComponent(d.id)}`,
          undefined,
          { method: 'DELETE', fetchFn },
        ).then(result => {
          if (!result.ok) {
            deleteBtn.disabled = false
            statusSpan.textContent = t('publisher.datasets.delete.failed')
            statusSpan.classList.add('publisher-row-action-status-error')
            return
          }
          announcePolite(t('publisher.datasets.delete.done', { title: d.title }))
          tr.remove()
          onChanged(d, true)
        })
      })
      actionsCell.appendChild(deleteBtn)
    }
    actionsCell.appendChild(statusSpan)
    tr.appendChild(actionsCell)
    return tr
  }
  for (const d of datasets) tbody.appendChild(buildRow(d))
  table.appendChild(tbody)
  tableWrap.appendChild(table)
  return tableWrap
}

type TableHeaderKey =
  | 'publisher.datasets.col.thumbnail'
  | 'publisher.datasets.col.title'
  | 'publisher.datasets.col.slug'
  | 'publisher.datasets.col.format'
  | 'publisher.datasets.col.notice'
  | 'publisher.datasets.col.updated'
  | 'publisher.datasets.col.actions'

function renderCount(n: number): HTMLElement {
  const el = document.createElement('p')
  el.className = 'publisher-list-count'
  el.setAttribute('aria-live', 'polite')
  el.textContent = plural(
    n,
    {
      one: 'publisher.datasets.count.one',
      other: 'publisher.datasets.count.other',
    },
    { count: n },
  )
  return el
}

function renderLoadMoreButton(
  onClick: () => void | Promise<void>,
  isLoading: boolean,
): HTMLElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.id = 'publisher-datasets-load-more'
  btn.className = 'publisher-button publisher-load-more'
  btn.textContent = isLoading
    ? t('publisher.datasets.loadingMore')
    : t('publisher.datasets.loadMore')
  btn.disabled = isLoading
  btn.addEventListener('click', () => {
    void onClick()
  })
  return btn
}

/** Shared page state — tracks the currently-displayed datasets,
 *  the next cursor, and whether a Load-more fetch is in flight. */
interface PageState {
  /** The lifecycle tab, or null for *All* (only under a notice filter). */
  status: DatasetLifecycle | null
  /** Whether the address named the tab, rather than it defaulting to
   *  Drafts. A notice filter chosen on a defaulted tab opens *All*. */
  statusExplicit: boolean
  /** The `?notice=` filter, or null. */
  notice: string | null
  /** The filter's select as the admin left it ('' for All), applied or
   *  not, so a repaint before Apply keeps their choice. */
  noticeChoice: string
  /** The node's notice library; null or empty hides the column and
   *  the filter (unless a filter is already set, so it can be cleared). */
  noticeLibrary: DataNoticeLibrary | null
  datasets: PublisherDataset[]
  nextCursor: string | null
  isLoadingMore: boolean
  /** Per-lifecycle totals shown in the tab labels; null until the
   *  best-effort count probe resolves. A status with more rows than the
   *  server max is omitted (count unknowable), so this is partial. */
  counts: Partial<Record<DatasetLifecycle, number>> | null
  /** Client-side search query — filters the loaded rows by title/slug.
   *  Persisted on the state so it survives Load-more / tab re-renders. */
  search: string
  /** Whether the caller may create datasets (`content.create`). Drives
   *  the New-draft button's presence. Defaults true (fail-open); flipped
   *  off when the `/me` probe resolves as a non-authoring role. */
  canCreate: boolean
  /** The shell this page last drew, or null before the first. Once the
   *  mount no longer holds it, the admin has left the page, and a late
   *  answer (a retract, the counts, the role) must not draw over
   *  whatever page is there now. */
  shell: HTMLElement | null
}

/** Whether this page is still the one on screen. */
function stillShown(content: HTMLElement, state: PageState): boolean {
  return state.shell === null || content.contains(state.shell)
}

/**
 * The Data notice filter: *All*, each entry, *No notice* and *Not
 * decided* (which says *showing the default* while the node's option
 * is on). Null on a node with no entries, unless a filter is already
 * set, so a bookmarked or linked filter can still be cleared.
 * *Apply* navigates, so the filter is in the address and the server
 * does the filtering. It is a button rather than the select's own
 * change, which fires on every arrow key in some browsers and would
 * reload the list under a keyboard user moving through the options.
 */
function renderNoticeFilter(state: PageState, routerNavigate: (path: string) => void): HTMLElement | null {
  const library = state.noticeLibrary
  const hasEntries = library !== null && library.notices.length > 0
  if (!hasEntries && !state.notice) return null
  const wrap = document.createElement('form')
  wrap.className = 'publisher-datasets-notice-filter'
  const select = document.createElement('select')
  select.id = 'publisher-datasets-notice-filter'
  select.className = 'publisher-form-input'
  const label = document.createElement('label')
  label.htmlFor = select.id
  label.className = 'publisher-datasets-notice-filter-label'
  label.textContent = t('publisher.datasets.noticeFilter.label')
  const option = (value: string, text: string): HTMLOptionElement => {
    const o = document.createElement('option')
    o.value = value
    o.textContent = text
    return o
  }
  select.append(option('', t('publisher.datasets.noticeFilter.all')))
  if (library) {
    for (const entry of library.notices) {
      const o = option(entry.id, entry.label)
      if (entry.lang) o.lang = entry.lang
      select.append(o)
    }
    select.append(option('none', noticeChoiceText('none', library)), option('undecided', noticeChoiceText('undecided', library)))
  } else {
    select.append(
      option('none', t('publisher.datasetForm.dataNotice.none')),
      option('undecided', t('publisher.datasetForm.dataNotice.undecided')),
    )
  }
  // A filter for an entry the library no longer holds still shows as
  // chosen, by its id, rather than silently reading as All.
  if (state.notice && ![...select.options].some(o => o.value === state.notice)) {
    select.append(option(state.notice, state.notice))
  }
  select.value = state.noticeChoice
  select.addEventListener('change', () => {
    state.noticeChoice = select.value
  })
  const apply = document.createElement('button')
  apply.type = 'submit'
  apply.id = 'publisher-datasets-notice-apply'
  apply.className = 'publisher-button publisher-button-secondary publisher-datasets-notice-apply'
  apply.textContent = t('publisher.datasets.noticeFilter.apply')
  wrap.addEventListener('submit', event => {
    event.preventDefault()
    const notice = select.value || null
    if (notice === state.notice) {
      // Nothing to change: say what the list already holds, so Apply
      // is never silent.
      announcePolite(listSummary(state))
      return
    }
    // A tab the admin chose is kept. One that only defaulted to Drafts
    // is not: a filter opens *All*, every lifecycle. Clearing the
    // filter from All lands on the default tab, since All exists only
    // under a filter.
    focusAfterNavigation = select.id
    routerNavigate(datasetsListPath(state.statusExplicit ? state.status : null, notice))
  })
  wrap.append(label, select, apply)
  return wrap
}

function renderHeader(routerNavigate: (path: string) => void, canCreate: boolean): HTMLElement {
  const header = document.createElement('header')
  header.className = 'publisher-page-header'

  const titles = document.createElement('div')
  titles.className = 'publisher-page-titles'
  const h1 = document.createElement('h1')
  h1.className = 'publisher-page-title'
  h1.textContent = t('publisher.datasets.title')
  const sub = document.createElement('p')
  sub.className = 'publisher-page-subtitle'
  sub.textContent = t('publisher.datasets.subtitle')
  titles.append(h1, sub)
  header.appendChild(titles)

  // Creating a dataset needs `content.create`; a reviewer can read the
  // catalog but not author, so omit the New-draft button rather than
  // send them into a form they can't save.
  if (canCreate) {
    const newButton = document.createElement('a')
    newButton.href = '/publish/datasets/new'
    newButton.className = 'publisher-button publisher-button-primary publisher-datasets-new-btn'
    newButton.textContent = t('publisher.datasets.newDraft')
    newButton.addEventListener('click', e => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      e.preventDefault()
      routerNavigate('/publish/datasets/new')
    })
    header.appendChild(newButton)
  }
  return header
}

function renderListShell(
  content: HTMLElement,
  state: PageState,
  options: Required<Pick<DatasetsPageOptions, 'fetchFn' | 'sleep' | 'navigate'>> & {
    confirm?: (message: string) => boolean
    routerNavigate: (path: string) => void
  },
  /** The control to focus instead of the one that had focus (after the
   *  filter's Apply). */
  focusOverride: string | null = null,
): void {
  // A late repaint for a page the admin has left draws nothing.
  if (!stillShown(content, state)) return
  // A repaint (the tab counts or the role arriving, Load more) builds
  // every control again: note which one had focus, and its caret, to
  // put back after.
  const active = document.activeElement
  const keepFocus = active instanceof HTMLElement && content.contains(active) && active.id ? active.id : null
  const caret = active instanceof HTMLInputElement && active.type === 'search' ? [active.selectionStart, active.selectionEnd] : null

  const shell = document.createElement('main')
  shell.className = 'publisher-shell'

  shell.appendChild(renderHeader(options.routerNavigate, state.canCreate))
  shell.appendChild(
    renderTabs(
      state.status,
      status => {
        options.routerNavigate(datasetsListPath(status, state.notice))
      },
      state.counts,
      state.notice,
    ),
  )

  const noticeFilter = renderNoticeFilter(state, options.routerNavigate)

  if (state.datasets.length === 0) {
    // The filter stays, so an empty result can be widened in place.
    if (noticeFilter) shell.appendChild(noticeFilter)
    shell.appendChild(renderEmpty(state.status, state.notice))
    content.replaceChildren(shell)
    state.shell = shell
    restoreFocus(content, focusOverride ?? keepFocus, caret)
    return
  }

  // Search box — filters the loaded rows client-side by title/slug so a
  // large tab (150+ datasets) is quick to navigate.
  const searchWrap = document.createElement('div')
  searchWrap.className = 'publisher-datasets-search-wrap'
  const search = document.createElement('input')
  search.type = 'search'
  search.id = 'publisher-datasets-search'
  search.className = 'publisher-datasets-search'
  search.placeholder = t('publisher.datasets.search.placeholder')
  search.setAttribute('aria-label', t('publisher.datasets.search.aria'))
  search.value = state.search
  searchWrap.appendChild(search)
  if (noticeFilter) searchWrap.appendChild(noticeFilter)
  shell.appendChild(searchWrap)

  const count = renderCount(state.datasets.length)
  shell.appendChild(count)

  const table = renderTable(
    state.datasets,
    options.routerNavigate,
    options.fetchFn,
    options.confirm,
    state.noticeLibrary,
    state.status === null,
    (changed, removed) => {
      // The page's list loses a removed row too, so a later repaint
      // does not draw it again.
      if (removed) state.datasets = state.datasets.filter(d => d !== changed)
      // This table still on the page: the row is already drawn as it
      // is, and the count says what is left. One a repaint replaced
      // while the write was out: draw the page again from the list,
      // unless the admin has left the page (`renderListShell` checks).
      if (content.contains(table)) applyFilter()
      else renderListShell(content, state, options)
    },
  )
  shell.appendChild(table)

  const noMatch = document.createElement('p')
  noMatch.className = 'publisher-empty-message publisher-datasets-nomatch'
  noMatch.hidden = true
  shell.appendChild(noMatch)

  // Apply the (persisted) query: hide non-matching rows, update the
  // count, and swap in a no-match message when nothing matches. Runs on
  // every keystroke without re-rendering the shell, so focus is kept.
  const applyFilter = (): void => {
    const q = state.search.trim().toLowerCase()
    const rows = Array.from(table.querySelectorAll<HTMLElement>('tbody tr'))
    let shown = 0
    for (const row of rows) {
      const match = !q || (row.dataset.search ?? '').includes(q)
      row.hidden = !match
      if (match) shown++
    }
    count.textContent = q
      ? t('publisher.datasets.count.filtered', { shown: String(shown), total: String(rows.length) })
      : plural(
          rows.length,
          { one: 'publisher.datasets.count.one', other: 'publisher.datasets.count.other' },
          { count: rows.length },
        )
    const empty = q.length > 0 && shown === 0
    table.hidden = empty
    noMatch.hidden = !empty
    if (empty) noMatch.textContent = t('publisher.datasets.search.noMatch', { query: state.search.trim() })
  }
  search.addEventListener('input', () => {
    state.search = search.value
    applyFilter()
  })
  applyFilter()

  if (state.nextCursor) {
    shell.appendChild(
      renderLoadMoreButton(async () => {
        state.isLoadingMore = true
        renderListShell(content, state, options)
        const result = await publisherGet<ListDatasetsResponse>(
          buildListUrl(state.status, state.notice, state.nextCursor),
          { fetchFn: options.fetchFn, sleep: options.sleep },
        )
        state.isLoadingMore = false
        // Left the page while the read was out: draw nothing.
        if (!stillShown(content, state)) return
        if (result.ok) {
          state.datasets = state.datasets.concat(result.data.datasets)
          state.nextCursor = result.data.next_cursor
          renderListShell(content, state, options)
        } else if (result.kind === 'session') {
          if (handleSessionError({ navigate: options.navigate }) === 'show-error') {
            renderError(content, 'session')
          }
        } else if (result.kind === 'server') {
          renderError(content, 'server', {
            status: result.status,
            body: result.body,
          })
        } else if (result.kind === 'not_found') {
          // not_found can't happen on /api/v1/publish/datasets;
          // collapse to network so the user gets a Refresh option.
          renderError(content, 'network')
        } else {
          renderError(content, result.kind)
        }
      }, state.isLoadingMore),
    )
  }

  content.replaceChildren(shell)
  state.shell = shell
  restoreFocus(content, focusOverride ?? keepFocus, caret)
}

/** Focus the control `id` names in the new tree, with its caret. */
function restoreFocus(content: HTMLElement, id: string | null, caret: (number | null)[] | null): void {
  if (!id) return
  const node = content.querySelector<HTMLElement>(`#${CSS.escape(id)}`)
  if (!node) return
  node.focus()
  if (caret && node instanceof HTMLInputElement) node.setSelectionRange(caret[0], caret[1])
}

/** What the list holds now, in words: its count, or why it is empty. */
function listSummary(state: PageState): string {
  return state.datasets.length === 0
    ? renderEmpty(state.status, state.notice).textContent ?? ''
    : plural(
        state.datasets.length,
        { one: 'publisher.datasets.count.one', other: 'publisher.datasets.count.other' },
        { count: state.datasets.length },
      )
}

/**
 * Boot the /publish/datasets page. Loads the first page for the
 * current `?status=` filter, swaps in the table or empty/error
 * state, and wires the Load more button to paginate via the
 * server's cursor.
 */
export async function renderDatasetsPage(
  content: HTMLElement,
  options: DatasetsPageOptions = {},
): Promise<void> {
  // Taken now, so it applies to this load alone, however it ends.
  const arrivedFocus = focusAfterNavigation
  focusAfterNavigation = null
  if (!(await fetchFeatures()).datasets) {
    renderFeatureDisabledCard(content, 'datasets')
    return
  }
  const notice = currentNotice()
  const status = currentStatus(notice)
  renderLoading(content)

  // The library read runs beside the list, so the first paint already
  // has its column or doesn't; null (no 0062, a failed read) hides it.
  const [result, noticeLibrary] = await Promise.all([
    publisherGet<ListDatasetsResponse>(buildListUrl(status, notice, null), {
      fetchFn: options.fetchFn,
      sleep: options.sleep,
    }),
    fetchDataNoticeLibrary({ fetchFn: options.noticeFetchFn }),
  ])
  if (!result.ok) {
    if (result.kind === 'session') {
      if (handleSessionError({ navigate: options.navigate }) === 'show-error') {
        renderError(content, 'session')
      }
      return
    }
    if (result.kind === 'server') {
      renderError(content, 'server', { status: result.status, body: result.body })
      return
    }
    // not_found can't happen on /api/v1/publish/datasets; collapse
    // to network so the user gets a Refresh option.
    renderError(content, result.kind === 'not_found' ? 'network' : result.kind)
    return
  }
  clearWarmupFlag()

  const state: PageState = {
    status,
    statusExplicit: explicitStatus() !== null,
    notice,
    noticeChoice: notice ?? '',
    noticeLibrary,
    datasets: result.data.datasets,
    nextCursor: result.data.next_cursor,
    isLoadingMore: false,
    counts: null,
    search: '',
    canCreate: true,
    shell: null,
  }
  const shellOptions = {
    confirm: options.confirm,
    fetchFn: options.fetchFn ?? globalThis.fetch,
    sleep: options.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms))),
    navigate:
      options.navigate ??
      ((url: string) => {
        window.location.href = url
      }),
    routerNavigate:
      options.routerNavigate ??
      ((path: string) => {
        window.location.href = path
      }),
  }
  renderListShell(content, state, shellOptions, arrivedFocus)
  // After the filter's Apply, say what the new list holds: the count
  // is drawn into a page built afresh, which a screen reader does not
  // read out on its own.
  if (arrivedFocus) announcePolite(listSummary(state))

  // Create-gate: drop the New-draft button for a caller without
  // `content.create` (a reviewer). Progressive + fail-open, and on a
  // dedicated `meFetchFn` seam so the list-call-count assertions stay
  // pristine. Re-renders the shell in place if the role gates it off.
  void publisherGet<{ role: string }>(ME_ENDPOINT, { fetchFn: options.meFetchFn }).then(res => {
    if (res.ok && res.data.role && !roleCan(res.data.role, 'content.create')) {
      state.canCreate = false
      renderListShell(content, state, shellOptions)
    }
  })

  // Best-effort per-lifecycle counts for the tab labels. Fired after
  // the first paint so the list never blocks on them; re-renders the
  // shell in place when they resolve.
  if (options.fetchCounts !== false) {
    void fetchLifecycleCounts(shellOptions.fetchFn, notice).then(counts => {
      if (!counts) return
      state.counts = counts
      renderListShell(content, state, shellOptions)
    })
  }
}

/**
 * Fetch per-lifecycle totals (draft / published / retracted) for the
 * tab labels. Each status is one capped list read whose length is the
 * count — but only when the page wasn't truncated: a `next_cursor`
 * means the status has more rows than the server's 200 max, so the
 * length would undercount. Such a status is omitted (its label stays
 * count-less) rather than shown wrong. Returns null if any read fails.
 */
async function fetchLifecycleCounts(
  fetchFn: typeof fetch,
  notice: string | null = null,
): Promise<Partial<Record<DatasetLifecycle, number>> | null> {
  const statuses: DatasetLifecycle[] = ['draft', 'published', 'retracted']
  // Under a notice filter the tabs count that filter's rows, so a tab
  // never promises rows it won't list.
  const filter = notice ? `&notice=${encodeURIComponent(notice)}` : ''
  const results = await Promise.all(
    // 200 = the server's max page size (see buildListUrl); asking for
    // more just gets clamped.
    statuses.map(s =>
      publisherGet<ListDatasetsResponse>(`${DATASETS_ENDPOINT}?status=${s}&limit=200${filter}`, { fetchFn }),
    ),
  )
  if (results.some(r => !r.ok)) return null
  const counts: Partial<Record<DatasetLifecycle, number>> = {}
  statuses.forEach((s, i) => {
    const r = results[i]
    // Only a full (untruncated) page gives a true count.
    if (r.ok && !r.data.next_cursor) counts[s] = r.data.datasets.length
  })
  return counts
}

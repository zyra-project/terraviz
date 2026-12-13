// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Direction A — the **right detail pane** of the Events triage queue
 * (`docs/events-tab-handoff/EVENTS_TAB_IMPLEMENTATION_BRIEF.md` §6 A).
 *
 * The two-level approval model lives here, visually separated:
 *   - **Event level** (the heavy decision): "Surface this event?" with a
 *     primary **Approve** + danger **Reject** — the most prominent block.
 *   - **Dataset level** (lighter): per-pairing ✓ / ✕ icon buttons, plus a
 *     **bulk approve** action over the auto-pair set (the label
 *     carries the live {@link AUTO_PAIR_THRESHOLD}).
 *
 * Both post to `POST /api/v1/publish/events/:id` (`{ event }` /
 * `{ links: [...] }`). A live MapLibre locator mounts into the
 * `data-events-locator` slot (filled by `event-locator-map.ts`); until
 * then the coordinates render as text. Framework-free.
 */

import { t } from '../../../../i18n'
import { getRegionNames } from '../../../../data/regions'
import { httpUrlOrNull } from '../../../domUtils'
import { publisherSend, handleSessionError } from '../../api'
import { fetchFeatures } from '../../features'
import { renderMatchBadge, toDisplayScore } from './match-badge'
import { loadPublishedDatasets, filterDatasetsByTitle } from './dataset-search'
import type { PublisherDataset } from '../../types'
import {
  autoPairTargets,
  AUTO_PAIR_THRESHOLD,
  locatorPoint,
  type EventStatus,
  type LinkStatus,
  type ReviewEvent,
  type ReviewLink,
} from './events-model'
import {
  buildWorldviewSnapshot,
  fetchCommonsSuggestions,
  fetchNhcConeSuggestion,
  fetchShakemapSuggestion,
  fetchYoutubeSuggestions,
  fetchVideoSitemapSuggestions,
  isNocookieEmbedUrl,
  looksLikeTropical,
  type MediaSuggestion,
} from './media-suggest'

/** Cap on candidate rows shown in the "+ Add dataset" search. */
const ADD_CANDIDATE_ROWS = 20

const EVENTS_ENDPOINT = '/api/v1/publish/events'

export interface EventDetailCallbacks {
  fetchFn?: typeof fetch
  navigate?: (url: string) => void
  /** Fired after the event's own status changes so the orchestrator can
   *  reload the queue (status left the active filter) or update in place. */
  onEventStatusChange: (eventId: string, next: EventStatus) => void
  /** Fired after a per-link / bulk decision mutates `event.links` in place,
   *  so the orchestrator can refresh the queue's "N to review" count. */
  onLinksChanged?: () => void
  /** Mount the live locator into the given slot for the given point.
   *  Injected by the orchestrator so this module needn't import MapLibre. */
  mountLocator?: (slot: HTMLElement, point: { lat: number; lon: number }) => void
}

function el(tag: string, className: string, children: (HTMLElement | string)[] = []): HTMLElement {
  const node = document.createElement(tag)
  node.className = className
  for (const c of children) node.append(c)
  return node
}

function statusLabel(status: EventStatus | LinkStatus): string {
  switch (status) {
    case 'proposed': return t('publisher.events.status.proposed')
    case 'approved': return t('publisher.events.status.approved')
    case 'rejected': return t('publisher.events.status.rejected')
    case 'expired': return t('publisher.events.status.expired')
  }
}

function badge(status: EventStatus | LinkStatus): HTMLElement {
  const b = el('span', `publisher-events-badge publisher-events-badge-${status}`)
  b.textContent = statusLabel(status)
  return b
}

function metaField(label: string, value: HTMLElement | string): HTMLElement {
  return el('div', 'publisher-events-meta-field', [
    el('span', 'publisher-events-eyebrow', [label]),
    typeof value === 'string' ? el('span', 'publisher-events-meta-value', [value]) : value,
  ])
}

function handleWriteError(
  res: { ok: false; kind: string; errors?: Array<{ message: string }> },
  status: HTMLElement,
  navigate?: (url: string) => void,
): void {
  if (res.kind === 'session') {
    if (handleSessionError({ navigate }) === 'navigating') return
    status.textContent = t('publisher.events.error.session')
  } else if (res.kind === 'validation' && res.errors && res.errors.length > 0) {
    status.textContent = res.errors[0].message
  } else {
    status.textContent = t('publisher.events.error.generic')
  }
  status.classList.add('publisher-events-status-error')
}

/**
 * The "Suggested media" row (task: media suggestion engine) — image
 * candidates built purely from the event's own place + date, each with
 * a provenance badge and a one-click "Use as event image". Nothing is
 * fetched to suggest (the candidate URL *is* the image; the browser
 * loads the preview), and nothing is stored until the curator picks.
 * A candidate whose image fails to load removes itself.
 */
function suggestionBadge(kind: MediaSuggestion['kind']): string {
  switch (kind) {
    case 'commons': return t('publisher.events.suggest.commons')
    case 'shakemap': return t('publisher.events.suggest.shakemap')
    case 'nhc': return t('publisher.events.suggest.nhc')
    case 'youtube': return t('publisher.events.suggest.youtube')
    case 'video-sitemap': return t('publisher.events.suggest.videoSitemap')
    case 'worldview': return t('publisher.events.suggest.worldview')
  }
}

function suggestionAlt(kind: MediaSuggestion['kind']): string {
  switch (kind) {
    case 'commons': return t('publisher.events.suggest.commonsAlt')
    case 'shakemap': return t('publisher.events.suggest.shakemapAlt')
    case 'nhc': return t('publisher.events.suggest.nhcAlt')
    case 'youtube': return t('publisher.events.suggest.youtubeAlt')
    case 'video-sitemap': return t('publisher.events.suggest.videoSitemapAlt')
    case 'worldview': return t('publisher.events.suggest.worldviewAlt')
  }
}

function suggestionCard(
  suggestion: MediaSuggestion,
  event: ReviewEvent,
  cb: EventDetailCallbacks,
  onCardGone: () => void,
): HTMLElement {
  // Two VIDEO sources store a video (not the event image) and preview as
  // a play-badged thumbnail: agency-YouTube → `video_embed_url` (an
  // iframe embed), and the non-YouTube video-sitemap → `video_file_url`
  // (a direct file played natively).
  const isEmbedVideo = suggestion.kind === 'youtube' && typeof suggestion.embedUrl === 'string'
  const isFileVideo = suggestion.kind === 'video-sitemap' && typeof suggestion.videoFileUrl === 'string'
  const isVideo = isEmbedVideo || isFileVideo
  const card = el('div', `publisher-events-suggest-card${isVideo ? ' publisher-events-suggest-card-video' : ''}`)
  // One description serves the preview and, on an image pick, the
  // stored alt text (media accessibility) every surface renders with.
  const altText = suggestion.title ?? suggestionAlt(suggestion.kind)
  const preview = el('div', 'publisher-events-suggest-preview-wrap')
  const img = document.createElement('img')
  img.className = 'publisher-events-suggest-preview'
  img.src = suggestion.url
  img.alt = altText
  img.loading = 'lazy'
  img.addEventListener('error', () => {
    card.remove()
    onCardGone()
  })
  preview.append(img)
  if (isVideo) {
    const play = el('span', 'publisher-events-suggest-play', ['▶'])
    play.setAttribute('aria-hidden', 'true') // decorative — the alt text conveys "video"
    preview.append(play)
  }

  const meta = el('div', 'publisher-events-suggest-meta')
  meta.append(
    el('span', 'publisher-events-suggest-badge', [suggestionBadge(suggestion.kind)]),
    el('span', 'publisher-events-suggest-attribution', [suggestion.attribution]),
  )
  if (suggestion.title) {
    meta.append(el('span', 'publisher-events-suggest-caption', [suggestion.title]))
  }

  const status = el('span', 'publisher-events-edit-status')
  const use = document.createElement('button')
  use.type = 'button'
  use.className = 'publisher-button publisher-button-small publisher-button-primary'
  use.textContent = isVideo ? t('publisher.events.suggest.useVideo') : t('publisher.events.suggest.use')
  use.addEventListener('click', () => {
    use.disabled = true
    status.textContent = ''
    status.classList.remove('publisher-events-status-error')
    // Embed video → `edits.videoEmbedUrl`; direct-file video →
    // `edits.videoFileUrl`; image → `edits.imageUrl` + its alt text.
    const edits = isEmbedVideo
      ? { videoEmbedUrl: suggestion.embedUrl }
      : isFileVideo
        ? { videoFileUrl: suggestion.videoFileUrl }
        : { imageUrl: suggestion.url, imageAlt: altText }
    void publisherSend<{ event?: Partial<ReviewEvent> }>(
      `${EVENTS_ENDPOINT}/${encodeURIComponent(event.id)}`,
      { edits },
      { fetchFn: cb.fetchFn },
    ).then(res => {
      use.disabled = false
      if (!res.ok) {
        handleWriteError(res, status, cb.navigate)
        return
      }
      if (isEmbedVideo) {
        // A video attaches without displacing the image; reflect it and
        // let the card show its "attached" state via re-render.
        event.videoEmbedUrl = res.data?.event?.videoEmbedUrl ?? suggestion.embedUrl
        cb.onEventStatusChange(event.id, event.status)
      } else if (isFileVideo) {
        event.videoFileUrl = res.data?.event?.videoFileUrl ?? suggestion.videoFileUrl
        cb.onEventStatusChange(event.id, event.status)
      } else {
        // The event now has a vetted image — the pane yields to the
        // story image on re-render.
        event.imageUrl = res.data?.event?.imageUrl ?? suggestion.url
        event.imageAlt = res.data?.event?.imageAlt ?? altText
        cb.onEventStatusChange(event.id, event.status)
      }
    })
  })

  meta.append(use, status)
  card.append(preview, meta)
  return card
}

/** File bytes → standard base64 (chunked — photos exceed the
 *  argument-spread limit of a single String.fromCharCode call). */
async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}

/**
 * "Upload photo" — the publisher's own image as the event's story
 * image (task: media suggestion engine). Posts base64-in-JSON to the
 * event-image endpoint, which stores it in R2 and sets `image_url`;
 * the orchestrator re-render then shows it as the vetted story image.
 * Offered both while imageless (`upload`) and under an existing image
 * (`replace`).
 */
function renderImageUpload(
  event: ReviewEvent,
  cb: EventDetailCallbacks,
  mode: 'upload' | 'replace',
): HTMLElement {
  const wrap = el('div', 'publisher-events-upload')
  const status = el('span', 'publisher-events-edit-status')
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/png,image/jpeg,image/webp'
  input.hidden = true
  // Alt text travels with the upload (media accessibility) — every
  // surface that renders the image uses it.
  const alt = document.createElement('input')
  alt.type = 'text'
  alt.className = 'publisher-events-upload-alt'
  alt.maxLength = 512
  alt.placeholder = t('publisher.events.suggest.altPlaceholder')
  alt.setAttribute('aria-label', t('publisher.events.suggest.altPlaceholder'))
  if (mode === 'replace' && event.imageAlt) alt.value = event.imageAlt
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'publisher-button publisher-button-small'
  btn.textContent =
    mode === 'replace' ? t('publisher.events.suggest.replacePhoto') : t('publisher.events.suggest.uploadPhoto')
  btn.addEventListener('click', () => input.click())
  input.addEventListener('change', () => {
    const file = input.files?.[0]
    if (!file) return
    btn.disabled = true
    status.textContent = ''
    status.classList.remove('publisher-events-status-error')
    void fileToBase64(file)
      .then(dataBase64 =>
        publisherSend<{ imageUrl?: string }>(
          `${EVENTS_ENDPOINT}/${encodeURIComponent(event.id)}/image`,
          { contentType: file.type, dataBase64, altText: alt.value.trim() || undefined },
          { fetchFn: cb.fetchFn },
        ),
      )
      .then(res => {
        btn.disabled = false
        input.value = ''
        if (!res.ok) {
          handleWriteError(res, status, cb.navigate)
          return
        }
        if (res.data?.imageUrl) event.imageUrl = res.data.imageUrl
        event.imageAlt = alt.value.trim() || undefined
        cb.onEventStatusChange(event.id, event.status)
      })
  })
  wrap.append(alt, btn, input, status)
  return wrap
}

function renderMediaSuggestions(event: ReviewEvent, cb: EventDetailCallbacks): HTMLElement | null {
  // Two independent tracks. IMAGE sources fill the event's story image
  // and need a location (most are "imagery of the place"; the NHC cone
  // matches by storm NAME, so a tropical event qualifies without one).
  // The VIDEO source (agency YouTube) fills `video_embed_url` and needs
  // only a title. Offer image sources while imageless, the video source
  // while videoless — an event can accept both.
  const located = Boolean(event.geometry?.point ?? event.geometry?.boundingBox)
  const wantImage = !event.imageUrl && (located || looksLikeTropical(event))
  // An event carries at most one video — offer the video sources only
  // while it has neither an embed nor a direct file attached.
  const hasVideo = Boolean(event.videoEmbedUrl || event.videoFileUrl)
  const wantVideo = !hasVideo && Boolean((event.title ?? '').trim())
  if (!wantImage && !wantVideo) return null

  const wrap = el('div', 'publisher-events-suggest')
  wrap.append(el('h4', 'publisher-events-suggest-title', [t('publisher.events.suggest.title')]))
  // An empty shortlist should leave no visible chrome behind.
  const syncWithCards = (): void => {
    const any = wrap.querySelector('.publisher-events-suggest-card') !== null
    wrap.hidden = !any
  }

  if (wantImage) {
    const worldview = buildWorldviewSnapshot(event)
    if (worldview) wrap.append(suggestionCard(worldview, event, cb, syncWithCards))
  }
  syncWithCards()

  // Fetched sources arrive async, each appending as it resolves. Guard
  // per track at resolution time: an image card is dropped once the
  // event has an image, a video card once it has a video (a pane
  // swapped out mid-fetch is detached — appending is harmless, GC'd).
  const fetchFn = cb.fetchFn ?? fetch
  const appendLater = (promise: Promise<MediaSuggestion[] | MediaSuggestion | null>): void => {
    void promise.then(result => {
      if (!result) return
      const suggestions = Array.isArray(result) ? result : [result]
      for (const s of suggestions) {
        const isVideoKind = s.kind === 'youtube' || s.kind === 'video-sitemap'
        const stillWanted = isVideoKind
          ? !event.videoEmbedUrl && !event.videoFileUrl
          : !event.imageUrl
        if (stillWanted) wrap.append(suggestionCard(s, event, cb, syncWithCards))
      }
      syncWithCards()
    })
  }
  if (wantImage) {
    appendLater(fetchShakemapSuggestion(event, fetchFn))
    appendLater(fetchNhcConeSuggestion(event, fetchFn))
    appendLater(fetchCommonsSuggestions(event, fetchFn))
  }
  if (wantVideo) {
    appendLater(fetchYoutubeSuggestions(event, fetchFn))
    // Non-YouTube agency video from the node's registered sitemaps.
    appendLater(
      fetchVideoSitemapSuggestions(
        { title: event.title, summary: event.summary, keywords: event.keywords },
        fetchFn,
      ),
    )
  }

  return wrap
}

/** The same-origin media-proxy path a direct-file video plays through
 *  (mirrors the server-side `videoProxyUrl`) — adds CORS for a
 *  consistent element and the eventual VR path. */
function videoProxyUrl(fileUrl: string): string {
  return `/api/v1/media/video-proxy?url=${encodeURIComponent(fileUrl)}`
}

/**
 * The attached event video — a curator-picked YouTube embed (iframe) or
 * a direct-file agency video (native <video> through the media-proxy),
 * framed as the generated tour will show it, with a Remove control. The
 * embed host is re-guarded by the caller before this renders.
 */
function renderAttachedVideo(
  event: ReviewEvent,
  cb: EventDetailCallbacks,
  canEdit: boolean,
): HTMLElement {
  const wrap = el('div', 'publisher-events-video')
  // Which video is attached decides the element + which field Remove
  // clears. The embed wins only when it's a VALID nocookie URL — an
  // invalid/legacy embed must not render an unguarded iframe when a
  // direct file is present; fall back to the native <video> instead.
  const hasValidEmbed = Boolean(event.videoEmbedUrl && isNocookieEmbedUrl(event.videoEmbedUrl))
  const isFile = !hasValidEmbed && Boolean(event.videoFileUrl)
  let media: HTMLElement
  if (isFile) {
    const video = document.createElement('video')
    video.className = 'publisher-events-video-frame'
    video.src = videoProxyUrl(event.videoFileUrl!)
    video.controls = true
    video.preload = 'metadata'
    video.setAttribute('playsinline', '')
    media = video
  } else {
    const frame = document.createElement('iframe')
    frame.className = 'publisher-events-video-frame'
    frame.src = event.videoEmbedUrl! // caller guarded isNocookieEmbedUrl
    frame.title = t('publisher.events.suggest.videoAttached')
    frame.setAttribute('loading', 'lazy')
    frame.setAttribute('allowfullscreen', '')
    frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin')
    frame.setAttribute('allow', 'accelerometer; encrypted-media; gyroscope; picture-in-picture')
    media = frame
  }

  // Non-editable callers can watch the video but get no Remove control.
  if (!canEdit) {
    wrap.append(media)
    return wrap
  }

  const status = el('span', 'publisher-events-edit-status')
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'publisher-button publisher-button-small'
  remove.textContent = t('publisher.events.suggest.removeVideo')
  remove.addEventListener('click', () => {
    remove.disabled = true
    status.textContent = ''
    status.classList.remove('publisher-events-status-error')
    void publisherSend<{ event?: Partial<ReviewEvent> }>(
      `${EVENTS_ENDPOINT}/${encodeURIComponent(event.id)}`,
      // Empty string clears whichever video field is attached.
      { edits: isFile ? { videoFileUrl: '' } : { videoEmbedUrl: '' } },
      { fetchFn: cb.fetchFn },
    ).then(res => {
      remove.disabled = false
      if (!res.ok) {
        handleWriteError(res, status, cb.navigate)
        return
      }
      if (isFile) event.videoFileUrl = undefined
      else event.videoEmbedUrl = undefined
      cb.onEventStatusChange(event.id, event.status)
    })
  })

  const foot = el('div', 'publisher-events-video-foot')
  foot.append(remove, status)
  wrap.append(media, foot)
  return wrap
}

/** The "Edit date / location" disclosure under the meta strip. Saving
 *  POSTs `{ edits }` to the review endpoint, updates the in-memory
 *  event from the response, and asks the orchestrator to re-render. */
function renderMetadataEdit(event: ReviewEvent, cb: EventDetailCallbacks): HTMLElement {
  const wrap = el('div', 'publisher-events-edit')
  const form = el('div', 'publisher-events-edit-form')
  form.hidden = true

  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'publisher-events-edit-toggle'
  toggle.textContent = t('publisher.events.edit')
  toggle.setAttribute('aria-expanded', 'false')
  toggle.addEventListener('click', () => {
    form.hidden = !form.hidden
    toggle.setAttribute('aria-expanded', String(!form.hidden))
  })

  const dateInput = document.createElement('input')
  dateInput.type = 'date'
  dateInput.className = 'publisher-events-edit-input'
  if (event.occurredStart) dateInput.value = event.occurredStart.slice(0, 10)

  const regionInput = document.createElement('input')
  regionInput.type = 'text'
  regionInput.className = 'publisher-events-edit-input'
  regionInput.placeholder = t('publisher.events.edit.locationHint')
  if (event.geometry?.regionName) regionInput.value = event.geometry.regionName
  const listId = `events-edit-regions-${event.id}`
  const datalist = document.createElement('datalist')
  datalist.id = listId
  for (const name of getRegionNames()) {
    const opt = document.createElement('option')
    opt.value = name
    datalist.append(opt)
  }
  regionInput.setAttribute('list', listId)

  // Exact coordinates — for events more specific than any region
  // (a town, a volcano). "lat, lon" as one field; parsed client-side.
  const pointInput = document.createElement('input')
  pointInput.type = 'text'
  pointInput.className = 'publisher-events-edit-input'
  pointInput.placeholder = '37.2, -76.8' // i18n-exempt: numeric format hint, not prose
  const prevPoint = event.geometry?.point ? `${event.geometry.point.lat}, ${event.geometry.point.lon}` : ''
  pointInput.value = prevPoint

  const labelled = (label: string, control: HTMLElement): HTMLElement => {
    const field = el('label', 'publisher-events-edit-field')
    field.append(el('span', 'publisher-events-edit-label', [label]), control)
    return field
  }

  const status = el('span', 'publisher-events-edit-status')
  const save = document.createElement('button')
  save.type = 'button'
  save.className = 'publisher-button publisher-button-small publisher-button-primary'
  save.textContent = t('publisher.events.edit.save')
  save.addEventListener('click', () => {
    const edits: { occurredStart?: string; regionName?: string; point?: { lat: number; lon: number } } = {}
    const date = dateInput.value.trim()
    if (date && date !== (event.occurredStart ?? '').slice(0, 10)) {
      edits.occurredStart = `${date}T00:00:00.000Z`
    }
    const region = regionInput.value.trim()
    if (region && region !== (event.geometry?.regionName ?? '')) {
      edits.regionName = region
    }
    const pointRaw = pointInput.value.trim()
    if (pointRaw && pointRaw !== prevPoint) {
      const m = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(pointRaw)
      const lat = m ? Number(m[1]) : NaN
      const lon = m ? Number(m[2]) : NaN
      if (!m || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        status.textContent = t('publisher.events.edit.invalidPoint')
        status.classList.add('publisher-events-status-error')
        return
      }
      edits.point = { lat, lon }
    }
    if (Object.keys(edits).length === 0) {
      form.hidden = true
      toggle.setAttribute('aria-expanded', 'false')
      return
    }
    save.disabled = true
    status.textContent = ''
    status.classList.remove('publisher-events-status-error')
    void publisherSend<{ event?: Partial<ReviewEvent> }>(
      `${EVENTS_ENDPOINT}/${encodeURIComponent(event.id)}`,
      { edits },
      { fetchFn: cb.fetchFn },
    ).then(res => {
      save.disabled = false
      if (!res.ok) {
        handleWriteError(res, status, cb.navigate)
        return
      }
      // Reflect the correction in the in-memory event, then let the
      // orchestrator re-render (same status → body rebuild).
      const updated = res.data?.event
      if (updated) {
        event.occurredStart = updated.occurredStart
        event.geometry = updated.geometry
        event.inferredFields = updated.inferredFields
      } else {
        if (edits.occurredStart) event.occurredStart = edits.occurredStart
        if (edits.regionName) event.geometry = { ...event.geometry, regionName: edits.regionName }
      }
      cb.onEventStatusChange(event.id, event.status)
    })
  })

  form.append(
    labelled(t('publisher.events.edit.date'), dateInput),
    labelled(t('publisher.events.edit.location'), regionInput),
    labelled(t('publisher.events.edit.point'), pointInput),
    datalist,
    el('span', 'publisher-events-edit-actions', [save, status]),
  )
  wrap.append(toggle, form)
  return wrap
}

/** One dataset pairing row: name · Match Badge · ✓ / ✕ icon buttons.
 *  When `canEdit` is false the row is display-only (no decision
 *  buttons) — the read half of read-all / write-own. */
function renderLinkRow(eventId: string, link: ReviewLink, cb: EventDetailCallbacks, canEdit = true): HTMLElement {
  const row = el('div', `publisher-events-pairing publisher-events-pairing-${link.status}`)
  const name = el('span', 'publisher-events-pairing-name')
  name.textContent = link.datasetTitle ?? link.datasetId
  name.title = link.datasetTitle ?? link.datasetId

  const badgeEl = renderMatchBadge({
    topic: toDisplayScore(link.signals?.lexical),
    time: toDisplayScore(link.signals?.temporal),
    geo: toDisplayScore(link.signals?.geo),
    composite: toDisplayScore(link.score),
  })

  const rowStatus = el('span', 'publisher-events-pairing-status')
  rowStatus.setAttribute('role', 'status')

  const setPaired = (next: LinkStatus): void => {
    link.status = next
    row.className = `publisher-events-pairing publisher-events-pairing-${next}`
  }

  const iconBtn = (decision: 'approve' | 'reject'): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `publisher-events-icon-btn publisher-events-icon-btn-${decision}`
    btn.textContent = decision === 'approve' ? '✓' : '✕'
    btn.setAttribute(
      'aria-label',
      t(decision === 'approve' ? 'publisher.events.pairing.approveAria' : 'publisher.events.pairing.rejectAria', {
        title: link.datasetTitle ?? link.datasetId,
      }),
    )
    btn.addEventListener('click', () => {
      rowStatus.textContent = ''
      rowStatus.classList.remove('publisher-events-status-error')
      approveBtn.disabled = true
      rejectBtn.disabled = true
      void publisherSend<unknown>(
        `${EVENTS_ENDPOINT}/${eventId}`,
        { links: [{ datasetId: link.datasetId, decision }] },
        { method: 'POST', fetchFn: cb.fetchFn },
      ).then(res => {
        approveBtn.disabled = false
        rejectBtn.disabled = false
        if (res.ok) {
          setPaired(decision === 'approve' ? 'approved' : 'rejected')
          cb.onLinksChanged?.()
          return
        }
        handleWriteError(res, rowStatus, cb.navigate)
      })
    })
    return btn
  }
  const approveBtn = iconBtn('approve')
  const rejectBtn = iconBtn('reject')

  const actions = canEdit
    ? el('span', 'publisher-events-pairing-actions', [approveBtn, rejectBtn])
    : el('span', 'publisher-events-pairing-actions')
  row.append(name, badgeEl, actions, rowStatus)
  return row
}

/** Build the detail pane for `event`. */
export function renderEventDetail(event: ReviewEvent, cb: EventDetailCallbacks): HTMLElement {
  const pane = el('div', 'publisher-events-detail')

  // Read-all / write-own: every publisher sees the full detail, but the
  // review + edit affordances only appear on events the caller may
  // mutate (its owner / an admin / an unclaimed event). `can_edit`
  // absent (older payload / fixture) is treated as editable; the server
  // enforces every write regardless.
  const canEdit = event.can_edit !== false

  // --- Header: title + status badge ---
  const badgeEl = badge(event.status)
  pane.append(
    el('div', 'publisher-events-detail-header', [
      el('h3', 'publisher-events-detail-title', [event.title]),
      badgeEl,
    ]),
  )

  if (!canEdit) {
    pane.append(el('p', 'publisher-events-readonly-notice', [t('publisher.events.readonly.notice')]))
  }

  // --- Event-level decision (the heavy tier) — placed directly under the
  // title so a curator can triage (Approve / Reject) and clean the queue
  // without scrolling past the media, meta strip, and dataset pairings.
  const decisionStatus = el('span', 'publisher-events-decision-status')
  decisionStatus.setAttribute('role', 'status')
  const approveEvent = document.createElement('button')
  approveEvent.type = 'button'
  approveEvent.className = 'publisher-button publisher-button-primary publisher-events-decision-approve'
  approveEvent.textContent = t('publisher.events.approve')
  const rejectEvent = document.createElement('button')
  rejectEvent.type = 'button'
  rejectEvent.className = 'publisher-button publisher-button-danger publisher-events-decision-reject'
  rejectEvent.textContent = t('publisher.events.reject')

  const submitEvent = (decision: 'approve' | 'reject'): void => {
    decisionStatus.textContent = ''
    decisionStatus.classList.remove('publisher-events-status-error')
    approveEvent.disabled = true
    rejectEvent.disabled = true
    void publisherSend<{ event: { status: EventStatus } | null }>(
      `${EVENTS_ENDPOINT}/${event.id}`,
      { event: decision },
      { method: 'POST', fetchFn: cb.fetchFn },
    ).then(res => {
      approveEvent.disabled = false
      rejectEvent.disabled = false
      if (res.ok) {
        const next: EventStatus = res.data.event?.status ?? (decision === 'approve' ? 'approved' : 'rejected')
        event.status = next
        badgeEl.className = `publisher-events-badge publisher-events-badge-${next}`
        badgeEl.textContent = statusLabel(next)
        cb.onEventStatusChange(event.id, next)
        return
      }
      handleWriteError(res, decisionStatus, cb.navigate)
    })
  }
  approveEvent.addEventListener('click', () => submitEvent('approve'))
  rejectEvent.addEventListener('click', () => submitEvent('reject'))

  if (canEdit) {
    pane.append(
      el('div', 'publisher-events-decision', [
        el('p', 'publisher-events-decision-prompt', [t('publisher.events.decision.prompt')]),
        el('div', 'publisher-events-decision-actions', [approveEvent, rejectEvent]),
        decisionStatus,
      ]),
    )
  }

  // --- Story image (feed enclosure / og:image) — rendered so the
  // curator vets it alongside the text; approving the event approves
  // the image that generated tours will show. http(s) re-guarded
  // client-side before it reaches an <img src>.
  if (event.imageUrl && /^https?:\/\//i.test(event.imageUrl)) {
    const img = document.createElement('img')
    img.className = 'publisher-events-story-image'
    img.src = event.imageUrl
    img.alt = event.imageAlt ?? t('publisher.events.storyImage.alt')
    img.loading = 'lazy'
    // A dead image link should vanish, not show a broken-image glyph.
    img.addEventListener('error', () => img.remove())
    pane.append(img)
    if (canEdit) pane.append(renderImageUpload(event, cb, 'replace'))
  } else if (canEdit) {
    // The publisher's own photo is always an option, located or not.
    pane.append(renderImageUpload(event, cb, 'upload'))
  }

  // --- Attached event video (the picked YouTube embed or a direct-file
  // agency video) — framed for the curator to vet. Independent of the
  // image. Read-all/write-own: everyone can watch the attached video;
  // only editable callers get the Remove control.
  const hasEmbedVideo = Boolean(event.videoEmbedUrl && isNocookieEmbedUrl(event.videoEmbedUrl))
  const hasFileVideo = Boolean(event.videoFileUrl && /^https?:\/\//i.test(event.videoFileUrl))
  if (hasEmbedVideo || hasFileVideo) {
    pane.append(renderAttachedVideo(event, cb, canEdit))
  }

  // --- Suggested media (task: media suggestion engine) — image
  // sources while imageless, the agency-YouTube source while videoless;
  // each pick writes through the review endpoint's edits.
  const suggest = canEdit ? renderMediaSuggestions(event, cb) : null
  if (suggest) pane.append(suggest)

  // --- Meta strip: source / first observed / detail ---
  // The source URL comes from a feed. Ingest holds it to http(s); it is
  // checked here too, and one that is not stays a name with no link.
  // With no link, the name is an ordinary meta value, styled as its
  // neighbours are rather than as a link.
  const sourceHref = httpUrlOrNull(event.source.url)
  let source: HTMLElement | string = event.source.name
  if (sourceHref) {
    const link = document.createElement('a')
    link.className = 'publisher-events-source-link'
    link.href = sourceHref
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = `${event.source.name} ↗`
    source = link
  }
  const meta = el('div', 'publisher-events-meta')
  meta.append(metaField(t('publisher.events.source'), source))
  if (event.source.publishedAt ?? event.occurredStart) {
    meta.append(metaField(t('publisher.events.occurred'), event.occurredStart ?? event.source.publishedAt ?? ''))
  }
  if (event.summary) meta.append(metaField(t('publisher.events.detailLabel'), event.summary))
  // AI-inferred provenance (slice C): the ingest layer filled these
  // fields from the headline/summary — flag them for a closer look.
  if (event.inferredFields && event.inferredFields.length > 0) {
    const parts = event.inferredFields.map(f =>
      f === 'occurredStart'
        ? t('publisher.events.inferred.date')
        : f === 'geometry'
          ? t('publisher.events.inferred.location')
          : f,
    )
    const chip = el('span', 'publisher-events-inferred-badge', [parts.join(', ')])
    chip.title = t('publisher.events.inferred.tooltip')
    meta.append(metaField(t('publisher.events.inferred.label'), chip))
  }
  pane.append(meta)

  // --- Curator metadata override (slice C): correct the occurred date
  // and/or location when the feed's — or the AI's — value is wrong.
  // Location is constrained to the same regions.ts vocabulary the
  // enrichment uses (offered via a datalist); the backend re-runs the
  // matcher so the pairing signals score the corrected values.
  if (canEdit) pane.append(renderMetadataEdit(event, cb))

  // --- Locator: live map slot, coordinates as text fallback ---
  const point = locatorPoint(event.geometry)
  if (point) {
    const slot = el('div', 'publisher-events-detail-map')
    slot.setAttribute('data-events-locator', '')
    const coords = el('span', 'publisher-events-detail-coords')
    coords.textContent = `${Math.abs(point.lat).toFixed(1)}°${point.lat >= 0 ? 'N' : 'S'}, ${Math.abs(point.lon).toFixed(1)}°${point.lon >= 0 ? 'E' : 'W'}`
    slot.append(coords)
    pane.append(slot)
    if (cb.mountLocator) cb.mountLocator(slot, point)
  }

  // --- Dataset pairings ---
  const pairings = el('div', 'publisher-events-pairings')
  const head = el('div', 'publisher-events-pairings-head')
  const eyebrow = el('p', 'publisher-events-eyebrow', [t('publisher.events.links') + ` · ${event.links.length}`])
  const updateCount = (): void => {
    eyebrow.textContent = t('publisher.events.links') + ` · ${event.links.length}`
  }
  head.append(eyebrow)
  const headActions = el('div', 'publisher-events-pairings-actions')
  head.append(headActions)

  const bulkStatus = el('span', 'publisher-events-bulk-status')
  bulkStatus.setAttribute('role', 'status')
  const targets = canEdit ? autoPairTargets(event) : []
  if (targets.length > 0) {
    const bulkBtn = document.createElement('button')
    bulkBtn.type = 'button'
    bulkBtn.className = 'publisher-button publisher-button-small publisher-events-bulk-btn'
    bulkBtn.textContent = t('publisher.events.bulkApprove', {
      threshold: String(AUTO_PAIR_THRESHOLD),
      count: String(targets.length),
    })
    bulkBtn.addEventListener('click', () => {
      // Recompute against the live link statuses: a curator may have
      // rejected an auto-pairable link since render, and that decision must win.
      const current = autoPairTargets(event)
      if (current.length === 0) {
        bulkBtn.remove()
        return
      }
      bulkBtn.disabled = true
      bulkStatus.textContent = ''
      bulkStatus.classList.remove('publisher-events-status-error')
      void publisherSend<unknown>(
        `${EVENTS_ENDPOINT}/${event.id}`,
        { links: current.map(datasetId => ({ datasetId, decision: 'approve' as const })) },
        { method: 'POST', fetchFn: cb.fetchFn },
      ).then(res => {
        if (res.ok) {
          // Re-render the pairings so each approved row reflects its new state.
          const approved = new Set(current)
          for (const link of event.links) {
            if (approved.has(link.datasetId)) link.status = 'approved'
          }
          rebuildRows()
          bulkBtn.remove()
          bulkStatus.textContent = t('publisher.events.bulkApproved', { count: String(current.length) })
          cb.onLinksChanged?.()
          return
        }
        bulkBtn.disabled = false
        handleWriteError(res, bulkStatus, cb.navigate)
      })
    })
    headActions.append(bulkBtn)
  }

  // "Generate tour" — one-shot: turn this event + its vetted pairings
  // into an editable draft tour (docs/CURRENT_EVENTS_PLAN.md §7), then
  // jump straight into the authoring dock to polish and publish.
  const tourStatus = el('span', 'publisher-events-tour-status')
  tourStatus.setAttribute('role', 'status')
  const tourBtn = document.createElement('button')
  tourBtn.type = 'button'
  tourBtn.className = 'publisher-button publisher-button-small publisher-events-tour-btn'
  tourBtn.textContent = t('publisher.events.generateTour')
  tourBtn.addEventListener('click', () => {
    tourBtn.disabled = true
    tourStatus.textContent = t('publisher.events.generateTour.working')
    tourStatus.classList.remove('publisher-events-status-error')
    void publisherSend<{ tour: { id: string } }>(
      `${EVENTS_ENDPOINT}/${encodeURIComponent(event.id)}/tour`,
      {},
      { method: 'POST', fetchFn: cb.fetchFn },
    ).then(res => {
      if (res.ok) {
        tourStatus.textContent = ''
        const navigate = cb.navigate ?? ((url: string) => { window.location.href = url })
        navigate(`/?tourEdit=${encodeURIComponent(res.data.tour.id)}`)
        return
      }
      handleWriteError(res, tourStatus, cb.navigate)
    }).catch(() => {
      // publisherSend shouldn't reject (errors come back as result
      // kinds), but a thrown navigate/unexpected failure must not
      // leave the button dead or the rejection unhandled.
      tourStatus.textContent = t('publisher.events.error.generic')
      tourStatus.classList.add('publisher-events-status-error')
    }).finally(() => {
      tourBtn.disabled = false
    })
  })
  if (canEdit) headActions.append(tourBtn)
  // Generating a tour needs the tours feature (the endpoint checks it
  // too) — hide the action when the toggle is off. The map is
  // module-cached, so this resolves without a network round-trip.
  void fetchFeatures().then(features => {
    if (!features.tours) tourBtn.hidden = true
  })

  // "+ Add dataset" — pair a dataset the matcher never suggested. A
  // toggle in the head reveals an inline catalog search; picking a
  // candidate POSTs `addDatasetIds` and appends a fresh proposed row.
  const addBtn = document.createElement('button')
  addBtn.type = 'button'
  addBtn.className = 'publisher-button publisher-button-small publisher-events-add-btn'
  addBtn.textContent = t('publisher.events.addDataset')
  addBtn.setAttribute('aria-expanded', 'false')
  if (canEdit) headActions.append(addBtn)

  pairings.append(head, bulkStatus, tourStatus)

  const rowsHost = el('div', 'publisher-events-pairings-list')
  const rebuildRows = (): void => {
    rowsHost.replaceChildren()
    if (event.links.length === 0) {
      rowsHost.append(el('p', 'publisher-events-nolinks', [t('publisher.events.noLinks')]))
      return
    }
    for (const link of event.links) rowsHost.append(renderLinkRow(event.id, link, cb, canEdit))
  }
  rebuildRows()

  // --- Add-dataset inline search panel (lazy, hidden until toggled) ---
  const addPanel = el('div', 'publisher-events-add-panel')
  addPanel.hidden = true
  const addSearch = document.createElement('input')
  addSearch.type = 'search'
  addSearch.className = 'publisher-form-input'
  addSearch.placeholder = t('publisher.events.drawer.searchPlaceholder')
  addSearch.setAttribute('aria-label', t('publisher.events.drawer.searchAria'))
  addSearch.disabled = true
  const addStatus = el('span', 'publisher-events-add-status')
  addStatus.setAttribute('role', 'status')
  const addCandidates = el('div', 'publisher-events-add-candidates')
  addPanel.append(addSearch, addCandidates, addStatus)

  let addDatasets: PublisherDataset[] = []
  let addLoaded = false

  const linkedIds = (): Set<string> => new Set(event.links.map(l => l.datasetId))

  const addOne = (ds: PublisherDataset): void => {
    addStatus.textContent = ''
    addStatus.classList.remove('publisher-events-status-error')
    void publisherSend<unknown>(
      `${EVENTS_ENDPOINT}/${event.id}`,
      { addDatasetIds: [ds.id] },
      { method: 'POST', fetchFn: cb.fetchFn },
    ).then(res => {
      if (res.ok) {
        event.links.push({ datasetId: ds.id, datasetTitle: ds.title, score: null, signals: null, status: 'proposed' })
        rebuildRows()
        updateCount()
        cb.onLinksChanged?.()
        renderAddCandidates()
        return
      }
      handleWriteError(res, addStatus, cb.navigate)
    })
  }

  const renderAddCandidates = (): void => {
    addCandidates.replaceChildren()
    const q = addSearch.value.trim()
    if (q.length === 0) {
      addCandidates.append(el('p', 'publisher-events-add-hint', [t('publisher.events.drawer.searchHint')]))
      return
    }
    const matches = filterDatasetsByTitle(addDatasets, q, linkedIds(), ADD_CANDIDATE_ROWS)
    if (matches.length === 0) {
      addCandidates.append(el('p', 'publisher-events-add-hint', [t('publisher.events.drawer.noResults')]))
      return
    }
    for (const ds of matches) {
      const row = el('div', 'publisher-events-add-candidate')
      const name = el('span', 'publisher-events-add-candidate-name')
      name.textContent = ds.title
      name.title = ds.title
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'publisher-events-icon-btn publisher-events-icon-btn-approve'
      btn.textContent = '+'
      btn.setAttribute('aria-label', t('publisher.events.drawer.addAria', { title: ds.title }))
      btn.addEventListener('click', () => addOne(ds))
      row.append(name, btn)
      addCandidates.append(row)
    }
  }
  addSearch.addEventListener('input', renderAddCandidates)

  addBtn.addEventListener('click', () => {
    const open = addPanel.hidden
    addPanel.hidden = !open
    addBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
    if (!open) return
    renderAddCandidates()
    // Focus now only if the input is already enabled (re-open); on first
    // open it's still disabled until the catalog loads — focus there.
    if (!addSearch.disabled) addSearch.focus()
    if (addLoaded) return
    addLoaded = true
    void loadPublishedDatasets(cb.fetchFn, cb.navigate).then(list => {
      if (list === null) return
      addDatasets = list
      addSearch.disabled = false
      renderAddCandidates()
      if (!addPanel.hidden) addSearch.focus()
    })
  })

  // The add-dataset panel is a write affordance — only mount it (and its
  // toggle) for editable events; read-only sees just the pairing rows.
  if (canEdit) pairings.append(addPanel, rowsHost)
  else pairings.append(rowsHost)
  pane.append(pairings)

  return pane
}

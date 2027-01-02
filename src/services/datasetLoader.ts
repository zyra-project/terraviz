// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Dataset loading — fetching, displaying info, and wiring up image/video datasets.
 *
 * Extracted from InteractiveSphere to isolate data-loading concerns.
 */

import { HLSService, type VideoProxyFile, type VideoProxyResponse } from './hlsService'
import { dataService } from './dataService'
import { apiFetch, isManifestUrl } from './catalogSource'
import { getDownload, getDownloadPath, isZipDownloadable } from './downloadService'
import type { Dataset, AppState, GlobeRenderer, VideoTextureHandle } from '../types'
import { overlayOptionsFromDataset } from './datasetOverlayOptions'
import { formatDate, isSubDailyPeriod, inferDisplayInterval } from '../utils/time'
import { logger } from '../utils/logger'
import {
  openInTime, playableStart, waitForDecodableFrame,
  VideoWaitError, VIDEO_LOAD_TIMEOUT_MS, VIDEO_STUCK_AFTER_MS,
} from '../utils/mediaReadiness'
import { escapeHtml, escapeAttr, httpUrlOrNull } from '../ui/domUtils'
import { buildDatasetPath, type DatasetUrlRef } from '../utils/datasetUrl'
import { closeChat } from '../ui/chatUI'
import type { PlaybackState } from '../ui/playbackController'
import { updatePlayButton, loadCaptions } from '../ui/playbackController'
import { startDwell, reportError, type DwellHandle } from '../analytics'
import { addViewSeconds } from './visitMemory'
import { recommendRelated, normalizeTitle as normalizeRelatedTitle } from './relatedDatasets'
import { fetchSemanticRelatedIds, RELATED_DEFAULT_LIMIT } from './relatedDatasetsService'
import { fetchEventsForDataset, type PublicEvent } from './eventsService'
import { openAddToPlaylistPopover } from '../ui/playlistUI'
import { openDownloadDialog } from '../ui/downloadDialogUI'
import { t, tAttr } from '../i18n'

/** Tier B dwell handle for the info panel — non-null while the
 * panel is expanded (collapsed = user can't read the body so it
 * doesn't count). One handle per displayed dataset; rebuilt on
 * dataset change. Tier-gated at emit time, wiring is unconditional. */
let infoPanelDwellHandle: DwellHandle | null = null
let infoPanelDwellDatasetId: string | null = null

/**
 * Stop the active info-panel dwell handle and credit its elapsed
 * (visibility-paused) time to visit memory's `viewSeconds` for the
 * dataset it was tracking. Phase 7 §9.2 piggybacks on the dwell
 * handle's lifecycle rather than running a parallel timer, so the
 * "only count while the document is visible" semantics come for free
 * (dwell pauses on tab-hide). Idempotent — a null handle is a no-op.
 *
 * Note: the dwell helper's own `pagehide` drain bypasses this wrapper,
 * so a session that ends with the panel still expanded loses that
 * final open segment's `viewSeconds`. That's an acceptable rounding
 * loss for a convenience cache; every collapse / dataset-change /
 * panel-rebuild commits cleanly.
 */
function commitInfoPanelDwell(): void {
  if (!infoPanelDwellHandle) return
  if (infoPanelDwellDatasetId) {
    addViewSeconds(infoPanelDwellDatasetId, infoPanelDwellHandle.elapsed() / 1000)
  }
  infoPanelDwellHandle.stop()
  infoPanelDwellHandle = null
  infoPanelDwellDatasetId = null
}

const IS_TAURI = !!(window as any).__TAURI__

/** Convert a local file path to a URL the webview can load. */
const convertFileSrcReady: Promise<((path: string) => string) | null> = IS_TAURI
  ? import('@tauri-apps/api/core')
      .then(m => m.convertFileSrc)
      .catch(() => null)
  : Promise.resolve(null)

async function localFileUrl(path: string): Promise<string> {
  const convert = await convertFileSrcReady
  return convert ? convert(path) : `asset://localhost/${path}`
}

// --- Dataset loader constants ---
const DESCRIPTION_MAX_LENGTH = 600
const DESCRIPTION_MIN_CUT = 200
const FIRST_FRAME_FALLBACK_MS = 150
const SCRUBBER_MAX = '1000'

/** Callbacks the dataset loader uses to communicate with the main app. */
export interface DatasetLoaderCallbacks {
  showPlaybackControls: (show: boolean) => void
  showTimeLabel: (show: boolean) => void
}

/**
 * Options controlling which singular UI affordances a load call is
 * allowed to touch. Non-primary panel loads pass `isPrimary: false`
 * so they don't clobber the scrubber, mute button, playback controls,
 * time label, or appState fields that belong to the primary panel.
 */
export interface DatasetLoaderOptions {
  /**
   * Whether this load is targeting the primary viewport. Default `true`.
   * A function is asked once the media is ready, for a load during which
   * another panel may become the primary.
   */
  isPrimary?: boolean | (() => boolean)
  /**
   * Phase 3pg/C — skip the legacy `_4096` / `_2048` / `_1024`
   * suffix-probing pass for image datasets. Set to `true` when
   * the caller knows the `dataLink` resolves to a single specific
   * image (the per-frame URL from `WireDataset.frames.urlTemplate`,
   * or any other directly-addressable image) so the loader doesn't
   * burn three network round-trips on 404s before falling back to
   * the actual URL. No effect on video datasets or on rows whose
   * `dataLink` is the manifest endpoint.
   */
  directImageUrl?: boolean
  /**
   * Whether anyone still wants this load. Asked when a video shows no
   * frame and again before a picture is put on the globe, so a load the
   * user has moved on from neither opens a second stream, nor counts as
   * a failure nobody saw, nor covers what replaced it. It ends with a
   * `LoadSupersededError` instead. Default: yes.
   */
  isWanted?: () => boolean
  /**
   * A player the visitor's tap has allowed to play (`playerFromTap`), for
   * a load that is the answer to one. The load that takes it owns it.
   */
  takePlayer?: () => HLSService | null
}

/** A load that ended because nobody wants it any more (`isWanted`). Not
 *  a failure: there is nothing to tell anyone. */
export class LoadSupersededError extends Error {
  constructor() {
    super('Load superseded')
    this.name = 'LoadSupersededError'
  }
}

/** Whether the load drives the shared transport, as of now. */
function drivesTransport({ isPrimary = true }: DatasetLoaderOptions): boolean {
  return typeof isPrimary === 'function' ? isPrimary() : isPrimary
}

// --- Image loading ---

/** Load an image dataset onto the globe, trying progressively lower resolutions on mobile. */
export async function loadImageDataset(
  dataset: Dataset,
  renderer: GlobeRenderer,
  appState: AppState,
  isMobile: boolean,
  callbacks: DatasetLoaderCallbacks,
  options: DatasetLoaderOptions = {},
): Promise<HTMLImageElement> {
  const directImageUrl = options.directImageUrl ?? false

  // Check for offline-cached version first
  const dl = await getDownload(dataset.id)
  let img: HTMLImageElement
  if (dl) {
    const localPath = await getDownloadPath(dataset.id, dl.primary_file)
    if (localPath) {
      logger.info(`[App] Loading image from offline cache: ${localPath}`)
      img = await tryLoadImage([await localFileUrl(localPath)])
    } else {
      img = await loadImageFromNetwork(dataset, isMobile, directImageUrl)
    }
  } else {
    img = await loadImageFromNetwork(dataset, isMobile, directImageUrl)
  }

  if (options.isWanted && !options.isWanted()) throw new LoadSupersededError()
  renderer.updateTexture(img, overlayOptionsFromDataset(dataset))

  // Only the primary drives the singular time label and playback UI.
  if (drivesTransport(options)) {
    if (dataset.startTime) {
      const showTime = isSubDailyPeriod(dataset.period)
      appState.timeLabel = formatDate(new Date(dataset.startTime), showTime)
      callbacks.showTimeLabel(true)
    } else {
      callbacks.showTimeLabel(false)
    }
    callbacks.showPlaybackControls(false)
  }

  logger.info(`[App] Image dataset loaded successfully: ${img.src}`)
  return img
}

/** Load an image from the network with progressive resolution fallback. */
async function loadImageFromNetwork(
  dataset: Dataset,
  isMobile: boolean,
  directImageUrl = false,
): Promise<HTMLImageElement> {
  // Node-mode: dataLink is `/api/v1/datasets/{id}/manifest`. The
  // manifest envelope already lists every variant; just fetch it,
  // sort by descending width, and try them in order. The legacy
  // suffix-mangling fallback isn't needed because the backend
  // synthesises the same ladder for `url:<href>` rows.
  if (isManifestUrl(dataset.dataLink)) {
    const res = await apiFetch(dataset.dataLink, { headers: { Accept: 'application/json' } })
    if (!res.ok) throw new Error(`Manifest fetch failed: ${res.status} ${res.statusText}`)
    const manifest = (await res.json()) as {
      kind: 'image'
      variants: Array<{ width: number; url: string }>
      fallback: string
    }
    if (manifest.kind !== 'image') {
      throw new Error(`Manifest kind=${manifest.kind} for an image dataset is unexpected.`)
    }
    const sorted = [...manifest.variants].sort((a, b) => b.width - a.width)
    // Mobile devices skip the largest variant to keep MSE / decode
    // memory bounded; matches the legacy `_2048` / `_1024` strategy.
    const skipLargest = isMobile && sorted.length > 1
    const candidates = (skipLargest ? sorted.slice(1) : sorted).map(v => v.url)
    candidates.push(manifest.fallback)
    return tryLoadImage(candidates)
  }

  // Direct-image path (Phase 3pg/C frame loads): caller knows the
  // URL points at a single specific image, so skip the legacy
  // `_4096` / `_2048` / `_1024` suffix probing. Each suffix would
  // 404 against a per-frame R2 URL, adding three round-trips and
  // a noisy console of failed image loads before the actual URL
  // resolves.
  if (directImageUrl) {
    return tryLoadImage([dataset.dataLink])
  }

  // Legacy / direct-asset path: mangle the suffix as before.
  const url = dataset.dataLink
  const ext = url.match(/(\.\w+)$/)
  const base = ext ? url.slice(0, -ext[1].length) : url
  const suffix = ext ? ext[1] : ''

  const resolutions = isMobile ? ['_2048', '_1024'] : ['_4096', '_2048', '_1024']
  const candidates = [...resolutions.map(r => `${base}${r}${suffix}`), url]
  return tryLoadImage(candidates)
}

/** Try loading an image from a list of candidate URLs, falling back to the next on failure. */
function tryLoadImage(urls: string[]): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    let index = 0

    const tryNext = () => {
      if (index >= urls.length) {
        reject(new Error(`Failed to load image, tried: ${urls.join(', ')}`))
        return
      }

      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => resolve(img)
      img.onerror = () => {
        index++
        tryNext()
      }
      img.src = urls[index]
    }

    tryNext()
  })
}

// --- Video loading ---

/**
 * Choose a directly-playable file from a manifest's `files[]`.
 *
 * Preference order is a Vimeo-shaped ladder first, then anything with a
 * link at all. That last clause is the fix: the previous fallback
 * required `f.width && f.link`, and `width` is optional on
 * `VideoProxyFile` — so a single-file manifest, whose one entry the
 * backend emits as `{ quality: 'source', size: 0, type, link }` with no
 * dimensions, matched none of the three branches and raised "No
 * playable video source found" while holding a perfectly good URL.
 *
 * A `link` is the only field playing it actually requires.
 */
export function pickDirectFile(files: VideoProxyFile[]): VideoProxyFile | undefined {
  return files.find(f => f.quality === '1080p' && f.link)
    ?? files.find(f => f.quality === '720p' && f.link)
    ?? files.find(f => f.width && f.link)
    ?? files.find(f => f.link)
}

/** Where a video dataset's media is: one file, or an HLS stream with the
 *  manifest's files to fall back on. */
type VideoSource =
  | { kind: 'file'; url: string }
  | { kind: 'hls'; url: string; files: VideoProxyFile[] }

/** Find a video dataset's media: the offline copy when there is one, or
 *  what its manifest names. */
async function resolveVideoSource(dataset: Dataset, hlsService: HLSService): Promise<VideoSource> {
  // Check for offline-cached version first
  const dl = await getDownload(dataset.id)
  const localVideoPath = dl ? await getDownloadPath(dataset.id, dl.primary_file) : null

  if (localVideoPath) {
    logger.info(`[App] Loading video from offline cache: ${localVideoPath}`)
    return { kind: 'file', url: await localFileUrl(localVideoPath) }
  }

  let manifest: VideoProxyResponse
  if (isManifestUrl(dataset.dataLink)) {
    // Node-mode: fetch the manifest envelope directly. The backend
    // (`functions/api/v1/datasets/[id]/manifest.ts`) returns a
    // shape that's structurally identical to `VideoProxyResponse`
    // for the fields the HLS path actually consumes (`hls`,
    // `files[]`, `duration`, `title`, `id`) MINUS `dash` and
    // PLUS a `kind: 'video' | 'image'` discriminator. Validate
    // `kind` first so an image dataset routed to the video loader
    // fails fast with a clear error rather than throwing at
    // `manifest.files.find(...)` later.
    const res = await apiFetch(dataset.dataLink, { headers: { Accept: 'application/json' } })
    if (!res.ok) throw new Error(`Manifest fetch failed: ${res.status} ${res.statusText}`)
    const envelope = (await res.json()) as Omit<VideoProxyResponse, 'dash'> & {
      kind: 'video' | 'image'
    }
    if (envelope.kind !== 'video') {
      throw new Error(`Expected a video manifest; got kind=${envelope.kind}.`)
    }
    // Backfill `dash` so the type matches downstream consumers
    // that only read it via index-access; HLS.js never looks at
    // it, the desktop offline path doesn't either.
    manifest = { ...envelope, dash: '' }
  } else {
    const vimeoId = dataService.extractVimeoId(dataset.dataLink)
    if (!vimeoId) throw new Error(`Could not extract Vimeo ID from: ${dataset.dataLink}`)
    manifest = await hlsService.fetchManifest(vimeoId)
  }
  logger.info('[App] Video manifest received:', { duration: manifest.duration, qualities: manifest.files.length })

  // An empty `hls` is a *choice*, not a failure. The manifest route
  // emits one for a single-file MP4 reference — `url:<href>` and a
  // non-`.m3u8` `r2:<key>` both land in `externalVideoManifest` — and
  // its comment says the frontend "picks up `files[0].link`" instead.
  // That contract was never honoured here: progressive was reachable
  // only by throwing through the HLS path, which cost three separate
  // things. hls.js treats an empty source as a fatal network error and
  // the handler below *retries* it before rejecting, so a designed
  // path burned retries and called `reportError('hls', …)` on every
  // load. Worse, Safari answers `canPlayType('…mpegurl')` truthy, so
  // an empty URL took the native branch as `video.src = ''`, which is
  // not guaranteed to fire `error` — a load that may never settle
  // either way, on the platform that most needs this path.
  if (manifest.hls) return { kind: 'hls', url: manifest.hls, files: manifest.files }
  const direct = pickDirectFile(manifest.files)
  if (!direct) throw new Error('Manifest declared no HLS stream and no playable file')
  logger.info('[App] Manifest is single-file; loading progressive MP4 directly')
  return { kind: 'file', url: direct.link }
}

/** Point the element at its media, falling back to the manifest's MP4
 *  when the stream will not load. */
async function openVideoSource(
  source: VideoSource,
  hlsService: HLSService,
  video: HTMLVideoElement,
  isMobile: boolean,
): Promise<void> {
  if (source.kind === 'file') {
    await hlsService.loadDirect(source.url, video)
    return
  }
  try {
    await hlsService.loadStream(source.url, video, isMobile)
  } catch (hlsError) {
    logger.warn('[App] HLS failed, falling back to direct MP4:', hlsError)
    const mp4File = pickDirectFile(source.files)
    if (!mp4File) throw new Error('No playable video source found')
    await hlsService.loadDirect(mp4File.link, video)
  }
}

/** Open a video and wait for its first frame, giving a player that owes
 *  the next step `stuckAfterMs` to take it. */
async function showFirstFrame(
  source: VideoSource,
  hlsService: HLSService,
  video: HTMLVideoElement,
  isMobile: boolean,
  stuckAfterMs: number,
): Promise<void> {
  await openInTime(openVideoSource(source, hlsService, video, isMobile), video, { onlyWhileVisible: true })
  await waitForDecodableFrame(video, {
    mediaOpened: hlsService.mediaOpened,
    // The other two never say when data came.
    mediaArrived: hlsService.getPlayerPath() === 'mse' ? hlsService.mediaArrived : undefined,
    downloadHeld: () => hlsService.getStreamStage() === 'held',
    stuckAfterMs,
    onlyWhileVisible: true,
  })
}

/**
 * Report a video that never showed a frame, as a Tier A `error` row.
 *
 * Nothing else does. hls.js reports only what it calls fatal, and the
 * case that matters is the silent one: an iPhone that loaded the app in
 * a second and then sat out the whole wait, twice, with no error of any
 * kind on record (2026-12-22). The message is built from fixed words and
 * the browser's own error names, never from the dataset or its address:
 * `stuck mse arrived try1 ready1 buf0 hidden bufferAppendError AbortError`.
 * The error names come last because the sanitizer cuts at 80 characters.
 */
function reportNoFrame(
  err: VideoWaitError,
  attempt: number,
  hlsService: HLSService,
  video: HTMLVideoElement,
): void {
  const words = [
    err.kind,
    hlsService.getPlayerPath(),
    hlsService.getStreamStage(),
    `try${attempt}`,
    `ready${video.readyState}`,
    `buf${video.buffered.length > 0 ? 1 : 0}`,
    err.wasHidden ? 'hidden' : null,
    hlsService.getLastStreamError(),
    err.playRefusal,
  ]
  const report = new Error(words.filter(Boolean).join(' ')) as Error & { code: string }
  report.code = 'no_frame'
  logger.info('[App] No video frame:', report.message)
  reportError('hls', report)
}

/** Load a video dataset via HLS streaming, set up the video texture, and configure playback controls. */
export async function loadVideoDataset(
  dataset: Dataset,
  renderer: GlobeRenderer,
  appState: AppState,
  isMobile: boolean,
  playbackState: PlaybackState,
  callbacks: DatasetLoaderCallbacks,
  options: DatasetLoaderOptions = {},
): Promise<{ hlsService: HLSService; videoTexture: VideoTextureHandle }> {
  const isWanted = options.isWanted ?? (() => true)
  let hlsService = options.takePlayer?.() ?? new HLSService()
  let video = hlsService.createVideo()

  // Everything below is inside a `try` because `hlsService` reaches
  // the caller only on success — so every throw between here and the
  // return leaks it, with no handle left anywhere to destroy it. That
  // was survivable while the element merely sat idle. It is not now:
  // `waitForDecodableFrame` nudges the pipeline with `play()`, so a
  // load that then times out leaves a *playing* element holding a
  // decoder slot and a network fetch for the life of the window,
  // after the operator has been told the load failed.
  try {
    const source = await resolveVideoSource(dataset, hlsService)
    try {
      await showFirstFrame(source, hlsService, video, isMobile, VIDEO_STUCK_AFTER_MS)
    } catch (err) {
      if (!isWanted()) throw new LoadSupersededError()
      if (!(err instanceof VideoWaitError)) throw err
      reportNoFrame(err, 1, hlsService, video)
      // Only a stuck player is tried again, and only hls.js's, the one
      // path that can tell. A slow download would start over from
      // nothing, with hls.js already retrying it, and a browser that
      // refused the first player for want of a tap refuses the second.
      if (err.kind !== 'stuck' || hlsService.getPlayerPath() !== 'mse') throw err
      // A fresh element and a fresh MediaSource, since nothing says which
      // of them is stuck. The first is destroyed before the second
      // exists, because a phone may not hold two.
      hlsService.destroy()
      hlsService = new HLSService()
      video = hlsService.createVideo()
      try {
        // The whole wait this time, for a device that was only slow.
        await showFirstFrame(source, hlsService, video, isMobile, VIDEO_LOAD_TIMEOUT_MS)
      } catch (again) {
        if (!isWanted()) throw new LoadSupersededError()
        if (!(again instanceof VideoWaitError)) throw again
        reportNoFrame(again, 2, hlsService, video)
        // The first player was allowed to play and stuck, so asking for a
        // tap would ask for what the visitor has just given: only a player
        // made in the tap is allowed, and the second was not.
        throw again.kind === 'refused' ? err : again
      }
    }
    if (!isWanted()) throw new LoadSupersededError()

    // Infer display interval from time range + video duration.
    // Only the primary panel's load drives the shared playback state.
    // Pass `period` and `frames.count` so the cadence matches the
    // imagery rather than the ms-per-frame estimate — fixes the
    // climate-dataset label-crawl bug (Plan §5.1).
    if (drivesTransport(options)) {
      if (dataset.startTime && dataset.endTime) {
        const start = new Date(dataset.startTime)
        const end = new Date(dataset.endTime)
        playbackState.displayInterval = inferDisplayInterval(start, end, video.duration, {
          period: dataset.period,
          frameCount: dataset.frames?.count,
        })
        logger.info('[App] Inferred display interval:', playbackState.displayInterval)
      } else {
        playbackState.displayInterval = null
      }
    }

    // Force first frame decode before attaching to the sphere
    try {
      await video.play()
      await new Promise<void>((resolve) => {
        if ('requestVideoFrameCallback' in video) {
          (video as any).requestVideoFrameCallback(() => resolve())
        } else {
          setTimeout(resolve, FIRST_FRAME_FALLBACK_MS)
        }
      })
      video.pause()
      video.currentTime = playableStart(video.buffered)
    } catch {
      // Autoplay blocked — texture will update when user presses play
    }

    // Asked again after that frame's wait, right before the globe and the
    // shared transport are touched.
    if (!isWanted()) throw new LoadSupersededError()

    // Show mute button only when the stream has audio. Only the primary
    // drives the singular mute button visibility — non-primary videos
    // share the same mute control, so skip if we're not primary.
    // (The primary's hls service always wins the button.)
    if (drivesTransport(options)) {
      const muteBtn = document.getElementById('mute-btn') as HTMLElement | null
      if (muteBtn) {
        muteBtn.style.display = hlsService.hasAudio ? '' : 'none'
      }
    }

    const videoTexture = renderer.setVideoTexture(video, overlayOptionsFromDataset(dataset))
    videoTexture.needsUpdate = true

    // Scrubber + playback transport are singular — primary only.
    if (drivesTransport(options)) {
      const scrubber = document.getElementById('scrubber') as HTMLInputElement
      if (scrubber) {
        scrubber.max = SCRUBBER_MAX
        scrubber.value = '0'
      }

      callbacks.showPlaybackControls(true)
      updatePlayButton(true)

      if (dataset.closedCaptionLink) {
        loadCaptions(video, dataset.closedCaptionLink, playbackState)
      }
    }

    logger.info('[App] Video dataset loaded, duration:', video.duration, 's')
    return { hlsService, videoTexture }
  } catch (err) {
    hlsService.destroy()
    throw err
  }
}

// --- Dataset info panel ---

/**
 * Trim a description to the panel's collapsed-state cap, snapping
 * to the last sentence boundary so the ellipsis lands at a clean
 * stopping point. The full text remains available for the expand
 * affordance.
 */
function truncateDescription(text: string): string {
  if (text.length <= DESCRIPTION_MAX_LENGTH) return text
  const cut = text.lastIndexOf('.', DESCRIPTION_MAX_LENGTH)
  return text.substring(0, cut > DESCRIPTION_MIN_CUT ? cut + 1 : DESCRIPTION_MAX_LENGTH) + '…'
}

/**
 * Render one row of the Credits section. The value is wrapped in
 * an external link when `affiliationUrl` is present so the
 * affiliation institution is reachable in one click — the SOS
 * catalog itself does the same.
 */
function renderCreditRow(label: string, value: string, affiliationUrl?: string): string {
  const href = httpUrlOrNull(affiliationUrl)
  const valueHtml = href
    ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(value)}</a>`
    : escapeHtml(value)
  return `<div class="info-credit-row">`
    + `<dt class="info-credit-label">${escapeHtml(label)}</dt>`
    + `<dd class="info-credit-value">${valueHtml}</dd>`
    + `</div>`
}

/**
 * Build the related-datasets section. Combines the manually-curated
 * `EnrichedMetadata.relatedDatasets` (rendered first, in author
 * order) with algorithmic recommendations filling in up to the §4.2
 * cap. Returns an empty string when nothing surfaces.
 *
 * The algorithmic portion is either the pure lexical scorer from
 * `relatedDatasets.ts` (the default + offline fallback) or, when
 * `algorithmicOverride` is supplied, the semantic "more like this"
 * ordering from `relatedDatasetsService.ts` (`docs/CURRENT_EVENTS_PLAN.md`
 * Phase 3b). The override is filtered here against the same
 * manual/self/hidden exclusions the lexical path applies, so a swap is
 * apples-to-apples.
 *
 * Manual entries that don't resolve to a catalog row render as
 * grayed-out text (off-catalog references — preserved from the
 * pre-§4.2 behaviour so a curator's notes about external context
 * still show). Algorithmic recommendations always resolve, so they
 * always render as live links. The whole block is wrapped in
 * `.info-related-section` so the async semantic enhancement can replace
 * it in place.
 */
function renderRelatedDatasetsHtml(
  target: Dataset,
  datasets: Dataset[],
  algorithmicOverride: Dataset[] | null = null,
): string {
  const manual = target.enriched?.relatedDatasets ?? []
  const manualLinks: Array<{ label: string; match: Dataset | null }> = manual
    .map((rd) => {
      const wanted = normalizeRelatedTitle(rd.title)
      const match = datasets.find((d) => normalizeRelatedTitle(d.title) === wanted) ?? null
      return { label: rd.title, match }
    })
    // A curated entry naming the dataset itself is dropped, as the
    // algorithmic and semantic lists already exclude it: a link to the
    // page you are on adds nothing, and during a draft preview its click
    // would push the address without the token while the draft stays.
    .filter((entry) => entry.match?.id !== target.id)

  const manualIds = new Set<string>()
  const manualTitles = new Set<string>()
  for (const entry of manualLinks) {
    if (entry.match) manualIds.add(entry.match.id)
    manualTitles.add(normalizeRelatedTitle(entry.label))
  }

  const algorithmic = algorithmicOverride
    ? algorithmicOverride.filter(
        d =>
          d.id !== target.id &&
          !manualIds.has(d.id) &&
          // Same title-based exclusion the lexical path applies, so a
          // semantic candidate whose title matches a manual entry
          // (including an off-catalog one with a different id) doesn't
          // duplicate it — keeps the swap apples-to-apples.
          !manualTitles.has(normalizeRelatedTitle(d.title)) &&
          !d.isHidden,
      )
    : recommendRelated(target, datasets, manualIds, manualTitles)

  if (manualLinks.length === 0 && algorithmic.length === 0) return ''

  let html = `<div class="info-related-section">`
  html += `<p class="info-section-label">${escapeHtml(t('infoPanel.relatedDatasets'))}</p>`
  html += `<ul class="info-related">`
  for (const entry of manualLinks) {
    if (entry.match) {
      html += `<li>${relatedLinkHtml(entry.match, entry.label)}</li>`
    } else {
      html += `<li><span class="info-related-offcatalog">${escapeHtml(entry.label)}</span></li>`
    }
  }
  for (const candidate of algorithmic) {
    html += `<li>${relatedLinkHtml(candidate, candidate.title)}</li>`
  }
  html += `</ul></div>`
  return html
}

/**
 * Query keys a related link leaves out of its `href`, the address a new
 * tab or a copied link opens. `tourEdit` names the draft this tab's
 * authoring dock owns, and a second tab on it would autosave over the
 * first. `tour` is a one-shot boot selector, and a tab opened on
 * `/dataset/<slug>?tour=…` would play that tour over the dataset, since
 * the poster deep-link guard reads only `?dataset=`. A click keeps both,
 * since it stays in this tab and boots nothing.
 */
const NEW_TAB_DROPPED_KEYS = ['tourEdit', 'tour'] as const

/**
 * The address a click on a related link pushes: the dataset's own, with
 * the rest of the query and the part after `#` as they are at the
 * moment of the click, not when the panel rendered, since the catalog
 * tabs, the browse filters and the tour dock all rewrite the address
 * without re-rendering it. A draft-preview token is dropped, as on
 * every other dataset change (`buildDatasetPath`).
 */
function relatedAddress(ref: DatasetUrlRef, search: string = window.location.search): string {
  return buildDatasetPath(ref, search, window.location.hash)
}

/**
 * A related link's `href`: the same address, less
 * `NEW_TAB_DROPPED_KEYS`. It has to be the real destination, because a
 * middle click, a modified click or "Open link in new tab" never
 * reaches the click handler, and a bare `?dataset=` would drop a host's
 * `telemetry=0` there (`src/analytics/pageOptOut.ts`). Rebuilt as the
 * visitor reaches for the link (`wireRelatedLinks`), for the same reason
 * the click reads the address afresh.
 */
function relatedHref(ref: DatasetUrlRef): string {
  const params = new URLSearchParams(window.location.search)
  for (const key of NEW_TAB_DROPPED_KEYS) params.delete(key)
  const query = params.toString()
  return relatedAddress(ref, query ? `?${query}` : '')
}

/** One related link. The `href` goes through `escapeHtml`, which
 *  escapes `&`, so a query key such as `not-x` cannot be read back as
 *  the `&not` entity. */
function relatedLinkHtml(dataset: DatasetUrlRef, label: string): string {
  // escapeHtml, not escapeAttr: an `&` left unescaped could decode into
  // a different slug than the one the href was built from.
  const slug = dataset.slug ? ` data-dataset-slug="${escapeHtml(dataset.slug)}"` : ''
  return `<a href="${escapeHtml(relatedHref(dataset))}" data-dataset-id="${escapeAttr(dataset.id)}"${slug}>${escapeHtml(label)}</a>`
}

/**
 * Wire related-dataset links within `scope` to load in-place. The click
 * pushes `relatedAddress`, which keeps any existing `?catalog=true` flag
 * (Phase 1 §3.2), so a related-link click while in catalog mode keeps
 * the catalog↔sphere tab control visible — the same contract as
 * `selectDatasetFromBrowse` in main.ts — and pushes nothing when the
 * address would not change. A modified click or another button is left
 * to the browser, which opens the link's freshly built `href` in a new
 * tab or window. Extracted so the async semantic enhancement can
 * re-wire its freshly-rendered links.
 */
function wireRelatedLinks(scope: ParentNode, onLoadDataset: (id: string) => void): void {
  scope.querySelectorAll<HTMLAnchorElement>('a[data-dataset-id]').forEach(link => {
    const id = link.dataset.datasetId
    if (!id) return
    const ref: DatasetUrlRef = { id, slug: link.dataset.datasetSlug }
    const refresh = (): void => link.setAttribute('href', relatedHref(ref))
    link.addEventListener('pointerdown', refresh)
    link.addEventListener('focus', refresh)
    link.addEventListener('contextmenu', refresh)
    link.addEventListener('click', (ev) => {
      if (ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) {
        refresh()
        return
      }
      ev.preventDefault()
      const next = relatedAddress(ref)
      if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
        window.history.pushState({}, '', next)
      }
      onLoadDataset(id)
    })
  })
}

/**
 * Outcome of navigating the globe to a related current event, returned by
 * the {@link NavigateToEvent} callback so the card can surface the
 * out-of-range note (per the "fly + note when out of range" decision).
 */
export interface EventNavResult {
  /** The camera moved to the event's geometry. */
  navigated: boolean
  /**
   * Time-seek outcome:
   * - `'seeked'` — the loaded dataset was moved to the event's time.
   * - `'out-of-range'` — the event's time lies outside this dataset's
   *   coverage; the caller reveals a small note (we still fly to place).
   * - `'none'` — the event has no time, or the dataset has no time axis
   *   (static image), so there is nothing to seek and nothing to note.
   */
  time: 'seeked' | 'out-of-range' | 'none'
}

/** Fly the active globe to an event's place and seek to its time. */
export type NavigateToEvent = (ev: PublicEvent) => EventNavResult

/** True when an event carries a place or a time we could navigate to. */
function eventHasNavTarget(ev: PublicEvent): boolean {
  const g = ev.geometry
  return !!(g.point || g.boundingBox || g.regionName || ev.occurredStart)
}

/**
 * One "In the news" card: headline + cited source link + when, plus a
 * "View on globe" action when the event has a place/time to jump to. The
 * action button is wired by index in {@link renderInTheNews} (it needs the
 * live `PublicEvent` + the navigate callback, neither available in a pure
 * HTML string). An empty, hidden note element rides along so the click
 * handler can reveal it when the event's time is outside the dataset range.
 */
function renderNewsItemHtml(ev: PublicEvent): string {
  const when = ev.occurredStart ?? ev.source.publishedAt
  const dateLabel = when ? escapeHtml(when.slice(0, 10)) : ''
  // `sanitizePublicEvent` already holds `ev.source.url` to http(s); it is
  // parsed and escaped here too, as every link this panel writes is.
  const sourceHref = httpUrlOrNull(ev.source.url)
  let html = `<li class="info-news-item">`
  html += `<p class="info-news-title">${escapeHtml(ev.title)}</p>`
  html += `<p class="info-news-meta">`
  html += sourceHref
    ? `<a href="${escapeHtml(sourceHref)}" target="_blank" rel="noopener noreferrer" class="info-news-source">`
      + `${escapeHtml(ev.source.name)} ↗</a>`
    : `<span class="info-news-source">${escapeHtml(ev.source.name)}</span>`
  if (dateLabel) html += `<span class="info-news-date"> · ${dateLabel}</span>`
  html += `</p>`
  if (eventHasNavTarget(ev)) {
    html += `<button type="button" class="info-news-locate"`
      + ` aria-label="${escapeAttr(t('infoPanel.news.viewOnGlobe.aria', { title: ev.title }))}">`
      + escapeHtml(t('infoPanel.news.viewOnGlobe'))
      + `</button>`
    html += `<p class="info-news-note" role="status" hidden>`
      + escapeHtml(t('infoPanel.news.timeOutOfRange'))
      + `</p>`
  }
  html += `</li>`
  return html
}

/**
 * Fill the "In the news" placeholder with the approved current events
 * linked to this dataset. Graceful absence: on no events / any failure
 * the placeholder is removed so no empty section lingers. Mirrors
 * `enhanceRelatedDatasets`' progressive, never-regress contract.
 *
 * When `onNavigateToEvent` is provided, each card's "View on globe" button
 * flies the active globe to the event's place and seeks the loaded dataset
 * to its time; if the time is outside the dataset's coverage the card's
 * note is revealed (the fly still happens).
 */
async function renderInTheNews(
  infoBody: HTMLElement,
  datasetId: string,
  onNavigateToEvent?: NavigateToEvent,
): Promise<void> {
  const slot = infoBody.querySelector('.info-in-the-news-section')
  if (!slot) return
  const events = await fetchEventsForDataset(datasetId)
  // The panel may have been re-rendered for another dataset while we
  // awaited — bail if our slot is gone or now belongs to a different id.
  if (!infoBody.contains(slot) || slot.getAttribute('data-dataset-id') !== datasetId) return
  if (events.length === 0) {
    slot.remove()
    return
  }
  let html = `<p class="info-section-label">${escapeHtml(t('infoPanel.inTheNews'))}</p>`
  html += `<ul class="info-in-the-news">${events.map(renderNewsItemHtml).join('')}</ul>`
  slot.innerHTML = html
  if (onNavigateToEvent) wireNewsLocateButtons(slot, events, onNavigateToEvent)
}

/**
 * Wire each card's "View on globe" button to fly-and-seek. Buttons are
 * matched to events positionally — `renderNewsItemHtml` emits at most one
 * `.info-news-locate` per card in list order — so the Nth button drives the
 * Nth navigable event. Reveals the card's out-of-range note only when the
 * event's time falls outside the dataset's coverage.
 */
function wireNewsLocateButtons(
  slot: Element,
  events: readonly PublicEvent[],
  onNavigateToEvent: NavigateToEvent,
): void {
  const navigable = events.filter(eventHasNavTarget)
  slot.querySelectorAll<HTMLButtonElement>('.info-news-locate').forEach((btn, i) => {
    const ev = navigable[i]
    if (!ev) return
    btn.addEventListener('click', () => {
      const result = onNavigateToEvent(ev)
      const note = btn.parentElement?.querySelector<HTMLElement>('.info-news-note')
      if (note) note.hidden = result.time !== 'out-of-range'
    })
  })
}

/**
 * Progressively enhance the related-datasets list with the semantic
 * "more like this" ordering. Renders nothing new on its own — the
 * lexical list is already on screen — and silently no-ops on any
 * backend failure / degraded response (the service returns `null`), so
 * the panel never regresses below the offline behaviour. On success it
 * replaces the `.info-related-section` block in place and re-wires the
 * new links.
 */
async function enhanceRelatedDatasets(
  infoBody: HTMLElement,
  dataset: Dataset,
  datasets: Dataset[],
  onLoadDataset: (id: string) => void,
): Promise<void> {
  const section = infoBody.querySelector('.info-related-section')
  if (!section) return // no related block rendered → nothing to enhance

  const ids = await fetchSemanticRelatedIds(dataset.id, RELATED_DEFAULT_LIMIT)
  if (!ids) return // degraded / empty / error → keep the lexical list

  const byId = new Map(datasets.map(d => [d.id, d]))
  const semantic = ids
    .map(id => byId.get(id))
    .filter((d): d is Dataset => d !== undefined)
  if (semantic.length === 0) return

  const newHtml = renderRelatedDatasetsHtml(dataset, datasets, semantic)
  if (!newHtml) return

  // The panel may have been re-rendered (a new dataset loaded) while
  // the fetch was in flight — only replace the section if it's still
  // attached to the live info body.
  if (!infoBody.contains(section)) return

  const tmp = document.createElement('div')
  tmp.innerHTML = newHtml
  const fresh = tmp.firstElementChild
  if (!fresh) return
  section.replaceWith(fresh)
  wireRelatedLinks(fresh, onLoadDataset)
}

/** Where focus goes when the legend modal closes: the control that last
 * opened it. Module state, not a closure over that control, because the
 * overlay is created once and kept on `<body>` while the controls that
 * open it (the info panel's thumbnail, the floating panel legends) are
 * rebuilt on render — a closure kept the control of whichever render
 * created the overlay, detached by the next one. */
let legendModalOpener: HTMLElement | null = null

/**
 * Open the full-size legend modal. The one implementation for every
 * legend control: the info panel's thumbnail and the floating panel
 * legends in `main.ts`. They used to carry a copy each, and since the
 * overlay is shared, whichever copy created it owned its close handlers
 * for the rest of the session.
 *
 * `opener` is where focus returns on close: the control itself, passed
 * in rather than read from `document.activeElement`, because a mouse
 * click does not focus a button in Safari or in Firefox on macOS.
 */
export function openLegendModal(src: string, title: string, opener: HTMLElement, description?: string): void {
  let overlay = document.getElementById('legend-modal-overlay')
  if (!overlay) {
    overlay = document.createElement('div')
    overlay.id = 'legend-modal-overlay'
    overlay.className = 'legend-modal-overlay'
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.setAttribute('aria-label', 'Legend')
    overlay.innerHTML = `<img class="legend-modal-img" alt="Legend"><p class="legend-modal-text" tabindex="0" dir="auto"></p><button class="legend-modal-close" aria-label="Close legend">&times;</button>`
    const closeModal = () => {
      overlay!.classList.add('hidden')
      const target = legendModalOpener
      legendModalOpener = null
      // If a render replaced or hid the opener while the modal was open,
      // focus() does nothing and focus falls to <body>. Not handled here.
      target?.focus()
    }
    overlay.querySelector('.legend-modal-close')!.addEventListener('click', (e) => {
      e.stopPropagation()
      closeModal()
    })
    overlay.addEventListener('click', closeModal)
    // The words can be selected without closing the picture, and take
    // focus so that arrow keys can scroll to the end of long ones.
    overlay.querySelector('.legend-modal-text')!.addEventListener('click', e => e.stopPropagation())
    // Opening moves focus to the close button, so a key held on the
    // opener repeats onto it. A native button clicks on each repeated
    // Enter, and each click closes the modal and returns focus to the
    // opener; an opener that is itself a native button would open it
    // again on its next repeat, a full-screen overlay flashing ~15 times
    // a second. A held Space (the info thumbnail opens on keydown) never
    // clicks on a repeat, but its repeats make the close button active,
    // so letting go of the key would close the modal it had just opened.
    // Cancelling the repeats keeps it open until a key is pressed afresh.
    overlay.addEventListener('keydown', (e) => {
      if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault()
    })
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !overlay!.classList.contains('hidden')) closeModal()
    })
    document.body.appendChild(overlay)
  }
  legendModalOpener = opener
  const img = overlay.querySelector('img')!
  img.src = src
  img.alt = `${title} legend`
  // The publisher's words, where there are some, under the picture:
  // everyone can read them there, and a screen reader a line at a time.
  const words = overlay.querySelector<HTMLElement>('.legend-modal-text')!
  words.textContent = description ?? ''
  words.hidden = !description
  overlay.setAttribute('aria-label', `${title} legend`)
  overlay.classList.remove('hidden')
  // Move focus into the modal
  const closeBtn = overlay.querySelector('.legend-modal-close') as HTMLElement | null
  closeBtn?.focus()
}

/** Populate and display the dataset info panel with metadata, legend, related datasets, and event wiring. */
export function displayDatasetInfo(
  dataset: Dataset,
  datasets: Dataset[],
  onLoadDataset: (id: string) => void,
  onNavigateToEvent?: NavigateToEvent,
): void {
  const infoPanel = document.getElementById('info-panel')
  const infoTitle = document.getElementById('info-title')
  const infoBody = document.getElementById('info-body')
  const infoHeader = document.getElementById('info-header')
  if (!infoPanel || !infoTitle || !infoBody || !infoHeader) return

  // If the panel is showing a different dataset from the one whose
  // dwell we're currently tracking, close out the previous dwell
  // before re-rendering. The new dataset's dwell starts fresh on
  // the next expand click.
  if (infoPanelDwellHandle && infoPanelDwellDatasetId !== dataset.id) {
    commitInfoPanelDwell()
  }

  const e = dataset.enriched

  infoTitle.textContent = dataset.title

  let html = ''

  // Top-of-panel source line — the organisation that owns / produced
  // the data, as a labelled row. Datasets where only `organization`
  // is populated still surface it; datasets where neither is set
  // omit the row entirely.
  if (dataset.organization) {
    html += `<p class="info-source">${escapeHtml(dataset.organization)}</p>`
  }

  // "Add to playlist" affordance — §8.1. Renders right under the
  // source line so it's visible without scrolling. `data-dataset-
  // id` is what the popover anchor handler reads to know which
  // dataset to attach.
  html += `<button type="button" class="add-to-playlist-btn info-add-to-playlist"`
    + ` data-dataset-id="${escapeAttr(dataset.id)}"`
    + ` aria-label="${escapeAttr(t('playlist.action.addToPlaylist.aria', { title: dataset.title }))}">`
    + escapeHtml(t('playlist.action.addToPlaylist'))
    + `</button>`

  // "Download as .zip" affordance — §8.2. Web-only; desktop offline
  // cache is the established path there. Same data-attribute idiom
  // the playlist button uses so a future refactor can lift the row
  // into a shared component. `isZipDownloadable` additionally
  // suppresses the button on datasets we know will fail today
  // (plain HLS-only videos post Phase 3 r2-hls migration) — widen
  // the check once issues #147 / #148 land.
  if (!IS_TAURI && isZipDownloadable(dataset)) {
    html += `<button type="button" class="add-to-playlist-btn info-zip-download"`
      + ` data-dataset-id="${escapeAttr(dataset.id)}"`
      + ` aria-label="${escapeAttr(t('zip.action.zipDownload.aria', { title: dataset.title }))}">`
      + escapeHtml(t('zip.action.zipDownload'))
      + `</button>`
  }

  // Description with show-more/show-less. The collapsed form is the
  // same 600-char snippet the panel has rendered for years; the
  // expanded form is the full text, scrollable inside the panel
  // body. `data-collapsed`/`data-full` carry the two variants so
  // the toggle handler can swap without re-rendering from source.
  const description = e?.description || dataset.abstractTxt
  if (description) {
    const collapsed = truncateDescription(description)
    const isTruncated = collapsed !== description
    if (isTruncated) {
      html += `<div class="info-description-wrap" data-truncated="true">`
      html += `<p class="info-description"`
        + ` data-collapsed="${escapeAttr(collapsed)}"`
        + ` data-full="${escapeAttr(description)}">${escapeHtml(collapsed)}</p>`
      html += `<button type="button" class="info-description-toggle" aria-expanded="false">${escapeHtml(t('infoPanel.description.showMore'))}</button>`
      html += `</div>`
    } else {
      html += `<p class="info-description">${escapeHtml(description)}</p>`
    }
  }

  // `legendLink` and `thumbnailLink` come from catalog data a publisher
  // wrote. Each is parsed into an absolute http(s) URL (`httpUrlOrNull`)
  // and written with `escapeHtml`, which also escapes `&`, so neither
  // an attribute breakout nor an entity-spelled `javascript:` survives.
  const legendLink = httpUrlOrNull(dataset.legendLink)
  if (legendLink) {
    html += `<img src="${escapeHtml(legendLink)}" alt="${escapeAttr(dataset.title)} legend" class="info-legend-thumb" tabindex="0" role="button" aria-label="Enlarge ${escapeAttr(dataset.title)} legend">`
  }

  if (e?.categories) {
    const cats = Object.entries(e.categories)
      .map(([group, subs]) => subs.length ? `${escapeHtml(group)}: ${subs.map(escapeHtml).join(', ')}` : escapeHtml(group))
    html += `<p class="info-categories">${cats.join(' · ')}</p>`
  }

  const keywords = e?.keywords || dataset.tags
  if (keywords && keywords.length > 0) {
    html += `<div class="info-keywords">`
    keywords.forEach(kw => {
      html += `<span class="info-keyword">${escapeHtml(kw)}</span>`
    })
    html += `</div>`
  }

  // "Captions available" indicator — disambiguates "this dataset
  // has no captions" from "captions failed to load" (Plan §5.2).
  // The CC button on the transport only appears after a successful
  // SRT fetch; this badge surfaces the *intent* unconditionally.
  if (dataset.closedCaptionLink) {
    html += `<p class="info-captions-badge">`
    html += `<span class="info-captions-badge-glyph" aria-hidden="true">CC</span>`
    html += escapeHtml(t('infoPanel.captionsAvailable'))
    html += `</p>`
  }

  // --- Credits section — Phase 2 §4.1 -----------------------------
  // Each row is independently conditional; the section header only
  // renders if at least one row will follow it. Affiliation URLs
  // wrap the name in an external link when present.
  const creditRows: string[] = []
  if (e?.datasetDeveloper?.name) {
    creditRows.push(renderCreditRow(
      t('infoPanel.developedBy'),
      e.datasetDeveloper.name,
      e.datasetDeveloper.affiliationUrl,
    ))
  }
  if (e?.visDeveloper?.name) {
    creditRows.push(renderCreditRow(
      t('infoPanel.visualizationBy'),
      e.visDeveloper.name,
      e.visDeveloper.affiliationUrl,
    ))
  }
  if (e?.dateAdded) {
    creditRows.push(renderCreditRow(t('infoPanel.dateAdded'), e.dateAdded))
  }
  if (creditRows.length > 0) {
    html += `<p class="info-section-label">${escapeHtml(t('infoPanel.section.credits'))}</p>`
    html += `<dl class="info-credits">${creditRows.join('')}</dl>`
  }

  // --- "In the news" — approved current events linked to this dataset.
  // Placeholder filled async by `renderInTheNews` after the panel mounts;
  // removed entirely when the dataset has no events (graceful absence). --
  html += `<div class="info-in-the-news-section" data-dataset-id="${escapeAttr(dataset.id)}"></div>`

  // --- Related datasets — manual entries first, then algorithmic
  // recommendations to fill the list up to the §4.2 cap. ----------
  const relatedHtml = renderRelatedDatasetsHtml(dataset, datasets)
  if (relatedHtml) html += relatedHtml

  // --- Thumbnail + download link — Phase 2 §4.3 -------------------
  // Only when a separate thumbnail asset exists. The download link
  // is a plain `<a download>` — works on web today; the Tauri
  // download service path layers on in Phase 6 (§4.5 risk).
  const thumbnailLink = httpUrlOrNull(dataset.thumbnailLink)
  if (thumbnailLink) {
    html += `<a href="${escapeHtml(thumbnailLink)}"`
      + ` download`
      + ` target="_blank" rel="noopener noreferrer"`
      + ` class="info-thumbnail-download"`
      + ` aria-label="${tAttr('infoPanel.thumbnail.download')}">`
    html += `<img src="${escapeHtml(thumbnailLink)}"`
      + ` alt="${escapeAttr(t('infoPanel.thumbnail.alt', { title: dataset.title }))}"`
      + ` class="info-thumbnail">`
    html += `<span class="info-thumbnail-download-label">${escapeHtml(t('infoPanel.thumbnail.download'))}</span>`
    html += `</a>`
  }

  // --- External catalog link --------------------------------------
  const catalogUrl = httpUrlOrNull(e?.catalogUrl)
  if (catalogUrl) {
    html += `<p class="info-section-label">${escapeHtml(t('infoPanel.section.links'))}</p>`
    html += `<a href="${escapeHtml(catalogUrl)}" target="_blank" rel="noopener noreferrer" class="info-catalog-link">${escapeHtml(t('infoPanel.catalogLink'))}</a>`
  }

  infoBody.innerHTML = html
  infoPanel.classList.remove('hidden')

  // Wire the Add-to-playlist button to open the popover anchored
  // under the button itself. The popover module handles its own
  // outside-click / Escape close.
  const addBtn = infoBody.querySelector<HTMLButtonElement>('.info-add-to-playlist')
  if (addBtn) {
    addBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      const id = addBtn.dataset.datasetId
      if (id) openAddToPlaylistPopover(id, addBtn)
    })
  }

  // Wire the info-panel zip-download button (web only) to open the
  // §8.2 download dialog. The dialog itself is opener-anchored so
  // re-clicking the button doesn't accidentally re-close.
  const zipBtn = infoBody.querySelector<HTMLButtonElement>('.info-zip-download')
  if (zipBtn) {
    zipBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      const id = zipBtn.dataset.datasetId
      if (id) void openDownloadDialog(id, zipBtn)
    })
  }

  // Wire up legend thumbnail to open modal
  const legendThumb = infoBody.querySelector('.info-legend-thumb') as HTMLElement | null
  if (legendThumb && legendLink) {
    const open = () => openLegendModal(legendLink, dataset.title, legendThumb, dataset.legendDescription)
    legendThumb.addEventListener('click', open)
    legendThumb.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        if (e.repeat) return // one open per press, as on #info-header
        open()
      }
    })
  }

  // Wire up related dataset links to load in-place (lexical list,
  // rendered synchronously above), then progressively enhance the list
  // with the semantic "more like this" ordering when the backend is
  // available (Phase 3b). The enhancement no-ops on any failure, so the
  // lexical list stands as the fallback.
  wireRelatedLinks(infoBody, onLoadDataset)
  void enhanceRelatedDatasets(infoBody, dataset, datasets, onLoadDataset)

  // "In the news" — fill the placeholder with approved current events for
  // this dataset (or remove it if there are none). Non-blocking; graceful.
  void renderInTheNews(infoBody, dataset.id, onNavigateToEvent)

  // Wire up the description show-more / show-less toggle.
  const descWrap = infoBody.querySelector('.info-description-wrap[data-truncated="true"]') as HTMLElement | null
  if (descWrap) {
    const descEl = descWrap.querySelector('.info-description') as HTMLElement | null
    const toggleBtn = descWrap.querySelector('.info-description-toggle') as HTMLButtonElement | null
    if (descEl && toggleBtn) {
      const collapsed = descEl.dataset.collapsed ?? ''
      const full = descEl.dataset.full ?? ''
      toggleBtn.addEventListener('click', () => {
        const expanded = toggleBtn.getAttribute('aria-expanded') === 'true'
        if (expanded) {
          descEl.textContent = collapsed
          toggleBtn.setAttribute('aria-expanded', 'false')
          toggleBtn.textContent = t('infoPanel.description.showMore')
        } else {
          descEl.textContent = full
          toggleBtn.setAttribute('aria-expanded', 'true')
          toggleBtn.textContent = t('infoPanel.description.showLess')
        }
      })
    }
  }

  // Toggle expand/collapse on header click or keyboard
  const toggleInfoPanel = () => {
    const expanded = infoPanel.classList.toggle('expanded')
    infoHeader.setAttribute('aria-expanded', String(expanded))
    // Close chat when expanding info — both can't be tall at the same time
    if (expanded) closeChat()
    // Tier B dwell — track time the panel is actually expanded
    // (collapsed reduces it to a one-line header, no body
    // reading is possible). Targets `dataset:<id>` so dashboards
    // can split per-dataset reading time without reaching for the
    // session-scoped layer_loaded join.
    if (expanded) {
      if (infoPanelDwellHandle) commitInfoPanelDwell()
      infoPanelDwellHandle = startDwell(`dataset:${dataset.id}`)
      infoPanelDwellDatasetId = dataset.id
      // §9.2 — the visit itself is recorded at dataset-load time (see
      // main.ts displayDataset). Expanding the info panel only accrues
      // viewSeconds, committed when the dwell handle closes.
    } else if (infoPanelDwellHandle) {
      commitInfoPanelDwell()
    }
  }
  // Assigned as properties, not added with addEventListener:
  // `#info-header` is persistent and this function runs on every
  // info-panel render, so a listener added here would stack one per
  // render — two of them toggled the panel open and shut on a single
  // Enter — and each would hold the dataset it was created for,
  // committing dwell for a stale one. A property assignment replaces
  // the previous render's handler instead.
  infoHeader.onclick = toggleInfoPanel
  infoHeader.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault() // Space would otherwise scroll the page, held or not
      // A held key auto-repeats. Toggle once per press: toggling per
      // repeat flickers the panel and commits a dwell on every collapse.
      if (e.repeat) return
      toggleInfoPanel()
    }
  }
}

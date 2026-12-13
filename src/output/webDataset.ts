// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The dataset a web output shows, fetched from the node it is served
 * by (`docs/SECOND_LIFE_COMPAT.md` §7 item 1).
 *
 * On desktop the control window resolves the dataset and hands the
 * output a `MirroredDataset`. On the web nobody does, so the page asks
 * the node itself — the dataset record, then its manifest — and builds
 * the same `MirroredDataset`, which `datasetMirror` then plays exactly
 * as it plays a mirrored one. The compositing (bounding box, longitude
 * origin, flip, palette) is `layerStack`'s, unchanged.
 *
 * **Its own module rather than `dataService`**, because the output
 * bundle is kept clear of the main app's loader graph. It reads only the
 * record's fields the overlay needs, and builds the overlay the way
 * `overlayForMirror(wireToDataset(record))` does on the control side —
 * a worldwide box when the record has none, and the palette only for a
 * record that declares itself data-encoded — so a dataset composites the
 * same on a web output as on a desktop one.
 *
 * **The size is chosen by the framebuffer**: the smallest image variant
 * at least as wide as the frame, or the largest there is. A 2048-wide
 * frame gains nothing from a 4096-wide image, and every visitor
 * downloads their own copy. Video renditions are capped the same way,
 * by the HLS layer (`hlsService`'s `maxWidth`).
 *
 * **An image comes with the rest of its candidates.** For a `url:` row
 * the node does not know which sizes exist: it lists the usual
 * `_4096` / `_2048` / `_1024` names whether or not they are there. The
 * main app tries every one and then the original (`datasetLoader`), and
 * this page took only the one it picked, so a dataset the app showed
 * could leave the page on the live Earth (found in review).
 * `imageCandidates` gives the rest in the order to try them.
 *
 * **The data notice** (`docs/DATA_DISCLAIMER_PLAN.md`, Phase 1d). The
 * record's `dataNotice`, read with the lenient reader parse every reader
 * of a served record uses, comes back beside the dataset rather than in
 * the `MirroredDataset` the desktop link shares. A record with a notice
 * also costs one read of the node's output-page setting (the public
 * `GET /api/v1/node-profile`, `dataNotices.output`): under `refuse` the
 * page resolves to {@link RefusedWebDataset} before reading the manifest,
 * and under `allow` it goes on. A setting it can't read is a failure, never
 * `allow`, so a node that refuses never has a noticed dataset on its page.
 */

import type { MirroredDataset } from '../services/multiOutput/protocol'
import type { DatasetOverlayOptions } from '../types'
import { RENDER_ENCODING_DATA_LUMA, parseColorScale } from '../types/color-scale'
import { toDisplayUnits } from '../types/unit-scale'
import { parseDataNoticeForReader, type DataNotice } from '../types/data-notice'

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

/** Why a dataset could not be shown. The page logs it and shows the
 *  live Earth; there is nobody on a sphere to show a message to. */
export type WebDatasetFailure =
  /** The node has no public dataset with that id. */
  | 'not_found'
  /** It exists, but is not an image or a video (a tour, say). */
  | 'not_playable'
  /** The node answered with something this page cannot read. */
  | 'bad_response'
  /** Any other HTTP failure. */
  | 'http'
  /** The request got no answer at all: offline, DNS, a dropped
   *  connection, or CORS. */
  | 'network'

export class WebDatasetError extends Error {
  constructor(
    readonly failure: WebDatasetFailure,
    message: string,
  ) {
    super(message)
    this.name = 'WebDatasetError'
  }
}

/** Where `wireToDataset` puts a dataset whose record carries no box. */
const WORLDWIDE = { n: 90, s: -90, w: -180, e: 180 }

interface Variant {
  width: number
  url: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function bbox(value: unknown): DatasetOverlayOptions['boundingBox'] | undefined {
  if (!isRecord(value)) return undefined
  const { n, s, w, e } = value
  return [n, s, w, e].every(v => typeof v === 'number' && Number.isFinite(v))
    ? { n: n as number, s: s as number, w: w as number, e: e as number }
    : undefined
}

/** The overlay the control window would build for this record. */
export function overlayFromRecord(record: Record<string, unknown>): DatasetOverlayOptions {
  const lonOrigin = record.lonOrigin
  const scale = record.renderEncoding === RENDER_ENCODING_DATA_LUMA ? parseColorScale(record.colorScale) : null
  return {
    boundingBox: bbox(record.boundingBox) ?? { ...WORLDWIDE },
    lonOrigin: typeof lonOrigin === 'number' && Number.isFinite(lonOrigin) ? lonOrigin : undefined,
    isFlippedInY: typeof record.isFlippedInY === 'boolean' ? record.isFlippedInY : undefined,
    celestialBody: typeof record.celestialBody === 'string' ? record.celestialBody : undefined,
    colorScale: scale ? toDisplayUnits(scale) : undefined,
    datasetId: str(record.id),
    datasetTitle: str(record.title),
  }
}

/** The smallest variant at least `frameWidth` wide, else the widest. */
export function pickVariant(variants: readonly Variant[], frameWidth: number): Variant | undefined {
  const sorted = [...variants].sort((a, b) => a.width - b.width)
  return sorted.find(v => v.width >= frameWidth) ?? sorted[sorted.length - 1]
}

/**
 * Every address for an image, in the order to try them: the variant
 * `pickVariant` chooses, then the wider ones narrowest first (they
 * still fill the frame), then the narrower ones widest first (they do
 * not, but beat nothing), then the original. Duplicates dropped.
 */
export function imageCandidates(variants: readonly Variant[], fallback: string | undefined, frameWidth: number): string[] {
  const pick = pickVariant(variants, frameWidth)
  const ascending = [...variants].sort((a, b) => a.width - b.width)
  const wider = ascending.filter(v => v !== pick && pick !== undefined && v.width >= pick.width)
  const narrower = ascending.filter(v => v !== pick && (pick === undefined || v.width < pick.width)).reverse()
  const urls = [pick, ...wider, ...narrower].flatMap(v => (v ? [v.url] : []))
  if (fallback) urls.push(fallback)
  return [...new Set(urls)]
}

/** A dataset to show, and other addresses for the same picture. */
export interface WebDataset {
  refused?: false
  dataset: MirroredDataset
  /** Addresses to try in order if `dataset.url` will not load: the rest
   *  of an image's candidates, or a video's single file after its stream. */
  alternateUrls: string[]
  /** The record's data notice, for the caption; absent or `null` for none. */
  notice?: DataNotice | null
}

/** A dataset this node's output page will not show, since it carries a
 *  notice and the node refuses noticed datasets there. */
export interface RefusedWebDataset {
  refused: true
  id: string
  notice: DataNotice
}

/** Whether this node's output page shows datasets that carry a notice. */
export type OutputNoticePolicy = 'allow' | 'refuse'

/** What the address's dataset's notice is now, and whether the page may
 *  show it: what the page reads again while a dataset is up. */
export interface NoticeState {
  notice: DataNotice | null
  refused: boolean
}

function variantsOf(value: unknown): Variant[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (v): v is Variant =>
      isRecord(v) && typeof v.width === 'number' && Number.isFinite(v.width) && typeof v.url === 'string' && v.url !== '',
  )
}

/** A manifest with no HLS stream names files instead; the same order
 *  of preference the main app's `pickDirectFile` uses. */
function directFile(files: unknown): string | undefined {
  if (!Array.isArray(files)) return undefined
  const usable = files.filter(isRecord).filter(f => str(f.link))
  const pick =
    usable.find(f => f.quality === '1080p') ??
    usable.find(f => f.quality === '720p') ??
    usable.find(f => typeof f.width === 'number') ??
    usable[0]
  return pick ? (pick.link as string) : undefined
}

/**
 * GET `url` as JSON. `fresh` asks past the browser's HTTP cache
 * (`cache: 'no-cache'`, a revalidation, which the record's ETag makes a
 * 304): the node profile is `max-age=300`, so a recheck that read it
 * from the cache could see a change only five minutes after it was due.
 */
async function getJson(fetchFn: FetchFn, url: string, what: string, fresh = false): Promise<Record<string, unknown>> {
  let res: Response
  try {
    res = await fetchFn(url, { headers: { Accept: 'application/json' }, ...(fresh ? { cache: 'no-cache' as const } : {}) })
  } catch {
    // Said here, where it is known, rather than guessed later from the
    // error's type: a `TypeError` is also what a bug throws.
    throw new WebDatasetError('network', `${what}: no answer`)
  }
  if (res.status === 404) throw new WebDatasetError('not_found', `${what} not found`)
  if (!res.ok) throw new WebDatasetError('http', `${what}: HTTP ${res.status}`)
  let body: unknown
  try {
    body = await res.json()
  } catch {
    throw new WebDatasetError('bad_response', `${what} was not JSON`)
  }
  if (!isRecord(body)) throw new WebDatasetError('bad_response', `${what} was not an object`)
  return body
}

/**
 * The node's output-page setting for noticed datasets. Every failure is
 * a `WebDatasetError` that a retry may cure, a 404 included, which here
 * means no profile route rather than no dataset; so is a profile without
 * the setting, which is how the node answers when it can't read it.
 */
export async function fetchOutputNoticePolicy(
  opts: { fetchFn?: FetchFn; apiBase?: string; fresh?: boolean } = {},
): Promise<OutputNoticePolicy> {
  const fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init))
  let profile: Record<string, unknown>
  try {
    profile = await getJson(fetchFn, `${opts.apiBase ?? ''}/api/v1/node-profile`, 'node profile', opts.fresh)
  } catch (err) {
    if (err instanceof WebDatasetError && err.failure === 'not_found') {
      throw new WebDatasetError('http', 'node profile: HTTP 404')
    }
    throw err
  }
  const output = isRecord(profile.dataNotices) ? profile.dataNotices.output : undefined
  if (output === 'allow' || output === 'refuse') return output
  throw new WebDatasetError('bad_response', 'node profile carries no output-page setting')
}

/** The record's notice, or `null`. */
function noticeOf(record: Record<string, unknown>): DataNotice | null {
  return parseDataNoticeForReader(record.dataNotice)
}

/**
 * The notice dataset `id` carries now, and whether this node's output
 * page refuses it: the record, and the setting only when it has a notice.
 * Both read past the browser's cache, since this is the recheck, whose
 * whole job is to see a change.
 */
export async function fetchNoticeState(
  id: string,
  opts: { fetchFn?: FetchFn; apiBase?: string } = {},
): Promise<NoticeState> {
  const fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init))
  const record = await getJson(fetchFn, `${opts.apiBase ?? ''}/api/v1/datasets/${encodeURIComponent(id)}`, `dataset ${id}`, true)
  const notice = noticeOf(record)
  const refused =
    notice !== null && (await fetchOutputNoticePolicy({ fetchFn, apiBase: opts.apiBase, fresh: true })) === 'refuse'
  return { notice, refused }
}

/**
 * Fetch dataset `id` from the node and build what `datasetMirror` plays,
 * or say the node's output page refuses it.
 *
 * `fresh` reads the record and the setting past the browser's cache, as
 * the recheck does. The caller asks for it on a retry and on a recheck's
 * reload: a profile cached before a deploy, or answered `no-store` while
 * an older copy stays cached, would otherwise repeat the answer that
 * failed or refused for up to its five minutes. The manifest names only
 * media, so it is read as usual.
 *
 * Rejects with a `WebDatasetError` saying why, rather than resolving to
 * `null`, so the caller's log names the cause.
 */
export async function fetchWebDataset(
  id: string,
  opts: { frameWidth: number; fetchFn?: FetchFn; apiBase?: string; fresh?: boolean },
): Promise<WebDataset | RefusedWebDataset> {
  const fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init))
  const base = `${opts.apiBase ?? ''}/api/v1/datasets/${encodeURIComponent(id)}`
  const fresh = opts.fresh === true

  const record = await getJson(fetchFn, base, `dataset ${id}`, fresh)
  // The id is the node's, never the address's: what this page reports
  // as shown (`webTelemetry`) must be a dataset the node said exists.
  // The serializer always writes one, so a record without it is broken.
  const recordId = str(record.id)
  if (!recordId) throw new WebDatasetError('bad_response', `dataset ${id} came back with no id`)
  const format = typeof record.format === 'string' ? record.format : ''
  const kind = format.startsWith('video/') ? 'video' : format.startsWith('image/') ? 'image' : null
  if (!kind) throw new WebDatasetError('not_playable', `dataset ${id} is ${format || 'of no format'}, not an image or a video`)

  // Before the manifest: a refused dataset's media is never asked for.
  const notice = noticeOf(record)
  if (notice && (await fetchOutputNoticePolicy({ fetchFn, apiBase: opts.apiBase, fresh })) === 'refuse') {
    return { refused: true, id: recordId, notice }
  }

  const manifest = await getJson(fetchFn, `${base}/manifest`, `manifest for ${id}`)
  if (manifest.kind !== kind) {
    throw new WebDatasetError('bad_response', `manifest for ${id} says ${String(manifest.kind)}, the record says ${kind}`)
  }

  // A video tries its stream, then its single file, as the main app
  // falls back (`datasetLoader`); an image tries its sizes.
  const urls =
    kind === 'video'
      ? [...new Set([str(manifest.hls), directFile(manifest.files)].filter((u): u is string => u !== undefined))]
      : imageCandidates(variantsOf(manifest.variants), str(manifest.fallback), opts.frameWidth)
  const [url, ...alternateUrls] = urls
  if (!url) throw new WebDatasetError('not_playable', `manifest for ${id} names nothing to play`)

  return {
    dataset: {
      id: recordId,
      url,
      kind,
      overlay: overlayFromRecord(record),
      startTime: str(record.startTime) ?? null,
      endTime: str(record.endTime) ?? null,
    },
    alternateUrls,
    notice,
  }
}

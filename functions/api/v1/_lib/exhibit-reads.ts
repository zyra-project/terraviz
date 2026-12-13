// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The exhibit reads: small replies, each inside a byte budget it states,
 * for callers that can afford little, of which the Second Life exhibit
 * globe is the first (`docs/SECOND_LIFE_COMPAT.md` §9 Phase 2, "The
 * exhibit's own reads from the node"). The routes are
 * `functions/api/exhibit/v1/`, beside `functions/api/exhibit/[[path]].ts`
 * for anything else under `/api/exhibit/`; this module holds what they
 * share. The exhibit's version is its own, outside `/api/v1/`, which the
 * federation protocol will one day retire with a 410 that a rezzed
 * script couldn't be updated past.
 *
 * - `GET /api/exhibit/v1/datasets/{id}`, a dataset's card (`buildCard`),
 *   at most `CARD_BUDGET` bytes.
 * - `GET /api/exhibit/v1/datasets`, a page of the menu (`buildPage`), at
 *   most `PAGE_BUDGET` bytes.
 * - `GET /api/exhibit/v1/tags`, the categories (`buildTags`), at most
 *   `TAGS_BUDGET` bytes.
 *
 * **A contract with copies already rezzed.** Scripts in Second Life can't
 * be updated remotely, so every later node serves these shapes to copies
 * running now. Under this path a change is additive only and inside the
 * budget, no field changes meaning, and a breaking change gets a new path
 * while the old one stays. `functions/api/exhibit/v1/exhibit.test.ts` pins
 * the names and types beside the budgets. Convenience reads of nodes
 * running this codebase, as `featured` is: not part of the federation
 * protocol, and not in `public/schema/v1/`. Any failure answers the node's
 * error envelope (`exhibitAnswer`), never the platform's own page.
 *
 * **Budgets are proved by summing caps.** Every field has a cap counted
 * as the body's UTF-8 bytes as sent (`jsonBytes`), and a reply's budget is
 * the envelope plus the caps. Only prose is ever cut, at a word and ending
 * `...`; a machine value (an id, a path, a kind, a date, a period, a
 * licence's address) is sent whole or left out.
 *
 * **One list per isolate** (`exhibitList`) for pages and tags: every
 * public dataset, with its kind, whether the output page can show it, and
 * its tags, read at most once every `LIST_TTL_MS` with the catalog's own
 * `listPublicDatasets`, so "public" means what the catalog means by it.
 * Only a list already read is shared, since a Worker can't hand one
 * request's I/O to another: requests that miss together each read. A
 * failed read keeps the last good list for up to `LIST_STALE_MS`. So two
 * pages from different isolates can come from lists a minute apart, or
 * while reads fail up to `LIST_STALE_MS` apart, and a retracted dataset
 * can stay in pages that long. A card reads its own row (`findPublicRow`),
 * so it is as current as the dataset's record.
 *
 * **The data notice** (`docs/DATA_DISCLAIMER_PLAN.md`, Phase 1d). A card
 * carries the dataset's notice as `noticeLabel` and `noticeText`, "" when
 * it has none, resolved as the catalog resolves it (`serializeDataNotice`,
 * the undecided default included). The text is never cut: it goes whole,
 * ahead of the abstract, which takes what it leaves of the card's bytes
 * and of the info script's 500 characters; where that share is under 100
 * (`CARD_ABSTRACT_MIN_CHARS`), an abstract longer than it is left out and
 * `truncated` set, as the script would drop it. Or, when the text can't fit
 * beside the other fields, it is left out, the label goes alone and
 * `truncated` is set, and the info script points to the dataset's page for
 * the rest. A node whose output page refuses noticed datasets
 * (`node_settings.data_notice_output`) marks them not `showable`, with
 * `noticeRefused` saying that is why, so pages and tags leave them out and
 * no script offers one; that setting is read for a card with a notice and
 * for a list that holds one.
 *
 * Two rules a reader can lean on: `noticeLabel` is never "" when the
 * dataset has a notice (`NOTICE_LABEL_FALLBACK` stands in for a missing
 * one), and `noticeText` is "" beside a label only when it didn't fit, and
 * then `truncated` is true. And beside a notice's text the abstract is at
 * most what the text leaves of `CARD_ABSTRACT_CHARS`, so a script that
 * keeps that much never has to cut it; a copy older than notices shows
 * less of it for a noticed dataset, or none, and points to the page,
 * which has the notice.
 */

import {
  D1_BIND_BATCH,
  getPublicDataset,
  listPublicDatasets,
  type DatasetRow,
} from './catalog-store'
import { parseDataRef } from './data-ref'
import { readHlsDuration, readVimeoDuration, type HlsDurationReading } from './hls-duration'
import { DEFAULT_VIDEO_PROXY_BASE } from './video-proxy'
import { isSafeLicenseUrl } from './metadata-readiness'
import { canonicalTag, cutProse, exhibitPlainText, exhibitProse, exhibitVerbatim, jsonBytes, machineValue } from './exhibit-text'
import { SLUG_RE } from './validators'
import type { CatalogEnv } from './env'
import { serializeDataNotice } from './dataset-serializer'
import { getDataNoticeOutput } from './node-settings-store'

export const CARD_BUDGET = 2048
export const PAGE_BUDGET = 1024
export const TAGS_BUDGET = 2048

export const PAGE_DEFAULT_LIMIT = 9
export const PAGE_MAX_LIMIT = 9
export const PAGE_MAX_OFFSET = 100_000
export const TAGS_MAX = 30

/** A card's caps, in bytes as sent. The abstract takes what's left, within
 *  `CARD_ABSTRACT_CHARS` less the notice's text sent. */
export const CARD_CAPS = {
  id: 64,
  page: 9 + 64, // "/dataset/" and a slug or an id
  kind: 16,
  showable: 5,
  title: 200,
  startTime: 24,
  endTime: 24,
  period: 32,
  exactDuration: 16,
  retry: 2,
  credit: 200,
  license: 64,
  licenseText: 400,
  noticeRefused: 5,
  // A notice's label is at most 40 UTF-16 units (`DATA_NOTICE_LABEL_MAX_LEN`),
  // and none takes more than 3 bytes as sent: a surrogate pair is 4 for 2,
  // a quote or a backslash escaped is 2, and a control character is
  // refused. The text has no cap of its own: it takes the abstract's share.
  // A test holds this to the label's limit, which may only widen.
  noticeLabel: 120,
  truncated: 5,
} as const

/**
 * The most of an abstract a card sends, in characters: the 500 the info
 * script keeps (its `ABSTRACT_MAX`, which every copy that reads a card has
 * had), so a script without notices never cuts it again and About shows
 * nearly what it showed: the node's `...` falls inside the 500, so a
 * short word or two can go, and in a long run with no space the node cuts within it where
 * the script cut at a space before it. Counted in UTF-16 units, which is
 * what a script holds, two bytes each, and never fewer than it counts. A
 * reply is held whole while it is read: in-world on 27 October 2026 the
 * info script reached 63 KB of its 64 reading a card filled to 2,048 bytes
 * by an abstract of 1,496 characters, of which it kept 500, or answering
 * About. Beside a notice it sends only what the notice's text leaves of
 * the 500, which is what a script that reads a notice keeps, so that one
 * never cuts it again either (`CARD_ABSTRACT_MIN_CHARS`).
 */
export const CARD_ABSTRACT_CHARS = 500

/**
 * The least share of an abstract worth cutting to, beside a notice: where
 * the notice's text leaves less of `CARD_ABSTRACT_CHARS` than this, an
 * abstract longer than that share goes unsent, since the info script drops
 * it (its `ABSTRACT_MIN`); one that fits the share whole still goes. Sent anyway
 * it was dead weight in a reply the script holds whole while reading it:
 * smoke step 12 read 63 KB of 64 on a 1.7 KB card whose 498-character
 * abstract the script then dropped beside a 597-character notice
 * (December 2026). The same card without it is 1.2 KB, about the size of
 * the cards that read 57.
 */
export const CARD_ABSTRACT_MIN_CHARS = 100

/** A tag longer than this is left out of `tags` rather than cut, and a
 *  page asked for one is a 400. At 40, thirty tags fit `TAGS_BUDGET` by
 *  their caps alone. */
export const TAG_CAP = 40

/**
 * A page's caps: the id a ULID's 26, a title the 48 a dialog can list nine
 * of, the echoed tag, `total`, `offset` and `limit`, whole numbers of at
 * most six digits (`PAGE_MAX_OFFSET`, and a catalog under a million), and
 * `list`, eight hex digits (`listHash`).
 */
export const PAGE_CAPS = { id: 26, title: 48, tag: TAG_CAP, number: 6, list: 8 } as const

/** How long one isolate keeps its list. */
export const LIST_TTL_MS = 60_000
/** How long a list stays in use while reading a new one fails: the five
 *  minutes `/api/v1/catalog` already lets a client serve a stale copy
 *  (`stale-while-revalidate=300`), since a dataset withdrawn meanwhile can
 *  stay in pages that long. */
export const LIST_STALE_MS = 5 * 60_000

/** Seconds a script waits before asking again for a length that didn't settle. */
export const RETRY_SECONDS = 15

/** A card with nothing in its prose: the fixed part every card spends. */
export const CARD_SKELETON = JSON.stringify({
  id: '', page: '', kind: '', showable: false, title: '', startTime: '', endTime: '', period: '',
  exactDuration: 0, retry: 0, credit: '', license: '', licenseText: '', noticeRefused: false, noticeLabel: '',
  noticeText: '', abstract: '', truncated: false,
})

/** What a notice's label reads as when the notice has none, which this
 *  node's own library never allows (it is required there): a card never
 *  drops a notice for want of a label. */
const NOTICE_LABEL_FALLBACK = 'Data notice'

export interface ExhibitCard {
  id: string
  page: string
  kind: string
  showable: boolean
  title: string
  startTime: string
  endTime: string
  period: string
  exactDuration: number
  retry: number
  credit: string
  license: string
  licenseText: string
  /** Not `showable` only because the node keeps noticed datasets off its
   *  output page: the page could show it otherwise. */
  noticeRefused: boolean
  noticeLabel: string
  noticeText: string
  abstract: string
  truncated: boolean
}

export interface ExhibitPage {
  total: number
  offset: number
  limit: number
  tag: string
  list: string
  datasets: Array<{ id: string; title: string }>
}

export interface ExhibitTags {
  tags: Array<{ tag: string; count: number }>
  more: boolean
}

interface ListEntry {
  row: DatasetRow
  kind: string
  showable: boolean
  /** Not showable only for its notice (`ExhibitCard.noticeRefused`). */
  noticeRefused: boolean
  tags: string[]
}

/**
 * `video` for a `video/*` format, `image` for `image/*`, and a word of its
 * own for anything else: `tour` for `tour/json`, otherwise the format's
 * first part. The set is open. What a kind says is the media, not whether
 * the output page can show it, which is `canShow`'s and, on a node that
 * keeps noticed datasets off its output page, the notice's: a script
 * shows a card that says `showable`, and only a kind it knows.
 */
export function kindOf(format: string): string {
  const major = (format.split('/')[0] ?? '').toLowerCase()
  if (major === 'video' || major === 'image') return major
  if (format.toLowerCase() === 'tour/json') return 'tour'
  return /^[a-z]{1,16}$/.test(major) ? major : 'other'
}

/**
 * Whether the output page can show a row: an image or a video whose data
 * reference the manifest resolves (`datasets/[id]/manifest.ts`), which
 * needs no network to tell. So no tours, no `peer:` rows, and no row whose
 * reference and format disagree.
 */
export function canShow(row: Pick<DatasetRow, 'format' | 'data_ref'>): boolean {
  // The manifest's own test, case and all.
  const video = row.format.startsWith('video/')
  if (!video && !row.format.startsWith('image/')) return false
  const ref = parseDataRef(row.data_ref)
  if (!ref) return false
  switch (ref.scheme) {
    case 'vimeo':
    case 'stream':
      return video
    case 'url':
    case 'r2':
      return true
    default:
      return false
  }
}

/** The order the app's browse lists the catalog in (`src/ui/browseUI.ts`), then the id. */
function browseOrder(a: ListEntry, b: ListEntry): number {
  return (b.row.weight ?? 0) - (a.row.weight ?? 0)
    || a.row.title.localeCompare(b.row.title)
    || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0)
}

async function tagsFor(db: D1Database, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  for (let i = 0; i < ids.length; i += D1_BIND_BATCH) {
    const chunk = ids.slice(i, i + D1_BIND_BATCH)
    const res = await db
      .prepare(`SELECT dataset_id, tag FROM dataset_tags WHERE dataset_id IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk)
      .all<{ dataset_id: string; tag: string }>()
    for (const r of res.results ?? []) {
      const tag = canonicalTag(r.tag)
      if (!listableTag(tag)) continue
      const list = out.get(r.dataset_id) ?? []
      if (!list.includes(tag)) list.push(tag)
      out.set(r.dataset_id, list)
    }
  }
  return out
}

/** Whether the row resolves to a notice a visitor would be shown: the
 *  serializer's own test, so it agrees with the record's `dataNotice`. */
function hasNotice(row: DatasetRow): boolean {
  return serializeDataNotice(row) !== undefined
}

/** `refuseNoticed`: the node's output page leaves noticed datasets off. */
function entryFor(row: DatasetRow, tags: string[], refuseNoticed: boolean): ListEntry {
  const showable = canShow(row)
  // The notice is the reason only for a row the page could show.
  const noticeRefused = showable && refuseNoticed && hasNotice(row)
  return { row, kind: kindOf(row.format), showable: showable && !noticeRefused, noticeRefused, tags }
}

async function buildList(db: D1Database): Promise<ListEntry[]> {
  const rows = await listPublicDatasets(db)
  const tags = await tagsFor(db, rows.map(r => r.id))
  // Only a list holding a noticed row needs the setting, so a node with
  // none never fails its menu over a read it has no use for.
  const refuse = rows.some(hasNotice) && (await getDataNoticeOutput(db)) === 'refuse'
  return rows.map(row => entryFor(row, tags.get(row.id) ?? [], refuse)).sort(browseOrder)
}

/**
 * A tag a script can be given and send back: not empty, within `TAG_CAP`,
 * and inside the Basic Multilingual Plane, since whether Second Life
 * carries a character beyond it whole, in a reply and back in an address,
 * hasn't been checked in-world.
 */
function listableTag(tag: string): boolean {
  return tag !== '' && jsonBytes(tag) <= TAG_CAP && !/[\u{10000}-\u{10FFFF}]/u.test(tag)
}

let cached: { atMs: number; list: ListEntry[] } | null = null
let failedAtMs: number | null = null

/** Forget the isolate's list, so one test's can't answer another's. */
export function resetExhibitListForTests(): void {
  cached = null
  failedAtMs = null
}

/**
 * The isolate's list, read again once it is `LIST_TTL_MS` old. Only a list
 * already read is shared. When a read fails, the last good list answers
 * for up to `LIST_STALE_MS`, and while it does no read is tried again for
 * another `LIST_TTL_MS`, so an outage costs an isolate holding a list one
 * read a minute. One holding none reads on every request, and fails each.
 */
export async function exhibitList(db: D1Database, nowMs: number = Date.now()): Promise<ListEntry[]> {
  if (cached && nowMs - cached.atMs < LIST_TTL_MS) return cached.list
  const usable = cached && nowMs - cached.atMs < LIST_STALE_MS ? cached.list : null
  if (usable && failedAtMs !== null && nowMs - failedAtMs < LIST_TTL_MS) return usable
  try {
    const list = await buildList(db)
    cached = { atMs: nowMs, list }
    failedAtMs = null
    return list
  } catch (error) {
    if (!usable) throw error
    failedAtMs = nowMs
    console.warn('[exhibit] list read failed; answering from one read',
      Math.round((nowMs - (cached?.atMs ?? nowMs)) / 1000), 's ago',
      error instanceof Error ? error.message : 'UnknownError')
    return usable
  }
}

/** A public row by id, read on its own, or null. */
export async function findPublicRow(db: D1Database, id: string): Promise<ListEntry | null> {
  const row = await getPublicDataset(db, id)
  if (!row) return null
  // Only a noticed row needs the setting.
  const refuse = hasNotice(row) && (await getDataNoticeOutput(db)) === 'refuse'
  return entryFor(row, [], refuse)
}

/**
 * The clip's exact length, read from its own HLS playlists: an HLS bundle
 * the node holds in R2, or a Vimeo stream, whose API gives only whole
 * seconds (`readVimeoDuration`). 0 for any other video, which has no
 * playlist to read.
 */
export async function exactLength(
  row: Pick<DatasetRow, 'format' | 'data_ref'>,
  env: Pick<CatalogEnv, 'CATALOG_R2' | 'VIDEO_PROXY_BASE'>,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<HlsDurationReading> {
  const ref = parseDataRef(row.data_ref)
  if (kindOf(row.format) !== 'video' || !ref) return { seconds: 0, settled: true }
  if (ref.scheme === 'vimeo') {
    return readVimeoDuration(ref.value, env.VIDEO_PROXY_BASE ?? DEFAULT_VIDEO_PROXY_BASE, { waitUntil })
  }
  if (ref.scheme === 'r2' && ref.value.toLowerCase().endsWith('.m3u8')) {
    return readHlsDuration(env.CATALOG_R2, ref.value, { waitUntil })
  }
  return { seconds: 0, settled: true }
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/

/** An instant as `YYYY-MM-DDTHH:MM:SS[.fff]Z`: the validators allow any
 *  number of digits after the second, which is kept to the millisecond. */
function instant(value: string | null): string {
  const m = value?.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?Z$/)
  if (!m) return ''
  return machineValue(`${m[1]}${m[2] ? m[2].slice(0, 4) : ''}Z`, ISO_INSTANT, CARD_CAPS.startTime)
}
/** An ISO 8601 duration, the shape the info script's `period()` reads. */
const ISO_DURATION = /^P(?!$)(\d+(\.\d+)?Y)?(\d+(\.\d+)?M)?(\d+(\.\d+)?W)?(\d+(\.\d+)?D)?(T(?=\d)(\d+(\.\d+)?H)?(\d+(\.\d+)?M)?(\d+(\.\d+)?S)?)?$/
const SPDX = /^[A-Za-z0-9.+\-() ]+$/
/** Printable ASCII only, without the quote, angle brackets or backslash. */
const ADDRESS = /^https?:\/\/[\x21\x23-\x3b\x3d\x3f-\x5b\x5d-\x7e]+$/

/** A safe address (`isSafeLicenseUrl`, the node's own check: no
 *  credentials, white space, controls or backslashes, which `URL` would
 *  otherwise repair into something that reads differently) in the ASCII
 *  form `URL` writes it, a punycode host and a percent-encoded path; else "". */
function asciiAddress(value: string | null | undefined): string {
  const raw = value?.trim()
  if (!raw || !isSafeLicenseUrl(raw)) return ''
  try {
    return new URL(raw).href
  } catch {
    return ''
  }
}
const ID = /^[A-Za-z0-9_-]+$/

/** The dataset's page in the main app, as `src/utils/datasetUrl.ts` builds it. */
export function pagePath(row: Pick<DatasetRow, 'id' | 'slug'>): string {
  const ref = row.slug && SLUG_RE.test(row.slug) ? row.slug : row.id
  return machineValue(`/dataset/${ref}`, /^\/dataset\/[A-Za-z0-9_-]+$/, CARD_CAPS.page)
}

export function buildCard(entry: ListEntry, length: HlsDurationReading): ExhibitCard {
  const { row } = entry
  let truncated = false
  const fit = (prose: { text: string; cut: boolean }, cap: number, chars?: number): string => {
    const cut = cutProse(prose.text, cap, chars)
    if (cut.cut || prose.cut) truncated = true
    return cut.text
  }

  const title = fit(exhibitProse(row.title), CARD_CAPS.title)
  // The first of these with any text once the HTML is out, read in turn.
  let who = { text: '', cut: false }
  for (const field of [row.attribution_text, row.rights_holder, row.organization]) {
    const prose = exhibitProse(field)
    if (prose.text !== '') { who = prose; break }
  }
  const credit = fit(who, CARD_CAPS.credit)
  // The licence's address is whole or left out, and the statement gets the
  // rest: dropped whole when it has none, which counts as a cut.
  const address = machineValue(asciiAddress(row.license_url), ADDRESS, CARD_CAPS.licenseText)
  const statementCap = address ? CARD_CAPS.licenseText - jsonBytes(address) - 1 : CARD_CAPS.licenseText
  const statement = exhibitProse(row.license_statement)
  const statementText = fit(statement, Math.max(statementCap, 0))
  const licenseText = [statementText, address].filter(Boolean).join(' ')
  const seconds = Number.isFinite(length.seconds) && length.seconds > 0 && length.seconds < 1e9
    ? Math.round(length.seconds * 1e6) / 1e6
    : 0

  const card: ExhibitCard = {
    id: machineValue(row.id, ID, CARD_CAPS.id),
    page: pagePath(row),
    kind: entry.kind,
    showable: entry.showable,
    title,
    startTime: instant(row.start_time),
    endTime: instant(row.end_time),
    period: machineValue(row.period, ISO_DURATION, CARD_CAPS.period),
    exactDuration: seconds,
    retry: length.settled ? 0 : RETRY_SECONDS,
    credit,
    license: machineValue(row.license_spdx?.trim(), SPDX, CARD_CAPS.license),
    licenseText,
    noticeRefused: entry.noticeRefused,
    noticeLabel: '',
    noticeText: '',
    abstract: '',
    truncated: false,
  }
  // The notice, ahead of the abstract and never cut. Its label always
  // fits (`CARD_CAPS.noticeLabel`). Its text fits whole in what the other
  // fields leave, or is left out and the card marked as cut.
  const notice = serializeDataNotice(row)
  if (notice) {
    card.noticeLabel = exhibitVerbatim(notice.label ?? '') || NOTICE_LABEL_FALLBACK
    const text = exhibitVerbatim(notice.text)
    if (jsonBytes(text) <= CARD_BUDGET - byteLength({ ...card, truncated: false })) {
      card.noticeText = text
    } else {
      truncated = true
    }
  }
  // The abstract takes whatever the rest leaves, counted with `false`,
  // the longer of the two values `truncated` can end as, and no more than
  // the characters the info script keeps beside the notice's text sent:
  // what that leaves of its 500. Under `CARD_ABSTRACT_MIN_CHARS` it keeps
  // an abstract that fits whole and drops one that doesn't, so that one
  // isn't sent. Counted in UTF-16 units, which is never fewer than the
  // script counts, so it never has to cut what it is sent (and drops one
  // only an astral character in the notice tips under its least).
  const room = CARD_BUDGET - byteLength({ ...card, truncated: false })
  const chars = CARD_ABSTRACT_CHARS - card.noticeText.length
  const abstract = exhibitProse(row.abstract, { markdown: true })
  if (chars >= CARD_ABSTRACT_MIN_CHARS || abstract.text.length <= chars) card.abstract = fit(abstract, room, chars)
  else if (abstract.text !== '' || abstract.cut) truncated = true
  card.truncated = truncated
  return card
}

export interface PageQuery {
  tag: string
  offset: number
  limit: number
}

/**
 * Which list a page came from, as eight hex digits: FNV-1a over the ids of
 * every dataset that matched, in order. **Opaque, and a notice only.** A
 * reader compares it for equality between two pages of one tag, never
 * computes it: two that differ came from different lists, so paging between
 * them may have skipped or repeated a dataset. Isolates can hold lists up
 * to `LIST_TTL_MS` apart (`LIST_STALE_MS` while reads fail), so after a
 * change it can alternate between two values on consecutive requests, and
 * no request can ask for a particular list: a reader that started over, or
 * asked again, whenever it changed could loop. It also changes when the
 * match or the order does without the catalog changing (a deploy, a
 * runtime's collation). The ids alone, so a retitle that leaves a dataset
 * in place changes nothing; one that moves it does. Never empty, since no
 * datasets hash to `811c9dc5`; a page without it is from a node older than
 * the field.
 */
export function listHash(ids: string[]): string {
  let h = 0x811c9dc5
  const s = ids.join('\n')
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

export function buildPage(list: ListEntry[], query: PageQuery): ExhibitPage {
  const { tag } = query
  const matching = list.filter(e => e.showable && ID.test(e.row.id) && e.row.id.length <= PAGE_CAPS.id
    && (tag === '' || e.tags.includes(tag)))
  return {
    total: matching.length,
    offset: query.offset,
    limit: query.limit,
    tag,
    list: listHash(matching.map(e => e.row.id)),
    datasets: matching.slice(query.offset, query.offset + query.limit).map(e => ({
      id: e.row.id,
      title: cutProse(exhibitPlainText(e.row.title), PAGE_CAPS.title).text,
    })),
  }
}

export function buildTags(list: ListEntry[]): ExhibitTags {
  const counts = new Map<string, number>()
  for (const e of list) {
    if (!e.showable || !ID.test(e.row.id) || e.row.id.length > PAGE_CAPS.id) continue
    for (const tag of e.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  }
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([tag, count]) => ({ tag, count }))
  let tags = ranked.slice(0, TAGS_MAX)
  let more = ranked.length > tags.length
  // Whole tags from the least common end until the reply fits, measured
  // with `false`, the longer of the two values `more` can end as.
  while (tags.length > 0 && byteLength({ tags, more: false }) > TAGS_BUDGET) {
    tags = tags.slice(0, -1)
    more = true
  }
  return { tags, more }
}

/** A reply's bytes as sent. */
export function byteLength(body: unknown): number {
  return new TextEncoder().encode(JSON.stringify(body)).byteLength
}

const CONTENT_TYPE = 'application/json; charset=utf-8'
/** For a reply that can be the same for a minute: pages, tags, and a card
 *  whose length read settled. Cloudflare doesn't keep a Function's reply
 *  at its edge, so this is for browsers; the saving is the list. */
export const EXHIBIT_CACHE_CONTROL = 'public, max-age=60'
/** For a card whose length read didn't settle: never kept, since the
 *  script asks again `retry` seconds later and wants a new reading. */
export const EXHIBIT_TRANSIENT_CACHE_CONTROL = 'no-store'

export function exhibitJson(body: unknown, cacheControl: string = EXHIBIT_CACHE_CONTROL): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': cacheControl },
  })
}

/** The node's error envelope, never cached. A script acts on a 404 only
 *  when its `error` is `not_found`. */
export function exhibitError(status: number, error: string, message: string): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'no-store' },
  })
}

/**
 * A route's answer, or the node's 503 envelope if anything in it throws: a
 * failed D1 read, a quota, a parse. The platform's own error page is
 * neither JSON nor within a budget.
 */
export async function exhibitAnswer(read: string, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run()
  } catch (error) {
    console.error(`[exhibit] ${read} failed`, error instanceof Error ? error.message : 'UnknownError')
    return exhibitError(503, 'unavailable', 'The node could not answer just now. Try again shortly.')
  }
}

/** A whole number in [min, max]; `fallback` when absent or empty, since a
 *  script writes every key whether it has a value or not; else null. */
function integerParam(raw: string | null, min: number, max: number, fallback: number): number | null {
  if (raw === null || raw === '') return fallback
  if (!/^[0-9]{1,6}$/.test(raw)) return null
  const n = Number(raw)
  return n >= min && n <= max ? n : null
}

/** A page's query, or what is wrong with it. An empty value is the same
 *  as a missing one, a repeated key's first value counts, and a key it
 *  doesn't know is ignored, so a later script's query reads on this node.
 *  The tag is matched in its canonical form, which the page echoes. */
export function parsePageQuery(params: URLSearchParams): PageQuery | { message: string } {
  const raw = params.get('tag') ?? ''
  if (raw.length > 200) return { message: '`tag` must be at most 200 characters.' }
  const tag = raw === '' ? '' : canonicalTag(raw)
  // Only spaces or control characters: not a tag, and not the whole menu.
  if (raw !== '' && tag === '') return { message: '`tag` must name a tag.' }
  if (jsonBytes(tag) > TAG_CAP) return { message: `\`tag\` must be at most ${TAG_CAP} bytes.` }
  const offset = integerParam(params.get('offset'), 0, PAGE_MAX_OFFSET, 0)
  if (offset === null) return { message: `\`offset\` must be a whole number from 0 to ${PAGE_MAX_OFFSET}.` }
  const limit = integerParam(params.get('limit'), 1, PAGE_MAX_LIMIT, PAGE_DEFAULT_LIMIT)
  if (limit === null) return { message: `\`limit\` must be a whole number from 1 to ${PAGE_MAX_LIMIT}.` }
  return { tag, offset, limit }
}

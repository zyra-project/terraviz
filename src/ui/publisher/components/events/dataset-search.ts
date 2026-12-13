// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Shared catalog-search helpers for the Events tab's dataset-pairing UIs
 * (the new-event drawer's "Pair datasets" pane and the detail pane's
 * "+ Add dataset" control). Both read the node's **published** datasets
 * via `GET /api/v1/publish/datasets` — an authed, Vectorize-independent
 * source — and filter client-side by title.
 */

import { publisherGet, handleSessionError, type PublisherApiResult } from '../../api'
import type { ListDatasetsResponse, PublisherDataset } from '../../types'

const DATASETS_ENDPOINT = '/api/v1/publish/datasets'

/** Cap on dataset pages fetched into the in-memory pairing index. */
const MAX_DATASET_PAGES = 6

/**
 * Fetch published datasets into a flat list (paginated, capped). Returns
 * `null` on a session redirect so the caller can leave its search UI
 * disabled rather than enabling it mid-navigation; a partial list is
 * returned on any other error.
 */
export async function loadPublishedDatasets(
  fetchFn: typeof fetch | undefined,
  navigate: ((url: string) => void) | undefined,
): Promise<PublisherDataset[] | null> {
  return loadDatasetsForSearch(fetchFn, navigate, { status: 'published' })
}

/**
 * The same paginated, capped read, over any lifecycle (no `status`
 * lists drafts, published and retracted together) and, with `notice`,
 * one data-notice choice (`?notice=`: an entry id, `none` or
 * `undecided`). A failed page ends the walk and returns what came
 * before it, as {@link loadPublishedDatasets} says.
 */
export async function loadDatasetsForSearch(
  fetchFn: typeof fetch | undefined,
  navigate: ((url: string) => void) | undefined,
  query: { status?: 'draft' | 'published' | 'retracted'; notice?: string } = {},
): Promise<PublisherDataset[] | null> {
  const walked = await walkDatasets(fetchFn, navigate, query)
  return walked.session ? null : walked.datasets
}

/** Rows a page of the notice drawer's read asks for: the list's own
 *  maximum, so the page cap reaches six times further than the
 *  default page of 50 would. */
const NOTICE_PAGE_LIMIT = 200

/**
 * The data-notice card's assign drawer read: every lifecycle, since a
 * draft cannot publish undecided either, at {@link NOTICE_PAGE_LIMIT}
 * rows a page. Unlike {@link loadDatasetsForSearch}, a failed page is
 * a failed read (null): a bulk assignment offered over a list with a
 * hole in it would read as the whole worklist. `truncated` says the
 * page cap stopped the walk with rows still unread, so the drawer can
 * say the list is not all of them.
 */
export async function loadDatasetsForNotices(
  fetchFn: typeof fetch | undefined,
  navigate: ((url: string) => void) | undefined,
  notice?: string,
): Promise<{ datasets: PublisherDataset[]; truncated: boolean } | null> {
  const walked = await walkDatasets(fetchFn, navigate, { notice }, NOTICE_PAGE_LIMIT)
  if (walked.session || walked.failed) return null
  return { datasets: walked.datasets, truncated: walked.truncated }
}

async function walkDatasets(
  fetchFn: typeof fetch | undefined,
  navigate: ((url: string) => void) | undefined,
  query: { status?: 'draft' | 'published' | 'retracted'; notice?: string },
  limit?: number,
): Promise<{ datasets: PublisherDataset[]; truncated: boolean; failed: boolean; session: boolean }> {
  const all: PublisherDataset[] = []
  let cursor: string | null = null
  for (let page = 0; page < MAX_DATASET_PAGES; page++) {
    const params = new URLSearchParams()
    if (query.status) params.set('status', query.status)
    if (query.notice) params.set('notice', query.notice)
    if (limit) params.set('limit', String(limit))
    if (cursor) params.set('cursor', cursor)
    const qs = params.toString()
    const listUrl: string = `${DATASETS_ENDPOINT}${qs ? `?${qs}` : ''}`
    const res: PublisherApiResult<ListDatasetsResponse> = await publisherGet<ListDatasetsResponse>(listUrl, { fetchFn })
    if (!res.ok) {
      if (res.kind === 'session') {
        handleSessionError({ navigate })
        return { datasets: all, truncated: false, failed: true, session: true }
      }
      return { datasets: all, truncated: false, failed: true, session: false }
    }
    all.push(...res.data.datasets)
    cursor = res.data.next_cursor
    if (!cursor) return { datasets: all, truncated: false, failed: false, session: false }
  }
  return { datasets: all, truncated: true, failed: false, session: false }
}

/**
 * Case-insensitive title-substring filter, excluding a set of dataset ids
 * (e.g. those already paired) and capped to `limit` rows.
 */
export function filterDatasetsByTitle(
  datasets: readonly PublisherDataset[],
  query: string,
  excludeIds: ReadonlySet<string>,
  limit: number,
): PublisherDataset[] {
  const q = query.trim().toLowerCase()
  if (q.length === 0) return []
  const out: PublisherDataset[] = []
  for (const d of datasets) {
    if (excludeIds.has(d.id)) continue
    if (!d.title.toLowerCase().includes(q)) continue
    out.push(d)
    if (out.length >= limit) break
  }
  return out
}

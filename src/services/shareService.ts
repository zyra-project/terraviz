// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Share Service — share datasets via the Web Share API or clipboard.
 *
 * Uses the Web Share API when available (iOS Safari, Android Chrome,
 * modern desktop browsers). Falls back to clipboard copy when not.
 *
 * The Web Share API invokes the native share sheet on mobile — same
 * UIActivityViewController / Intent.ACTION_SEND that a native app
 * would use — so no Tauri plugin is needed for this functionality.
 */

import { logger } from '../utils/logger'
import { DATASET_PATH_PREFIX, datasetUrlRef, type DatasetUrlRef } from '../utils/datasetUrl'
import { getApiOrigin } from './catalogSource'
import { t } from '../i18n'
import type { DataNotice } from '../types/data-notice'

export interface ShareData {
  title: string
  text: string
  url: string
}

/**
 * Share a dataset via the native share sheet or clipboard.
 *
 * @param data - the content to share (title, text, URL)
 * @returns true if sharing was initiated, false if unavailable
 */
export async function shareDataset(data: ShareData): Promise<boolean> {
  // Web Share API — triggers native share sheet on mobile
  if (navigator.share) {
    try {
      await navigator.share({
        title: data.title,
        text: data.text,
        url: data.url,
      })
      logger.info('[Share] Shared via Web Share API:', data.title)
      return true
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        // User cancelled — not an error, don't fall back
        return false
      }
      // Non-cancel failure — fall through to clipboard
      logger.warn('[Share] Web Share API failed, trying clipboard:', err)
    }
  }

  // Fallback: copy URL to clipboard
  try {
    await navigator.clipboard.writeText(data.url)
    logger.info('[Share] Copied URL to clipboard:', data.url)
    return true
  } catch {
    logger.warn('[Share] Clipboard write failed')
    return false
  }
}

/**
 * The message a dataset is shared with: `Check out "{title}" on
 * Terraviz`, and `Data notice: {label}` after it when the dataset shows
 * one (`docs/DATA_DISCLAIMER_PLAN.md` Phase 4c).
 *
 * The label and not the full text: Shannon's answer to the plan's
 * question 7, since the message is short and the link leads back to
 * the page, where the strip shows the whole notice. "Data notice"
 * rather than the strip's "Notice": the message is sent in the
 * visitor's voice, with no strip beside it, and a bare "Notice:" reads
 * as the sender's own warning or an email footer. A notice that came
 * without a label (a peer's, from Phase 2) points to the link instead
 * of saying "Data notice: Data notice".
 *
 * What it cannot reach, by the platform's design rather than this
 * code's: a share target that keeps only the link and drops `text`
 * (some do), and the clipboard fallback, which copies the bare link
 * because a pasted link must still open in an address bar. In both,
 * the link is what travels, and it opens on the notice.
 */
export function buildDatasetShareText(dataset: { title: string; dataNotice?: DataNotice | null }): string {
  const { title, dataNotice } = dataset
  if (!dataNotice) return t('tools.share.text', { title })
  if (dataNotice.label === null) return t('tools.share.textWithUnlabeledNotice', { title })
  return t('tools.share.textWithNotice', { title, label: dataNotice.label })
}

/**
 * Build a shareable URL for a dataset.
 *
 * Names the dataset by its slug (`/dataset/north-america-smoke`) so
 * the link reads as something a person would want to paste into a
 * message. Rows without a usable slug — the legacy SOS snapshot —
 * fall back to their id, which the same path form still resolves.
 */
export function buildDatasetShareUrl(dataset: DatasetUrlRef): string {
  // Prefer the live page origin; fall back to the configured API
  // origin (VITE_API_ORIGIN, defaulting upstream) when `window` is
  // absent (SSR / tests) so a fork's share links carry its own host.
  const origin = typeof window !== 'undefined' ? window.location.origin : getApiOrigin()
  return `${origin}${DATASET_PATH_PREFIX}${encodeURIComponent(datasetUrlRef(dataset))}`
}

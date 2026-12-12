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

import { createDataNoticeStrip, type DataNoticeStrip } from '../../dataNoticeUI'
import type { DataNotice } from '../../../types/data-notice'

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

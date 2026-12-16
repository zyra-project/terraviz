// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The tour caption as a bottom sheet on a phone held upright, which
 * stands above a panel showing a data notice.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { hideAllTourTextBoxes, showTourTextBox } from './tourUI'

afterEach(() => {
  hideAllTourTextBoxes()
  document.body.replaceChildren()
})

describe('the caption sheet on a phone held upright', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stands above a noticed panel, is held to the room left above it, and scrolls its caption', () => {
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 640)
    showTourTextBox({ rectID: 'r', caption: 'Sea ice', xPct: 50, yPct: 50, widthPct: 30, heightPct: 20 })
    const box = document.querySelector<HTMLElement>('[data-rect-id="r"]')!
    // The height reads the same offset the sheet stands at, so an
    // opened notice can only shrink it, never push its top (and its
    // close button) off the screen, and it stops at the row the
    // noticed panel keeps clear for Help. The class is what the panel
    // reads to leave the sheet room (data-notice.css).
    expect(box.classList.contains('tour-textbox--sheet')).toBe(true)
    expect(box.style.maxHeight).toBe(
      'min(30vh, calc(100% - max(8rem, calc(var(--tour-notice-top, 0px) + 0.5rem)) - var(--notice-panel-top-room, 0.5rem)))',
    )
    // The box clips and the caption inside it scrolls (tour.css).
    expect(box.style.overflow).toBe('hidden')
    expect(box.firstElementChild!.classList.contains('tour-textbox-text')).toBe(true)
  })
})

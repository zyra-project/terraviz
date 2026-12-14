// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for a tour caption as spoken (`tourCaptionText`), which the
 * engine announces when a `showRect` puts the caption on screen. The
 * property that matters is that a screen reader hears the words a
 * sighted visitor reads, so each case renders the real text box and
 * compares.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { hideAllTourTextBoxes, showTourTextBox, tourCaptionText } from './tourUI'

afterEach(() => {
  hideAllTourTextBoxes()
  document.body.replaceChildren()
})

/** The words the text box shows, a line break read as a space. */
function onScreen(caption: string): string {
  showTourTextBox({ rectID: 'r', caption, xPct: 50, yPct: 50, widthPct: 30, heightPct: 20 })
  const box = document.querySelector<HTMLElement>('[data-rect-id="r"]')
  const shown = box?.firstElementChild?.cloneNode(true) as HTMLElement
  shown.querySelectorAll('br').forEach((br) => br.replaceWith(' '))
  hideAllTourTextBoxes()
  return (shown.textContent ?? '').replace(/\s+/g, ' ').trim()
}

describe('tourCaptionText', () => {
  it.each([
    ['plain words', 'Arctic sea ice'],
    ['SOS line breaks', 'Climate Futures\\nThree Paths to 2100\\n\\nA tour'],
    ['italics and colour', '<i><color=green>Thanks</color> for exploring</i>'],
    ['a colour the parser drops', '<color=url(x)>Unsafe</color> colour'],
    ['tags the parser shows as text', 'Use <b>bold</b> & <script>x</script>'],
    ['a caption that spells out an entity', 'Write &lt; for <'],
    ['quotes', 'The "middle of the road" scenario\'s path'],
    ['tag-shaped text split by markup', '<sc<i>ript>alert(1)</sc</i>ript>'],
  ])('says what the box shows: %s', (_name, caption) => {
    expect(tourCaptionText(caption)).toBe(onScreen(caption))
  })

  it('drops the markup and joins the lines', () => {
    expect(tourCaptionText('Sea ice\\n<i>thins</i> in <color=#4da6ff>summer</color>'))
      .toBe('Sea ice thins in summer')
  })

  it('is empty for a caption with no words', () => {
    expect(tourCaptionText('  \\n <i></i> ')).toBe('')
  })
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

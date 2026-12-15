// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The parts of a data notice's markup that hold no translated word: its
 * icon, the direction its words run, and the operator's words as an
 * element. Shared by the app's notice UI (`dataNoticeUI.ts`, which
 * re-exports them) and the output page's caption (`src/output/webNotice.ts`),
 * whose bundle stays clear of the i18n runtime, which is why they are a
 * module of their own.
 */

import type { DataNoticeIcon } from '../types/data-notice'


const SVG_NS = 'http://www.w3.org/2000/svg'

/** Each icon's shapes, drawn on a 24 px grid in `currentColor`, so
 *  forced colours repaint them with the text. Strokes first, then any
 *  dots, which are filled. */
const ICON_SHAPES: Record<DataNoticeIcon, { strokes: string[]; dots: Array<[number, number, number]>; ring?: boolean }> = {
  research: {
    strokes: ['M8.5 3h7', 'M10 3v6.2L4.6 18.4A1.8 1.8 0 0 0 6.2 21h11.6a1.8 1.8 0 0 0 1.6-2.6L14 9.2V3', 'M7.4 15h9.2'],
    dots: [],
  },
  notice: { strokes: ['M12 7.5V13'], dots: [[12, 16.6, 1.2]], ring: true },
  info: { strokes: ['M12 11v5.5'], dots: [[12, 7.6, 1.2]], ring: true },
}

/** The notice's icon as inline SVG, hidden from assistive technology:
 *  the label always says what the notice is. */
export function noticeIcon(icon: DataNoticeIcon, doc: Document = document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  svg.setAttribute('class', `data-notice-icon data-notice-icon--${icon}`)
  const shapes = ICON_SHAPES[icon]
  const stroke = (el: Element) => {
    el.setAttribute('fill', 'none')
    el.setAttribute('stroke', 'currentColor')
    el.setAttribute('stroke-width', '2')
    el.setAttribute('stroke-linecap', 'round')
    el.setAttribute('stroke-linejoin', 'round')
  }
  if (shapes.ring) {
    const ring = doc.createElementNS(SVG_NS, 'circle')
    ring.setAttribute('cx', '12')
    ring.setAttribute('cy', '12')
    ring.setAttribute('r', '9')
    stroke(ring)
    svg.appendChild(ring)
  }
  for (const d of shapes.strokes) {
    const path = doc.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    stroke(path)
    svg.appendChild(path)
  }
  for (const [cx, cy, r] of shapes.dots) {
    const dot = doc.createElementNS(SVG_NS, 'circle')
    dot.setAttribute('cx', String(cx))
    dot.setAttribute('cy', String(cy))
    dot.setAttribute('r', String(r))
    dot.setAttribute('fill', 'currentColor')
    svg.appendChild(dot)
  }
  return svg
}

/**
 * The notice's icon drawn on a 2D canvas, from the same shapes as
 * `noticeIcon`, for surfaces with no DOM to put an SVG in (the VR HUD,
 * `vrDataNotice.ts`). Drawn in the context's current `fillStyle`, the
 * canvas's `currentColor`, with its top-left corner at `x`, `y`. An
 * icon this build does not know is drawn as the default, as a reader
 * draws one it does not know. Draws nothing where the canvas has no
 * `Path2D`.
 */
export function drawNoticeIcon(ctx: CanvasRenderingContext2D, icon: DataNoticeIcon, x: number, y: number, size: number): void {
  if (typeof Path2D !== 'function') return
  const shapes = ICON_SHAPES[icon] ?? ICON_SHAPES.notice
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(size / 24, size / 24)
  ctx.strokeStyle = ctx.fillStyle
  ctx.lineWidth = 2
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  if (shapes.ring) {
    ctx.beginPath()
    ctx.arc(12, 12, 9, 0, Math.PI * 2)
    ctx.stroke()
  }
  for (const d of shapes.strokes) ctx.stroke(new Path2D(d))
  for (const [cx, cy, r] of shapes.dots) {
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
}

/**
 * Scripts written right to left, by ISO 15924 code: the living ones
 * and the historic ones a dataset about inscriptions or manuscripts
 * might quote.
 */
const RTL_SCRIPTS = new Set([
  'Adlm', 'Arab', 'Aran', 'Gara', 'Hebr', 'Mand', 'Mend', 'Nkoo', 'Rohg', 'Samr',
  'Syrc', 'Syre', 'Syrj', 'Syrn', 'Thaa', 'Yezi',
  'Armi', 'Avst', 'Chrs', 'Cprt', 'Elym', 'Hatr', 'Hung', 'Khar', 'Lydi', 'Mani',
  'Merc', 'Mero', 'Narb', 'Nbat', 'Orkh', 'Ougr', 'Palm', 'Phli', 'Phlp', 'Phlv',
  'Phnx', 'Prti', 'Sarb', 'Sogd', 'Sogo',
])

/**
 * The direction a notice's words run. `rtl` when the language the
 * operator declared is written right to left, since `auto` reads the
 * first strong letter and a notice in Arabic that opens with a product
 * name ("HRRR-Smoke …") is still a right-to-left paragraph. Otherwise
 * `auto`, never `ltr`: a notice saved without a language is stored as
 * `en`, so a declared left-to-right language is no proof the words are,
 * and `auto` draws a Hebrew notice saved that way the right way round.
 */
export function noticeDirection(lang: string | null): 'rtl' | 'auto' {
  if (!lang) return 'auto'
  try {
    const script = new Intl.Locale(lang).maximize().script
    return script && RTL_SCRIPTS.has(script) ? 'rtl' : 'auto'
  } catch {
    return 'auto'
  }
}

let rtlLetter: RegExp | null = null

/** A letter of any script in `RTL_SCRIPTS` that Unicode names as a
 *  script (a few codes there are only variants of one, such as Aran). */
function rtlLetterPattern(): RegExp {
  if (rtlLetter) return rtlLetter
  const classes = [...RTL_SCRIPTS].flatMap((code) => {
    try {
      new RegExp(`\\p{Script=${code}}`, 'u')
      return [`\\p{Script=${code}}`]
    } catch {
      return []
    }
  })
  rtlLetter = new RegExp(`[${classes.join('')}]`, 'u')
  return rtlLetter
}

/**
 * Close to what `dir="auto"` does, for a surface that has none (a 2D
 * canvas, as in the VR HUD's notice bar): the direction of the first
 * letter or directional mark, or null for words with neither. The marks
 * count, as they do for `dir="auto"`, and the notice's validation lets
 * an operator use them: LRM is left to right, RLM and ALM right to
 * left, so an RLM before a Latin acronym in an Arabic notice keeps it
 * right to left. Close, not exact: a regular expression has no bidi
 * class, so strong characters that are not letters (Arabic "؟", Hebrew
 * punctuation) are passed over, which real notice text does not lead
 * with.
 */
export function firstStrongDirection(text: string): 'rtl' | 'ltr' | null {
  const strong = /[\p{L}\u200E\u200F\u061C]/u.exec(text)?.[0]
  if (!strong) return null
  if (strong === '\u200E') return 'ltr'
  if (strong === '\u200F' || strong === '\u061C') return 'rtl'
  return rtlLetterPattern().test(strong) ? 'rtl' : 'ltr'
}

/** The operator's words, as written: `textContent`, the notice's own
 *  language, and that language's direction. */
export function operatorText(doc: Document, tag: string, className: string, text: string, lang: string | null): HTMLElement {
  const el = doc.createElement(tag)
  el.className = className
  el.textContent = text
  el.setAttribute('lang', lang ?? '')
  el.setAttribute('dir', noticeDirection(lang))
  return el
}

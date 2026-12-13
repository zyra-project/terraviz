// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The data notice in VR (`docs/DATA_DISCLAIMER_PLAN.md`, Phase 3b): a
 * bar under the HUD with the notice's icon and label, and a panel
 * above the HUD with the operator's full text, opened and closed by a
 * press on the bar and closed by a press on the panel.
 *
 * A bar of its own rather than a line in the HUD's title column: with
 * a video loaded that column is about a third of the HUD wide, too
 * narrow for a 40-character label, and a label is never cut (an
 * ellipsis says something else: "RESEARCH PURPOSES ON…"), so it would
 * have shrunk to nothing. The bar is the HUD's full width, and the
 * whole bar is the press target. The value readout keeps the title
 * column, so the notice is not hidden whenever the controller aims at
 * the globe, which in VR is most of the time.
 *
 * Every notice on the globes is shown, as the 2D strip shows every
 * panel's: the primary's first, then the others in panel order, each
 * naming its panels ("· panel 2") in a multi-globe layout, and the
 * datasets it covers when that is not the dataset the HUD names (a
 * secondary globe's, or a picture still up while another loads). The
 * bar names the first and counts the rest ("+1"); the panel has them
 * all.
 *
 * While the HUD says the dataset did not load, the bar is hidden and
 * the panel closed: a grey placeholder globe is not the data the
 * notice describes, and the HUD's own warning keeps its place.
 *
 * Words are the strip's (`noticeLabel`, `panelsText`, `forDatasetText`),
 * so nothing new is translated. The operator's label and text are drawn
 * in their own direction and, where the canvas supports it, language.
 */

import type * as THREE from 'three'
import type { DataNoticeIcon } from '../types/data-notice'
import { drawNoticeIcon, noticeDirection } from '../ui/dataNoticeMarkup'
import { forDatasetText, groupNotices, noticeLabel, panelsText, wordingIdentity, type PanelNotice } from '../ui/dataNoticeUI'
import { formatNumber } from '../i18n/format'

/** One wording on the globes, with everything the bar and panel draw. */
export interface VrNoticeEntry {
  /** Changes whenever anything drawn for this entry does. */
  key: string
  label: string
  /** The label's language: the notice's when the label is the
   *  operator's, null when it is the app's default label. */
  labelLang: string | null
  icon: DataNoticeIcon
  /** "panel 2", or null in a single-globe layout. */
  panels: string | null
  /** "for HRRR Smoke", when the entry covers a dataset the HUD's title
   *  does not name; otherwise null. */
  datasets: string | null
  text: string
  lang: string | null
}

/** First Strong Isolate and Pop Directional Isolate: a title drawn in
 *  the other direction from the sentence around it, or opening with
 *  digits, stays in one piece, as the strip's `<bdi>` keeps it. */
const isolate = (title: string) => `⁨${title}⁩`

/**
 * The entries for the notices on the globes, the primary panel's first.
 * `primaryTitle` is the title the HUD shows.
 */
export function vrNoticeEntries(
  noticed: readonly PanelNotice[],
  panelCount: number,
  primaryIndex: number,
  primaryTitle: string | null,
): VrNoticeEntry[] {
  const groups = groupNotices(noticed)
  const primaryFirst = [
    ...groups.filter(g => g.slots.includes(primaryIndex)),
    ...groups.filter(g => !g.slots.includes(primaryIndex)),
  ]
  return primaryFirst.map((group) => {
    const { notice } = group
    const label = noticeLabel(notice)
    const panels = panelsText(group.slots, panelCount)
    const onlyTheHeadersDataset = group.titles.length === 1 && group.titles[0] === primaryTitle
    const datasets = onlyTheHeadersDataset ? null : forDatasetText(group.titles.map(isolate))
    return {
      key: [wordingIdentity(notice), notice.icon, label, panels ?? '', datasets ?? ''].join('\u0001'),
      label,
      labelLang: notice.label !== null ? notice.lang : null,
      icon: notice.icon,
      panels,
      datasets,
      text: notice.text,
      lang: notice.lang,
    }
  })
}

/** World size and canvas resolution of the bar and the panel. */
const BAR_WIDTH = 0.6
const BAR_CANVAS_W = 1024
const BAR_CANVAS_H = 96
const BAR_HEIGHT = BAR_WIDTH * (BAR_CANVAS_H / BAR_CANVAS_W)
const PANEL_WIDTH = 0.6
const PANEL_HEIGHT = 0.42
const PANEL_CANVAS_W = 1000
const PANEL_CANVAS_H = 700
/** Gap between the HUD and the bar, and the HUD and the panel. */
const GAP = 0.008

const BG = 'rgba(13, 13, 18, 0.88)'
const BORDER = 'rgba(255, 255, 255, 0.12)'
const BORDER_OPEN = 'rgba(224, 162, 60, 0.9)' // --color-warning
const TEXT = '#e8eaf0' // --color-text
const DIM = 'rgba(232, 234, 240, 0.7)'
const ICON = '#e0a23c' // --color-warning
const FONT_FAMILY = 'system-ui, -apple-system, sans-serif'

/** Bar font range: the label shrinks before anything is cut. */
const BAR_FONT_MAX = 40
const BAR_FONT_MIN = 26
/** Panel font range. Below the floor, the last line that fits ends in
 *  an ellipsis: only four different notices of near the 600-character
 *  limit, on four globes, reach it. */
const PANEL_FONT_MAX = 34
const PANEL_FONT_MIN = 20

type Dir = 'rtl' | 'ltr'

/** The direction the app's own words and layout run. */
function uiDirection(doc: Document): Dir {
  return doc.documentElement.dir === 'rtl' ? 'rtl' : 'ltr'
}

/** Letters of scripts written right to left. */
const RTL_LETTER = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Hanifi_Rohingya}]/u

/** What the strip's `dir="auto"` does, which a canvas cannot: the
 *  direction of the first letter. `null` for words with none. */
export function firstStrongDirection(text: string): Dir | null {
  const letter = /\p{L}/u.exec(text)?.[0]
  if (!letter) return null
  return RTL_LETTER.test(letter) ? 'rtl' : 'ltr'
}

/** The direction to draw words in: for the operator's words, their
 *  language's where it is written right to left, else their first
 *  letter's, as the strip's `auto` reads it; for the app's words, the
 *  app's. */
function wordsDirection(text: string, lang: string | null, operators: boolean, ui: Dir): Dir {
  if (!operators) return ui
  if (noticeDirection(lang) === 'rtl') return 'rtl'
  return firstStrongDirection(text) ?? ui
}

/** Sets the canvas's language where it has the property, so the font
 *  chosen for the words is the one for their language (Chinese and
 *  Japanese share code points but not glyphs). */
function setLang(ctx: CanvasRenderingContext2D, lang: string | null): void {
  if ('lang' in ctx) (ctx as CanvasRenderingContext2D & { lang: string }).lang = lang ?? 'inherit'
}

/**
 * Lines of `text` no wider than `maxWidth`, broken at spaces, and inside
 * a word only where one word is wider than the line, as in Chinese or
 * Japanese, which put no spaces between words. Nothing is dropped.
 */
export function wrapNoticeText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = []
  let current = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const candidate = current ? `${current} ${word}` : word
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate
      continue
    }
    if (current) lines.push(current)
    current = ''
    if (ctx.measureText(word).width <= maxWidth) {
      current = word
      continue
    }
    for (const char of Array.from(word)) {
      if (current && ctx.measureText(current + char).width > maxWidth) {
        lines.push(current)
        current = ''
      }
      current += char
    }
  }
  if (current) lines.push(current)
  return lines
}

function drawGlass(ctx: CanvasRenderingContext2D, w: number, h: number, border: string): void {
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = BG
  ctx.fillRect(0, 0, w, h)
  ctx.strokeStyle = border
  ctx.lineWidth = border === BORDER_OPEN ? 4 : 2
  ctx.strokeRect(1, 1, w - 2, h - 2)
}

/** Draws a run of words from `x` towards the layout's end, returning
 *  where the next run starts. */
function drawRun(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  layout: Dir,
  dir: Dir,
  maxWidth?: number,
): number {
  ctx.direction = dir
  ctx.textAlign = layout === 'rtl' ? 'right' : 'left'
  const width = Math.min(ctx.measureText(text).width, maxWidth ?? Infinity)
  if (maxWidth !== undefined) ctx.fillText(text, x, y, maxWidth)
  else ctx.fillText(text, x, y)
  return layout === 'rtl' ? x - width : x + width
}

/** The bar: icon, label, panels, a count of the other notices, and a
 *  disclosure arrow, laid out in the app's direction. */
export function drawNoticeBar(ctx: CanvasRenderingContext2D, entries: readonly VrNoticeEntry[], open: boolean, doc: Document = document): void {
  const w = BAR_CANVAS_W
  const h = BAR_CANVAS_H
  drawGlass(ctx, w, h, open ? BORDER_OPEN : BORDER)
  const first = entries[0]
  if (!first) return
  const layout = uiDirection(doc)
  const at = (x: number) => (layout === 'rtl' ? w - x : x)
  const pad = 24
  const iconSize = 48

  ctx.fillStyle = ICON
  drawNoticeIcon(ctx, first.icon, layout === 'rtl' ? w - pad - iconSize : pad, (h - iconSize) / 2, iconSize)

  // The end of the bar: "+N" for the other notices, then the arrow.
  const arrow = open ? '▾' : (layout === 'rtl' ? '◂' : '▸')
  // Isolated left to right, so the sign stays before the number in a
  // right-to-left layout.
  const more = entries.length > 1 ? `\u2066+${formatNumber(entries.length - 1)}\u2069` : ''
  ctx.textBaseline = 'middle'
  ctx.font = `600 ${BAR_FONT_MAX}px ${FONT_FAMILY}`
  const endWidth = ctx.measureText(arrow).width + (more ? ctx.measureText(`${more}  `).width : 0)
  const startX = pad + iconSize + 18
  const room = w - startX - pad - endWidth - 18

  // Shrink the words until they fit, never cutting them; the last
  // resort squeezes them horizontally (`fillText`'s maxWidth).
  const panels = first.panels ? ` · ${first.panels}` : ''
  let size = BAR_FONT_MAX
  const measure = () => {
    ctx.font = `700 ${size}px ${FONT_FAMILY}`
    const label = ctx.measureText(first.label).width
    ctx.font = `400 ${size}px ${FONT_FAMILY}`
    return label + ctx.measureText(panels).width
  }
  while (size > BAR_FONT_MIN && measure() > room) size -= 2
  const squeeze = measure() > room ? room / measure() : 1

  ctx.fillStyle = TEXT
  setLang(ctx, first.labelLang)
  ctx.font = `700 ${size}px ${FONT_FAMILY}`
  const labelWidth = ctx.measureText(first.label).width * squeeze
  let x = drawRun(ctx, first.label, at(startX), h / 2, layout, wordsDirection(first.label, first.labelLang, first.labelLang !== null, layout), labelWidth)
  if (panels) {
    setLang(ctx, null)
    ctx.font = `400 ${size}px ${FONT_FAMILY}`
    x = drawRun(ctx, panels, x, h / 2, layout, layout, ctx.measureText(panels).width * squeeze)
  }

  setLang(ctx, null)
  ctx.font = `600 ${BAR_FONT_MAX}px ${FONT_FAMILY}`
  ctx.fillStyle = open ? ICON : DIM
  let endX = at(w - pad)
  ctx.direction = layout
  ctx.textAlign = layout === 'rtl' ? 'left' : 'right'
  ctx.fillText(arrow, endX, h / 2)
  if (more) {
    endX = layout === 'rtl' ? endX + ctx.measureText(arrow).width + 18 : endX - ctx.measureText(arrow).width - 18
    ctx.fillStyle = DIM
    ctx.fillText(more, endX, h / 2)
  }
}

interface PanelLine {
  text: string
  font: string
  color: string
  dir: Dir
  lang: string | null
  height: number
  /** A header line, set in past the icon. */
  indent: boolean
  /** Icon drawn before the line, for an entry's first header line. */
  icon?: DataNoticeIcon
}

/** Every entry's lines at one font size. */
function layoutPanel(ctx: CanvasRenderingContext2D, entries: readonly VrNoticeEntry[], size: number, width: number, layout: Dir): PanelLine[] {
  const lines: PanelLine[] = []
  const iconRoom = size + 12
  entries.forEach((entry, i) => {
    if (i > 0) lines.push({ text: '', font: '', color: '', dir: layout, lang: null, height: size * 0.8, indent: false })
    // With panels named, the header is a phrase in the app's language
    // with the operator's label isolated inside it, so an Arabic label
    // in an English app stays first ("للأغراض البحثية فقط · panel 3").
    const header = entry.panels ? `${isolate(entry.label)} · ${entry.panels}` : entry.label
    const headerDir = entry.panels ? layout : wordsDirection(entry.label, entry.labelLang, entry.labelLang !== null, layout)
    const headerFont = `700 ${size}px ${FONT_FAMILY}`
    ctx.font = headerFont
    wrapNoticeText(ctx, header, width - iconRoom).forEach((text, j) => {
      lines.push({
        text,
        font: headerFont,
        color: TEXT,
        dir: headerDir,
        lang: entry.labelLang,
        height: size * 1.3,
        indent: true,
        ...(j === 0 ? { icon: entry.icon } : {}),
      })
    })
    if (entry.datasets) {
      const font = `400 ${Math.round(size * 0.85)}px ${FONT_FAMILY}`
      ctx.font = font
      for (const text of wrapNoticeText(ctx, entry.datasets, width)) {
        lines.push({ text, font, color: DIM, dir: layout, lang: null, height: size * 1.15, indent: false })
      }
    }
    const bodyFont = `400 ${size}px ${FONT_FAMILY}`
    ctx.font = bodyFont
    const dir = wordsDirection(entry.text, entry.lang, true, layout)
    for (const text of wrapNoticeText(ctx, entry.text, width)) {
      lines.push({ text, font: bodyFont, color: TEXT, dir, lang: entry.lang, height: size * 1.3, indent: false })
    }
  })
  return lines
}

/** The panel: every entry's label, panels, datasets and full text,
 *  and a close mark in the top corner at the layout's end (a press
 *  anywhere on the panel closes it). */
export function drawNoticePanel(ctx: CanvasRenderingContext2D, entries: readonly VrNoticeEntry[], doc: Document = document): void {
  const w = PANEL_CANVAS_W
  const h = PANEL_CANVAS_H
  drawGlass(ctx, w, h, BORDER)
  const layout = uiDirection(doc)
  const pad = 40
  const close = 28
  const width = w - pad * 2 - close - 16
  const top = pad
  const bottom = h - pad

  let size = PANEL_FONT_MAX
  let lines = layoutPanel(ctx, entries, size, width, layout)
  const total = () => lines.reduce((sum, line) => sum + line.height, 0)
  while (size > PANEL_FONT_MIN && total() > bottom - top) {
    size -= 2
    lines = layoutPanel(ctx, entries, size, width, layout)
  }

  ctx.textBaseline = 'top'
  let y = top
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const last = y + line.height > bottom
    if (last) break
    const overflows = i < lines.length - 1 && y + line.height + lines[i + 1].height > bottom
    if (!line.text) {
      y += line.height
      continue
    }
    ctx.font = line.font
    ctx.fillStyle = line.color
    setLang(ctx, line.lang)
    const indent = line.indent ? size + 12 : 0
    if (line.icon) {
      ctx.fillStyle = ICON
      drawNoticeIcon(ctx, line.icon, layout === 'rtl' ? w - pad - size : pad, y + size * 0.1, size)
      ctx.fillStyle = line.color
    }
    // A header sits after its icon, at the layout's start. The text
    // starts at the edge its own direction starts from, so an Arabic
    // notice in an English app reads from the right; the close mark's
    // column at the layout's end is kept clear either way.
    const startsRight = line.indent ? layout === 'rtl' : line.dir === 'rtl'
    const rightEdge = layout === 'rtl' ? w - pad - indent : w - pad - close - 16
    const leftEdge = layout === 'rtl' ? pad + close + 16 : pad + indent
    const x = startsRight ? rightEdge : leftEdge
    ctx.direction = line.dir
    ctx.textAlign = startsRight ? 'right' : 'left'
    ctx.fillText(overflows ? `${line.text}…` : line.text, x, y)
    y += line.height
    if (overflows) break
  }

  // Close mark, in the top corner at the layout's end.
  const cx = layout === 'rtl' ? pad + close / 2 : w - pad - close / 2
  const cy = pad + close / 2
  ctx.strokeStyle = DIM
  ctx.lineWidth = 5
  ctx.lineCap = 'round'
  const arm = close / 2
  ctx.beginPath()
  ctx.moveTo(cx - arm, cy - arm)
  ctx.lineTo(cx + arm, cy + arm)
  ctx.moveTo(cx + arm, cy - arm)
  ctx.lineTo(cx - arm, cy + arm)
  ctx.stroke()
}

export interface VrDataNoticeHandle {
  /** The bar under the HUD. Add it as a child of the HUD's mesh. */
  readonly bar: THREE.Mesh
  /** The text panel above the HUD. Add it as a child of the HUD's mesh. */
  readonly panel: THREE.Mesh
  /**
   * The notices on the globes, and whether the HUD is saying the data
   * did not load, which hides the bar and closes the panel. Redraws
   * only what changed.
   */
  setEntries(entries: readonly VrNoticeEntry[], dataMissing: boolean): void
  /** A press on the bar or the panel. */
  toggle(): void
  isOpen(): boolean
  /** The meshes a press opens or closes the text on: the bar while it
   *  shows, and the panel while it is open. */
  targets(): THREE.Mesh[]
  dispose(): void
}

function canvasMesh(THREE_: typeof THREE, cw: number, ch: number, width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = cw
  canvas.height = ch
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('[VR notice] 2D canvas context unavailable')
  const texture = new THREE_.CanvasTexture(canvas)
  texture.colorSpace = THREE_.SRGBColorSpace
  texture.minFilter = THREE_.LinearFilter
  texture.magFilter = THREE_.LinearFilter
  // Drawn over the globe, as the HUD is.
  const material = new THREE_.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false })
  const geometry = new THREE_.PlaneGeometry(width, height)
  const mesh = new THREE_.Mesh(geometry, material)
  mesh.renderOrder = 11
  mesh.visible = false
  return { ctx, texture, material, geometry, mesh }
}

/**
 * Builds the bar and the panel, placed for a HUD `hudHeight` metres
 * tall once added as its children: the bar just under it, the panel
 * just over it. Both start hidden.
 */
export function createVrDataNotice(THREE_: typeof THREE, hudHeight: number): VrDataNoticeHandle {
  const bar = canvasMesh(THREE_, BAR_CANVAS_W, BAR_CANVAS_H, BAR_WIDTH, BAR_HEIGHT)
  bar.mesh.position.set(0, -(hudHeight / 2 + GAP + BAR_HEIGHT / 2), 0)
  const panel = canvasMesh(THREE_, PANEL_CANVAS_W, PANEL_CANVAS_H, PANEL_WIDTH, PANEL_HEIGHT)
  panel.mesh.position.set(0, hudHeight / 2 + GAP + PANEL_HEIGHT / 2, 0)

  let entries: readonly VrNoticeEntry[] = []
  let missing = false
  let open = false
  let drawnBar: string | null = null
  let drawnPanel: string | null = null

  const keyOf = (list: readonly VrNoticeEntry[]) => list.map(e => e.key).join('\u0002')

  function render(): void {
    const showing = entries.length > 0 && !missing
    if (!showing) open = false
    bar.mesh.visible = showing
    panel.mesh.visible = showing && open
    const key = keyOf(entries)
    if (showing && drawnBar !== `${key}\u0003${open}`) {
      drawNoticeBar(bar.ctx, entries, open)
      bar.texture.needsUpdate = true
      drawnBar = `${key}\u0003${open}`
    }
    if (showing && open && drawnPanel !== key) {
      drawNoticePanel(panel.ctx, entries)
      panel.texture.needsUpdate = true
      drawnPanel = key
    }
  }

  return {
    bar: bar.mesh,
    panel: panel.mesh,
    setEntries(next, dataMissing) {
      if (dataMissing === missing && keyOf(next) === keyOf(entries)) return
      entries = next
      missing = dataMissing
      render()
    },
    toggle() {
      if (entries.length === 0 || missing) return
      open = !open
      render()
    },
    isOpen: () => open,
    targets() {
      const list: THREE.Mesh[] = []
      if (bar.mesh.visible) list.push(bar.mesh)
      if (panel.mesh.visible) list.push(panel.mesh)
      return list
    },
    dispose() {
      for (const part of [bar, panel]) {
        part.texture.dispose()
        part.material.dispose()
        part.geometry.dispose()
      }
    },
  }
}

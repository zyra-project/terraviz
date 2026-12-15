// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The data notice in VR (`docs/DATA_DISCLAIMER_PLAN.md`, Phase 3b): a
 * bar under the HUD listing each notice's icon and label with "Read
 * full notice", and a panel above the HUD with the operator's full
 * text, a notice a page. A press on the bar opens or closes the panel;
 * a press on the panel turns to its next page, and on its last closes
 * it. The panel also opens by itself, once per wording, the first time
 * this browser meets that wording in VR (`openOnFirstSight`): the 2D
 * strip's first contact happens behind the headset, so it keeps a
 * memory of its own (the maintainer, 2026-12-14).
 *
 * A bar of its own rather than a line in the HUD's title column: with
 * a video loaded that column is about a third of the HUD wide, too
 * narrow for a 40-character label, and a label is never cut (an
 * ellipsis says something else: "RESEARCH PURPOSES ON…"). The bar is
 * the HUD's full width and wraps a label rather than shrinking it, so
 * it grows a line at a time; the session moves the tour strip below it
 * down by as much (`dropBelowHud`). The value readout keeps the title
 * column, so the notice is not hidden whenever the controller aims at
 * the globe, which in VR is most of the time.
 *
 * Every notice on the globes is listed, as the 2D strip lists every
 * panel's: the primary's first, then the others in panel order, each
 * naming its panels ("· panel 2") in a multi-globe layout, and the
 * datasets it covers when that is not the dataset the HUD names (a
 * secondary globe's, or a picture still up while another loads).
 *
 * While the HUD says the dataset did not load, the bar is hidden and
 * the panel closed: a grey placeholder globe is not the data the
 * notice describes, and the HUD's own warning keeps its place.
 *
 * Words are the strip's (`noticeLabel`, `panelsText`, the "for {title}"
 * phrase, `dataNotice.toggle.*`), so nothing new is translated. The
 * operator's label and text are drawn in their own direction and,
 * where the canvas supports it, language.
 *
 * Sizes are set for the HUD's real distance, about 1.5 to 1.7 m (the
 * session places it from the globe): the bar's label is 38 px on a
 * 1024 px canvas 0.6 m wide, about 0.75 degrees; the panel's text is
 * never under 30 px on a 1000 px canvas 0.6 m wide, about 0.6
 * degrees. Text that does not fit at that size goes on to another
 * page rather than shrinking further.
 */

import type * as THREE from 'three'
import type { DataNoticeIcon } from '../types/data-notice'
import { drawNoticeIcon, firstStrongDirection, noticeDirection } from '../ui/dataNoticeMarkup'
import { datasetPhraseNodes, groupNotices, noticeLabel, panelsText, wordingIdentity, type PanelNotice, type SeenMemory } from '../ui/dataNoticeUI'
import { isolate } from '../i18n/rtl'
import { formatNumber } from '../i18n/format'
import { t } from '../i18n'

/** One wording on the globes, with everything the bar and panel draw. */
export interface VrNoticeEntry {
  /** Changes whenever anything drawn for this entry does. */
  key: string
  /** The wording's short key (`noticeWordingKey`), for the memory of
   *  wordings already met in VR. */
  wordingKey: string
  /** Whether a panel shows this wording for its own dataset, not only
   *  for a picture still up while another loads: only such a wording
   *  opens the panel on its first sight, as only such a one opens the
   *  2D strip. A panel's own dataset is the one asked for, from the
   *  request on, before its pixels arrive, so mid-session this can
   *  hold while the previous picture still shows, or for a load that
   *  then fails: the strip's rule too. */
  fresh: boolean
  label: string
  /** Whether the label is the operator's, rather than the app's
   *  default label in the app's own language and direction. */
  operatorLabel: boolean
  /** The label's language: the notice's when the label is the
   *  operator's (null when the notice names none), null when it is the
   *  app's default label. */
  labelLang: string | null
  icon: DataNoticeIcon
  /** "panel 2", or null in a single-globe layout. */
  panels: string | null
  /** "for HRRR Smoke", when the entry covers a dataset the HUD's title
   *  does not name; otherwise null. Each title is bidi-isolated. */
  datasets: string | null
  text: string
  lang: string | null
}

/** "for {title}" with each title isolated, as the strip's `<bdi>`
 *  isolates it, and the joining words the list formatter chose for the
 *  titles themselves (Spanish "e" before "Islandia"). */
function datasetsPhrase(titles: readonly string[]): string {
  return datasetPhraseNodes(document, titles)
    .map(node => (typeof node === 'string' ? node : isolate(node.textContent ?? '')))
    .join('')
}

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
    const identity = wordingIdentity(notice)
    const label = noticeLabel(notice)
    const panels = panelsText(group.slots, panelCount)
    const onlyTheHeadersDataset = group.titles.length === 1 && group.titles[0] === primaryTitle
    const datasets = onlyTheHeadersDataset ? null : datasetsPhrase(group.titles)
    const fresh = noticed.some(n => !n.lingering && wordingIdentity(n.notice) === identity)
    return {
      key: [identity, notice.icon, label, panels ?? '', datasets ?? ''].join('\u0001'),
      wordingKey: group.key,
      fresh,
      label,
      operatorLabel: notice.label !== null,
      labelLang: notice.label !== null ? notice.lang : null,
      icon: notice.icon,
      panels,
      datasets,
      text: notice.text,
      lang: notice.lang,
    }
  })
}

// --- Geometry --------------------------------------------------------

const WIDTH_M = 0.6
const BAR_CANVAS_W = 1024
/** The bar's canvas is this tall; only the top part a layout uses is
 *  shown, by the texture's repeat and the mesh's scale. */
const BAR_CANVAS_H = 768
const BAR_PX_PER_M = BAR_CANVAS_W / WIDTH_M
const PANEL_CANVAS_W = 1000
const PANEL_CANVAS_H = 700
const PANEL_HEIGHT_M = WIDTH_M * (PANEL_CANVAS_H / PANEL_CANVAS_W)
/** Between the HUD and the bar, and the HUD and the panel: about one
 *  degree at the HUD's distance, so a press aimed at the bar's end
 *  does not land on Exit VR above it. */
const GAP = 0.025
/** Below the bar before what the session puts under the HUD. */
const BELOW_BAR_MARGIN = 0.012

/** Most notices the bar lists; any more are counted ("+2"). */
const BAR_MAX_ENTRIES = 4

// --- Look ------------------------------------------------------------

const BAR_BG = 'rgba(13, 13, 18, 0.88)'
/** Near opaque, so moving video behind does not show through the
 *  operator's words. */
const PANEL_BG = 'rgba(13, 13, 18, 0.96)'
const BORDER = 'rgba(255, 255, 255, 0.12)'
const BORDER_OPEN = 'rgba(224, 162, 60, 0.9)' // --color-warning
const TEXT = '#e8eaf0' // --color-text
const DIM = 'rgba(232, 234, 240, 0.7)'
const ACCENT = '#e0a23c' // --color-warning
const FONT_FAMILY = 'system-ui, -apple-system, sans-serif'

const BAR_LABEL_PX = 38
const BAR_SECOND_PX = 32
/** The panel's sizes, largest first: the largest at which every notice
 *  fits on a page of its own, else the last, with more pages. */
const PANEL_SIZES = [34, 32, 30] as const

type Dir = 'rtl' | 'ltr'

/** `text` bidi-isolated in a direction already known (RLI or LRI,
 *  closed by PDI), where a first-strong isolate would guess it. */
function isolateAs(text: string, dir: Dir): string {
  return `${dir === 'rtl' ? '\u2067' : '\u2066'}${text}\u2069`
}

/** The direction the app's own words and layout run. */
function uiDirection(doc: Document): Dir {
  return doc.documentElement.dir === 'rtl' ? 'rtl' : 'ltr'
}

/** The direction to draw the operator's words in: their language's
 *  where it is written right to left, else their first strong
 *  character's (`firstStrongDirection`), else the app's. */
function operatorDirection(text: string, lang: string | null, ui: Dir): Dir {
  if (noticeDirection(lang) === 'rtl') return 'rtl'
  return firstStrongDirection(text) ?? ui
}

/** Sets the canvas's language where it has the property, so the font
 *  chosen is the one for the words' language (Chinese and Japanese
 *  share code points but not glyphs). The canvas is never in the page,
 *  so the app's own words name the page's language. */
function setLang(ctx: CanvasRenderingContext2D, lang: string | null, doc: Document): void {
  if (!('lang' in ctx)) return
  ;(ctx as CanvasRenderingContext2D & { lang: string }).lang = lang ?? (doc.documentElement.lang || 'inherit')
}

// --- Wrapping --------------------------------------------------------

/** The part of `Intl.Segmenter` used here; the project's TypeScript
 *  library predates it. */
interface Segments {
  segment(input: string): Iterable<{ segment: string }>
}
type SegmenterConstructor = new (locale?: string, options?: { granularity: 'word' | 'grapheme' }) => Segments

/** One segmenter per language and granularity: building one loads
 *  locale data, and the panel lays its text out several times a draw. */
const segmenters = new Map<string, Segments | null>()

function segmenter(lang: string | null, granularity: 'word' | 'grapheme'): Segments | null {
  const key = `${lang ?? ''}|${granularity}`
  if (segmenters.has(key)) return segmenters.get(key) ?? null
  const Segmenter = (Intl as unknown as { Segmenter?: SegmenterConstructor }).Segmenter
  let made: Segments | null = null
  if (typeof Segmenter === 'function') {
    try {
      made = new Segmenter(lang ?? undefined, { granularity })
    } catch {
      made = null
    }
  }
  segmenters.set(key, made)
  return made
}

/** Punctuation and marks a line may not start with (Japanese kinsoku
 *  shori's line-start set, with the Latin, Arabic and quotation
 *  equivalents): closing brackets and quotes, stops, commas, small
 *  kana, the long-vowel mark and the iteration mark. The segmenter
 *  joins a directional mark (LRM, RLM, ALM) to the token before it,
 *  so ")" followed by an RLM is still closing. */
const CLOSING_ONLY = /^[、。，．！？：；」』）〕】》〉］｝・ー々ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ,.!?;:)\]}”’»…‼⁇،؛؟\u200E\u200F\u061C]+$/u

/** A space, with any directional mark the segmenter joined to it. A
 *  wrapped line's start drops it with its mark: each line is drawn in
 *  its paragraph's direction, set explicitly, so the mark is not what
 *  keeps that line's direction. */
const isSpace = (token: string) => /^[\s\u200E\u200F\u061C]+$/u.test(token) && /\s/.test(token)

/**
 * Lines of `text` no wider than `maxWidth`, broken where the language
 * allows (`Intl.Segmenter`'s word boundaries, which find the breaks in
 * Chinese, Japanese and Thai too, which put no spaces between words),
 * and inside a word only where one word is wider than the line, then
 * between whole characters, never inside one. Nothing is dropped.
 *
 * A closing mark that does not fit takes the word before it down to
 * the next line rather than start a line itself; from a run broken by
 * character, that is the last character. Only after a line that is a
 * single word does a mark hang past the edge, rather than split the
 * word: about a comma's width, which the callers' padding holds.
 */
export function wrapNoticeText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, lang: string | null = null): string[] {
  const words = segmenter(lang, 'word')
  const graphemes = segmenter(lang, 'grapheme')
  const tokens = words ? Array.from(words.segment(text), s => s.segment) : text.split(/(\s+)/)
  const fits = (s: string) => ctx.measureText(s).width <= maxWidth
  const lines: string[] = []
  /** The tokens on the line being filled. */
  let line: string[] = []
  const joined = () => line.join('')
  const flush = () => {
    const done = joined().trimEnd()
    if (done.trim()) lines.push(done)
    line = []
  }
  for (const token of tokens) {
    if (!token) continue
    const space = isSpace(token)
    if (space && line.length === 0) continue
    if (fits((joined() + token).trimEnd())) {
      line.push(token)
      continue
    }
    if (space) {
      flush()
      continue
    }
    if (line.length > 0 && CLOSING_ONLY.test(token)) {
      let last = line.length - 1
      while (last > 0 && isSpace(line[last])) last--
      if (last === 0) {
        // One word on the line: the mark hangs rather than split it.
        line.push(token)
        continue
      }
      const carried = line.slice(last)
      line = line.slice(0, last)
      flush()
      line = [...carried, token]
      continue
    }
    flush()
    if (fits(token)) {
      line = [token]
      continue
    }
    const chars = graphemes ? Array.from(graphemes.segment(token), s => s.segment) : Array.from(token)
    for (const char of chars) {
      if (line.length > 0 && !fits(joined() + char)) {
        // A small kana or long-vowel mark takes the character before it
        // down with it.
        const carried = line.length > 1 && CLOSING_ONLY.test(char) ? line.pop() : undefined
        flush()
        if (carried !== undefined) line.push(carried)
      }
      line.push(char)
    }
  }
  flush()
  return lines
}

// --- Drawing ---------------------------------------------------------

interface Line {
  text: string
  font: string
  color: string
  /** Direction of the words. */
  dir: Dir
  lang: string | null
  height: number
  /** Set in past the icon: an entry's lines. */
  indent: boolean
  /** Icon drawn before the line: an entry's first. */
  icon?: DataNoticeIcon
  /** Drawn at the layout's end edge rather than where its words start. */
  atEnd?: boolean
  /** Space between blocks, with no words. */
  gap?: boolean
}

const spacer = (height: number): Line => ({ text: '', font: '', color: '', dir: 'ltr', lang: null, height, indent: false, gap: true })

/** `line` with an ellipsis after it, its words shortened by whole
 *  characters until both fit in `maxWidth`: a label cut short, the
 *  rest of it shown elsewhere. */
function withEllipsis(ctx: CanvasRenderingContext2D, line: Line, maxWidth: number): Line {
  ctx.font = line.font
  const graphemes = segmenter(line.lang, 'grapheme')
  const chars = graphemes ? Array.from(graphemes.segment(line.text), g => g.segment) : Array.from(line.text)
  while (chars.length > 1 && ctx.measureText(`${chars.join('').trimEnd()}\u2026`).width > maxWidth) chars.pop()
  return { ...line, text: `${chars.join('').trimEnd()}\u2026` }
}

/** An entry's header and datasets lines: the label, with its panels
 *  in a multi-globe layout, and the datasets it covers. */
function entryHeadLines(ctx: CanvasRenderingContext2D, entry: VrNoticeEntry, size: number, secondSize: number, width: number, layout: Dir): Line[] {
  return [...entryLabelLines(ctx, entry, size, width, layout), ...entryDatasetLines(ctx, entry, size, secondSize, width, layout)]
}

/** An entry's header: its icon and label, with its panels in a
 *  multi-globe layout. */
function entryLabelLines(ctx: CanvasRenderingContext2D, entry: VrNoticeEntry, size: number, width: number, layout: Dir): Line[] {
  const lines: Line[] = []
  const iconRoom = size + 14
  // With panels named, the header is a phrase in the app's language
  // with the operator's label isolated inside it, so an Arabic label in
  // an English app stays first ("للأغراض البحثية فقط · panel 3"). The
  // app's default label is the app's words; the operator's, with or
  // without a language, takes its own direction, inside the isolate
  // too: an Arabic notice's "HRRR-Smoke تجريبي" stays right to left,
  // as the strip's `dir="rtl"` keeps it, where a first-strong isolate
  // would read it left to right from its Latin start.
  const labelDir = entry.operatorLabel ? operatorDirection(entry.label, entry.labelLang, layout) : layout
  const header = entry.panels ? `${entry.operatorLabel ? isolateAs(entry.label, labelDir) : isolate(entry.label)} · ${entry.panels}` : entry.label
  const headerDir = entry.panels ? layout : labelDir
  const headerLang = entry.panels ? null : entry.labelLang
  const headerFont = `700 ${size}px ${FONT_FAMILY}`
  ctx.font = headerFont
  wrapNoticeText(ctx, header, width - iconRoom, headerLang).forEach((text, i) => {
    lines.push({
      text,
      font: headerFont,
      color: TEXT,
      dir: headerDir,
      lang: headerLang,
      height: size * 1.3,
      indent: true,
      ...(i === 0 ? { icon: entry.icon } : {}),
    })
  })
  return lines
}

/** The datasets an entry covers, under its header, when the HUD's
 *  title does not name them. */
function entryDatasetLines(ctx: CanvasRenderingContext2D, entry: VrNoticeEntry, size: number, secondSize: number, width: number, layout: Dir): Line[] {
  const lines: Line[] = []
  if (entry.datasets) {
    const iconRoom = size + 14
    const font = `400 ${secondSize}px ${FONT_FAMILY}`
    ctx.font = font
    for (const text of wrapNoticeText(ctx, entry.datasets, width - iconRoom)) {
      lines.push({ text, font, color: DIM, dir: layout, lang: null, height: secondSize * 1.3, indent: true })
    }
  }
  return lines
}

/** Draws `lines` from `top`, returning where they end. `endRoom` is
 *  kept clear at the layout's end edge (the panel's corner mark). */
function drawLines(
  ctx: CanvasRenderingContext2D,
  lines: readonly Line[],
  top: number,
  w: number,
  pad: number,
  endRoom: number,
  iconSize: number,
  layout: Dir,
  doc: Document,
): number {
  ctx.textBaseline = 'top'
  let y = top
  for (const line of lines) {
    if (!line.text) {
      y += line.height
      continue
    }
    const indent = line.indent ? iconSize + 14 : 0
    if (line.icon) {
      ctx.fillStyle = ACCENT
      drawNoticeIcon(ctx, line.icon, layout === 'rtl' ? w - pad - iconSize : pad, y + (line.height - iconSize) / 2 - line.height * 0.08, iconSize)
    }
    ctx.font = line.font
    ctx.fillStyle = line.color
    setLang(ctx, line.lang, doc)
    // An entry's head lines start beside the icon, at the layout's
    // start edge, whatever their words' direction, so an English label
    // in a right-to-left app stays by its icon. The operator's text
    // below starts at the edge its own direction starts from, as a
    // `dir="auto"` paragraph does, so an Arabic notice in an English
    // app reads from the right. A line marked `atEnd` sits at the end
    // edge.
    const rightEdge = layout === 'rtl' ? w - pad - indent : w - pad - endRoom
    const leftEdge = layout === 'rtl' ? pad + endRoom : pad + indent
    const startsRight = line.atEnd ? layout === 'ltr' : line.indent ? layout === 'rtl' : line.dir === 'rtl'
    ctx.direction = line.dir
    ctx.textAlign = startsRight ? 'right' : 'left'
    ctx.fillText(line.text, startsRight ? rightEdge : leftEdge, y)
    y += line.height
  }
  return y
}

/**
 * Draws the bar: each notice's icon and label, its panels and the
 * datasets it covers, and "Read full notice" ("Hide full notice" while
 * the panel is open) at the end. Returns the height in canvas pixels
 * the bar uses.
 */
export function drawNoticeBar(ctx: CanvasRenderingContext2D, entries: readonly VrNoticeEntry[], open: boolean, doc: Document = document): number {
  const w = BAR_CANVAS_W
  const layout = uiDirection(doc)
  const pad = 24
  const padY = 18
  const width = w - pad * 2

  const lines: Line[] = []
  let height = padY * 2
  let listed = 0
  const linesHeight = (of: readonly Line[]): number => of.reduce((sum, line) => sum + line.height, 0)
  // Room kept for the action line.
  const fits = (more: readonly Line[]): boolean => height + linesHeight(more) + BAR_SECOND_PX * 1.3 <= BAR_CANVAS_H
  for (const entry of entries) {
    if (listed === BAR_MAX_ENTRIES) break
    let entryLines = [...(listed > 0 ? [spacer(10)] : []), ...entryHeadLines(ctx, entry, BAR_LABEL_PX, BAR_SECOND_PX, width, layout)]
    if (!fits(entryLines)) {
      if (listed > 0) break
      // A first notice whose datasets alone outrun the bar (four long
      // titles, say) keeps its label and leaves them to the panel, so
      // "Read full notice", the bar's only way to the panel, is never
      // drawn off the canvas. The portal holds a label to 40
      // characters, but a reader takes a longer one (a peer's), so a
      // label that still does not fit is cut, marked, with the panel
      // holding it whole.
      entryLines = entryLabelLines(ctx, entry, BAR_LABEL_PX, width, layout)
      if (!fits(entryLines)) {
        while (entryLines.length > 1 && !fits(entryLines)) entryLines.pop()
        entryLines[entryLines.length - 1] = withEllipsis(ctx, entryLines[entryLines.length - 1]!, width - (BAR_LABEL_PX + 14))
      }
    }
    lines.push(...entryLines)
    height += linesHeight(entryLines)
    listed++
  }

  // The action, at the end edge: on the last line when it fits beside
  // it, else on a line of its own, with the count of notices not
  // listed before it.
  const actionFont = `600 ${BAR_SECOND_PX}px ${FONT_FAMILY}`
  const unlisted = entries.length - listed
  const more = unlisted > 0 ? `\u2066+${formatNumber(unlisted)}\u2069  ` : ''
  const action = `${more}${t(open ? 'dataNotice.toggle.hide' : 'dataNotice.toggle.show')}`
  ctx.font = actionFont
  const actionWidth = ctx.measureText(action).width
  const last = lines[lines.length - 1]
  ctx.font = last?.font ?? actionFont
  const lastWidth = last ? ctx.measureText(last.text).width + BAR_LABEL_PX + 14 : 0
  const inline = last !== undefined && lastWidth + 32 + actionWidth <= width
  const actionLine: Line = { text: action, font: actionFont, color: ACCENT, dir: layout, lang: null, height: BAR_SECOND_PX * 1.3, indent: false, atEnd: true }
  if (!inline) height += actionLine.height
  // Whole pixels, and the background painted two rows further, so the
  // filtered bottom edge of the shown part blends into the bar's own
  // colour rather than the transparent canvas below it.
  height = Math.min(BAR_CANVAS_H, Math.ceil(height))

  ctx.clearRect(0, 0, w, BAR_CANVAS_H)
  ctx.fillStyle = BAR_BG
  ctx.fillRect(0, 0, w, Math.min(BAR_CANVAS_H, height + 2))
  ctx.strokeStyle = open ? BORDER_OPEN : BORDER
  ctx.lineWidth = open ? 4 : 2
  ctx.strokeRect(1, 1, w - 2, height - 2)

  const end = drawLines(ctx, lines, padY, w, pad, 0, BAR_LABEL_PX, layout, doc)
  if (inline && last) {
    // Same line as the last line, its words lowered to sit on that
    // line's baseline when that line's are larger (a label's).
    drawLines(ctx, [actionLine], end - last.height + (last.height / 1.3 - BAR_SECOND_PX) * 0.85, w, pad, 0, BAR_LABEL_PX, layout, doc)
  } else {
    drawLines(ctx, [actionLine], end, w, pad, 0, BAR_LABEL_PX, layout, doc)
  }
  return height
}

/** Most lines of a notice's label repeated at the top of each page it
 *  continues on. A label the portal allows takes one or two, and is
 *  repeated whole; a reader takes a peer's longer one, which can be
 *  taller than a page, and repeated whole it would leave a continuing
 *  page no room for the text it heads, and draw past the panel's foot. */
const REPEATED_LABEL_LINES = 3

/** The pages of the panel, and the page each entry starts on. */
interface PanelLayout {
  size: number
  pages: Line[][]
  starts: number[]
}

/** The panel's pages: a notice a page, a long one over several, each
 *  continuing page starting with the notice's label again (its first
 *  lines, `REPEATED_LABEL_LINES`, for a label longer than that). The
 *  datasets it covers flow with its text rather than repeating, so
 *  four long titles cannot fill a page before the text starts; so does
 *  a label taller than a page, which goes on to the next one rather
 *  than past the panel's foot. */
function panelPages(ctx: CanvasRenderingContext2D, entries: readonly VrNoticeEntry[], size: number, width: number, room: number, layout: Dir): Omit<PanelLayout, 'size'> {
  const pages: Line[][] = []
  const starts: number[] = []
  const sum = (lines: readonly Line[]) => lines.reduce((total, line) => total + line.height, 0)
  for (const entry of entries) {
    starts.push(pages.length)
    const label = entryLabelLines(ctx, entry, size, width, layout)
    const datasets = entryDatasetLines(ctx, entry, size, size, width, layout)
    const bodyFont = `400 ${size}px ${FONT_FAMILY}`
    ctx.font = bodyFont
    const dir = operatorDirection(entry.text, entry.lang, layout)
    const body: Line[] = wrapNoticeText(ctx, entry.text, width, entry.lang).map(text => ({
      text, font: bodyFont, color: TEXT, dir, lang: entry.lang, height: size * 1.3, indent: false,
    }))
    // The datasets stay right under the label; the gap goes before the
    // text.
    const flow: Line[] = [...label, ...datasets, spacer(size * 0.3), ...body]
    const repeated = label.length > REPEATED_LABEL_LINES
      ? [...label.slice(0, REPEATED_LABEL_LINES - 1), withEllipsis(ctx, label[REPEATED_LABEL_LINES - 1]!, width - (size + 14))]
      : label
    const head = [...repeated, spacer(size * 0.3)]
    let page: Line[] = []
    let used = 0
    let fresh = true
    flow.forEach((line, i) => {
      const isGap = line.gap === true
      if (used + line.height > room && !fresh) {
        pages.push(page)
        // Part way through the label, the rest of it goes on with no
        // label repeated above it.
        const inLabel = i < label.length
        page = inLabel ? [] : [...head]
        used = inLabel ? 0 : sum(head)
        fresh = true
        // A gap that would open the page is already there.
        if (isGap) return
      }
      page.push(line)
      used += line.height
      if (!isGap) fresh = false
    })
    pages.push(page)
  }
  return { pages, starts }
}

const PANEL_PAD = 40
/** The corner mark's size, and the room kept clear for it at the
 *  layout's end edge. */
const PANEL_MARK = 30
const PANEL_END_ROOM = PANEL_MARK + 20
const PANEL_TEXT_W = PANEL_CANVAS_W - PANEL_PAD * 2 - PANEL_END_ROOM
/** The bottom row the "1/2" counter takes. */
const PANEL_COUNTER_ROOM = 48

/** The size the panel's words take for these entries, and its pages. */
function panelLayout(ctx: CanvasRenderingContext2D, entries: readonly VrNoticeEntry[], layout: Dir): PanelLayout {
  // The counter takes the bottom row whenever there is more than one
  // page, so with more than one notice the size is chosen with that
  // row taken; one notice has the whole height unless it runs over.
  const fullRoom = PANEL_CANVAS_H - PANEL_PAD * 2
  const counted = fullRoom - PANEL_COUNTER_ROOM
  let size: number = PANEL_SIZES[PANEL_SIZES.length - 1]
  let laid: Omit<PanelLayout, 'size'> = { pages: [], starts: [] }
  for (const candidate of PANEL_SIZES) {
    size = candidate
    laid = panelPages(ctx, entries, size, PANEL_TEXT_W, entries.length > 1 ? counted : fullRoom, layout)
    if (laid.pages.length <= entries.length) break
  }
  if (laid.pages.length > 1 && entries.length <= 1) laid = panelPages(ctx, entries, size, PANEL_TEXT_W, counted, layout)
  return { size, ...laid }
}

/** The page of the panel each entry starts on. */
export function noticePanelStarts(ctx: CanvasRenderingContext2D, entries: readonly VrNoticeEntry[], doc: Document = document): number[] {
  return panelLayout(ctx, entries, uiDirection(doc)).starts
}

/**
 * Draws a page of the panel: one notice's label, panels, datasets and
 * full text, with a mark in the top corner at the layout's end saying
 * what a press does there (an arrow while pages follow, a cross on the
 * last) and, when there are several pages, which this is ("1/2") in
 * the bottom corner. Returns the number of pages.
 */
export function drawNoticePanel(ctx: CanvasRenderingContext2D, entries: readonly VrNoticeEntry[], page = 0, doc: Document = document): number {
  const w = PANEL_CANVAS_W
  const h = PANEL_CANVAS_H
  const layout = uiDirection(doc)
  const pad = PANEL_PAD
  const mark = PANEL_MARK
  const endRoom = PANEL_END_ROOM
  const { size, pages } = panelLayout(ctx, entries, layout)
  const index = Math.min(Math.max(0, page), pages.length - 1)

  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = PANEL_BG
  ctx.fillRect(0, 0, w, h)
  ctx.strokeStyle = BORDER
  ctx.lineWidth = 2
  ctx.strokeRect(1, 1, w - 2, h - 2)
  drawLines(ctx, pages[index] ?? [], pad, w, pad, endRoom, size, layout, doc)

  // The corner mark: a cross on the last page, an arrow before it.
  const cx = layout === 'rtl' ? pad + mark / 2 : w - pad - mark / 2
  const cy = pad + mark / 2
  const arm = mark / 2
  ctx.strokeStyle = DIM
  ctx.lineWidth = 5
  ctx.lineCap = 'round'
  ctx.beginPath()
  if (index === pages.length - 1) {
    ctx.moveTo(cx - arm, cy - arm)
    ctx.lineTo(cx + arm, cy + arm)
    ctx.moveTo(cx + arm, cy - arm)
    ctx.lineTo(cx - arm, cy + arm)
  } else {
    const sign = layout === 'rtl' ? -1 : 1
    ctx.moveTo(cx - sign * arm * 0.5, cy - arm)
    ctx.lineTo(cx + sign * arm * 0.5, cy)
    ctx.lineTo(cx - sign * arm * 0.5, cy + arm)
  }
  ctx.stroke()

  if (pages.length > 1) {
    ctx.font = `600 ${size}px ${FONT_FAMILY}`
    ctx.fillStyle = DIM
    setLang(ctx, null, doc)
    ctx.textBaseline = 'bottom'
    ctx.direction = 'ltr'
    ctx.textAlign = layout === 'rtl' ? 'left' : 'right'
    ctx.fillText(`${formatNumber(index + 1)}/${formatNumber(pages.length)}`, layout === 'rtl' ? pad : w - pad, h - pad + 8)
  }
  return pages.length
}

// --- Meshes ----------------------------------------------------------

export interface VrDataNoticeHandle {
  /** The bar under the HUD. Add it as a child of the HUD's mesh. */
  readonly bar: THREE.Mesh
  /** The text panel above the HUD. Add it as a child of the HUD's mesh. */
  readonly panel: THREE.Mesh
  /**
   * The notices on the globes, whether the HUD is saying the data did
   * not load, which hides the bar and closes the panel, and whether the
   * HUD itself shows (the loading scene hides it, and the bar and panel
   * with it). Redraws only what changed; the same array again does
   * nothing.
   *
   * A wording this browser has not met in VR before, on a globe whose
   * dataset it is (`VrNoticeEntry.fresh`), opens the panel by itself at
   * that notice's first page, once it can be seen, and is remembered as
   * met (the 2D strip's first contact, which in VR happens behind the
   * headset). Every such wording on the globes is marked at once and
   * the panel opens at the first; the others are on its later pages.
   * Once per wording: after that the bar's "Read full notice" opens it.
   */
  setEntries(entries: readonly VrNoticeEntry[], dataMissing: boolean, shown?: boolean): void
  /** A press on the bar: opens the panel at its first page, or closes it. */
  toggle(): void
  /** A press on the panel: its next page, or closed after the last. */
  advance(): void
  isOpen(): boolean
  /** The meshes a press acts on: the bar while it shows, and the panel
   *  while it is open. The same array each call, refilled: read it, do
   *  not keep or change it. */
  targets(): THREE.Mesh[]
  /** How far below the HUD's bottom edge the bar reaches, with a margin:
   *  how far down to move what sits under the HUD. 0 with no bar. */
  dropBelowHud(): number
  /** Keeps the panel's bottom edge at least `y` metres above the HUD's
   *  centre, clear of something the session puts there (the AR Place
   *  button). */
  setPanelFloor(y: number): void
  dispose(): void
}

function canvasMesh(THREE_: typeof THREE, cw: number, ch: number, width: number, height: number, renderOrder: number) {
  const canvas = document.createElement('canvas')
  canvas.width = cw
  canvas.height = ch
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('[VR notice] 2D canvas context unavailable')
  const texture = new THREE_.CanvasTexture(canvas)
  texture.colorSpace = THREE_.SRGBColorSpace
  // Mipmapped: the canvas is drawn at about twice the pixels a headset
  // gives it, and thin strokes shimmer without.
  texture.generateMipmaps = true
  texture.minFilter = THREE_.LinearMipmapLinearFilter
  texture.magFilter = THREE_.LinearFilter
  texture.anisotropy = 4
  // Drawn over the globe, as the HUD is.
  const material = new THREE_.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false })
  const geometry = new THREE_.PlaneGeometry(width, height)
  const mesh = new THREE_.Mesh(geometry, material)
  mesh.renderOrder = renderOrder
  mesh.visible = false
  return { ctx, texture, material, geometry, mesh }
}

/**
 * Builds the bar and the panel, placed for a HUD `hudHeight` metres
 * tall once added as its children: the bar just under it, the panel
 * just over it. Both start hidden. `seen` is the memory of wordings
 * already met in VR, which decides the panel's first sight; with none,
 * the panel opens only when pressed.
 */
export function createVrDataNotice(THREE_: typeof THREE, hudHeight: number, seen: SeenMemory | null = null): VrDataNoticeHandle {
  // The HUD's own render order, so the bar never draws over the tour
  // strip the session puts below it; the open panel draws over the
  // globe and anything behind it.
  const bar = canvasMesh(THREE_, BAR_CANVAS_W, BAR_CANVAS_H, WIDTH_M, BAR_CANVAS_H / BAR_PX_PER_M, 10)
  const panel = canvasMesh(THREE_, PANEL_CANVAS_W, PANEL_CANVAS_H, WIDTH_M, PANEL_HEIGHT_M, 11)

  let entries: readonly VrNoticeEntry[] = []
  let missing = false
  /** Whether the HUD shows, so a first sight is not spent unseen. */
  let shownNow = true
  let open = false
  let page = 0
  let pageCount = 1
  let barHeightM = 0
  let panelFloor = hudHeight / 2 + GAP
  let drawnBar: string | null = null
  let drawnPanel: string | null = null
  const targetList: THREE.Mesh[] = []

  const keyOf = (list: readonly VrNoticeEntry[]) => list.map(e => e.key).join('\u0002')

  function placePanel(): void {
    panel.mesh.position.set(0, panelFloor + PANEL_HEIGHT_M / 2, 0)
  }
  placePanel()

  /** Opens the panel on a wording met in VR for the first time, at its
   *  first page, and remembers every such wording on the globes as met.
   *  Says whether it opened. */
  function openOnFirstSight(): boolean {
    if (!seen || !shownNow || missing || entries.length === 0) return false
    const unseen = entries.filter(entry => entry.fresh && !seen.has(entry.wordingKey))
    if (unseen.length === 0) return false
    seen.mark(unseen.map(entry => entry.wordingKey))
    open = true
    page = noticePanelStarts(panel.ctx, entries)[entries.indexOf(unseen[0]!)] ?? 0
    return true
  }

  function render(): void {
    const showing = entries.length > 0 && !missing
    if (!showing) open = false
    if (!open) page = 0
    bar.mesh.visible = showing
    panel.mesh.visible = showing && open
    const key = keyOf(entries)
    if (showing && drawnBar !== `${key}\u0003${open}`) {
      const used = Math.min(BAR_CANVAS_H, drawNoticeBar(bar.ctx, entries, open))
      // Show the top `used` pixels: the canvas's top is the texture's
      // v = 1.
      bar.texture.repeat.set(1, used / BAR_CANVAS_H)
      bar.texture.offset.set(0, 1 - used / BAR_CANVAS_H)
      bar.texture.needsUpdate = true
      barHeightM = used / BAR_PX_PER_M
      bar.mesh.scale.y = used / BAR_CANVAS_H
      bar.mesh.position.set(0, -(hudHeight / 2 + GAP + barHeightM / 2), 0)
      drawnBar = `${key}\u0003${open}`
    }
    const panelKey = `${key}\u0003${page}`
    if (showing && open && drawnPanel !== panelKey) {
      pageCount = drawNoticePanel(panel.ctx, entries, page)
      panel.texture.needsUpdate = true
      drawnPanel = panelKey
    }
  }

  return {
    bar: bar.mesh,
    panel: panel.mesh,
    setEntries(next, dataMissing, shown = true) {
      if (next === entries && dataMissing === missing && shown === shownNow) return
      const changed = keyOf(next) !== keyOf(entries)
      const missingChanged = dataMissing !== missing
      entries = next
      missing = dataMissing
      shownNow = shown
      // Reworded or different notices start again at the first page.
      if (changed) page = 0
      // Checked on every new list, not only a redrawn one: a wording
      // still on a picture that lingers draws the same as one whose own
      // dataset has come.
      const opened = openOnFirstSight()
      if (changed || missingChanged || opened) render()
    },
    toggle() {
      if (entries.length === 0 || missing) return
      open = !open
      render()
    },
    advance() {
      if (!open) return
      if (page < pageCount - 1) page++
      else open = false
      render()
    },
    isOpen: () => open,
    targets() {
      targetList.length = 0
      if (bar.mesh.visible) targetList.push(bar.mesh)
      if (panel.mesh.visible) targetList.push(panel.mesh)
      return targetList
    },
    dropBelowHud: () => (bar.mesh.visible ? GAP + barHeightM + BELOW_BAR_MARGIN : 0),
    setPanelFloor(y) {
      panelFloor = Math.max(hudHeight / 2 + GAP, y)
      placePanel()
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

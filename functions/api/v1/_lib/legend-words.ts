// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * What a dataset's colors mean, in words, so Orbit can say it
 * (`docs/ORBIT_EVERYWHERE_PLAN.md`, step 3).
 *
 * A dataset with a `color_scale` is described from its numbers, and one
 * with a `legend_description` in its publisher's words. One with only a
 * picture of a legend is not described: the model Orbit runs on got
 * 4 of 10 such pictures wrong, sure of itself each time, so it is never
 * asked to read one here. Orbit then says that it can't tell, and points
 * to the legend. Nothing here names a dataset, so it works the same on
 * every node.
 */

import { buildColorScaleLut, lumaToValue, parseColorScale, readCode } from '../../../../src/types/color-scale'
import { toDisplayUnits } from '../../../../src/types/unit-scale'
import type { DatasetRow } from './catalog-store'
import { exhibitVerbatim } from './exhibit-text'

export const LEGEND_TEXT_MAX = 700

/** A plain name for a color, for the ends and steps of a scale. */
export function colorName(r: number, g: number, b: number): string {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const light = (max + min) / 510
  const spread = max - min
  // A faint tint of white: a diverging scale's middle has one on each side.
  if (light > 0.85 && spread >= 8 && spread < 32) return 'white'
  if (spread < 24) return light > 0.93 ? 'white' : light > 0.7 ? 'light gray' : light > 0.35 ? 'gray' : light > 0.1 ? 'dark gray' : 'black'
  const sixth = max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4
  const hue = sixth * 60
  const name =
    hue < 15 || hue >= 335 ? 'red' : hue < (light > 0.6 ? 38 : 45) ? 'orange' : hue < 70 ? 'yellow' : hue < 165 ? 'green' : hue < 200 ? 'cyan' : hue < 255 ? 'blue' : hue < 290 ? 'purple' : 'magenta'
  if (name === 'red' && light > 0.7) return 'pink'
  if (name === 'orange' && light < 0.38) return light < 0.2 ? 'dark brown' : 'brown'
  if (name === 'orange' && spread < 90 && light < 0.78) return 'tan'
  return light > (name === 'orange' ? 0.78 : 0.82) ? `pale ${name}` : light < 0.28 ? `dark ${name}` : name
}

/** In a smooth ramp, a range narrower than this many codes joins its
 *  neighbor, so the slivers between two names are not listed. */
const MIN_RUN = 6
/** With more of the data's codes than this under a neighbor's name, the
 *  list would be wrong. */
const MAX_HIDDEN = 0.15
/** Fewer codes than this carry too little to name ranges from. */
const MIN_CODES = 16
/** A jump between two neighboring codes that is a step, not a ramp. */
const HARD_STEP = 48
// A unit and not a sentence: a publisher writes it, and it goes where the
// model is told to repeat what it reads.
const UNITS = /^(?!.*\.\s)[\p{L}\p{N}\p{No} %°/^*.()·⋅×⁻−–_#-]{1,24}$/u

interface Run {
  start: number
  name: string
}

/** What each color means, for a dataset that carries its scale as numbers:
 *  read from the numbers, so nobody has to look at a picture. The units
 *  are the ones the color bar shows (`toDisplayUnits`), and the ends and
 *  the clear part say what the readout says of them (`readCode`): an end
 *  color holds everything past it, and clear can be no data. Null when the
 *  scale is unusable. */
export function describeColorScale(raw: string | null | undefined): string | null {
  const parsed = parseColorScale(raw)
  if (!parsed) return null
  const scale = toDisplayUnits(parsed)
  if (scale.units && !UNITS.test(scale.units)) return null
  const lut = buildColorScaleLut(scale)
  const from = scale.dataMinLuma ?? 0
  if (256 - from < MIN_CODES) return null
  const rgb = (code: number): [number, number, number] => [lut[code * 4], lut[code * 4 + 1], lut[code * 4 + 2]]
  const clear = (code: number): boolean => lut[code * 4 + 3] === 0
  const jump = (code: number): boolean =>
    clear(code) !== clear(code - 1) || rgb(code).reduce((sum, c, i) => sum + Math.abs(c - rgb(code - 1)[i]), 0) > HARD_STEP

  const found: Run[] = []
  for (let code = from; code < 256; code++) {
    const name = clear(code) ? 'clear' : colorName(...rgb(code))
    if (found.at(-1)?.name !== name) found.push({ start: code, name })
  }
  const runs: Run[] = []
  let hidden = 0
  let carried: number | null = null
  found.forEach((run, i) => {
    const next = found[i + 1]
    const end = next?.start ?? 256
    const start = carried ?? run.start
    carried = null
    // Clear is never given a color's name or the reverse, and a narrow
    // class with a step on both sides is the publisher's own.
    const own = run.name === 'clear' || ((run.start === from || jump(run.start)) && (!next || jump(end)) && end - run.start > 1)
    if (end - run.start < MIN_RUN && !own) {
      if (next && next.name !== 'clear') {
        hidden += end - run.start
        carried = start
        return
      }
      if (runs.length > 0 && runs.at(-1)!.name !== 'clear') {
        hidden += end - run.start
        return
      }
    }
    if (runs.at(-1)?.name !== run.name) runs.push({ start, name: run.name })
  })
  if (hidden > MAX_HIDDEN * (256 - from) || runs.every(run => run.name === 'clear')) return null

  // Enough places to tell the colors apart whatever the scale starts at:
  // two digits turned 1000 to 1040 hPa into "1000 to 1000".
  const places = Math.min(20, Math.max(0, 2 - Math.floor(Math.log10(Math.abs(scale.vmax - scale.vmin)))))
  const value = (code: number): string => {
    const exact = code <= from ? scale.vmin : code >= 255 ? scale.vmax : null
    return String(exact === null ? Number(lumaToValue(code, scale).toFixed(places)) : Number(exact.toPrecision(6)))
  }
  const [lower, higher] = scale.vmax > scale.vmin ? ['below', 'above'] : ['above', 'below']
  const luma = (code: number): number => rgb(code).reduce((sum, c, i) => sum + c * [0.299, 0.587, 0.114][i], 0) / 255
  const named = runs.map((run, i) => {
    const end = runs[i + 1]?.start ?? 255
    const first = i === 0
    const last = i === runs.length - 1
    if (run.name === 'clear' && first) return `clear: ${lower} ${value(end)}, or no data`
    const lumas = Array.from({ length: (last ? 256 : end) - run.start }, (_, k) => luma(run.start + k))
    const change = lumas.at(-1)! - lumas[0]
    const middle = lumas[Math.floor(lumas.length / 2)] - lumas[0]
    // All the way along: a color that is flat after a short fade does not run.
    const runsOn = Math.abs(change) > 0.12 && middle / change > 0.2 && middle / change < 0.8 && lumas.every((l, k) => k === 0 || (l - lumas[k - 1]) * change >= -0.002)
    const darker = runsOn && change < 0
    const lighter = runsOn && change > 0
    // "orange: 73 to 245" alone would say that every orange is the same.
    const shade = run.name !== 'clear' && (darker || lighter) ? ` (${darker === (higher === 'above') ? 'darker' : 'lighter'} is higher)` : ''
    const range =
      first && last ? `${value(run.start)}${readCode(from, scale).clipped ? ` or ${lower}` : ''} to ${value(end)} or ${higher}`
      : last ? `${value(run.start)} and ${higher}`
      : first && readCode(from, scale).clipped ? `${value(end)} and ${lower}`
      : `${value(run.start)} to ${value(end)}`
    return `${run.name}${shade}: ${range}`
  })
  const notes = [
    runs.slice(1).some(run => !jump(run.start)) ? 'The colors blend, so these numbers are approximate.' : '',
    runs[0].name === 'clear' ? 'Clear means nothing is drawn there, or no data, so it does not show that a place is safe.'
    : from > 0 ? 'Places with no data are clear.'
    : 'The lowest color can also mean no data.',
    runs.slice(1).some(run => run.name === 'clear') ? 'Nothing is drawn where a value falls in a clear range.' : '',
  ].filter(Boolean)
  const units = !scale.units || scale.units === '1' ? '' : /^index$/i.test(scale.units) ? ', as an index' : `, in ${scale.units}`
  const text = `What each color means${units}. ${named.join('. ')}. ${notes.join(' ')}`
  return text.length <= LEGEND_TEXT_MAX ? text : null
}

/** What is known about a dataset's colors. `written` is a person's
 *  description of the legend, which may come from any publisher. `unread` is a legend that is
 *  only a picture, or a scale that could not be put into words; `none` is
 *  a dataset without either. */
export type Legend = { kind: 'text'; text: string } | { kind: 'written'; text: string } | { kind: 'unread' } | { kind: 'none' }

export function legendOf(row: Pick<DatasetRow, 'legend_ref' | 'legend_description' | 'color_scale'>): Legend {
  // The numbers first: they are what draws the colors on the globe.
  const text = describeColorScale(row.color_scale)
  if (text) return { kind: 'text', text }
  // Not read as markup: "> 50" and "- 5 to 0" would lose their signs.
  const written = exhibitVerbatim(row.legend_description ?? '').replace(/\s+/g, ' ').trim()
  return written ? { kind: 'written', text: written } : { kind: row.legend_ref || parseColorScale(row.color_scale) ? 'unread' : 'none' }
}

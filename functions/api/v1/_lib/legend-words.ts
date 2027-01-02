// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * What a dataset's colors mean, in words, so Orbit can say it
 * (`docs/ORBIT_EVERYWHERE_PLAN.md`, step 3).
 *
 * A dataset with a `color_scale` is described from its numbers. One with
 * only a picture of a legend is not described: the model Orbit runs on got
 * 4 of 10 such pictures wrong, sure of itself each time, so it is never
 * asked to read one here. Orbit then says that it can't tell, and points
 * to the legend. Nothing here names a dataset, so it works the same on
 * every node.
 */

import { buildColorScaleLut, lumaToValue, parseColorScale } from '../../../../src/types/color-scale'
import type { DatasetRow } from './catalog-store'

export const LEGEND_TEXT_MAX = 700

/** A plain name for a color, for the ends and steps of a scale. */
export function colorName(r: number, g: number, b: number): string {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const light = (max + min) / 510
  const spread = max - min
  if (spread < 24) return light > 0.93 ? 'white' : light > 0.7 ? 'light gray' : light > 0.35 ? 'gray' : light > 0.1 ? 'dark gray' : 'black'
  const sixth = max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4
  const hue = sixth * 60
  const name =
    hue < 15 || hue >= 335 ? 'red' : hue < 45 ? 'orange' : hue < 70 ? 'yellow' : hue < 165 ? 'green' : hue < 200 ? 'cyan' : hue < 255 ? 'blue' : hue < 290 ? 'purple' : 'magenta'
  if (name === 'orange' && light < 0.38) return light < 0.2 ? 'dark brown' : 'brown'
  return light > 0.82 ? `pale ${name}` : light < 0.28 ? `dark ${name}` : name
}

/** Ranges narrower than this many codes join their neighbor, so a smooth
 *  ramp does not list the slivers between two names. */
const MIN_RUN = 6
/** With more of the data's codes than this under a neighbor's name, the
 *  list would be wrong: a scale of many thin stripes, or one with only a
 *  few codes. */
const MAX_HIDDEN = 0.15
// A unit and not a sentence: a publisher writes it, and it goes where the
// model is told to repeat what it reads.
const UNITS = /^[\p{L}\p{N}\p{No} %°/^*.()·⋅×⁻−-]{1,24}$/u

/** The same for a dataset that carries its scale as numbers: read from
 *  the numbers, so nobody has to look at a picture. Values keep the units
 *  the publisher gave. Null when the scale is unusable. */
export function describeColorScale(raw: string | null | undefined): string | null {
  const scale = parseColorScale(raw)
  if (!scale || (scale.units && !UNITS.test(scale.units))) return null
  const lut = buildColorScaleLut(scale)
  const from = scale.dataMinLuma ?? 0
  const runs: Array<{ start: number; name: string }> = []
  let hidden = 0
  for (let code = from; code <= 256; code++) {
    const name = code > 255 ? '' : lut[code * 4 + 3] === 0 ? 'clear' : colorName(lut[code * 4], lut[code * 4 + 1], lut[code * 4 + 2])
    const last = runs.at(-1)
    if (last?.name === name) continue
    let start = code
    if (last && code - last.start < MIN_RUN && (runs.length > 1 || name)) {
      hidden += code - last.start
      runs.pop()
      // A sliver at the top joins the range below it, others the next.
      if (name) start = last.start
    }
    if (name && runs.at(-1)?.name !== name) runs.push({ start, name })
  }
  if (hidden > MAX_HIDDEN * (256 - from) || runs.every(run => run.name === 'clear')) return null
  // Enough places to tell the colors apart whatever the scale starts at:
  // two digits turned 1000 to 1040 hPa into "1000 to 1000".
  const places = Math.min(20, Math.max(0, 2 - Math.floor(Math.log10(Math.abs(scale.vmax - scale.vmin)))))
  const value = (code: number): string =>
    code <= from ? String(scale.vmin) : code >= 255 ? String(scale.vmax) : String(Number(lumaToValue(code, scale).toFixed(places)))
  const units = scale.units && scale.units !== '1' ? `, in ${scale.units}` : ''
  const named = runs.map((run, i) => `${run.name}: ${value(run.start)} to ${value(runs[i + 1]?.start ?? 255)}`)
  const text = `What each color means${units}. ${named.join('. ')}.${runs.some(run => run.name === 'clear') ? ' Clear means nothing is drawn there.' : ''}`
  return text.length <= LEGEND_TEXT_MAX ? text : null
}

/** What is known about a dataset's colors. `unread` is a legend that is
 *  only a picture; `none` is a dataset without one. */
export type Legend = { kind: 'text'; text: string } | { kind: 'unread' } | { kind: 'none' }

export function legendOf(row: Pick<DatasetRow, 'legend_ref' | 'color_scale'>): Legend {
  const text = describeColorScale(row.color_scale)
  return text ? { kind: 'text', text } : { kind: row.legend_ref ? 'unread' : 'none' }
}

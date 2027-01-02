// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * What this site's own chat may send Orbit beyond what any listed place
 * can (`docs/ORBIT_EVERYWHERE_PLAN.md`, step 4): the page's language, how
 * to pitch an answer, where the globe is turned and a 3D layer's scale.
 *
 * Every field is a number or a name from a fixed list, so a page still
 * cannot write instructions. A program that fakes this site's `Origin`
 * gains a longer question and answer, within an address's daily cap.
 */

import { volumeScaleText } from '../../../../src/utils/volumeScaleText'
import type { MapViewVolume } from '../../../../src/types'

export const OWN_QUESTION_MAX = 800
export const OWN_ANSWER_MAX = 1400

/** How to pitch an answer, and the most words it may take. */
const LEVELS = {
  'young-learner': { length: 70, style: ' Write for a curious 10-year-old: short sentences and everyday words, and explain any science word you need.' },
  general: { length: 100, style: '' },
  'in-depth': { length: 150, style: ' Write for a curious adult: say how and why it happens, and explain each technical term the first time.' },
  expert: { length: 150, style: ' Write for a scientist: use exact terms without explaining them, and say what the data can and cannot show only where its description or notice says so.' },
} as const
type Level = keyof typeof LEVELS

export interface OwnContext {
  /** The page's language in English, such as "Spanish", or '' for English. */
  language: string
  level: Level
  view: { latitude: number; longitude: number; zoom: number } | null
  volume: MapViewVolume | null
}

const rec = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {})
const num = (value: unknown): number => (typeof value === 'number' ? value : NaN)

const LOCALE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/
/** A language's English name, or '' for English or one nobody knows. */
function languageName(value: unknown): string {
  if (typeof value !== 'string' || !LOCALE.test(value) || /^en\b/i.test(value)) return ''
  try {
    return new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(value) ?? ''
  } catch {
    return ''
  }
}

/** Anything missing or wrong is left out, never refused: the question
 *  matters more than its setting. */
export function parseOwn(body: Record<string, unknown>): OwnContext {
  const view = rec(body.view)
  const [latitude, longitude, zoom] = [num(view.latitude), num(view.longitude), num(view.zoom)]
  const volume = rec(body.volume)
  const numbers = ['exaggeration', 'bottomM', 'topM', 'opacityGain', 'terrainFactor'] as const
  return {
    language: languageName(body.language),
    level: typeof body.level === 'string' && Object.hasOwn(LEVELS, body.level) ? (body.level as Level) : 'general',
    view: Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && zoom >= 0 && zoom <= 30 ? { latitude, longitude, zoom } : null,
    volume: numbers.every(key => Math.abs(num(volume[key])) <= 1e7)
      ? ({ ...Object.fromEntries(numbers.map(key => [key, volume[key]])), lifted: volume.lifted === true } as unknown as MapViewVolume)
      : null,
  }
}

const degrees = (value: number, positive: string, negative: string): string => `${Math.abs(value).toFixed(1)} ${value >= 0 ? positive : negative}`

/** The parts of the prompt these become. For any other place, the length
 *  it always had and nothing more. */
export function ownLines(own: OwnContext | null): { length: number; style: string; facts: string } {
  if (!own) return { length: 60, style: '', facts: '' }
  const { length, style } = LEVELS[own.level]
  const facts = [
    "YOU CAN'T SEE the globe or the page. You are only told which dataset is on it, its date and where they are looking. Say that if they ask whether you can see.",
    own.view
      ? `LOOKING AT: the middle of their view is ${degrees(own.view.latitude, 'north', 'south')}, ${degrees(own.view.longitude, 'east', 'west')}, ${own.view.zoom < 3 ? 'with the whole globe in sight' : own.view.zoom < 6 ? 'zoomed in to a region' : 'zoomed in close'}.`
      : '',
    own.volume ? volumeScaleText(own.volume) : '',
  ].filter(Boolean)
  return {
    length,
    style: `${own.language ? ` The page is in ${own.language}: answer in ${own.language}, unless they write in another language.` : ''}${style}`,
    facts: `${facts.join('\n')}\n`,
  }
}

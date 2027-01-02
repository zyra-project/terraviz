// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Asks this node's own AI, the one behind `/api`, on behalf of the chat
 * (`docs/ORBIT_EVERYWHERE_PLAN.md`, step 4).
 *
 * The server writes the instructions, so this sends facts only: the
 * question, what is on the globe, and what this globe can do. It gets
 * back words and at most one act, and turns the act into the actions the
 * chat already knows how to show. Somebody who connected their own AI
 * does not come here: `docentService` writes that one's instructions.
 */

import type { ChatAction, ChatMessage, Dataset, DocentConfig, MapViewContext } from '../types'
import { analysisAvailability, analysisChip, executeFindExtremum, executeProbeValue, executeSummarizeRegion, measurementActions } from './docentAnalysisTools'
import { isOrbitRefusal } from './orbitAvailability'
import { resolveRegion, boundsToGeoJSON, type RegionEntry } from '../data/regions'
import { resolveFrameQuery } from '../utils/frames'
import { getLocale, t } from '../i18n'
import { logger } from '../utils/logger'

const ASK_URL = '/api/v1/orbit/ask'
/** The name feedback and telemetry record for the built-in AI, and the
 *  one `/api/models` lists. */
export const BUILT_IN_MODEL = 'llama-4-scout'
/** The server's own limit for this site's chat (`orbit-own.ts`). */
export const BUILT_IN_QUESTION_MAX = 800
const HISTORY_ANSWER_MAX = 1400
const TIMEOUT_MS = 45_000

const IS_TAURI = typeof window !== 'undefined' && '__TAURI__' in window

/** Whether an API address means this node's own AI. The desktop app has
 *  no server of its own, so there it never does. */
export function isBuiltInAi(apiUrl: string): boolean {
  if (IS_TAURI || typeof window === 'undefined' || !apiUrl) return false
  try {
    const url = new URL(apiUrl, window.location.origin)
    return url.origin === window.location.origin && url.pathname.replace(/\/+$/, '') === '/api'
  } catch {
    return false
  }
}

/** The model that answers under these settings. The built-in AI ignores
 *  the one a visitor saved for another. */
export function modelInUse(config: Pick<DocentConfig, 'apiUrl' | 'model'>): string {
  return isBuiltInAi(config.apiUrl) ? BUILT_IN_MODEL : config.model
}

export interface OrbitTurn {
  question: string
  history: ChatMessage[]
  datasets: Dataset[]
  current: Dataset | null
  level: string
  view: MapViewContext | null
  /** The date label on screen, which a reading is quoted with. Asked for
   *  when the reading is taken: a video moves on while the AI thinks. */
  timeLabel: () => string | null
}

export type OrbitOutcome =
  | { kind: 'answer'; text: string; actions: ChatAction[]; eventId: string | null }
  /** The node turned Orbit off. */
  | { kind: 'refused' }
  /** No answer: the caller uses the local engine. */
  | { kind: 'none'; spent: boolean }

interface Act {
  type: string
  dataset?: { id: string }
  event?: { id: string }
  name?: string
  latitude?: number
  longitude?: number
  time?: string
  how?: string
}
interface Reply {
  answer: string | null
  act: Act | null
  suggestions?: Array<{ id: string }>
  fallback: string | null
  fixed: string | null
}

/** Up to two earlier turns the AI answered. One the local engine wrote is
 *  left out: it ends in a line about the AI being away. */
function earlierTurns(history: ChatMessage[]): Array<{ question: string; answer: string }> {
  const turns: Array<{ question: string; answer: string }> = []
  for (let i = 1; i < history.length; i++) {
    const [asked, replied] = [history[i - 1], history[i]]
    if (asked.role !== 'user' || replied.role !== 'docent' || replied.offline || replied.llmContext?.fallback) continue
    const answer = replied.text.replace(/\[\[LOAD:[^\]]*\]\]/g, ' ').trim()
    if (asked.text && answer) turns.push({ question: asked.text.slice(0, BUILT_IN_QUESTION_MAX), answer: answer.slice(0, HISTORY_ANSWER_MAX) })
  }
  return turns.slice(-2)
}

/** One frame of a dataset that the chat loaded is on the globe under an id
 *  of its own (`loadFrameFromChat` in `main.ts`), with no date. This is
 *  the dataset it came from, and the frame's date. */
function onGlobe(turn: OrbitTurn): { id: string; time?: string; frameOf?: Dataset } | null {
  if (!turn.current) return null
  const [id, index] = turn.current.id.split('#frame=')
  if (index === undefined) return { id, time: turn.view?.shownAt }
  const frameOf = turn.datasets.find(d => d.id === id)
  return { id, time: (frameOf && resolveFrameQuery(frameOf, index)?.timestamp) ?? undefined, frameOf }
}

function requestBody(turn: OrbitTurn): Record<string, unknown> {
  const { view } = turn
  const shown = onGlobe(turn)
  const offered = turn.history.at(-1)?.actions?.filter(a => a.type === 'load-dataset').at(0)
  return {
    question: turn.question.slice(0, BUILT_IN_QUESTION_MAX),
    history: earlierTurns(turn.history),
    can: ['offer', 'place', 'time', 'labels', 'unlabel', 'event', ...(analysisAvailability().available ? ['measure'] : [])],
    language: getLocale(),
    level: turn.level,
    ...(shown ? { dataset: shown.id } : {}),
    ...(shown?.time ? { time: new Date(shown.time).toISOString() } : {}),
    ...(offered?.type === 'load-dataset' ? { offered: offered.datasetId } : {}),
    ...(view ? { view: { latitude: view.center.lat, longitude: view.center.lng, zoom: view.zoom } } : {}),
    ...(view?.volume ? { volume: view.volume } : {}),
  }
}

/** How far outside a region's box the AI's middle of it may be. */
const REGION_SLACK_DEG = 5

/** The box for the place it named, unless it put the place somewhere
 *  else: "Georgia" is a state here and a country there. It may leave the
 *  coordinates of a place it named at 0. */
function regionOf({ name, latitude: lat, longitude: lon }: Act): RegionEntry | null {
  const region = name ? resolveRegion(name) : null
  if (!region || typeof lat !== 'number' || typeof lon !== 'number' || (lat === 0 && lon === 0)) return region
  const [west, south, east, north] = region.bounds
  const span = (east - west + 360) % 360 || 360
  const along = (lon - west + REGION_SLACK_DEG + 720) % 360
  const inside = lat >= south - REGION_SLACK_DEG && lat <= north + REGION_SLACK_DEG && along <= span + 2 * REGION_SLACK_DEG
  return inside ? region : null
}

/** The reading it asked for, taken here from the frame on screen. Its own
 *  words are never used: they were written before anything was read. The
 *  value is in the text as well as on the card, since a voice says only
 *  the text. */
function takeReading(act: Act, turn: OrbitTurn): { text: string; actions: ChatAction[] } {
  const timeLabel = turn.timeLabel()
  const name = act.name ?? ''
  const region = regionOf(act)?.name
  const box = region ? ` ${t('chat.orbit.reading.roughBox', { place: region })}` : ''
  /** Somebody can put another dataset on the globe while the AI thinks. */
  const moved = (read: { datasetId?: string }): boolean => read.datasetId !== undefined && read.datasetId !== turn.current?.id
  const missed = { text: t('chat.orbit.missed'), actions: [] }
  const args = region ? { region_name: region } : {}
  const whole = act.how === 'average' || (act.how === 'here' && region)

  if (act.how === 'highest' || act.how === 'lowest') {
    // Searching the whole dataset would answer a question nobody asked.
    if (name && !region) return { text: t('chat.orbit.reading.unknownArea', { place: name }), actions: [] }
    const found = executeFindExtremum({ kind: act.how === 'lowest' ? 'min' : 'max', ...args }, timeLabel)
    if (moved(found)) return missed
    if (!found.ok) return { text: t('chat.orbit.reading.none'), actions: [] }
    const text = t(act.how === 'lowest' ? 'chat.orbit.reading.lowest' : 'chat.orbit.reading.highest', { value: found.valueText ?? '' })
    return { text: text + box, actions: [...measurementActions(found), ...analysisChip(found.scope)] }
  }
  if (whole && (region || !name)) {
    const mean = executeSummarizeRegion(args, timeLabel)
    if (moved(mean)) return missed
    if (!mean.ok) return { text: t('chat.orbit.reading.none'), actions: [] }
    const text = `${t('chat.orbit.reading.average', { value: mean.meanText ?? '' })}${mean.caveat ? ` ${t('chat.orbit.reading.partial')}` : ''}`
    return { text: text + box, actions: [...measurementActions(mean), ...analysisChip(mean.scope)] }
  }
  const spot = executeProbeValue({ lat: act.latitude, lon: act.longitude }, timeLabel)
  if (moved(spot)) return missed
  if (!spot.ok || spot.noData) return { text: t('chat.orbit.reading.none'), actions: [] }
  return {
    text: t(act.how === 'average' ? 'chat.orbit.reading.onePoint' : 'chat.orbit.reading.taken', { place: name, value: spot.valueText ?? '' }),
    actions: measurementActions(spot),
  }
}

function offer(dataset: Dataset, time: string | undefined): ChatAction[] {
  const frame = time ? resolveFrameQuery(dataset, time) : null
  if (time && frame) return [{ type: 'load-frame', datasetId: dataset.id, datasetTitle: dataset.title, frameQuery: time, displayName: frame.displayName }]
  return [
    { type: 'load-dataset', datasetId: dataset.id, datasetTitle: dataset.title },
    // Held by the chat until the dataset is on the globe.
    ...(time ? [{ type: 'set-time' as const, isoDate: time }] : []),
  ]
}

function goTo(act: Act): ChatAction[] {
  const region = regionOf(act)
  if (region) {
    return [
      { type: 'highlight-region', geojson: boundsToGeoJSON(region.bounds, region.name), label: region.name },
      { type: 'fit-bounds', bounds: region.bounds, label: region.name },
    ]
  }
  if (typeof act.latitude !== 'number' || typeof act.longitude !== 'number') return []
  return [
    { type: 'fly-to', lat: act.latitude, lon: act.longitude },
    { type: 'add-marker', lat: act.latitude, lng: act.longitude, ...(act.name ? { label: act.name } : {}) },
  ]
}

function toOutcome(reply: Reply & { answer: string }, turn: OrbitTurn): OrbitOutcome {
  const byId = (id: string | undefined): Dataset | undefined => turn.datasets.find(d => d.id === id)
  const { act } = reply
  const dataset = byId(act?.dataset?.id)
  // Plain text by contract, so anything shaped like a marker the chat
  // acts on is somebody's trick.
  let text = reply.answer.replace(/<+[^<>]*:[^<>]*>+|\[\[[^\]]*\]\]/g, ' ').trim()
  if (reply.fixed === 'off_topic') text = t('chat.orbit.offTopic')
  if (reply.fixed === 'missed') text = t('chat.orbit.missed')
  if (reply.fixed === 'offer' && dataset) text = t('chat.orbit.offer', { title: dataset.title })

  const actions: ChatAction[] = []
  let suggestions = 2
  switch (act?.type) {
    case 'offer':
      if (dataset) actions.push(...offer(dataset, act.time))
      break
    case 'place':
      actions.push(...goTo(act))
      break
    case 'time':
      if (act.time) {
        // A single frame is a still picture, so another date is another
        // frame, behind a button.
        const from = onGlobe(turn)?.frameOf
        if (from) text = t('chat.orbit.offer', { title: from.title })
        actions.push(...(from ? offer(from, act.time) : [{ type: 'set-time' as const, isoDate: act.time }]))
      }
      break
    case 'labels':
    case 'unlabel':
      actions.push({ type: 'toggle-labels', visible: act.type === 'labels' })
      break
    case 'measure': {
      const reading = takeReading(act, turn)
      text = reading.text
      actions.push(...reading.actions)
      suggestions = 1
      break
    }
  }
  // The chat holds a camera move or a seek behind any Load button, which
  // is right only when the button is for the dataset it belongs to.
  const waits = act !== null && (act.time || ['place', 'labels', 'unlabel', 'event'].includes(act.type))
  if (!waits) {
    for (const { id } of (reply.suggestions ?? []).slice(0, suggestions)) {
      const other = byId(id)
      if (other) actions.push({ type: 'load-dataset', datasetId: other.id, datasetTitle: other.title })
    }
  }
  return { kind: 'answer', text, actions, eventId: act?.type === 'event' ? act.event?.id ?? null : null }
}

export async function askOrbit(turn: OrbitTurn): Promise<OrbitOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(ASK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody(turn)),
      signal: controller.signal,
    })
    const reply = (await res.json()) as Reply
    if (isOrbitRefusal(res.status, reply)) return { kind: 'refused' }
    if (!res.ok || typeof reply.answer !== 'string' || !reply.answer) {
      logger.warn('[Orbit] no answer:', res.ok ? reply.fallback : res.status)
      return { kind: 'none', spent: reply.fallback === 'quota_exhausted' || reply.fallback === 'daily_limit' }
    }
    return toOutcome({ ...reply, answer: reply.answer }, turn)
  } catch (err) {
    logger.warn('[Orbit] the request failed:', err)
    return { kind: 'none', spent: false }
  } finally {
    clearTimeout(timer)
  }
}

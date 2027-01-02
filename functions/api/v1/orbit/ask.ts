// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * POST /api/v1/orbit/ask — one answer from this node's Orbit, for a
 * place an admin listed (`docs/ORBIT_EVERYWHERE_PLAN.md`).
 *
 * **Who may ask.** With `Authorization: Bearer <key>`, a server or a
 * script whose key is on the list. Without it, a page whose `Origin` is
 * on the list. Nobody else, this site's own pages included: its chat
 * has its own path until it moves here. A key gets no CORS headers, so a
 * browser cannot read an answer to one: a key in a page is a key anyone
 * can copy.
 *
 * Body: `{ question, dataset?, time?, offered?, history?, can?, visitor? }`.
 *   - `question`: at most 300 characters.
 *   - `dataset`: the id on the globe now. `offered`: the id in the last
 *     `offer`, so "yes" can load it.
 *   - `time`: the moment that dataset is showing, in UTC, as `2005-08-28`
 *     or `2005-08-28T12:00:00Z`. Used only with a `dataset`, but
 *     refused when it is not a date.
 *   - `history`: up to two earlier `{ question, answer }`, oldest first.
 *   - `can`: what this globe can do, from `offer load face north south
 *     earth spin still play pause`. Left out, `offer` and `load`. An act
 *     not in it is never returned, and a name this node does not know is
 *     ignored.
 *   - `visitor`: from a place with a key, a random tag it makes up for
 *     one visitor (at most 64 letters, digits, `-` and `_`), so one person
 *     cannot use up the place's day. Never a name, an address or an
 *     account id. It is counted in memory and never stored.
 *
 * 200 `{ answer, mood, act, suggestions, fallback }`:
 *   - `answer`: a few sentences of plain text, to be shown as text and
 *     never as markup, or null when `fallback` is set.
 *   - `mood`: `plain happy excited surprised solemn unsure yes no`.
 *   - `act`: null, or the one thing to do: `{ type, dataset: { id,
 *     title } }` for `load` and `offer`, `{ type: 'face', latitude,
 *     longitude }`, or `{ type }`. A dataset is always in this node's
 *     public catalog and one a globe may show. If it carries an operator's
 *     data notice, `dataset.notice` is `{ label, text }` and the place
 *     must show it with the data.
 *   - `fallback`: null, or why there is no answer: `daily_limit` (this
 *     place's; each answer under way sets 300 neurons aside, so near the
 *     limit it can clear again within seconds), `quota_exhausted` (the node's AI allowance) or
 *     `unavailable`. `suggestions` then holds up to two `{ id, title,
 *     notice? }` found by matching words, without the AI.
 *
 * The whole reply is under 16,384 bytes, the most a Second Life script can
 * take. Changes to it only add: a place treats a `mood` it does not know
 * as `plain`, an `act` it does not know as null, a `fallback` it does not
 * know as `unavailable`, and ignores any other new field.
 *
 * Errors are `{ error, message }`: 400 `invalid_request`, 401
 * `invalid_key`, 403 `place_not_listed`, `place_off` or
 * `feature_disabled` (Orbit is off on this node), 413, 415, 429
 * `rate_limited` with `retryAfter` in seconds, 503 `unavailable` when the list cannot be read.
 *
 * Nothing about a question is stored or logged. Two counts per place per
 * day are (`orbit_usage`).
 */

import type { CatalogEnv } from '../_lib/env'
import { isOrbitEnabled, orbitDisabledResponse } from '../../_lib/orbit-gate'
import { makeRateLimiter } from '../../_lib/client-rate-key'
import { readBounded } from '../../_lib/read-bounded'
import { extractModelText } from '../../_lib/workers-ai-text'
import { isWorkersAiQuotaError } from '../../_lib/workers-ai-error'
import { exhibitList } from '../_lib/exhibit-reads'
import { serializeDataNotice } from '../_lib/dataset-serializer'
import { legendOf } from '../_lib/legend-words'
import { searchDatasets } from '../_lib/search-datasets'
import {
  holdBudget,
  isMissingOrbitPlaces,
  placeByKey,
  placeByOrigin,
  settleBudget,
  utcDay,
  type AskingPlace,
} from '../_lib/orbit-places-store'
import {
  buildPrompt,
  checkReply,
  CRISIS,
  DANGER,
  FOUND_MAX,
  historyMessages,
  inCrisis,
  inDanger,
  matchByWords,
  oneLine,
  parseQuestion,
  replySchema,
  type FoundDataset,
  type OrbitQuestion,
  type OrbitReply,
} from '../_lib/orbit-ask'
import { ORBIT_ASK_HOLD } from '../../../../src/types/orbit-places'

const MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct'
/** What the model charges for a token read and a token written, and about
 *  what the search's embedding costs, in neurons
 *  (developers.cloudflare.com/workers-ai/platform/pricing). */
const NEURONS_IN = 0.024546
const NEURONS_OUT = 0.077273
const NEURONS_SEARCH = 0.1
const MAX_TOKENS = 260
/** The longest body a question with two earlier turns needs, in a script
 *  that takes three bytes a character. */
export const MAX_BODY_BYTES = 12_000

/**
 * How fast one visitor may ask: a listed page's by address, a keyed
 * place's by the tag it sends. The hour keeps one person from using up a
 * place's day at the minute's pace. A keyed place is also paced as a
 * whole, since its requests share an address. The hour is high enough for
 * a class behind one address. All in memory and per isolate, so these slow a
 * caller down; the daily limit is the bound.
 */
export const VISITOR_MINUTE_LIMIT = 20
export const VISITOR_HOUR_LIMIT = 120
export const KEY_RATE_LIMIT = 60
const visitorMinute = makeRateLimiter(VISITOR_MINUTE_LIMIT)
const visitorHour = makeRateLimiter(VISITOR_HOUR_LIMIT, 60 * 60_000)
const keyLimited = makeRateLimiter(KEY_RATE_LIMIT)
const preflightLimited = makeRateLimiter(KEY_RATE_LIMIT)
/** Seconds to wait, or 0. Both are always counted, so the hour counts a
 *  request the minute refused. */
const visitorWait = (who: string): number => {
  const minute = visitorMinute(who)
  return visitorHour(who) ? 3600 : minute ? 60 : 0
}
const tooMany = (retryAfter: number, cors: Record<string, string>): Response => {
  const res = respond(429, { error: 'rate_limited', message: 'Too many questions. Try again later.', retryAfter }, cors)
  res.headers.set('Retry-After', String(retryAfter))
  return res
}

type Entry = Awaited<ReturnType<typeof exhibitList>>[number]
interface SentDataset {
  id: string
  title: string
  notice?: { label: string; text: string }
}

function respond(status: number, body: unknown, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  })
}

/** The CORS headers a listed page gets. Never `Authorization`, so a
 *  browser refuses to send a key here at all. */
const corsFor = (origin: string): Record<string, string> => ({ 'Access-Control-Allow-Origin': origin, Vary: 'Origin' })

/** A dataset as a place is sent it. A notice without a heading gets the
 *  one the public app and the exhibit reads use. */
function sent(entry: Entry): SentDataset {
  const notice = serializeDataNotice(entry.row)
  return {
    id: entry.row.id,
    title: entry.row.title,
    ...(notice ? { notice: { label: notice.label ?? 'Data notice', text: notice.text } } : {}),
  }
}

/** The search text. "Show me that" only makes sense with the question
 *  before it, so a short one takes that along. */
function searchText(ask: OrbitQuestion): string {
  const previous = ask.history.at(-1)?.question
  return ask.question.split(' ').length < 5 && previous ? `${ask.question} ${previous}` : ask.question
}

/** Who is asking, or the refusal. Somebody over a limit comes back with the
 *  seconds to wait, not refused yet: their question is still read for
 *  {@link inCrisis}. */
async function identify(
  request: Request,
  db: D1Database,
): Promise<{ wait: 0; place: AskingPlace; cors: Record<string, string> } | { wait: number; place: null; cors: Record<string, string> } | Response> {
  const auth = request.headers.get('Authorization')
  const origin = request.headers.get('Origin')
  const ip = request.headers.get('CF-Connecting-IP') ?? 'anon'
  const fail = (status: number, error: string, message: string, cors = {}): Response => respond(status, { error, message }, cors)
  // Before the list is read, so a page that is not on it cannot make the
  // node read it without end.
  const wait = auth === null ? visitorWait(ip) : 0
  if (wait) {
    // Readable by any page, or a listed one would see only a failed
    // request. It says nothing about the list.
    return { wait, place: null, cors: origin ? corsFor(origin) : {} }
  }
  let place: AskingPlace | null
  try {
    place = auth !== null
      ? await placeByKey(db, /^Bearer (\S+)$/i.exec(auth)?.[1] ?? '')
      : origin ? await placeByOrigin(db, origin) : null
  } catch (err) {
    if (!isMissingOrbitPlaces(err)) {
      console.error('[orbit/ask] reading the list failed:', err instanceof Error ? err.message : 'UnknownError')
      return fail(503, 'unavailable', 'Orbit cannot answer right now.')
    }
    place = null
  }
  if (!place) {
    return auth !== null
      ? fail(401, 'invalid_key', 'This key is not one of this node\'s.')
      : fail(403, 'place_not_listed', 'This node has not listed this place for Orbit.')
  }
  const cors = auth === null && origin ? corsFor(origin) : {}
  if (!place.enabled) return fail(403, 'place_off', 'Orbit is turned off for this place.', cors)
  if (auth !== null && keyLimited(place.id)) return { wait: 60, place: null, cors }
  return { wait: 0, place, cors }
}

export const onRequestOptions: PagesFunction<CatalogEnv> = async context => {
  const origin = context.request.headers.get('Origin')
  const db = context.env.CATALOG_DB
  if (!origin || !db || preflightLimited(context.request.headers.get('CF-Connecting-IP') ?? 'anon')) return new Response(null, { status: 403 })
  const place = await placeByOrigin(db, origin).catch(() => null)
  if (!place) return new Response(null, { status: 403 })
  return new Response(null, {
    status: 204,
    headers: { ...corsFor(origin), 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' },
  })
}

export const onRequestPost: PagesFunction<CatalogEnv> = async context => {
  const { request, env } = context
  const db = env.CATALOG_DB
  if (!db) return respond(503, { error: 'unavailable', message: 'Orbit cannot answer right now.' }, {})
  const who = await identify(request, db)
  if (who instanceof Response) return who
  const { place, cors } = who
  if (place && !(await isOrbitEnabled(env))) return orbitDisabledResponse(cors)

  // A caller over a limit is told that, whatever else is wrong.
  const refuse = (status: number, error: string, message: string): Response =>
    place ? respond(status, { error, message }, cors) : tooMany(who.wait, cors)
  if (!/^application\/json\b/i.test(request.headers.get('Content-Type') ?? '')) {
    return refuse(415, 'invalid_request', 'Send the question as application/json.')
  }
  const bytes = await readBounded(request.body, MAX_BODY_BYTES)
  if (!bytes) return refuse(413, 'invalid_request', 'The request is too long.')
  let body: unknown
  try {
    body = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return refuse(400, 'invalid_request', 'The request is not valid JSON.')
  }
  // Before anything that can run out or be wrong with the rest of the
  // request. Past its limits a website is not looked up, so any page can be
  // sent this: it is fixed words, costs nothing and says nothing about the
  // list.
  if (inCrisis(oneLine((body as { question?: unknown } | null)?.question, MAX_BODY_BYTES))) {
    return respond(200, { answer: CRISIS, mood: 'solemn', act: null, suggestions: [], fallback: null }, cors)
  }
  const parsed = parseQuestion(body)
  if (!parsed.ok) return refuse(400, 'invalid_request', parsed.message)
  const ask = parsed.value
  if (!place) return tooMany(who.wait, cors)
  const wait = place.kind === 'key' && ask.visitor ? visitorWait(`${place.id}/${ask.visitor}`) : 0
  if (wait) return tooMany(wait, cors)

  const list = await exhibitList(db).catch((): Entry[] => [])
  const byId = new Map(list.map(entry => [entry.row.id, entry]))
  /** The ones a globe may show, in order, without the one already on it. */
  const showable = (ids: string[], max: number): Entry[] =>
    [...new Set(ids)].flatMap(id => byId.get(id) ?? []).filter(e => e.showable && e.row.id !== ask.dataset).slice(0, max)

  const byWords = (max: number): Entry[] =>
    showable(matchByWords(searchText(ask), list.map(e => ({ id: e.row.id, title: e.row.title, tags: e.tags }))).map(d => d.id), max)

  let found: Entry[] = []
  const fallback = (why: 'daily_limit' | 'quota_exhausted' | 'unavailable'): Response => {
    // Never a blank and a dataset for somebody who may be in danger.
    if (inDanger(ask.question)) return respond(200, { answer: DANGER, mood: 'solemn', act: null, suggestions: [], fallback: null }, cors)
    const matches = found.length > 0 ? found : byWords(2)
    return respond(200, { answer: null, mood: 'plain', act: null, suggestions: matches.slice(0, 2).map(sent), fallback: why }, cors)
  }

  const ai = env.AI
  if (!ai) return fallback('unavailable')
  const today = utcDay()
  try {
    // First, because the search spends a little of it too.
    if (!(await holdBudget(db, place.id, today))) return fallback('daily_limit')
  } catch (err) {
    console.error('[orbit/ask] the daily count failed:', err instanceof Error ? err.message : 'UnknownError')
    return fallback('unavailable')
  }

  // Until the model says what it cost, all of the hold: a failed or
  // unmeasured answer may have cost that much.
  let used = ORBIT_ASK_HOLD
  let why: 'quota_exhausted' | 'unavailable' = 'unavailable'
  const work = async (): Promise<OrbitReply | null> => {
    let reply: OrbitReply | null = null
    try {
      // With no search, or nothing from it this globe may show, matching
      // words keeps Orbit from saying it has no dataset that the node does have.
      const hits = await searchDatasets(env, { query: searchText(ask), limit: 8, filters: { peer_id: 'local' } }).catch(() => ({ datasets: [] }))
      const searched = showable(hits.datasets.map(h => h.id), FOUND_MAX)
      found = showable([ask.offered, ...(searched.length > 0 ? searched : byWords(FOUND_MAX)).map(e => e.row.id)], FOUND_MAX)
      const choices: FoundDataset[] = found.map(e => ({ id: e.row.id, title: e.row.title, about: e.row.abstract ?? '' }))
      const on = byId.get(ask.dataset)
      const result = await (ai as unknown as { run(model: string, inputs: Record<string, unknown>): Promise<unknown> }).run(MODEL, {
        messages: [
          {
            role: 'system',
            content: buildPrompt({
              place: place.name,
              current: on
                ? {
                    id: on.row.id,
                    title: on.row.title,
                    about: on.row.abstract ?? '',
                    startTime: on.row.start_time,
                    endTime: on.row.end_time,
                    notice: serializeDataNotice(on.row)?.text ?? null,
                    legend: legendOf(on.row),
                  }
                : null,
              time: ask.time,
              found: choices,
              can: ask.can,
            }),
          },
          ...historyMessages(ask, choices),
          { role: 'user', content: ask.question },
        ],
        response_format: { type: 'json_schema', json_schema: replySchema(choices, ask.can) },
        max_tokens: MAX_TOKENS,
        temperature: 0.3,
      })
      const usage = ((result as { usage?: unknown })?.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number }
      const cost = (usage.prompt_tokens ?? NaN) * NEURONS_IN + (usage.completion_tokens ?? NaN) * NEURONS_OUT + NEURONS_SEARCH
      if (cost >= 0) used = cost
      reply = checkReply(extractModelText(result), ask, choices, Boolean(on && serializeDataNotice(on.row)))
    } catch (err) {
      if (isWorkersAiQuotaError(err)) {
        why = 'quota_exhausted'
        used = 1
      } else {
        // The error's kind only: a model error can quote its input.
        console.error('[orbit/ask] the model failed:', err instanceof Error ? err.name : 'UnknownError')
      }
    }
    // If this fails the hold stays spent, which errs toward stopping.
    await settleBudget(db, place.id, today, used).catch(() => {})
    return reply
  }
  // A visitor who closes the page ends the request, and with it a hold
  // nobody hands back. This lets the count finish without them.
  const working = work()
  context.waitUntil(working)
  const reply = await working
  if (!reply) return fallback(why)

  const act = reply.act && 'dataset' in reply.act ? { type: reply.act.type, dataset: sent(byId.get(reply.act.dataset.id)!) } : reply.act
  return respond(200, { answer: reply.answer, mood: reply.mood, act, suggestions: [], fallback: null }, cors)
}

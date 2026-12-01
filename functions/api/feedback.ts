// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Cloudflare Pages Function — /api/feedback
 *
 * Two payload shapes share this route, dispatched by body shape:
 *
 * 1. AI (Orbit) response feedback — thumbs ratings from the in-app
 *    chat, matching FeedbackBody below. Same-origin/localhost CORS.
 * 2. Standalone-widget feedback — the standalone TerraViz build's
 *    bug/idea/content reports (`source: "terraviz-standalone"`),
 *    handled by `_standalone-feedback.ts`. Wildcard CORS: the
 *    widget also runs from file:// and arbitrary origins via
 *    `window.TERRAVIZ_FEEDBACK_URL`, and plain curl must work.
 *
 * POST /api/feedback  — JSON body matching either shape
 *
 * Needs no sign-in and writes to the database the catalog also lives in,
 * so what one request can store is bounded at every step: every caller
 * is rate-limited by IPv6 /64 before the body is read (the shape, and so
 * the branch, is known only after), the body is counted while it is
 * read, every stored field is capped in bytes, and each table's
 * node-wide daily budget (`_lib/feedback-budget.ts`) is the insert's own
 * condition.
 */

import { getEffectiveFeatures } from './v1/_lib/node-settings-store'
import { makeRateLimiter } from './_lib/client-rate-key'
import { readBounded } from './_lib/read-bounded'
import {
  budgetCondition,
  feedbackBudgetResponse,
  isFeedbackBudgetKnownSpent,
  noteFeedbackBudgetSpent,
  truncateUtf8,
  utf8Length,
} from './_lib/feedback-budget'
import {
  handleStandaloneFeedback,
  isStandaloneFeedbackBody,
  standaloneCorsHeaders,
  MAX_STANDALONE_BODY_BYTES,
  type StandaloneFeedbackEnv,
} from './_standalone-feedback'

interface Env extends StandaloneFeedbackEnv {
  FEEDBACK_DB?: D1Database
  /** Catalog bindings — read-only here, for the per-node feature
   *  toggles (`node_settings`). Optional like everything else. */
  CATALOG_DB?: D1Database
  CATALOG_KV?: KVNamespace
}

interface FeedbackBody {
  rating: 'thumbs-up' | 'thumbs-down'
  comment: string
  messageId: string
  messages: unknown[]
  datasetId: string | null
  timestamp: number
  systemPrompt?: string
  modelConfig?: Record<string, unknown>
  isFallback?: boolean
  userMessage?: string
  turnIndex?: number
  historyCompressed?: boolean
  actionClicks?: string[]
  tags?: string[]
}

// --- Limits ---
//
// In bytes of UTF-8 unless named otherwise: a string's `length` counts
// UTF-16 code units, each up to three bytes, and the daily budget is a
// byte bound only because every row is. The largest row these allow is
// about 160 KB: 64 + 48 + 16 + 8 KB of text, up to 6 KB of comment, and
// the small fields (JSON escaping can grow a capped string up to six
// times, which the figure allows for). Orbit's own requests sit well
// inside every cap: a ~26 K system prompt, replies of a few KB.

/** Orbit's message ids are `msg_<ms>_<6 chars>`. The id is the upsert
 *  key, so an over-long one is refused rather than cut, which could make
 *  two ids collide. Characters. */
export const MAX_MESSAGE_ID = 128
export const MAX_SYSTEM_PROMPT_BYTES = 64_000
/** The stored conversation's JSON: the newest messages that fit. */
export const MAX_CONVERSATION_BYTES = 48_000
export const MAX_ASSISTANT_MESSAGE_BYTES = 16_000
export const MAX_USER_MESSAGE_BYTES = 8_000
const MAX_MESSAGE_TEXT_BYTES = 8_000
const MAX_DATASET_ID_BYTES = 300
const MAX_MESSAGES = 100
/** Characters, as before; at most 6 KB. */
const MAX_COMMENT = 2000
const MAX_TAGS = 10
const MAX_TAG = 64
const MAX_ACTION_CLICKS = 20
const MAX_ACTION_CLICK = 100
const MAX_MODEL_FIELD = 100

// --- Rate limiting (in-memory, per-isolate) ---

/** Requests per caller per minute, per isolate, on either branch,
 *  counted before the body is read. A caller is an IPv6 /64 or an IPv4
 *  address (`clientRateKey`); a request with no address counts in one
 *  shared bucket rather than skipping the limit. The standalone branch
 *  also keeps its own, tighter hourly limit. */
export const RATE_LIMIT = 10
const isRateLimited = makeRateLimiter(RATE_LIMIT)

/** A string field cut to `maxBytes`, or undefined when it is not a string. */
function capped(value: unknown, maxBytes: number): string | undefined {
  return typeof value === 'string' ? truncateUtf8(value, maxBytes) : undefined
}

/** The conversation as stored: object messages only, each reduced to
 *  the four fields Orbit sends with every field capped, and the oldest
 *  dropped until the JSON fits `MAX_CONVERSATION_BYTES`. */
export function conversationForStorage(messages: unknown[]): string {
  const kept = messages.slice(-MAX_MESSAGES)
    .filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null && !Array.isArray(m))
    .map(m => JSON.stringify({
      id: capped(m.id, MAX_MESSAGE_ID),
      role: capped(m.role, 32),
      text: capped(m.text, MAX_MESSAGE_TEXT_BYTES),
      timestamp: typeof m.timestamp === 'number' && Number.isFinite(m.timestamp) ? m.timestamp : undefined,
    }))
  // `[` + the messages joined by `,` + `]`.
  const sizes = kept.map(utf8Length)
  let total = 2 + sizes.reduce((sum, size) => sum + size, 0) + Math.max(kept.length - 1, 0)
  let first = 0
  while (first < kept.length && total > MAX_CONVERSATION_BYTES) {
    total -= sizes[first] + (kept.length - first > 1 ? 1 : 0)
    first++
  }
  return `[${kept.slice(first).join(',')}]`
}

// --- CORS ---

const ALLOWED_ORIGINS = new Set([
  'http://localhost:5173',
  'http://localhost:4173',
])

function isAllowedOrigin(origin: string | null, requestUrl: string): boolean {
  if (!origin) return false
  if (ALLOWED_ORIGINS.has(origin)) return true
  try {
    const req = new URL(requestUrl)
    return origin === req.origin
  } catch {
    return false
  }
}

function corsHeaders(origin?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  }
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin
  }
  return headers
}

// --- Validation ---

function isValidBody(body: unknown): body is FeedbackBody {
  if (!body || typeof body !== 'object') return false
  const b = body as Record<string, unknown>
  if (b.rating !== 'thumbs-up' && b.rating !== 'thumbs-down') return false
  if (typeof b.comment !== 'string') return false
  if (typeof b.messageId !== 'string' || !b.messageId || b.messageId.length > MAX_MESSAGE_ID) return false
  if (!Array.isArray(b.messages)) return false
  if (typeof b.timestamp !== 'number') return false
  if (b.systemPrompt !== undefined && typeof b.systemPrompt !== 'string') return false
  if (b.isFallback !== undefined && typeof b.isFallback !== 'boolean') return false
  if (b.userMessage !== undefined && typeof b.userMessage !== 'string') return false
  if (b.turnIndex !== undefined && typeof b.turnIndex !== 'number') return false
  if (b.historyCompressed !== undefined && typeof b.historyCompressed !== 'boolean') return false
  if (b.datasetId !== undefined && b.datasetId !== null && typeof b.datasetId !== 'string') return false
  if (b.actionClicks !== undefined && (!Array.isArray(b.actionClicks) || !b.actionClicks.every((v: unknown) => typeof v === 'string'))) return false
  if (b.tags !== undefined && (!Array.isArray(b.tags) || !b.tags.every((v: unknown) => typeof v === 'string'))) return false
  return true
}

// --- Handlers ---

export const onRequestOptions: PagesFunction<Env> = async () => {
  // Preflight must succeed from any origin — the standalone widget's
  // shape is only knowable from the POST body, which a preflight
  // doesn't carry. This grants nothing: the AI-thumbs branch still
  // enforces its origin gate on the actual POST, and no credentials
  // are involved on either branch.
  return new Response(null, { status: 204, headers: standaloneCorsHeaders() })
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  // Before the body is read, since reading and parsing up to the cap is
  // the expensive part. The branch is not known yet, so the answer
  // carries the wildcard CORS both branches accept.
  if (isRateLimited(context.request.headers.get('CF-Connecting-IP') ?? 'anon')) {
    return new Response(JSON.stringify({ error: 'Rate limit exceeded. Try again shortly.' }), {
      status: 429,
      headers: { ...standaloneCorsHeaders(), 'Content-Type': 'application/json' },
    })
  }

  // Whole-body cap, cheap header check first, then counted in bytes
  // while reading, so a chunked body with no `Content-Length` is bounded
  // too. Covers both branches — the AI path never legitimately
  // approaches it.
  const tooLarge = () => new Response(JSON.stringify({ error: 'Payload too large' }), {
    status: 413,
    headers: { ...standaloneCorsHeaders(), 'Content-Type': 'application/json' },
  })
  const declaredLength = Number(context.request.headers.get('Content-Length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_STANDALONE_BODY_BYTES) return tooLarge()
  const raw = await readBounded(context.request.body, MAX_STANDALONE_BODY_BYTES)
  if (!raw) return tooLarge()

  let body: unknown
  try {
    body = JSON.parse(new TextDecoder().decode(raw))
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { ...standaloneCorsHeaders(), 'Content-Type': 'application/json' },
    })
  }

  // Standalone-widget submissions take their own path: wildcard CORS,
  // no Origin requirement, R2-backed screenshots, general_feedback.
  if (isStandaloneFeedbackBody(body)) {
    return handleStandaloneFeedback(
      context as unknown as EventContext<StandaloneFeedbackEnv, string, Record<string, unknown>>,
      body,
    )
  }

  const origin = context.request.headers.get('Origin')
  if (!origin || !isAllowedOrigin(origin, context.request.url)) {
    return new Response(null, { status: 403 })
  }
  const cors = corsHeaders(origin)

  if (!isValidBody(body)) {
    return new Response(JSON.stringify({ error: 'Invalid feedback payload' }), {
      status: 400,
      headers: { ...cors, 'Content-Type': 'application/json' },
    })
  }

  // Feature gate — feedback off means soft-accept and drop: the
  // widget sees its normal `{ ok: true }` and never errors, but a
  // node that doesn't review feedback doesn't silently accumulate
  // it. Fail-open on storage blips (feedback keeps being stored).
  if (!(await getEffectiveFeatures(context.env)).feedback) {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { ...cors, 'Content-Type': 'application/json' },
    })
  }

  // Every field below is capped in bytes: the row lands in the database
  // the catalog also uses, and this route needs no sign-in.
  const conversationJson = conversationForStorage(body.messages)
  const datasetId = body.datasetId ? truncateUtf8(body.datasetId, MAX_DATASET_ID_BYTES) : null
  const comment = body.comment.slice(0, MAX_COMMENT)
  const tagsJson = JSON.stringify((body.tags ?? []).slice(0, MAX_TAGS).map(tag => tag.slice(0, MAX_TAG)))
  const actionClicks = (body.actionClicks ?? []).slice(0, MAX_ACTION_CLICKS).map(click => click.slice(0, MAX_ACTION_CLICK))
  // Cap modelConfig to expected shape and size
  const mc = body.modelConfig
  const safeModelConfig = (mc && typeof mc === 'object' && !Array.isArray(mc))
    ? { model: String((mc as Record<string, unknown>).model ?? '').slice(0, MAX_MODEL_FIELD),
        readingLevel: String((mc as Record<string, unknown>).readingLevel ?? '').slice(0, MAX_MODEL_FIELD),
        visionEnabled: !!(mc as Record<string, unknown>).visionEnabled }
    : {}

  // Extract the rated assistant message text for easy export queries.
  // Read from the caller's list, not the stored one, so a long
  // conversation whose rated reply was dropped to fit still records it.
  const ratedMsg = body.messages.find((m: unknown) => {
    if (typeof m !== 'object' || m === null) return false
    const msg = m as Record<string, unknown>
    return msg.id === body.messageId && (msg.role === 'docent' || msg.role === 'assistant')
  }) as Record<string, unknown> | undefined
  const assistantMessage = typeof ratedMsg?.text === 'string'
    ? truncateUtf8(ratedMsg.text, MAX_ASSISTANT_MESSAGE_BYTES)
    : ''

  // Store in D1 if binding is available, otherwise log to console
  const db = context.env.FEEDBACK_DB
  if (db) {
    try {
      // A second submission for a rated message (the comment and tags
      // the follow-up form adds) updates that row in place. It adds no
      // row, so it is not held to the budget.
      const updateStored = async () => (await db.prepare(
        'UPDATE feedback SET comment = ?, tags = ?, rating = ? WHERE message_id = ?',
      ).bind(comment, tagsJson, body.rating, body.messageId).run()).meta.changes > 0

      if (!(await updateStored())) {
        if (isFeedbackBudgetKnownSpent('feedback')) return feedbackBudgetResponse(cors)
        // A new rating: inserted only while the day's budget has room,
        // in the same statement, so concurrent requests cannot all pass
        // a check made before any of them wrote. ON CONFLICT covers two
        // first submissions for one message racing each other.
        const budget = budgetCondition('feedback')
        const inserted = await db.prepare(
          `INSERT INTO feedback (rating, comment, message_id, dataset_id, conversation, system_prompt, model_config, is_fallback, user_message, turn_index, history_compressed, action_clicks, tags, assistant_message, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${budget.sql}
           ON CONFLICT(message_id) DO UPDATE SET
             comment = excluded.comment,
             tags = excluded.tags,
             rating = excluded.rating`,
        ).bind(
          body.rating,
          comment,
          body.messageId,
          datasetId,
          conversationJson,
          truncateUtf8(body.systemPrompt ?? '', MAX_SYSTEM_PROMPT_BYTES),
          JSON.stringify(safeModelConfig),
          body.isFallback ? 1 : 0,
          truncateUtf8(body.userMessage ?? '', MAX_USER_MESSAGE_BYTES),
          body.turnIndex ?? null,
          body.historyCompressed ? 1 : 0,
          JSON.stringify(actionClicks),
          tagsJson,
          assistantMessage,
          new Date().toISOString(),
          ...budget.binds,
        ).run()
        // Refused, unless a racing first submission for this message took
        // the last slot between the UPDATE and here: then the row is
        // this rating's, and the UPDATE now finds it.
        if (!inserted.meta.changes && !(await updateStored())) {
          noteFeedbackBudgetSpent('feedback')
          return feedbackBudgetResponse(cors)
        }
      }
    } catch (err) {
      console.error('Failed to write feedback to D1:', err)
      return new Response(JSON.stringify({ error: 'Failed to store feedback' }), {
        status: 500,
        headers: { ...cors, 'Content-Type': 'application/json' },
      })
    }
  } else {
    // No D1 binding — log for Cloudflare Workers tail/dashboard
    console.log('[feedback]', JSON.stringify({
      rating: body.rating,
      comment: comment.slice(0, 500),
      messageId: body.messageId,
      datasetId,
      messageCount: body.messages.length,
      timestamp: body.timestamp,
      model: (safeModelConfig as { model?: string }).model ?? 'unknown',
      isFallback: body.isFallback ?? false,
      hasSystemPrompt: !!body.systemPrompt,
      turnIndex: body.turnIndex,
      actionClicks,
    }))
  }

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })
}

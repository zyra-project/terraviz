// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Cloudflare Pages Function — /api/general-feedback
 *
 * Accepts app-level feedback (bug reports, feature requests, other).
 * Persisted to the general_feedback D1 table — a sibling to the AI
 * response feedback table with a different row shape.
 *
 * POST /api/general-feedback — JSON body matching GeneralFeedbackBody
 *
 * Needs no sign-in and writes to the database the catalog also lives in,
 * so what one request can store is bounded at every step: the caller is
 * rate-limited by IPv6 /64 before the body is read, the body is counted
 * while it is read (`MAX_BODY_BYTES`), every stored field is capped (the
 * largest row is about 210 KB, most of it a screenshot), and the table's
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
} from './_lib/feedback-budget'

interface Env {
  FEEDBACK_DB?: D1Database
  /** Catalog bindings — read-only here, for the per-node feature
   *  toggles (`node_settings`). Optional like everything else. */
  CATALOG_DB?: D1Database
  CATALOG_KV?: KVNamespace
}

type Kind = 'bug' | 'feature' | 'other'

interface GeneralFeedbackBody {
  kind: Kind
  message: string
  contact?: string
  url?: string
  appVersion?: string
  platform?: 'web' | 'desktop'
  datasetId?: string | null
  screenshot?: string
}

// --- Limits ---

const MAX_MESSAGE = 2000
const MAX_CONTACT = 200
const MAX_URL = 500
const MAX_UA = 500
const MAX_APP_VERSION = 64
const MAX_SCREENSHOT = 200_000 // ~200KB data URL
/** A dataset id is a ULID or a legacy SOS id; this is generous for both. */
const MAX_DATASET_ID = 300
/** The whole request: a capped screenshot plus every other capped field,
 *  with room for JSON escaping. Counted while reading, so a chunked body
 *  with no `Content-Length` is bounded too. */
export const MAX_BODY_BYTES = 256 * 1024

// --- Rate limiting (in-memory, per-isolate) ---

/** Submissions per caller per minute, per isolate. A caller is an IPv6
 *  /64 or an IPv4 address (`clientRateKey`); a request with no address
 *  counts in one shared bucket rather than skipping the limit. */
export const RATE_LIMIT = 5
const isRateLimited = makeRateLimiter(RATE_LIMIT)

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

function isValidBody(body: unknown): body is GeneralFeedbackBody {
  if (!body || typeof body !== 'object') return false
  const b = body as Record<string, unknown>
  if (b.kind !== 'bug' && b.kind !== 'feature' && b.kind !== 'other') return false
  if (typeof b.message !== 'string' || b.message.trim().length === 0) return false
  if (b.contact !== undefined && typeof b.contact !== 'string') return false
  if (b.url !== undefined && typeof b.url !== 'string') return false
  if (b.appVersion !== undefined && typeof b.appVersion !== 'string') return false
  if (b.platform !== undefined && b.platform !== 'web' && b.platform !== 'desktop') return false
  if (b.datasetId !== undefined && b.datasetId !== null && typeof b.datasetId !== 'string') return false
  if (b.screenshot !== undefined && typeof b.screenshot !== 'string') return false
  return true
}

/** A raster image as a base64 data URL. The whole value is checked, not
 *  only its prefix, so the screenshot's character cap is also its byte
 *  cap: base64 is ASCII. */
function isValidDataUrl(s: string): boolean {
  return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(s)
}

// --- Handlers ---

export const onRequestOptions: PagesFunction<Env> = async (context) => {
  const origin = context.request.headers.get('Origin')
  if (!isAllowedOrigin(origin, context.request.url)) {
    return new Response(null, { status: 403 })
  }
  return new Response(null, { status: 204, headers: corsHeaders(origin) })
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const origin = context.request.headers.get('Origin')
  if (!origin || !isAllowedOrigin(origin, context.request.url)) {
    return new Response(null, { status: 403 })
  }
  const cors = corsHeaders(origin)

  if (isRateLimited(context.request.headers.get('CF-Connecting-IP') ?? 'anon')) {
    return new Response(JSON.stringify({ error: 'Rate limit exceeded. Try again shortly.' }), {
      status: 429,
      headers: { ...cors, 'Content-Type': 'application/json' },
    })
  }

  const tooLarge = () => new Response(JSON.stringify({ error: 'Payload too large' }), {
    status: 413,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })
  const declared = Number(context.request.headers.get('Content-Length'))
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge()
  const raw = await readBounded(context.request.body, MAX_BODY_BYTES)
  if (!raw) return tooLarge()

  let body: unknown
  try {
    body = JSON.parse(new TextDecoder().decode(raw))
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { ...cors, 'Content-Type': 'application/json' },
    })
  }

  if (!isValidBody(body)) {
    return new Response(JSON.stringify({ error: 'Invalid feedback payload' }), {
      status: 400,
      headers: { ...cors, 'Content-Type': 'application/json' },
    })
  }

  // Feature gate — feedback off means soft-accept and drop: the
  // Help → Feedback form sees its normal `{ ok: true }` and never
  // errors, but a node that doesn't review feedback doesn't silently
  // accumulate it. Fail-open on storage blips.
  if (!(await getEffectiveFeatures(context.env)).feedback) {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { ...cors, 'Content-Type': 'application/json' },
    })
  }

  // Normalize and cap all fields
  const message = body.message.trim().slice(0, MAX_MESSAGE)
  const contact = (body.contact ?? '').trim().slice(0, MAX_CONTACT)
  const url = (body.url ?? '').slice(0, MAX_URL)
  const appVersion = (body.appVersion ?? '').slice(0, MAX_APP_VERSION)
  const platform = body.platform ?? 'web'
  const datasetId = body.datasetId ? body.datasetId.slice(0, MAX_DATASET_ID) : null
  const userAgent = (context.request.headers.get('User-Agent') ?? '').slice(0, MAX_UA)

  let screenshot = ''
  if (body.screenshot) {
    if (body.screenshot.length > MAX_SCREENSHOT) {
      return new Response(JSON.stringify({ error: 'Screenshot too large' }), {
        status: 413,
        headers: { ...cors, 'Content-Type': 'application/json' },
      })
    }
    if (!isValidDataUrl(body.screenshot)) {
      return new Response(JSON.stringify({ error: 'Invalid screenshot data URL' }), {
        status: 400,
        headers: { ...cors, 'Content-Type': 'application/json' },
      })
    }
    screenshot = body.screenshot
  }

  // Store in D1 if binding is available, otherwise log
  const db = context.env.FEEDBACK_DB
  if (db) {
    if (isFeedbackBudgetKnownSpent('general_feedback')) return feedbackBudgetResponse(cors)
    try {
      // Inserted only while the day's budget has room, in the same
      // statement, so concurrent requests cannot all pass a check made
      // before any of them wrote.
      const budget = budgetCondition('general_feedback')
      const inserted = await db.prepare(
        `INSERT INTO general_feedback (kind, message, contact, url, user_agent, app_version, platform, dataset_id, screenshot, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE ${budget.sql}`,
      ).bind(
        body.kind,
        message,
        contact,
        url,
        userAgent,
        appVersion,
        platform,
        datasetId,
        screenshot,
        new Date().toISOString(),
        ...budget.binds,
      ).run()
      if (!inserted.meta.changes) {
        noteFeedbackBudgetSpent('general_feedback')
        return feedbackBudgetResponse(cors)
      }
    } catch (err) {
      console.error('Failed to write general_feedback to D1:', err)
      return new Response(JSON.stringify({ error: 'Failed to store feedback' }), {
        status: 500,
        headers: { ...cors, 'Content-Type': 'application/json' },
      })
    }
  } else {
    // No D1 binding — log for Cloudflare Workers tail/dashboard
    console.log('[general-feedback]', JSON.stringify({
      kind: body.kind,
      message: message.slice(0, 500),
      hasContact: contact.length > 0,
      url,
      appVersion,
      platform,
      datasetId,
      hasScreenshot: screenshot.length > 0,
    }))
  }

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })
}

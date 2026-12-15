// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Wire-level tests for POST /api/feedback's payload dispatch — the
 * standalone-widget branch (`_standalone-feedback.ts`) plus a
 * regression check that the Orbit AI thumbs branch kept its
 * origin-gated behaviour. The feedback tables live in the root
 * `migrations/` dir, so the fixture applies those migrations itself
 * (same pattern as `v1/publish/feedback.test.ts`).
 */

import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  onRequestPost as feedbackPost,
  onRequestOptions as feedbackOptions,
  MAX_ASSISTANT_MESSAGE_BYTES,
  MAX_CONVERSATION_BYTES,
  MAX_MESSAGE_ID,
  MAX_SYSTEM_PROMPT_BYTES,
  MAX_USER_MESSAGE_BYTES,
  RATE_LIMIT,
} from './feedback'
import { FEEDBACK_BUDGETS, resetFeedbackBudgetForTests } from './_lib/feedback-budget'
import { decodePngDataUrl } from './_standalone-feedback'
import { asD1 } from './v1/_lib/test-helpers'

// A refused insert is remembered per isolate (module state); each test
// starts without one.
beforeEach(() => resetFeedbackBudgetForTests())

const MIGRATIONS_DIR = resolve(__dirname, '../../migrations')

function freshDb(): Database.Database {
  const db = new Database(':memory:')
  const files = readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.sql'))
    .sort()
  for (const file of files) {
    db.exec(readFileSync(resolve(MIGRATIONS_DIR, file), 'utf-8'))
  }
  return db
}

interface FakeR2Put {
  key: string
  bytes: Uint8Array
  contentType?: string
}

function fakeR2() {
  const puts: FakeR2Put[] = []
  const bucket = {
    async put(key: string, value: Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) {
      puts.push({ key, bytes: value, contentType: opts?.httpMetadata?.contentType })
      return {}
    },
  }
  return { puts, bucket: bucket as unknown as R2Bucket }
}

/** A tiny but magic-valid PNG payload as a data URL. */
function pngDataUrl(extraBytes = 16): string {
  const bytes = new Uint8Array(8 + extraBytes)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  for (let i = 8; i < bytes.length; i++) bytes[i] = i % 251
  return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
}

function widgetBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: 'terraviz-standalone',
    type: 'idea',
    rating: 4,
    text: 'Test from vitest',
    name: null,
    email: null,
    meta: { when: '2026-07-19T00:00:00Z', viewport: '800×600', dpr: 1, uiScale: 1, ua: 'curl' },
    screenshot: null,
    ...overrides,
  }
}

/** A fresh caller address per request unless a test names one, so the
 *  route's per-caller limit only bites where a test means it to. */
let nextCaller = 0
function freshCaller(): string {
  nextCaller++
  return `10.0.${Math.floor(nextCaller / 250)}.${nextCaller % 250}`
}

function ctx(opts: {
  env?: Record<string, unknown>
  body?: unknown
  rawBody?: string
  headers?: Record<string, string>
  method?: string
}) {
  const headers = new Headers({
    'Content-Type': 'application/json',
    'CF-Connecting-IP': freshCaller(),
    ...(opts.headers ?? {}),
  })
  const request = new Request('https://terraviz.zyra-project.org/api/feedback', {
    method: opts.method ?? 'POST',
    headers,
    body: opts.method === 'OPTIONS' ? undefined : (opts.rawBody ?? JSON.stringify(opts.body ?? {})),
  })
  return {
    request,
    env: opts.env ?? {},
    params: {},
    data: {},
    waitUntil: () => {},
    passThroughOnException: () => {},
    next: async () => new Response(null),
    functionPath: '/api/feedback',
  } as unknown as Parameters<typeof feedbackPost>[0]
}

/**
 * happy-dom's Request implements the browser's forbidden-header list,
 * silently dropping `Origin` and `Content-Length`. Tests that need
 * those headers use this hand-rolled stub instead — the handlers only
 * touch `request.headers.get()`, `request.body`, and `request.url`.
 * `body` may be a stream a test builds itself (one that records whether
 * it was read, or carries no length). A header given as `null` is left
 * off, which is how a test sends no client address.
 */
function stubCtx(opts: {
  env?: Record<string, unknown>
  rawBody?: string
  body?: ReadableStream<Uint8Array>
  headers?: Record<string, string | null>
}) {
  const lower = new Map(
    Object.entries({ 'CF-Connecting-IP': freshCaller(), ...(opts.headers ?? {}) })
      .filter((entry): entry is [string, string] => entry[1] !== null)
      .map(([k, v]) => [k.toLowerCase(), v]),
  )
  return {
    request: {
      url: 'https://terraviz.zyra-project.org/api/feedback',
      headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
      body: opts.body ?? new Response(opts.rawBody ?? '').body,
    },
    env: opts.env ?? {},
    params: {},
    data: {},
    waitUntil: () => {},
    passThroughOnException: () => {},
    next: async () => new Response(null),
    functionPath: '/api/feedback',
  } as unknown as Parameters<typeof feedbackPost>[0]
}

describe('POST /api/feedback — standalone widget branch', () => {
  it('accepts a curl-style submission (no Origin header) with wildcard CORS and stores the row', async () => {
    const sqlite = freshDb()
    const res = await feedbackPost(ctx({
      env: { FEEDBACK_DB: asD1(sqlite) },
      body: widgetBody(),
      headers: { 'CF-IPCountry': 'US' },
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    const payload = (await res.json()) as { ok: boolean; id: string }
    expect(payload.ok).toBe(true)
    expect(payload.id).toMatch(/^\d+$/)

    const row = sqlite.prepare('SELECT * FROM general_feedback WHERE id = ?').get(Number(payload.id)) as Record<string, unknown>
    expect(row).toMatchObject({
      kind: 'idea',
      message: 'Test from vitest',
      rating: 4,
      source: 'terraviz-standalone',
      status: 'new',
      country: 'US',
      screenshot_r2_key: '',
    })
    expect(JSON.parse(row.meta as string)).toMatchObject({ viewport: '800×600', dpr: 1 })
  })

  it('stores reporter name/email and the dataset display string from meta', async () => {
    const sqlite = freshDb()
    const res = await feedbackPost(ctx({
      env: { FEEDBACK_DB: asD1(sqlite) },
      body: widgetBody({
        name: 'Ada',
        email: 'ada@example.com',
        meta: { dataset: 'Sea Surface Temperature (sst-anomaly)' },
      }),
    }))
    expect(res.status).toBe(200)
    const row = sqlite.prepare('SELECT reporter_name, contact, dataset_id FROM general_feedback').get() as Record<string, unknown>
    expect(row).toEqual({
      reporter_name: 'Ada',
      contact: 'ada@example.com',
      dataset_id: 'Sea Surface Temperature (sst-anomaly)',
    })
  })

  it('rejects invalid type, empty text, oversize text, and out-of-range ratings', async () => {
    const env = { FEEDBACK_DB: asD1(freshDb()) }
    const bad = [
      widgetBody({ type: 'rant' }),
      widgetBody({ text: '   ' }),
      widgetBody({ text: 'x'.repeat(5001) }),
      widgetBody({ rating: 0 }),
      widgetBody({ rating: 6 }),
      widgetBody({ rating: 2.5 }),
    ]
    for (const body of bad) {
      const res = await feedbackPost(ctx({ env, body }))
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400)
    }
  })

  it('rejects non-JSON bodies and oversize payloads', async () => {
    const env = { FEEDBACK_DB: asD1(freshDb()) }
    expect((await feedbackPost(ctx({ env, rawBody: 'not json' }))).status).toBe(400)
    // Declared-length fast path…
    expect(
      (await feedbackPost(stubCtx({ env, rawBody: '{}', headers: { 'Content-Length': '99999999' } }))).status,
    ).toBe(413)
    // …and the actual-body backstop for requests that lie about it.
    expect(
      (await feedbackPost(stubCtx({ env, rawBody: '9'.repeat(12_500_001) }))).status,
    ).toBe(413)
    // The backstop counts UTF-8 bytes, not UTF-16 code units: 6.5M
    // '✓' chars are 6.5M code units but 19.5MB encoded.
    expect(
      (await feedbackPost(stubCtx({ env, rawBody: '✓'.repeat(6_500_000) }))).status,
    ).toBe(413)
  })

  it('decodes a PNG screenshot into R2 and stores only the key', async () => {
    const sqlite = freshDb()
    const { puts, bucket } = fakeR2()
    const res = await feedbackPost(ctx({
      env: { FEEDBACK_DB: asD1(sqlite), CATALOG_R2: bucket },
      body: widgetBody({ screenshot: pngDataUrl() }),
    }))
    expect(res.status).toBe(200)
    expect(puts).toHaveLength(1)
    expect(puts[0].key).toMatch(/^feedback\/screenshots\/[0-9a-f-]+\.png$/)
    expect(puts[0].contentType).toBe('image/png')
    expect(Array.from(puts[0].bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47])

    const row = sqlite.prepare('SELECT screenshot, screenshot_r2_key FROM general_feedback').get() as Record<string, string>
    expect(row.screenshot_r2_key).toBe(puts[0].key)
    expect(row.screenshot).toBe('') // never base64 in the row
  })

  it('rejects non-PNG screenshot data URLs', async () => {
    const env = { FEEDBACK_DB: asD1(freshDb()), CATALOG_R2: fakeR2().bucket }
    for (const screenshot of [
      'data:image/jpeg;base64,/9j/4AAQ',
      'data:image/png;base64,!!!not-base64!!!',
      `data:image/png;base64,${Buffer.from('not a png').toString('base64')}`,
      'https://example.com/x.png',
    ]) {
      const res = await feedbackPost(ctx({ env, body: widgetBody({ screenshot }) }))
      expect(res.status, screenshot.slice(0, 40)).toBe(400)
    }
  })

  it('still stores the report when R2 is unbound (screenshot dropped, not the text)', async () => {
    const sqlite = freshDb()
    const res = await feedbackPost(ctx({
      env: { FEEDBACK_DB: asD1(sqlite) },
      body: widgetBody({ screenshot: pngDataUrl() }),
    }))
    expect(res.status).toBe(200)
    const row = sqlite.prepare('SELECT message, screenshot_r2_key FROM general_feedback').get() as Record<string, string>
    expect(row.message).toBe('Test from vitest')
    expect(row.screenshot_r2_key).toBe('')
  })

  it('fails honestly with 503 when FEEDBACK_DB is unbound (client falls back to mailto)', async () => {
    const res = await feedbackPost(ctx({ env: {}, body: widgetBody() }))
    expect(res.status).toBe(503)
  })

  it('rate-limits per IP after 10 submissions in the window', async () => {
    const env = { FEEDBACK_DB: asD1(freshDb()) }
    let last = 0
    for (let i = 0; i < 11; i++) {
      const res = await feedbackPost(ctx({
        env,
        body: widgetBody(),
        headers: { 'CF-Connecting-IP': '203.0.113.77' },
      }))
      last = res.status
      if (i < 10) expect(res.status, `request ${i + 1}`).toBe(200)
    }
    expect(last).toBe(429)
  })
})

describe('POST /api/feedback — AI thumbs branch regression', () => {
  const aiBody = {
    rating: 'thumbs-up',
    comment: 'nice',
    messageId: 'msg-1',
    messages: [{ id: 'msg-1', role: 'docent', text: 'hello', timestamp: 1 }],
    datasetId: null,
    timestamp: 1,
  }

  it('still enforces the origin gate (no Origin → 403)', async () => {
    const res = await feedbackPost(ctx({ env: { FEEDBACK_DB: asD1(freshDb()) }, body: aiBody }))
    expect(res.status).toBe(403)
  })

  it('still stores thumbs feedback from an allowed origin', async () => {
    const sqlite = freshDb()
    const res = await feedbackPost(stubCtx({
      env: { FEEDBACK_DB: asD1(sqlite) },
      rawBody: JSON.stringify(aiBody),
      headers: { Origin: 'http://localhost:5173' },
    }))
    expect(res.status).toBe(200)
    const row = sqlite.prepare('SELECT rating, message_id FROM feedback').get() as Record<string, string>
    expect(row).toEqual({ rating: 'thumbs-up', message_id: 'msg-1' })
  })
})

describe('OPTIONS /api/feedback', () => {
  it('answers preflight from any origin with wildcard CORS', async () => {
    const res = await feedbackOptions(ctx({ method: 'OPTIONS', headers: { Origin: 'https://anywhere.example' } }))
    expect(res.status).toBe(204)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST')
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Content-Type')
  })
})

describe('decodePngDataUrl', () => {
  it('round-trips a valid PNG and rejects bad magic', () => {
    const good = decodePngDataUrl(pngDataUrl(4))
    expect(good).not.toBeNull()
    expect(good!.length).toBe(12)
    expect(decodePngDataUrl(`data:image/png;base64,${Buffer.from('GIF89a').toString('base64')}`)).toBeNull()
  })
})

describe('POST /api/feedback — bounds on an unauthenticated write', () => {
  const ORIGIN = { Origin: 'http://localhost:5173' }
  const thumbs = (overrides: Record<string, unknown> = {}) => ({
    rating: 'thumbs-up',
    comment: '',
    messageId: 'msg_1',
    messages: [{ id: 'msg_1', role: 'docent', text: 'hello', timestamp: 1 }],
    datasetId: null,
    timestamp: 1,
    ...overrides,
  })

  /** A body stream that records whether the route read it. A queue of
   *  zero, so nothing pulls it until a reader asks. */
  function watchedBody(text: string) {
    const state = { read: false }
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        state.read = true
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      },
    }, { highWaterMark: 0 })
    return { state, body }
  }

  it('limits a caller by its IPv6 /64, before reading the body', async () => {
    const env = { FEEDBACK_DB: asD1(freshDb()) }
    for (let i = 1; i <= RATE_LIMIT; i++) {
      const res = await feedbackPost(stubCtx({
        env,
        rawBody: JSON.stringify(thumbs({ messageId: `msg_${i}` })),
        headers: { ...ORIGIN, 'CF-Connecting-IP': `2001:db8:7:7::${i.toString(16)}` },
      }))
      expect(res.status, `request ${i}`).toBe(200)
    }
    const { state, body } = watchedBody(JSON.stringify(thumbs({ messageId: 'msg_last' })))
    const res = await feedbackPost(stubCtx({ env, body, headers: { ...ORIGIN, 'CF-Connecting-IP': '2001:db8:7:7:ffff::1' } }))
    expect(res.status).toBe(429)
    expect(state.read).toBe(false)
  })

  it('limits requests with no client address instead of skipping the limit', async () => {
    // Orbit ratings, which only the route's own limiter counts (the
    // widget's handler has a second one that would hide a broken first).
    const env = { FEEDBACK_DB: asD1(freshDb()) }
    for (let i = 1; i <= RATE_LIMIT; i++) {
      const res = await feedbackPost(stubCtx({
        env,
        rawBody: JSON.stringify(thumbs({ messageId: `anon_${i}` })),
        headers: { ...ORIGIN, 'CF-Connecting-IP': null },
      }))
      expect(res.status, `request ${i}`).toBe(200)
    }
    const { state, body } = watchedBody(JSON.stringify(thumbs({ messageId: 'anon_last' })))
    const res = await feedbackPost(stubCtx({ env, body, headers: { ...ORIGIN, 'CF-Connecting-IP': null } }))
    expect(res.status).toBe(429)
    expect(state.read).toBe(false)
  })

  it('refuses a body past the cap that declares no length, without reading all of it', async () => {
    let chunks = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks++
        controller.enqueue(new Uint8Array(1_000_000).fill(0x20))
      },
    })
    const res = await feedbackPost(stubCtx({ env: { FEEDBACK_DB: asD1(freshDb()) }, body }))
    expect(res.status).toBe(413)
    expect(chunks).toBeLessThan(20)
  })

  it('refuses an over-long message id rather than cutting the upsert key', async () => {
    const res = await feedbackPost(stubCtx({
      env: { FEEDBACK_DB: asD1(freshDb()) },
      rawBody: JSON.stringify(thumbs({ messageId: 'm'.repeat(MAX_MESSAGE_ID + 1) })),
      headers: ORIGIN,
    }))
    expect(res.status).toBe(400)
  })

  it('caps every field a caller fills in a thumbs row, in bytes', async () => {
    const sqlite = freshDb()
    // Three bytes a character in UTF-8, so a cap in characters would
    // store three times the bytes it means to.
    const wide = '✓'.repeat(30_000)
    const messages: unknown[] = [
      'a bare string, not a message',
      ...Array.from({ length: 30 }, (_, i) => ({
        id: `msg_${i}`,
        role: i % 2 ? 'docent' : 'user',
        text: wide,
        timestamp: i,
        extra: 'z'.repeat(1000),
      })),
    ]
    const res = await feedbackPost(stubCtx({
      env: { FEEDBACK_DB: asD1(sqlite) },
      rawBody: JSON.stringify(thumbs({
        messageId: 'msg_1',
        messages,
        comment: '✓'.repeat(5000),
        systemPrompt: '✓'.repeat(100_000),
        userMessage: '✓'.repeat(10_000),
        datasetId: '✓'.repeat(5000),
        tags: ['t'.repeat(500)],
        actionClicks: Array.from({ length: 60 }, () => 'a'.repeat(5000)),
        modelConfig: { model: 'm'.repeat(5000), readingLevel: 'r'.repeat(5000), visionEnabled: true },
      })),
      headers: ORIGIN,
    }))
    expect(res.status).toBe(200)

    const row = sqlite.prepare('SELECT * FROM feedback').get() as Record<string, string>
    const bytes = (s: string) => Buffer.byteLength(s, 'utf8')
    expect(bytes(row.conversation)).toBeLessThanOrEqual(MAX_CONVERSATION_BYTES)
    expect(bytes(row.system_prompt)).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_BYTES)
    expect(bytes(row.user_message)).toBeLessThanOrEqual(MAX_USER_MESSAGE_BYTES)
    expect(bytes(row.assistant_message)).toBeLessThanOrEqual(MAX_ASSISTANT_MESSAGE_BYTES)
    expect(bytes(row.dataset_id)).toBeLessThanOrEqual(300)
    expect(row.comment).toHaveLength(2000)
    // Cut at a character, never inside one.
    for (const field of ['system_prompt', 'user_message', 'assistant_message', 'dataset_id']) {
      expect(row[field], field).toMatch(/^✓+$/)
    }

    const stored = JSON.parse(row.conversation) as Array<Record<string, unknown>>
    expect(stored.length).toBeGreaterThan(0)
    for (const m of stored) {
      expect(Object.keys(m).sort()).toEqual(['id', 'role', 'text', 'timestamp'])
    }
    // The newest messages are the ones kept.
    expect(stored.at(-1)!.id).toBe('msg_29')
    expect(JSON.parse(row.tags)[0]).toHaveLength(64)
    const clicks = JSON.parse(row.action_clicks) as string[]
    expect(clicks).toHaveLength(20)
    expect(clicks[0]).toHaveLength(100)
    expect(JSON.parse(row.model_config).model).toHaveLength(100)
    // The rated reply was dropped from the stored conversation to fit,
    // and is still recorded on its own.
    expect(stored.some(m => m.id === 'msg_1')).toBe(false)
    expect(row.assistant_message.length).toBeGreaterThan(0)

    // The whole row, every column a caller fills: within the bound the
    // budget's byte figure rests on.
    const total = Object.entries(row)
      .filter(([, v]) => typeof v === 'string')
      .reduce((sum, [, v]) => sum + bytes(v as string), 0)
    expect(total).toBeLessThanOrEqual(160_000)
  })

  it('refuses a new rating once the day\'s budget is spent, storing nothing', async () => {
    const sqlite = freshDb()
    const insert = sqlite.prepare(`INSERT INTO feedback (rating, message_id, created_at) VALUES ('thumbs-up', ?, ?)`)
    const now = new Date().toISOString()
    for (let i = 0; i < FEEDBACK_BUDGETS.feedback.rows; i++) insert.run(`seed-${i}`, now)

    const res = await feedbackPost(stubCtx({
      env: { FEEDBACK_DB: asD1(sqlite) },
      rawBody: JSON.stringify(thumbs({ messageId: 'msg_new' })),
      headers: ORIGIN,
    }))
    expect(res.status).toBe(503)
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM feedback WHERE message_id = 'msg_new'`).get()).toEqual({ n: 0 })
  })

  it('still takes the comment and tags for a stored rating while the budget is spent', async () => {
    const sqlite = freshDb()
    const insert = sqlite.prepare(`INSERT INTO feedback (rating, message_id, created_at) VALUES ('thumbs-up', ?, ?)`)
    const now = new Date().toISOString()
    for (let i = 0; i < FEEDBACK_BUDGETS.feedback.rows; i++) insert.run(`seed-${i}`, now)
    const env = { FEEDBACK_DB: asD1(sqlite) }

    // Spend it in this isolate's memory too, so the follow-up meets both.
    expect((await feedbackPost(stubCtx({ env, rawBody: JSON.stringify(thumbs({ messageId: 'msg_new' })), headers: ORIGIN }))).status).toBe(503)

    const res = await feedbackPost(stubCtx({
      env,
      rawBody: JSON.stringify(thumbs({ messageId: 'seed-7', rating: 'thumbs-down', comment: 'Wrong year', tags: ['Inaccurate'] })),
      headers: ORIGIN,
    }))
    expect(res.status).toBe(200)
    expect(sqlite.prepare(`SELECT rating, comment, tags FROM feedback WHERE message_id = 'seed-7'`).get()).toEqual({
      rating: 'thumbs-down',
      comment: 'Wrong year',
      tags: '["Inaccurate"]',
    })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: FEEDBACK_BUDGETS.feedback.rows })
  })

  it('holds a burst of concurrent new ratings to the budget', async () => {
    const sqlite = freshDb()
    const insert = sqlite.prepare(`INSERT INTO feedback (rating, message_id, created_at) VALUES ('thumbs-up', ?, ?)`)
    const now = new Date().toISOString()
    const { rows } = FEEDBACK_BUDGETS.feedback
    for (let i = 0; i < rows - 1; i++) insert.run(`seed-${i}`, now)
    const env = { FEEDBACK_DB: asD1(sqlite) }

    const statuses = await Promise.all(Array.from({ length: 30 }, (_, i) => Promise.resolve(feedbackPost(stubCtx({
      env,
      rawBody: JSON.stringify(thumbs({ messageId: `burst-${i}` })),
      headers: ORIGIN,
    }))).then(res => res.status)))
    expect(statuses.filter(s => s === 200)).toHaveLength(1)
    expect(statuses.filter(s => s === 503)).toHaveLength(29)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: rows })
  })

  it('accepts two first submissions for one message that race for the last slot', async () => {
    const sqlite = freshDb()
    const insert = sqlite.prepare(`INSERT INTO feedback (rating, message_id, created_at) VALUES ('thumbs-up', ?, ?)`)
    const now = new Date().toISOString()
    const { rows } = FEEDBACK_BUDGETS.feedback
    for (let i = 0; i < rows - 1; i++) insert.run(`seed-${i}`, now)
    const env = { FEEDBACK_DB: asD1(sqlite) }

    const statuses = await Promise.all([0, 1].map(() => Promise.resolve(feedbackPost(stubCtx({
      env,
      rawBody: JSON.stringify(thumbs({ messageId: 'msg_twice' })),
      headers: ORIGIN,
    }))).then(res => res.status)))
    expect(statuses).toEqual([200, 200])
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM feedback WHERE message_id = 'msg_twice'`).get()).toEqual({ n: 1 })
  })

  it('counts ratings stored through the route toward the budget', async () => {
    const sqlite = freshDb()
    const env = { FEEDBACK_DB: asD1(sqlite) }
    const { rows } = FEEDBACK_BUDGETS.feedback
    for (let i = 0; i < rows; i++) {
      const res = await feedbackPost(stubCtx({ env, rawBody: JSON.stringify(thumbs({ messageId: `route-${i}` })), headers: ORIGIN }))
      expect(res.status, `rating ${i + 1}`).toBe(200)
    }
    const res = await feedbackPost(stubCtx({ env, rawBody: JSON.stringify(thumbs({ messageId: 'one-too-many' })), headers: ORIGIN }))
    expect(res.status).toBe(503)
  })

  it('stores created_at in the ISO form the budget window compares against, on both tables', async () => {
    // The column's default, `datetime('now')`, sorts below the window's
    // ISO bound on the day the window starts, so a writer that dropped
    // its explicit timestamp would weaken the budget unnoticed.
    const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
    const sqlite = freshDb()
    const env = { FEEDBACK_DB: asD1(sqlite) }
    expect((await feedbackPost(stubCtx({ env, rawBody: JSON.stringify(thumbs()), headers: ORIGIN }))).status).toBe(200)
    expect((await feedbackPost(ctx({ env, body: widgetBody() }))).status).toBe(200)
    const thumbsRow = sqlite.prepare('SELECT created_at FROM feedback').get() as { created_at: string }
    const widgetRow = sqlite.prepare('SELECT created_at FROM general_feedback').get() as { created_at: string }
    expect(thumbsRow.created_at).toMatch(ISO)
    expect(widgetRow.created_at).toMatch(ISO)
  })

  it('refuses a widget report once the day\'s budget is spent, before its screenshot reaches R2', async () => {
    const sqlite = freshDb()
    const insert = sqlite.prepare(`INSERT INTO general_feedback (kind, message, created_at) VALUES ('bug', 'seed', ?)`)
    const now = new Date().toISOString()
    for (let i = 0; i < FEEDBACK_BUDGETS.general_feedback.rows; i++) insert.run(now)
    const { puts, bucket } = fakeR2()

    const res = await feedbackPost(ctx({
      env: { FEEDBACK_DB: asD1(sqlite), CATALOG_R2: bucket },
      body: widgetBody({ screenshot: pngDataUrl() }),
    }))
    expect(res.status).toBe(503)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(puts).toHaveLength(0)
  })

  it('keeps a widget report whose screenshot could not be stored, naming no object', async () => {
    const sqlite = freshDb()
    const bucket = { async put() { throw new Error('R2 is down') } } as unknown as R2Bucket
    const res = await feedbackPost(ctx({
      env: { FEEDBACK_DB: asD1(sqlite), CATALOG_R2: bucket },
      body: widgetBody({ screenshot: pngDataUrl() }),
    }))
    expect(res.status).toBe(200)
    expect(sqlite.prepare('SELECT message, screenshot_r2_key FROM general_feedback').get()).toEqual({
      message: 'Test from vitest',
      screenshot_r2_key: '',
    })
  })

  it('stores a widget report whose source is not a string, rather than failing', async () => {
    const sqlite = freshDb()
    const res = await feedbackPost(ctx({ env: { FEEDBACK_DB: asD1(sqlite) }, body: widgetBody({ source: 42 }) }))
    expect(res.status).toBe(200)
    expect(sqlite.prepare('SELECT source FROM general_feedback').get()).toEqual({ source: 'terraviz-standalone' })
  })
})

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * POST /api/general-feedback — the Help → Feedback form. The route needs
 * no sign-in and writes to the database the catalog also uses, so these
 * pin what one request can store: the caller limit (before the body is
 * read), the body cap, the field caps and the daily budget.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import { MAX_BODY_BYTES, RATE_LIMIT, onRequestPost } from './general-feedback'
import { FEEDBACK_BUDGETS, resetFeedbackBudgetForTests } from './_lib/feedback-budget'
import { asD1 } from './v1/_lib/test-helpers'

// A refused insert is remembered per isolate (module state); each test
// starts without one.
beforeEach(() => resetFeedbackBudgetForTests())

const MIGRATIONS_DIR = resolve(__dirname, '../../migrations')

function freshDb(): Database.Database {
  const db = new Database(':memory:')
  for (const file of readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(resolve(MIGRATIONS_DIR, file), 'utf-8'))
  }
  return db
}

let nextCaller = 0
function freshCaller(): string {
  nextCaller++
  return `10.1.${Math.floor(nextCaller / 250)}.${nextCaller % 250}`
}

/**
 * A hand-rolled request: happy-dom's `Request` drops `Origin` and
 * `Content-Length`, and the route reads only `headers.get()`, `body`
 * and `url`. A header given as `null` is left off.
 */
function ctx(opts: {
  env?: Record<string, unknown>
  body?: unknown
  stream?: ReadableStream<Uint8Array>
  headers?: Record<string, string | null>
}) {
  const headers = new Map(
    Object.entries({ Origin: 'http://localhost:5173', 'CF-Connecting-IP': freshCaller(), ...(opts.headers ?? {}) })
      .filter((entry): entry is [string, string] => entry[1] !== null)
      .map(([k, v]) => [k.toLowerCase(), v]),
  )
  return {
    request: {
      url: 'https://terraviz.example.org/api/general-feedback',
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      body: opts.stream ?? new Response(JSON.stringify(opts.body ?? {})).body,
    },
    env: opts.env ?? {},
    params: {},
    data: {},
    waitUntil: () => {},
    passThroughOnException: () => {},
    next: async () => new Response(null),
    functionPath: '/api/general-feedback',
  } as unknown as Parameters<typeof onRequestPost>[0]
}

const report = (overrides: Record<string, unknown> = {}) => ({
  kind: 'bug',
  message: 'The globe went black',
  platform: 'web',
  ...overrides,
})

describe('POST /api/general-feedback', () => {
  it('stores a report from this node', async () => {
    const sqlite = freshDb()
    const res = await onRequestPost(ctx({ env: { FEEDBACK_DB: asD1(sqlite) }, body: report({ datasetId: 'INTERNAL_SOS_1' }) }))
    expect(res.status).toBe(200)
    expect(sqlite.prepare('SELECT kind, message, dataset_id FROM general_feedback').get()).toEqual({
      kind: 'bug',
      message: 'The globe went black',
      dataset_id: 'INTERNAL_SOS_1',
    })
    // ISO, which is what the budget window compares against; the column
    // default would sort below it on the day the window starts.
    const row = sqlite.prepare('SELECT created_at FROM general_feedback').get() as { created_at: string }
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })

  it('refuses a foreign origin', async () => {
    const res = await onRequestPost(ctx({ body: report(), headers: { Origin: 'https://elsewhere.example' } }))
    expect(res.status).toBe(403)
  })

  it('caps the dataset id, which was stored whole', async () => {
    const sqlite = freshDb()
    const res = await onRequestPost(ctx({ env: { FEEDBACK_DB: asD1(sqlite) }, body: report({ datasetId: 'd'.repeat(100_000) }) }))
    expect(res.status).toBe(200)
    const row = sqlite.prepare('SELECT dataset_id FROM general_feedback').get() as { dataset_id: string }
    expect(row.dataset_id).toHaveLength(300)
  })

  it('refuses a body over the cap by its declared length, before reading it', async () => {
    let read = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { read = true; controller.close() },
    }, { highWaterMark: 0 })
    const res = await onRequestPost(ctx({ stream, headers: { 'Content-Length': String(MAX_BODY_BYTES + 1) } }))
    expect(res.status).toBe(413)
    expect(read).toBe(false)
  })

  it('refuses a body over the cap that declares no length', async () => {
    let chunks = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks++
        controller.enqueue(new Uint8Array(64 * 1024).fill(0x20))
      },
    })
    const res = await onRequestPost(ctx({ env: { FEEDBACK_DB: asD1(freshDb()) }, stream }))
    expect(res.status).toBe(413)
    expect(chunks).toBeLessThan(10)
  })

  it('still accepts a report with a screenshot at its own cap', async () => {
    const sqlite = freshDb()
    const screenshot = 'data:image/jpeg;base64,' + 'A'.repeat(200_000 - 'data:image/jpeg;base64,'.length)
    const res = await onRequestPost(ctx({
      env: { FEEDBACK_DB: asD1(sqlite) },
      body: report({ message: 'm'.repeat(2000), contact: 'c'.repeat(200), url: 'u'.repeat(500), screenshot }),
    }))
    expect(res.status).toBe(200)
  })

  it('limits a caller by its IPv6 /64, before reading the body', async () => {
    const env = { FEEDBACK_DB: asD1(freshDb()) }
    for (let i = 1; i <= RATE_LIMIT; i++) {
      const res = await onRequestPost(ctx({ env, body: report(), headers: { 'CF-Connecting-IP': `2001:db8:9:9::${i}` } }))
      expect(res.status, `request ${i}`).toBe(200)
    }
    let read = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { read = true; controller.close() },
    }, { highWaterMark: 0 })
    const res = await onRequestPost(ctx({ env, stream, headers: { 'CF-Connecting-IP': '2001:db8:9:9:abcd::1' } }))
    expect(res.status).toBe(429)
    expect(read).toBe(false)
  })

  it('limits requests with no client address instead of skipping the limit', async () => {
    const env = { FEEDBACK_DB: asD1(freshDb()) }
    let last = 0
    for (let i = 0; i <= RATE_LIMIT; i++) {
      last = (await onRequestPost(ctx({ env, body: report(), headers: { 'CF-Connecting-IP': null } }))).status
    }
    expect(last).toBe(429)
  })

  it('refuses a report once the day\'s budget is spent, storing nothing', async () => {
    const sqlite = freshDb()
    const insert = sqlite.prepare(`INSERT INTO general_feedback (kind, message, created_at) VALUES ('bug', 'seed', ?)`)
    const now = new Date().toISOString()
    for (let i = 0; i < FEEDBACK_BUDGETS.general_feedback.rows; i++) insert.run(now)

    const res = await onRequestPost(ctx({ env: { FEEDBACK_DB: asD1(sqlite) }, body: report({ message: 'new one' }) }))
    expect(res.status).toBe(503)
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM general_feedback WHERE message = 'new one'`).get()).toEqual({ n: 0 })
  })

  it('holds a burst of concurrent reports to the budget', async () => {
    const sqlite = freshDb()
    const insert = sqlite.prepare(`INSERT INTO general_feedback (kind, message, created_at) VALUES ('bug', 'seed', ?)`)
    const now = new Date().toISOString()
    const { rows } = FEEDBACK_BUDGETS.general_feedback
    for (let i = 0; i < rows - 1; i++) insert.run(now)
    const env = { FEEDBACK_DB: asD1(sqlite) }

    const statuses = await Promise.all(Array.from({ length: 30 }, () =>
      Promise.resolve(onRequestPost(ctx({ env, body: report() }))).then(res => res.status)))
    expect(statuses.filter(s => s === 200)).toHaveLength(1)
    expect(statuses.filter(s => s === 503)).toHaveLength(29)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM general_feedback').get()).toEqual({ n: rows })
  })

  it('counts reports stored through the route toward the budget', async () => {
    const sqlite = freshDb()
    const env = { FEEDBACK_DB: asD1(sqlite) }
    for (let i = 0; i < FEEDBACK_BUDGETS.general_feedback.rows; i++) {
      expect((await onRequestPost(ctx({ env, body: report() }))).status, `report ${i + 1}`).toBe(200)
    }
    expect((await onRequestPost(ctx({ env, body: report() }))).status).toBe(503)
  })

  it('refuses a screenshot that is not base64 after its prefix', async () => {
    const res = await onRequestPost(ctx({
      env: { FEEDBACK_DB: asD1(freshDb()) },
      body: report({ screenshot: 'data:image/png;base64,' + '✓'.repeat(1000) }),
    }))
    expect(res.status).toBe(400)
  })
})

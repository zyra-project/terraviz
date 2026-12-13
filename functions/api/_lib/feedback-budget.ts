// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A node-wide ceiling on how many rows anonymous feedback can add to D1
 * in a rolling day, for the three routes that write it without a
 * sign-in: `/api/feedback` (Orbit ratings into `feedback`, the
 * standalone widget into `general_feedback`) and `/api/general-feedback`.
 *
 * Why a budget and not only a rate limit: the routes' limiters are in
 * memory and per isolate, so a caller spreading requests across
 * addresses and isolates is not bounded by them. And the feedback
 * tables live in the same D1 database as the catalog (`FEEDBACK_DB` and
 * `CATALOG_DB` are one database), so filling them stops every publish,
 * retract and audit write on the node.
 *
 * **The budget is the insert's own condition**, not a check before it:
 * each route inserts with `INSERT … SELECT … WHERE <budget>`, and a row
 * that would pass the budget is simply not written (`meta.changes` is
 * 0). D1 runs one statement at a time, so every insert sees the rows
 * before it. A separate check let a burst of concurrent requests all
 * see room and all insert. The condition counts rows created in the
 * last 24 hours, reading at most `rows` entries of the `created_at`
 * index and none of the rows' contents.
 *
 * **Rows, not bytes**: every stored field is capped in bytes by the
 * routes (`truncateUtf8`), so the row bound is also a byte bound:
 * about 160 KB for the largest `feedback` row and 210 KB for the largest
 * `general_feedback` row. Together the two tables grow by at most about
 * 55 MB a day.
 *
 * **What it does not do**: it bounds how fast feedback can grow, not the
 * total. Nothing deletes old feedback, so a caller who spends the budget
 * every day still adds that much a day until the operator deletes it.
 * And spending it stops new feedback for everyone until rows age out of
 * the window: 200 ratings, or 100 reports (the Help form and the
 * standalone widget share one table). That is the trade: losing a day
 * of feedback rather than every catalog write.
 *
 * A refusal is remembered per isolate for `RECHECK_MS`, so a flood of
 * refused requests skips the budget query. On `/api/feedback` each one
 * still runs one indexed `UPDATE` first, which is what lets a comment
 * on a stored rating through while the budget is spent. The first
 * refusal an isolate sees is logged, with the table name alone, so an
 * operator has a signal besides feedback going quiet.
 */

export type FeedbackTable = 'feedback' | 'general_feedback'

/** Rows each table may gain in a rolling day. */
export const FEEDBACK_BUDGETS: Readonly<Record<FeedbackTable, { rows: number }>> = {
  feedback: { rows: 200 },
  general_feedback: { rows: 100 },
}

export const DAY_MS = 24 * 60 * 60 * 1000
/** How long an isolate trusts a refusal before asking D1 again. */
export const RECHECK_MS = 5 * 60 * 1000
/** Seconds a refused caller is told to wait: a recheck interval, since
 *  the rolling window frees room as the oldest rows age out. */
export const FEEDBACK_RETRY_AFTER_S = RECHECK_MS / 1000

/** Refusals this isolate remembers, by table: when to ask D1 again. */
const refusedUntil = new Map<FeedbackTable, number>()

/**
 * The SQL condition an insert carries, and its bindings, in order:
 * true while the table has room. Use it as the `WHERE` of an
 * `INSERT … SELECT`, after the value bindings.
 */
export function budgetCondition(table: FeedbackTable, now: number = Date.now()): { sql: string; binds: unknown[] } {
  const { rows } = FEEDBACK_BUDGETS[table]
  return {
    sql: `(SELECT COUNT(*) FROM (SELECT 1 FROM ${table} WHERE created_at >= ? LIMIT ?)) < ?`,
    binds: [new Date(now - DAY_MS).toISOString(), rows, rows],
  }
}

/** Has this isolate seen `table` refuse within the recheck interval? A
 *  route can answer 503 without a query when it has. */
export function isFeedbackBudgetKnownSpent(table: FeedbackTable, now: number = Date.now()): boolean {
  const until = refusedUntil.get(table)
  if (until === undefined) return false
  if (now < until) return true
  refusedUntil.delete(table)
  return false
}

/** Record that an insert into `table` was refused for want of budget.
 *  Logged once per recheck interval per isolate: the table, nothing
 *  about the caller. */
export function noteFeedbackBudgetSpent(table: FeedbackTable, now: number = Date.now()): void {
  if (!isFeedbackBudgetKnownSpent(table, now)) {
    console.warn(`feedback budget: ${table} has taken its ${FEEDBACK_BUDGETS[table].rows} rows for the last 24 hours; refusing new ones`)
  }
  refusedUntil.set(table, now + RECHECK_MS)
}

/** Test hook: forget every remembered refusal. */
export function resetFeedbackBudgetForTests(): void {
  refusedUntil.clear()
}

/** The response a refused write gets. */
export function feedbackBudgetResponse(headers: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: 'Feedback is not being accepted right now. Try again later.' }), {
    status: 503,
    headers: { ...headers, 'Content-Type': 'application/json', 'Retry-After': String(FEEDBACK_RETRY_AFTER_S) },
  })
}

const encoder = new TextEncoder()
/** `ignoreBOM`, so a value that starts with U+FEFF keeps it: the default
 *  decoder strips it, and the cut would no longer be a prefix. */
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * `value` cut to at most `maxBytes` bytes of UTF-8, at a character
 * boundary. The routes' caps are in bytes because one UTF-16 code unit,
 * which is what `String.length` counts, can take three bytes of UTF-8,
 * and the budget's byte bound is only as good as the caps.
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  // A code unit is at most three bytes, so a short string needs no encoding.
  if (value.length * 3 <= maxBytes) return value
  const bytes = encoder.encode(value)
  if (bytes.length <= maxBytes) return value
  let end = maxBytes
  // Back up over continuation bytes (10xxxxxx) to the start of a character.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return decoder.decode(bytes.subarray(0, end))
}

/** The UTF-8 length of a string. */
export function utf8Length(value: string): number {
  return encoder.encode(value).length
}

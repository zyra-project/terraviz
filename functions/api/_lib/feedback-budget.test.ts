// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  DAY_MS,
  FEEDBACK_BUDGETS,
  RECHECK_MS,
  budgetCondition,
  isFeedbackBudgetKnownSpent,
  noteFeedbackBudgetSpent,
  resetFeedbackBudgetForTests,
  truncateUtf8,
  utf8Length,
} from './feedback-budget'

const MIGRATIONS_DIR = resolve(__dirname, '../../../migrations')

function freshDb(): Database.Database {
  const db = new Database(':memory:')
  for (const file of readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(resolve(MIGRATIONS_DIR, file), 'utf-8'))
  }
  return db
}

const NOW = Date.parse('2026-12-01T12:00:00.000Z')

/** Insert one report under the budget, as the routes do; true if written. */
function insertUnderBudget(db: Database.Database, now: number, createdAt: number = now): boolean {
  const budget = budgetCondition('general_feedback', now)
  const info = db.prepare(
    `INSERT INTO general_feedback (kind, message, created_at) SELECT 'bug', 'm', ? WHERE ${budget.sql}`,
  ).run(new Date(createdAt).toISOString(), ...budget.binds)
  return info.changes === 1
}

beforeEach(() => resetFeedbackBudgetForTests())

describe('budgetCondition', () => {
  it('admits exactly the row bound in a day, then refuses', () => {
    const sqlite = freshDb()
    const { rows } = FEEDBACK_BUDGETS.general_feedback
    for (let i = 0; i < rows; i++) expect(insertUnderBudget(sqlite, NOW), `row ${i + 1}`).toBe(true)
    expect(insertUnderBudget(sqlite, NOW)).toBe(false)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM general_feedback').get()).toEqual({ n: rows })
  })

  it('counts only the last 24 hours', () => {
    const sqlite = freshDb()
    const { rows } = FEEDBACK_BUDGETS.general_feedback
    for (let i = 0; i < rows; i++) insertUnderBudget(sqlite, NOW - DAY_MS - 1000)
    // A day and more ago, so a full day's worth is still room today.
    expect(insertUnderBudget(sqlite, NOW)).toBe(true)
  })

  // The routes' tests check that they write created_at in this form.
  it('counts rows just inside the window, when created_at is ISO', () => {
    const sqlite = freshDb()
    const { rows } = FEEDBACK_BUDGETS.general_feedback
    // Written just inside the window, with the routes' own timestamp form.
    for (let i = 0; i < rows; i++) insertUnderBudget(sqlite, NOW - DAY_MS + 60_000, NOW - DAY_MS + 60_000)
    expect(insertUnderBudget(sqlite, NOW)).toBe(false)
  })

  it('reads only the created_at index, at most the row bound of it', () => {
    const sqlite = freshDb()
    for (const table of ['feedback', 'general_feedback'] as const) {
      const budget = budgetCondition(table, NOW)
      expect(budget.binds).toEqual([new Date(NOW - DAY_MS).toISOString(), FEEDBACK_BUDGETS[table].rows, FEEDBACK_BUDGETS[table].rows])
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN SELECT ${budget.sql}`).all(...budget.binds) as Array<{ detail: string }>
      const details = plan.map(p => p.detail).join('\n')
      expect(details).toMatch(new RegExp(`USING COVERING INDEX idx_${table}_created_at`))
      // `SCAN CONSTANT ROW` is the outer SELECT, which names no table.
      expect(details).not.toMatch(/SCAN (feedback|general_feedback)\b/)
    }
  })
})

describe('remembered refusals', () => {
  it('are remembered for the recheck interval, per table', () => {
    expect(isFeedbackBudgetKnownSpent('feedback', NOW)).toBe(false)
    noteFeedbackBudgetSpent('feedback', NOW)
    expect(isFeedbackBudgetKnownSpent('feedback', NOW + RECHECK_MS - 1)).toBe(true)
    expect(isFeedbackBudgetKnownSpent('general_feedback', NOW)).toBe(false)
    expect(isFeedbackBudgetKnownSpent('feedback', NOW + RECHECK_MS)).toBe(false)
  })
})

describe('truncateUtf8', () => {
  it('leaves a value within the cap alone', () => {
    expect(truncateUtf8('hello', 5)).toBe('hello')
    expect(truncateUtf8('✓✓', 6)).toBe('✓✓')
  })

  it('cuts to at most the cap in bytes, never inside a character', () => {
    for (const sample of ['a✓b✓c✓', '✓'.repeat(50), '😀x'.repeat(20), 'é'.repeat(33), 'plain ascii text', '﻿✓✓✓✓']) {
      for (let cap = 0; cap <= utf8Length(sample) + 2; cap++) {
        const cut = truncateUtf8(sample, cap)
        expect(utf8Length(cut), `${sample} @ ${cap}`).toBeLessThanOrEqual(cap)
        expect(sample.startsWith(cut), `${sample} @ ${cap}`).toBe(true)
        expect(cut).not.toMatch(/�/)
      }
    }
  })
})

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it } from 'vitest'

import { DATA_NOTICE_SEEN_STORAGE_KEY } from '../../src/ui/dataNoticeUI'
import { AssertionError, DATA_NOTICE_SEEN_KEY, assert, summarizeSmoke } from './smoke'

describe('assert', () => {
  it('passes through truthy conditions', () => {
    expect(() => assert(true, 'nope')).not.toThrow()
    expect(() => assert(1, 'nope')).not.toThrow()
  })

  it('throws AssertionError with the message on falsy conditions', () => {
    expect(() => assert(false, 'boom')).toThrow(AssertionError)
    expect(() => assert(0, 'boom')).toThrow('boom')
  })
})

describe('summarizeSmoke', () => {
  it('counts passes and failures and is ok only when none failed', () => {
    expect(
      summarizeSmoke([
        { name: 'a', ok: true },
        { name: 'b', ok: true },
      ]),
    ).toEqual({ passed: 2, failed: 0, ok: true })

    expect(
      summarizeSmoke([
        { name: 'a', ok: true },
        { name: 'b', ok: false, error: 'x' },
      ]),
    ).toEqual({ passed: 1, failed: 1, ok: false })
  })

  it('is ok for an empty run', () => {
    expect(summarizeSmoke([])).toEqual({ passed: 0, failed: 0, ok: true })
  })
})

describe('DATA_NOTICE_SEEN_KEY', () => {
  it("is the key the app keeps a notice's seen wordings under", () => {
    // The tour check clears it to make each load a first contact; a
    // stale copy would leave it clearing nothing and checking the
    // closed notice twice.
    expect(DATA_NOTICE_SEEN_KEY).toBe(DATA_NOTICE_SEEN_STORAGE_KEY)
  })
})

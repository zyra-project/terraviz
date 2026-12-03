// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { announcePolite } from './domUtils'
import { until } from '../test-utils'

const lines = (live: HTMLElement) => Array.from(live.children, (el) => el.textContent)

describe('announcePolite', () => {
  let live: HTMLElement
  beforeEach(() => {
    document.body.innerHTML = '<div id="a11y-announcer" aria-live="polite" aria-atomic="true"></div>'
    live = document.getElementById('a11y-announcer')!
  })
  afterEach(() => { document.body.innerHTML = '' })

  it('writes on the next frame, so the same words twice are still a change', async () => {
    live.textContent = 'Link stale'
    announcePolite('Link stale')
    expect(live.textContent).toBe('')
    await until(() => live.textContent !== '', 'the announcement')
    expect(lines(live)).toEqual(['Link stale'])
  })

  it('reads everything said in one frame, each on its own line, a repeat once', async () => {
    // The region is atomic and each write used to replace the last, so
    // three panels reporting in one pass were read as the third alone.
    announcePolite('Panel 2: Stopped updating')
    announcePolite('Panel 3: Stopped updating')
    announcePolite('Panel 2: Stopped updating')
    await until(() => live.childElementCount > 0, 'the announcement')
    expect(lines(live)).toEqual(['Panel 2: Stopped updating', 'Panel 3: Stopped updating'])

    // The next frame starts afresh.
    announcePolite('Panel 4 is now active')
    await until(() => live.textContent === 'Panel 4 is now active', 'the next announcement')
    expect(lines(live)).toEqual(['Panel 4 is now active'])
  })

  it('keeps the last four lines when a hidden tab has queued more', async () => {
    // A hidden tab runs no frames, so everything said behind it waits
    // for the same one. Four is the most one check across the largest
    // layout has to say.
    for (let i = 1; i <= 6; i++) announcePolite(`Message ${i}`)
    await until(() => live.childElementCount > 0, 'the announcement')
    expect(lines(live)).toEqual(['Message 3', 'Message 4', 'Message 5', 'Message 6'])
  })

  it('does nothing where the page has no live region', () => {
    document.body.innerHTML = ''
    expect(() => announcePolite('anything')).not.toThrow()
  })
})

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { announcePolite, announcePoliteLines, announcementText, publishLayoutPx } from './domUtils'
import { until } from '../test-utils'

const lines = (live: HTMLElement) => Array.from(live.children, (el) => el.textContent)

/** The observer's writes wait for the next animation frame. */
const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()))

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

  it("reads a run in another language in that language's voice", async () => {
    // An operator's Spanish notice on an English page: the framing is
    // the page's, the words are theirs.
    const message = ['HRRR Smoke has a notice: ', { text: 'Solo para investigación.', lang: 'es' }, ''] as const
    announcePolite(message)
    announcePolite(['HRRR Smoke has a notice: ', { text: 'Solo para investigación.', lang: 'es' }, ''])
    await until(() => live.childElementCount > 0, 'the announcement')
    expect(lines(live)).toEqual(['HRRR Smoke has a notice: Solo para investigación.'])
    const run = live.querySelector('span')!
    expect(run.lang).toBe('es')
    expect(run.textContent).toBe('Solo para investigación.')
    expect(announcementText(message)).toBe('HRRR Smoke has a notice: Solo para investigación.')
  })

  it('reads several lines said as one, each its own block, in one place of the four', async () => {
    // The first-launch privacy notice, then a notice on each of four
    // globes: as four announcements they pushed the privacy notice out.
    announcePolite('Privacy notice')
    announcePoliteLines(['Panel 1 notice', 'Panel 2 notice', 'Panel 3 notice', 'Panel 4 notice'])
    await until(() => live.childElementCount > 0, 'the announcement')
    expect(lines(live)).toEqual(['Privacy notice', 'Panel 1 notice', 'Panel 2 notice', 'Panel 3 notice', 'Panel 4 notice'])
    expect(Array.from(live.children, (el) => el.tagName)).toEqual(['P', 'P', 'P', 'P', 'P'])
  })

  it('reads a repeated group once', async () => {
    announcePoliteLines(['A', 'B'])
    announcePoliteLines(['A', 'B'])
    await until(() => live.childElementCount > 0, 'the announcement')
    expect(lines(live)).toEqual(['A', 'B'])
  })

  it('says nothing for an empty group, leaving what the region holds', async () => {
    announcePolite('Earlier')
    await until(() => live.childElementCount > 0, 'the earlier announcement')
    announcePoliteLines([])
    expect(lines(live)).toEqual(['Earlier'])
    await nextFrame()
    expect(lines(live)).toEqual(['Earlier'])
  })

  it('drops the oldest announcement whole, however many lines it has', async () => {
    announcePoliteLines(['A1', 'A2'])
    announcePolite('B')
    announcePolite('C')
    announcePolite('D')
    announcePoliteLines(['E1', 'E2'])
    await until(() => live.childElementCount > 0, 'the announcement')
    expect(lines(live)).toEqual(['B', 'C', 'D', 'E1', 'E2'])
  })

  it('does nothing where the page has no live region', () => {
    document.body.innerHTML = ''
    expect(() => announcePolite('anything')).not.toThrow()
    expect(() => announcePoliteLines(['anything'])).not.toThrow()
  })
})

describe('publishLayoutPx', () => {
  const NAME = '--test-edge'
  let el: HTMLElement
  /** The element's box, as layout would report it. jsdom does no
   *  layout, so the test sets it; a zero height is "no box". */
  let box = { bottom: 62.3, height: 46 }
  /** The callback and options of the one ResizeObserver created. */
  let resize: (() => void) | null = null
  let observed: { target: Element; options?: ResizeObserverOptions }[] = []
  let disconnects = 0
  /** Every publisher a test starts, stopped after it, so one test's
   *  window listener cannot write into the next. */
  let stops: (() => void)[] = []
  const publish = (read: (b: DOMRect) => number | null, movedBy: Element[] = []): (() => void) => {
    const stop = publishLayoutPx(el, NAME, read, movedBy)
    stops.push(stop)
    return stop
  }

  beforeEach(() => {
    document.body.innerHTML = '<div id="thing"></div>'
    el = document.getElementById('thing')!
    box = { bottom: 62.3, height: 46 }
    resize = null
    observed = []
    disconnects = 0
    vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => (
      { top: box.bottom - box.height, bottom: box.bottom, height: box.height, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    ))
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resize = cb }
      observe(target: Element, options?: ResizeObserverOptions): void { observed.push({ target, options }) }
      disconnect(): void { disconnects += 1 }
    })
  })

  afterEach(() => {
    for (const stop of stops) stop()
    stops = []
    document.documentElement.style.removeProperty(NAME)
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const value = (): string => document.documentElement.style.getPropertyValue(NAME)

  it('writes the measurement at once, rounded up to a whole pixel', () => {
    publish((b) => b.bottom)
    expect(value()).toBe('63px')
  })

  it('observes the element\'s border box', () => {
    publish((b) => b.height)
    expect(observed).toEqual([{ target: el, options: { box: 'border-box' } }])
  })

  it('follows a resize the observer reports', async () => {
    publish((b) => b.height)
    box = { bottom: 90, height: 64.2 }
    resize!()
    await nextFrame()
    expect(value()).toBe('65px')
  })

  it('writes an observed resize on the next frame, not inside the observer', async () => {
    publish((b) => b.height)
    box = { bottom: 90, height: 64.2 }
    resize!()
    resize!()
    // A write here could resize another observed element in the same
    // delivery: the browser's "ResizeObserver loop" error.
    expect(value()).toBe('46px')
    await nextFrame()
    expect(value()).toBe('65px')
  })

  it('drops a pending frame when stopped', async () => {
    const stop = publish((b) => b.height)
    box = { bottom: 90, height: 64.2 }
    resize!()
    stop()
    await nextFrame()
    expect(value()).toBe('')
  })

  it('follows a window resize that moves the element without resizing it', () => {
    publish((b) => b.bottom)
    box = { bottom: 54, height: 46 }
    window.dispatchEvent(new Event('resize'))
    expect(value()).toBe('54px')
  })

  it('leaves the property absent while the element has no box, and writes it once it has one', async () => {
    box = { bottom: 0, height: 0 }
    publish((b) => b.bottom)
    expect(value()).toBe('')
    box = { bottom: 62.3, height: 46 }
    resize!()
    await nextFrame()
    expect(value()).toBe('63px')
    box = { bottom: 0, height: 0 }
    resize!()
    await nextFrame()
    expect(value()).toBe('')
  })

  it('does not write a value equal to the one already written', async () => {
    publish((b) => b.bottom)
    // A marker only a write would replace.
    document.documentElement.style.setProperty(NAME, 'marker')
    box = { bottom: 62.9, height: 46 }
    resize!()
    await nextFrame()
    window.dispatchEvent(new Event('resize'))
    expect(value()).toBe('marker')
    box = { bottom: 70, height: 46 }
    resize!()
    await nextFrame()
    expect(value()).toBe('70px')
  })

  it('stops watching and removes the property when stopped', () => {
    const stop = publish((b) => b.bottom)
    stop()
    expect(value()).toBe('')
    expect(disconnects).toBe(1)
    box = { bottom: 90, height: 46 }
    window.dispatchEvent(new Event('resize'))
    expect(value()).toBe('')
  })

  it('leaves the property absent while read says there is nothing to publish', async () => {
    let publishing = false
    publish((b) => (publishing ? b.bottom : null))
    expect(value()).toBe('')
    publishing = true
    resize!()
    await nextFrame()
    expect(value()).toBe('63px')
    publishing = false
    resize!()
    await nextFrame()
    expect(value()).toBe('')
  })

  it('also observes the elements whose size moves it, and measures again when they change', async () => {
    const below = document.createElement('div')
    document.body.append(below)
    publish((b) => b.bottom, [below])
    expect(observed).toEqual([
      { target: el, options: { box: 'border-box' } },
      { target: below, options: { box: 'border-box' } },
    ])
    // The element moved because `below` grew; it did not change size.
    box = { bottom: 40, height: 46 }
    resize!()
    await nextFrame()
    expect(value()).toBe('40px')
  })

  it('measures once, and follows the window, where ResizeObserver is unavailable', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    publish((b) => b.bottom)
    expect(value()).toBe('63px')
    box = { bottom: 54, height: 46 }
    window.dispatchEvent(new Event('resize'))
    expect(value()).toBe('54px')
  })
})

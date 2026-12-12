// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { afterAll, beforeEach, expect, vi } from 'vitest'

// happy-dom does not implement the Canvas 2D API. Stub it globally so any
// test that constructs a canvas (SphereRenderer glow textures, etc.) doesn't
// blow up on `canvas.getContext('2d')`.
if (typeof HTMLCanvasElement !== 'undefined') {
  const mockCtx = {
    drawImage: vi.fn(),
    getImageData: vi.fn().mockReturnValue({ data: new Uint8ClampedArray(4) }),
    putImageData: vi.fn(),
    createRadialGradient: vi.fn().mockReturnValue({ addColorStop: vi.fn() }),
    fillRect: vi.fn(),
    fillStyle: '',
    // The path and text half. Added when the calibration pattern
    // (`src/output/calibrationPattern.ts`) became the first module to
    // stroke and label a canvas under test — it is not special, the
    // stub was simply never completed past what the first caller
    // needed. Anything asserting on *what* was drawn should inject its
    // own recorder rather than reach for these: they record nothing
    // useful, and their job is only to stop a real drawing path
    // throwing in a DOM that has no canvas.
    strokeStyle: '',
    lineWidth: 0,
    font: '',
    textAlign: '',
    textBaseline: '',
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn().mockReturnValue({ width: 0 }),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    clearRect: vi.fn(),
  }
  HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue(mockCtx)
}

// No test reaches the network. happy-dom's `fetch` is a real HTTP client,
// and it resolves a relative path against the page's URL — by default
// `http://localhost:3000` — so a `fetch('/api/...')` that a test forgot
// to stub opens a socket. On a quiet machine that is an ECONNREFUSED the
// code under test logs and degrades from. Once a test has followed a link
// to an https page, the same relative path resolves to *that* host and
// goes out for real. And on a loaded machine the failure can arrive after
// the test has ended, so its log is still pending when the worker closes
// its RPC — an `EnvironmentTeardownError` that exits a run 1 with every
// test green. A whole-suite run found ~20 files sending such requests.
//
// This default fails the request the way a network error does — a
// rejected promise, so code that degrades on a failed fetch takes the
// same path it always took — but at once, without a socket, and naming
// the request. A test that needs a response stubs `fetch` itself
// (`vi.stubGlobal`, `vi.spyOn`, or an injected `fetchFn`), which takes
// precedence over this. `data:` and `blob:` URLs never leave the process,
// so they still go to the environment's own `fetch`.
//
// Refusing is not enough on its own, because most callers degrade
// quietly from a failed fetch: before every request was stubbed, a full
// run sent ~630 of them with every test green. So each refusal is also
// recorded, with the test running and the line that sent it, and that
// test fails once it has finished — the guard's version of MSW's
// `onUnhandledRequest: 'error'`. The request is still refused rather than
// thrown at the caller, so the code takes the path it would have taken.
const LOCAL_SCHEME = /^(data|blob):/i

type RunningTest = { id: string; name: string; concurrent: boolean }

/** Refusals not yet reported. */
const unstubbed: Array<{ what: string; origin?: string; during?: RunningTest }> = []
/** The test whose hooks or body are running; set and cleared below.
 *  Not `expect.getState().currentTestName`, which still names the last
 *  test while a file's `afterAll` runs. */
let runningTest: RunningTest | undefined

const ROOT = `${process.cwd()}/`
/** The line that sent a request: the first stack frame in this repo's
 *  own code — not a dependency, and not this file. */
function originOf(stack = ''): string | undefined {
  for (const frame of stack.split('\n').slice(1)) {
    const at = frame.indexOf(ROOT)
    if (at === -1 || frame.includes('/node_modules/') || frame.includes('test-setup.ts')) continue
    return frame.slice(at + ROOT.length).replace(/\)$/, '').trim()
  }
  return undefined
}

const networkDisabled = (what: string): TypeError => {
  unstubbed.push({ what, origin: originOf(new Error().stack), during: runningTest })
  return new TypeError(
    `[test-setup] network disabled in tests: ${what} was not stubbed. ` +
      'Stub it in the test (vi.stubGlobal, vi.spyOn, or an injected fetchFn).',
  )
}

/**
 * Throw if any request was refused since the last report, naming each
 * and the line that sent it. `current` is the test being failed, or
 * undefined once a file's tests are over.
 *
 * A request is charged to whichever test is running when it is *sent*,
 * which is not always the test that caused it: a chain an earlier test
 * floated can send it during a later one. The message says so, and
 * marks a request sent outside the failing test with where it was sent.
 * Under `.concurrent` "the test running" has no single answer, so there
 * the message names no test rather than guess one; nothing here uses it.
 */
function failOnUnstubbed(current: RunningTest | undefined): void {
  if (unstubbed.length === 0) return
  const found = unstubbed.splice(0)
  const own = found.filter(f => current !== undefined && f.during?.id === current.id).length
  const counts = new Map<string, number>()
  for (const { what, origin, during } of found) {
    const where =
      during === undefined
        ? ' — sent outside any test: at import, between tests, or in a beforeAll / afterAll'
        : current?.concurrent || during.concurrent
          ? ' — sent while concurrent tests were running'
          : during.id === current?.id
            ? ''
            : ` — sent while "${during.name}" was running`
    const line = `${what}${origin ? ` from ${origin}` : ''}${where}`
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  const n = found.length
  const header =
    current === undefined
      ? `This file sent ${n} network request(s), outside its tests, that no stub answered.`
      : current.concurrent
        ? `${n} network request(s) that no stub answered reached the guard while this ` +
          'test ran concurrently with others in its file, any of which may have sent them.'
        : own === n
          ? `This test sent ${n} network request(s) that no stub answered.`
          : own === 0
            ? `${n} network request(s) that no stub answered were sent outside this test, ` +
              'and reached the guard before it finished.'
            : `${n} network request(s) that no stub answered reached the guard before this ` +
              `test finished; it sent ${own} of them.`
  throw new Error(
    `[test-setup] ${header} ` +
      'Each was refused, and the code under test may have degraded quietly ' +
      'from it. Stub it in the test that sends it (vi.stubGlobal, vi.spyOn, ' +
      'or an injected fetchFn), and wait for any request a test floats to ' +
      'finish before the test ends. A request is charged to the test running ' +
      'when it is sent, so one an earlier test floated can land in a later one.' +
      '\n' +
      [...counts].map(([line, times]) => `  ${line}${times > 1 ? ` (×${times})` : ''}`).join('\n'),
  )
}

// Registered by the setup file, so for every test in every file, and
// first: with the `stack` hook order pinned in vitest.config.ts, this
// `beforeEach` runs before the file's own. The check runs from
// `onTestFinished`, after every `afterEach`, cleanup and fixture
// teardown, so a request any of them sends is charged to the test too.
// Not from an `afterEach`: the runner stops at the first `afterEach` that
// throws, so a broken hook in a file would have skipped the check and
// passed this test's requests on to the next, innocent one.
beforeEach(({ task, onTestFinished }) => {
  const running: RunningTest = {
    id: task.id,
    name: expect.getState().currentTestName ?? task.name,
    concurrent: task.concurrent === true,
  }
  runningTest = running
  onTestFinished(() => {
    try {
      failOnUnstubbed(running)
    } finally {
      if (runningTest === running) runningTest = undefined
    }
  })
})
// A file's own `afterAll` runs before this one (the `stack` order again),
// so a request it sends is caught here. What nothing can catch is a
// request sent after every hook has run — a timer a file's last test left
// behind. It is still refused, but nothing is left to fail; that is the
// case `until()` is for.
afterAll(() => failOnUnstubbed(undefined))

const environmentFetch = globalThis.fetch
if (typeof environmentFetch === 'function') {
  const blockedFetch: typeof fetch = (input, init) => {
    // Duck-typed, not `instanceof`: a `URL` or `Request` from another
    // realm (`node:url` under happy-dom) fails the global's check.
    const request = typeof input === 'object' && 'url' in input ? input : undefined
    const url = typeof input === 'string' ? input : request ? request.url : String(input)
    if (LOCAL_SCHEME.test(url)) return environmentFetch(input, init)
    const signal = init?.signal ?? request?.signal
    if (signal?.aborted) return Promise.reject(signal.reason)
    return Promise.reject(networkDisabled(`fetch(${url})`))
  }
  Object.defineProperty(globalThis, 'fetch', {
    value: blockedFetch,
    writable: true,
    configurable: true,
    enumerable: true,
  })
}

// happy-dom's own requests — `XMLHttpRequest`, `navigator.sendBeacon` —
// go through its internal fetcher, not `globalThis.fetch`, so the guard
// above never sees them; with only that guard in place both still reached
// a listener on :3000. Its interceptor sees every one. Refusing there
// fails an XHR with an `error` event, as a dead network would. A beacon
// has no caller to hand the failure to — happy-dom does not catch it — so
// a leaked one surfaces as an unhandled rejection that fails the run,
// naming the URL — as a beacon refused by the empty :3000 did before.
// Either way the refusal is recorded like a `fetch`, and fails its test.
// (Page loads from `window.open` / `target="_blank"` are off altogether:
// see `navigation` in vitest.config.ts.)
type HappyDomRequest = { request: { url: string } }
const happyDOM = (
  globalThis as { happyDOM?: { settings: { fetch: { interceptor: unknown } } } }
).happyDOM
if (happyDOM) {
  const refuse = ({ request }: HappyDomRequest): void => {
    if (!LOCAL_SCHEME.test(request.url)) throw networkDisabled(`request to ${request.url}`)
  }
  happyDOM.settings.fetch.interceptor = {
    beforeAsyncRequest: async (context: HappyDomRequest) => refuse(context),
    beforeSyncRequest: (context: HappyDomRequest) => refuse(context),
  }
}

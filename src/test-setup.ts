// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { vi } from 'vitest'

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
// and it resolves a relative path against the page's default URL,
// `http://localhost:3000` — so a `fetch('/api/...')` that a test forgot
// to stub opens a socket. On a quiet machine that is an ECONNREFUSED the
// code under test logs and degrades from; after a test has navigated the
// window to an https page it is a Mixed Content SecurityError instead;
// and on a loaded machine the failure can arrive after the test has
// ended, so its log is still pending when the worker closes its RPC —
// an `EnvironmentTeardownError` that exits a run 1 with every test
// green. A whole-suite run found ~40 files doing this.
//
// This default fails the request the way a network error does — a
// rejected promise, so code that degrades on a failed fetch takes the
// same path it always took — but at once, without a socket, and naming
// the request. A test that needs a response stubs `fetch` itself
// (`vi.stubGlobal`, `vi.spyOn`, or an injected `fetchFn`), which takes
// precedence over this. `data:` and `blob:` URLs never leave the process,
// so they still go to the environment's own `fetch`.
const environmentFetch = globalThis.fetch
if (typeof environmentFetch === 'function') {
  const blockedFetch: typeof fetch = (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (/^(data|blob):/i.test(url)) return environmentFetch(input, init)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    if (signal?.aborted) return Promise.reject(signal.reason)
    return Promise.reject(
      new TypeError(
        `[test-setup] network disabled in tests: fetch(${url}) was not stubbed. ` +
          'Stub it in the test (vi.stubGlobal, vi.spyOn, or an injected fetchFn).',
      ),
    )
  }
  Object.defineProperty(globalThis, 'fetch', {
    value: blockedFetch,
    writable: true,
    configurable: true,
    enumerable: true,
  })
}

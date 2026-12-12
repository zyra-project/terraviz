// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: {
    environment: 'happy-dom',
    environmentOptions: {
      happyDOM: {
        settings: {
          // No test reaches the network (see the guard in
          // src/test-setup.ts). Following a `target="_blank"` link or
          // calling `window.open` makes happy-dom open a second page and
          // load its URL — the Meet Orbit link test did exactly this,
          // GET http://localhost:3000/orbit. The guard's interceptor
          // would refuse that load, but the page then logs a failed
          // request for every link a test follows; this keeps the new
          // page's URL (tests can still read it) without loading
          // anything. The main frame needs nothing: happy-dom never
          // loads a navigation of the test's own window, only sets its
          // URL.
          navigation: { disableChildPageNavigation: true },
        },
      },
    },
    include: [
      'src/**/*.test.ts',
      'src/**/*.spec.ts',
      'functions/**/*.test.ts',
      'scripts/**/*.test.ts',
      'cli/**/*.test.ts',
      'grafana/**/*.test.ts',
    ],
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
    // vitest's default, pinned because the network guard in the setup
    // file relies on it: its `beforeEach` must run before a file's own
    // hooks and its `afterAll` after them, so that a request one of those
    // sends is still caught and charged to the right place.
    sequence: { hooks: 'stack' },
    reporters: ['default', 'junit'],
    outputFile: {
      junit: './coverage/junit.xml',
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.spec.ts', 'src/main.ts'],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src')
    }
  }
})

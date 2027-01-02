// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Whether a request's `Origin` is this site's own page, or one of the two
 * local dev servers, which proxy `/api` to a node. It keeps other
 * websites out. It does not stop a program, which can send any `Origin`.
 */
const DEV_ORIGINS = new Set(['http://localhost:5173', 'http://localhost:4173'])

export function isOwnPage(origin: string | null, requestUrl: string): boolean {
  return origin !== null && (DEV_ORIGINS.has(origin) || origin === new URL(requestUrl).origin)
}

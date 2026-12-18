// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project
// @vitest-environment node

/**
 * The feed's pure layer: the cursor codec, the limit parse, and how a
 * page is cut from a store — the settle watermark, tombstones, and a
 * cursor that never moves backwards. The store is a fake over an
 * in-memory list, so every case states its rows outright.
 */

import { describe, expect, it, vi } from 'vitest'
import type { DatasetRow, DecorationRows, NodeIdentityRow } from './catalog-store'
import type { WireDataset } from './dataset-serializer'
import {
  FEED_DEFAULT_LIMIT,
  FEED_MAX_LIMIT,
  FEED_PAGE_MAX_BYTES,
  FEED_SETTLE_SECONDS,
  buildFeedPage,
  decodeFeedCursor,
  encodeFeedCursor,
  parseFeedLimit,
  type FederatedRow,
  type FederationFeedStore,
  type FeedPosition,
} from './federation-feed'
import { PULL_MAX_BODY_BYTES } from './federation-subscriber'

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url')

/** A real cursor rewritten into the standard base64 alphabet. */
const standardAlphabetCursor = (() => {
  for (const id of ['>', '>>', '>>>', '?', '??', '???']) {
    const c = encodeFeedCursor({ updatedAt: '2026-01-01T00:00:00.000Z', id })
    if (/[-_]/.test(c)) return c.replace(/-/g, '+').replace(/_/g, '/')
  }
  throw new Error('no fixture id reached the url-safe characters')
})()

describe('feed cursor', () => {
  it('round-trips a position, including an empty and a non-ASCII id', () => {
    for (const pos of [
      { updatedAt: '2026-01-01T00:00:00.000Z', id: 'DS000AAAAAAAAAAAAAAAAAAAAA' },
      { updatedAt: '2026-01-01T00:00:00.000Z', id: '' },
      { updatedAt: '2026-01-01T00:00:00.000Z', id: 'é—✓' },
    ]) {
      const cursor = encodeFeedCursor(pos)
      expect(cursor).toMatch(/^v1\.[A-Za-z0-9_-]+$/)
      expect(decodeFeedCursor(cursor)).toEqual(pos)
    }
  })

  it.each([
    ['empty', ''],
    ['no prefix', b64url('["2026-01-01T00:00:00.000Z","x"]')],
    ['another version', 'v2.' + b64url('["2026-01-01T00:00:00.000Z","x"]')],
    ['padding', 'v1.' + Buffer.from('["a","bc"]').toString('base64')],
    ['standard alphabet', standardAlphabetCursor],
    ['impossible length', 'v1.AAAAA'],
    ['invalid UTF-8', 'v1.' + Buffer.from([0xff, 0xfe]).toString('base64url')],
    ['not JSON', 'v1.' + b64url('nope')],
    ['an object', 'v1.' + b64url('{"updatedAt":"a","id":"b"}')],
    ['one element', 'v1.' + b64url('["2026-01-01T00:00:00.000Z"]')],
    ['three elements', 'v1.' + b64url('["a","b","c"]')],
    ['a number', 'v1.' + b64url('[1,"b"]')],
    ['an empty time', 'v1.' + b64url('["","b"]')],
    ['a control character', 'v1.' + b64url('["2026\\n","b"]')],
    ['an overlong id', 'v1.' + b64url(JSON.stringify(['a', 'x'.repeat(129)]))],
    ['an overlong cursor', 'v1.' + 'A'.repeat(512)],
  ])('rejects %s', (_name, cursor) => {
    expect(decodeFeedCursor(cursor)).toBeNull()
  })
})

describe('parseFeedLimit', () => {
  it('defaults when absent', () => {
    expect(parseFeedLimit(null)).toBe(FEED_DEFAULT_LIMIT)
  })

  it.each(['1', '42', String(FEED_MAX_LIMIT)])('accepts %s', raw => {
    expect(parseFeedLimit(raw)).toBe(Number(raw))
  })

  it.each(['', '0', '01', '-1', '1.5', '1e2', ' 5', 'abc', String(FEED_MAX_LIMIT + 1), '99999'])(
    'rejects %j',
    raw => {
      expect(parseFeedLimit(raw)).toBeNull()
    },
  )
})

// --- buildFeedPage over a fake store ----------------------------------------

const IDENTITY = { node_id: 'NODE000', public_key: 'ed25519:x' } as NodeIdentityRow
const NOW_MS = Date.parse('2026-02-01T00:00:00.000Z')
const UNTIL = new Date(NOW_MS - FEED_SETTLE_SECONDS * 1000).toISOString()

function row(id: string, updatedAt: string, visible = true): FederatedRow {
  return { row: { id, updated_at: updatedAt } as DatasetRow, visible }
}

function fakeStore(rows: FederatedRow[]) {
  const calls: Array<{ nodeId: string; after: FeedPosition | null; until: string; limit: number }> = []
  const decorated: string[][] = []
  const store: FederationFeedStore = {
    getNodeIdentity: async () => IDENTITY,
    listFederatedRows: async q => {
      calls.push(q)
      const key = (r: FederatedRow) => [r.row.updated_at, r.row.id] as const
      return rows
        .filter(r => r.row.updated_at <= q.until)
        .filter(r => {
          if (!q.after) return true
          const [u, i] = key(r)
          return u > q.after.updatedAt || (u === q.after.updatedAt && i > q.after.id)
        })
        .sort((a, b) => (key(a).join('\0') < key(b).join('\0') ? -1 : 1))
        .slice(0, q.limit)
    },
    getDecorations: async ids => {
      decorated.push(ids)
      return new Map(ids.map(id => [id, {} as DecorationRows]))
    },
  }
  return { store, calls, decorated }
}

const serialize = (r: DatasetRow) => ({ id: r.id }) as unknown as WireDataset

function page(store: FederationFeedStore, after: FeedPosition | null, limit = 10) {
  return buildFeedPage(store, { identity: IDENTITY, after, limit, nowMs: NOW_MS, serialize })
}

describe('buildFeedPage', () => {
  it('holds one unserializable row without blocking progress past it', async () => {
    const { store } = fakeStore(['A', 'B', 'C'].map(id => row(id, '2026-01-01T00:00:00.000Z')))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const body = await buildFeedPage(store, {
      identity: IDENTITY, after: null, limit: 2, nowMs: NOW_MS,
      serialize: record => {
        if (record.id === 'B') throw new SyntaxError('Unexpected token, "secret" is not valid JSON')
        return serialize(record)
      },
    })
    expect(body.datasets.map(record => record.id)).toEqual(['A'])
    expect(body.held).toEqual(['B'])
    expect(body.has_more).toBe(true)
    const after = decodeFeedCursor(body.cursor)
    expect(after?.id).toBe('B')
    const next = await page(store, after)
    expect(next.datasets.map(record => record.id)).toEqual(['C'])
    expect(next).not.toHaveProperty('held')
    // One line for the page, naming the error's kind but not its text.
    expect(errors).toHaveBeenCalledTimes(1)
    expect(errors).toHaveBeenCalledWith('[federation/feed] held unserializable rows', 1, 'B', 'SyntaxError')
    expect(JSON.stringify(errors.mock.calls)).not.toContain('secret')
    errors.mockRestore()
  })

  // The feed cannot tell a bad row from a broken serializer, so it does
  // not try: every failure is held, and the subscriber keeps its copies.
  it('holds every unserializable row, even a whole page of them', async () => {
    const { store } = fakeStore([
      row('A', '2026-01-01T00:00:00.000Z'),
      row('B', '2026-01-01T00:00:00.000Z', false),
      row('C', '2026-01-01T00:00:00.000Z'),
    ])
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const body = await buildFeedPage(store, { identity: IDENTITY, after: null, limit: 10, nowMs: NOW_MS, serialize: () => { throw new Error('broken serializer') } })
    expect(body.datasets).toEqual([])
    expect(body.held).toEqual(['A', 'C'])
    // A retraction needs no serializer, so it still goes out.
    expect(body.tombstones).toEqual(['B'])
    expect(body.has_more).toBe(false)
    expect(decodeFeedCursor(body.cursor)!.updatedAt > '2026-01-01T00:00:00.000Z').toBe(true)
    expect(errors).toHaveBeenCalledTimes(1)
    errors.mockRestore()
  })

  it('asks for one row past the limit, up to the settle watermark', async () => {
    const { store, calls } = fakeStore([])
    await page(store, null, 7)
    expect(calls).toEqual([{ nodeId: 'NODE000', after: null, until: UNTIL, limit: 8 }])
  })

  it('serialises visible rows, tombstones the rest, and decorates only the visible', async () => {
    const { store, decorated } = fakeStore([
      row('A', '2026-01-01T00:00:00.000Z'),
      row('B', '2026-01-02T00:00:00.000Z', false),
      row('C', '2026-01-03T00:00:00.000Z'),
    ])
    const body = await page(store, null)
    expect(body.schema_version).toBe(1)
    expect(body.node_id).toBe('NODE000')
    expect(body.generated_at).toBe(UNTIL)
    expect(body.datasets.map(d => d.id)).toEqual(['A', 'C'])
    expect(body.tombstones).toEqual(['B'])
    expect(body.has_more).toBe(false)
    // A page with nothing held does not carry the field at all, so its
    // signed bytes are the same as before `held` existed.
    expect(body).not.toHaveProperty('held')
    expect(decorated).toEqual([['A', 'C']])
  })

  it('leaves out rows inside the settle window', async () => {
    const recent = new Date(NOW_MS - 10_000).toISOString()
    const { store } = fakeStore([row('A', '2026-01-01T00:00:00.000Z'), row('B', recent)])
    const body = await page(store, null)
    expect(body.datasets.map(d => d.id)).toEqual(['A'])
    // The final cursor sits at the watermark, so B is still ahead of it.
    expect(decodeFeedCursor(body.cursor)).toEqual({ updatedAt: UNTIL, id: '' })
  })

  it('pages through ties on updated_at without a gap or a repeat', async () => {
    const t = '2026-01-05T00:00:00.000Z'
    const ids = ['A', 'B', 'C', 'D', 'E']
    const { store } = fakeStore(ids.map(id => row(id, t)))
    const seen: string[] = []
    let after: FeedPosition | null = null
    for (let i = 0; i < 10; i++) {
      const body = await page(store, after, 2)
      seen.push(...body.datasets.map(d => d.id))
      after = decodeFeedCursor(body.cursor)
      if (!body.has_more) break
    }
    expect(seen).toEqual(ids)
    expect(after).toEqual({ updatedAt: UNTIL, id: '' })
  })

  it('keeps the last row as the cursor when it sits exactly on the watermark', async () => {
    const { store } = fakeStore([row('A', UNTIL)])
    const body = await page(store, null)
    expect(body.has_more).toBe(false)
    expect(decodeFeedCursor(body.cursor)).toEqual({ updatedAt: UNTIL, id: 'A' })
  })

  it('never moves a cursor backwards', async () => {
    const future = { updatedAt: '2030-01-01T00:00:00.000Z', id: 'Z' }
    const { store } = fakeStore([row('A', '2026-01-01T00:00:00.000Z')])
    const body = await page(store, future)
    expect(body.datasets).toEqual([])
    expect(decodeFeedCursor(body.cursor)).toEqual(future)
  })

  it('moves an older cursor up to the watermark when nothing is left', async () => {
    const { store } = fakeStore([row('A', '2026-01-01T00:00:00.000Z')])
    const first = await page(store, null)
    const second = await page(store, decodeFeedCursor(first.cursor))
    expect(second.datasets).toEqual([])
    expect(second.tombstones).toEqual([])
    expect(decodeFeedCursor(second.cursor)).toEqual({ updatedAt: UNTIL, id: '' })
  })
})

describe('buildFeedPage — the byte budget', () => {
  // A record of about `kb` kilobytes, as a volume row's layout and scale
  // make one heavier than the rest.
  const heavy = (kb: number) => (r: DatasetRow) => ({ id: r.id, pad: 'x'.repeat(kb * 1024) }) as unknown as WireDataset

  it('cuts a page short before its records pass the budget, and resumes at the row it left out', async () => {
    const ids = ['A', 'B', 'C', 'D', 'E']
    const { store } = fakeStore(ids.map((id, i) => row(id, `2026-01-0${i + 1}T00:00:00.000Z`)))
    const opts = { identity: IDENTITY, limit: 10, nowMs: NOW_MS, serialize: heavy(40), maxBytes: 100 * 1024 }
    const first = await buildFeedPage(store, { ...opts, after: null })
    expect(first.datasets.map(d => d.id)).toEqual(['A', 'B'])
    expect(first.has_more).toBe(true)
    expect(decodeFeedCursor(first.cursor)).toEqual({ updatedAt: '2026-01-02T00:00:00.000Z', id: 'B' })
    const seen = [...first.datasets.map(d => d.id)]
    let after = decodeFeedCursor(first.cursor)
    for (let i = 0; i < 5; i++) {
      const body = await buildFeedPage(store, { ...opts, after })
      seen.push(...body.datasets.map(d => d.id))
      after = decodeFeedCursor(body.cursor)
      if (!body.has_more) break
    }
    expect(seen).toEqual(ids)
  })

  it('always carries the first row, however heavy, so the feed never stalls on one', async () => {
    const { store } = fakeStore([row('A', '2026-01-01T00:00:00.000Z'), row('B', '2026-01-02T00:00:00.000Z')])
    const body = await buildFeedPage(store, {
      identity: IDENTITY, after: null, limit: 10, nowMs: NOW_MS, serialize: heavy(200), maxBytes: 100 * 1024,
    })
    expect(body.datasets.map(d => d.id)).toEqual(['A'])
    expect(body.has_more).toBe(true)
    expect(decodeFeedCursor(body.cursor)?.id).toBe('A')
  })

  it('counts tombstones and held rows by their ids, and keeps them in order with the rest', async () => {
    const { store } = fakeStore([
      row('A', '2026-01-01T00:00:00.000Z'),
      row('B', '2026-01-02T00:00:00.000Z', false),
      row('C', '2026-01-03T00:00:00.000Z'),
      row('D', '2026-01-04T00:00:00.000Z'),
    ])
    const serialize = (r: DatasetRow) => {
      if (r.id === 'C') throw new TypeError('bad row')
      return heavy(40)(r)
    }
    // A's record, then 3 bytes each for "B" and "C": a budget with room
    // for both ids carries them, and one a byte short of that leaves C
    // to the next page, which only a weight for the ids can do.
    const weightA = JSON.stringify(heavy(40)(row('A', '2026-01-01T00:00:00.000Z').row)).length
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const body = await buildFeedPage(store, {
      identity: IDENTITY, after: null, limit: 10, nowMs: NOW_MS, maxBytes: weightA + 6, serialize,
    })
    const short = await buildFeedPage(store, {
      identity: IDENTITY, after: null, limit: 10, nowMs: NOW_MS, maxBytes: weightA + 5, serialize,
    })
    errors.mockRestore()
    expect(body.datasets.map(d => d.id)).toEqual(['A'])
    expect(body.tombstones).toEqual(['B'])
    expect(body.held).toEqual(['C'])
    expect(body.has_more).toBe(true)
    expect(decodeFeedCursor(body.cursor)?.id).toBe('C')
    expect(short.tombstones).toEqual(['B'])
    expect(short.held).toBeUndefined()
    expect(decodeFeedCursor(short.cursor)?.id).toBe('B')
  })

  it('cuts a page between rows that share a time, and resumes at the next id', async () => {
    const at = '2026-01-01T00:00:00.000Z'
    const { store } = fakeStore(['A', 'B', 'C', 'D'].map(id => row(id, at)))
    const opts = { identity: IDENTITY, limit: 10, nowMs: NOW_MS, serialize: heavy(40), maxBytes: 100 * 1024 }
    const first = await buildFeedPage(store, { ...opts, after: null })
    expect(first.datasets.map(d => d.id)).toEqual(['A', 'B'])
    expect(decodeFeedCursor(first.cursor)).toEqual({ updatedAt: at, id: 'B' })
    const second = await buildFeedPage(store, { ...opts, after: decodeFeedCursor(first.cursor) })
    expect(second.datasets.map(d => d.id)).toEqual(['C', 'D'])
    expect(second.has_more).toBe(false)
  })

  it('keeps a page of ordinary rows whole under the default budget', async () => {
    const ids = Array.from({ length: FEED_MAX_LIMIT }, (_, i) => `DS${String(i).padStart(4, '0')}`)
    const { store } = fakeStore(ids.map(id => row(id, '2026-01-01T00:00:00.000Z')))
    const body = await buildFeedPage(store, {
      identity: IDENTITY, after: null, limit: FEED_MAX_LIMIT, nowMs: NOW_MS, serialize: heavy(8),
    })
    expect(body.datasets).toHaveLength(FEED_MAX_LIMIT)
    expect(body.has_more).toBe(false)
  })

  it('cuts a full page of rows at both volume caps under a subscriber’s page limit', async () => {
    const ids = Array.from({ length: FEED_MAX_LIMIT }, (_, i) => `DS${String(i).padStart(4, '0')}`)
    const { store } = fakeStore(ids.map(id => row(id, '2026-01-01T00:00:00.000Z')))
    const body = await buildFeedPage(store, {
      identity: IDENTITY, after: null, limit: FEED_MAX_LIMIT, nowMs: NOW_MS, serialize: heavy(36),
    })
    expect(body.datasets.length).toBeLessThan(FEED_MAX_LIMIT)
    expect(body.has_more).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(body)).byteLength).toBeLessThanOrEqual(FEED_PAGE_MAX_BYTES + 64 * 1024)
    expect(FEED_PAGE_MAX_BYTES + 64 * 1024).toBeLessThan(PULL_MAX_BODY_BYTES)
  })
})

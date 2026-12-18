// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

// @vitest-environment node

/**
 * Phase 5 conformance: one node's real feed route, pulled by another
 * node's real subscriber engine, each on its own migrated SQLite
 * catalog. Nothing between them is stubbed except the network, which
 * routes the subscriber's request to the publisher's handler.
 *
 * What this pins is that the two halves agree: a full sync mirrors
 * exactly the rows the publisher's feed lists, an incremental pull
 * applies a tombstone, and a page altered in transit or signed by a
 * key other than the pinned one changes nothing.
 *
 * Run alone with `npm run test:federation`.
 */

import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Ajv from 'ajv'
import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onRequestGet, resetFeedSigningKeyCache } from './feed'
import { asD1, makeCtx, seedFixtures } from '../_lib/test-helpers'
import { d1FederationMirrorStore, d1FederationPeerStore } from '../_lib/federation-mirror-d1'
import { pullPeer, type PullOptions } from '../_lib/federation-subscriber'
import { parseWireVolume } from '../../../../src/types/volume-wire'
import { VOLUME_ROW_BOX, VOLUME_SCALE, volumeColumns } from '../../../../src/types/volume-wire.test-fixtures'

const ORIGIN = 'https://publisher.example.org'
const NOW = new Date('2026-02-01T00:00:00.000Z')

function makeKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const secret = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string }
  return { secret, wire: `ed25519:${Buffer.from(jwk.x, 'base64url').toString('base64')}` }
}

const KEYS = makeKeyPair()
const OTHER = makeKeyPair()
const idOf = (i: number) => `DS${String(i).padStart(3, '0')}` + 'A'.repeat(21)

let publisher: Database.Database
let publisherEnv: Record<string, unknown>
let subscriber: Database.Database
let tamper: ((text: string) => string) | null
let run = 0

/** The network: every subscriber request lands on the publisher's handler. */
const network: typeof fetch = async (input, init) => {
  expect(init?.redirect).toBe('manual')
  const url = String(input)
  expect(url.startsWith(`${ORIGIN}/api/v1/federation/feed`)).toBe(true)
  const res = await onRequestGet(makeCtx({ url, env: publisherEnv }))
  if (!tamper) return res
  return new Response(tamper(await res.text()), { status: res.status, headers: res.headers })
}

async function addPeer(publicKey = KEYS.wire) {
  await d1FederationPeerStore(asD1(subscriber)).addPeer(
    { id: 'NODE000', baseUrl: ORIGIN, displayName: 'Publisher', publicKey },
    NOW.toISOString(),
  )
}

async function pull(opts: PullOptions = {}) {
  const peer = await d1FederationPeerStore(asD1(subscriber)).getPeer('NODE000')
  if (!peer) throw new Error('peer missing')
  return pullPeer(
    peer,
    {
      fetch: network,
      store: d1FederationMirrorStore(asD1(subscriber)),
      now: () => Date.now(),
      newRunId: () => `RUN${++run}${Date.now()}`,
    },
    opts,
  )
}

const mirrored = () =>
  (
    subscriber.prepare('SELECT remote_id, origin_node FROM federated_datasets ORDER BY remote_id').all() as Array<{
      remote_id: string
      origin_node: string
    }>
  )

/** Every id the publisher's feed lists, read straight off the route. */
async function feedIds(): Promise<string[]> {
  const ids: string[] = []
  let query = '?limit=250'
  for (;;) {
    const res = await onRequestGet(makeCtx({ url: `${ORIGIN}/api/v1/federation/feed${query}`, env: publisherEnv }))
    const body = (await res.json()) as { datasets: Array<{ id: string }>; cursor: string; has_more: boolean }
    ids.push(...body.datasets.map(d => d.id))
    if (!body.has_more) return ids.sort()
    query = `?limit=250&since=${encodeURIComponent(body.cursor)}`
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  resetFeedSigningKeyCache()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  tamper = null
  publisher = seedFixtures({ count: 7 })
  publisher.prepare('UPDATE node_identity SET public_key = ?').run(KEYS.wire)
  publisherEnv = {
    CATALOG_DB: asD1(publisher),
    FEDERATION_ENABLED: 'true',
    FEDERATION_ABUSE_CONTACT: 'abuse@test.local',
    NODE_ID_PRIVATE_KEY_PEM: KEYS.secret,
  }
  subscriber = seedFixtures({ count: 0 })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('federation conformance: feed route ↔ subscriber engine', () => {
  it('a full sync over several pages mirrors exactly what the feed lists', async () => {
    publisher.prepare('UPDATE datasets SET is_hidden = 1 WHERE id = ?').run(idOf(4))
    await addPeer()
    const expected = await feedIds()
    expect(expected.length).toBeGreaterThan(2)
    expect(expected).not.toContain(idOf(4))

    const result = await pull({ pageLimit: 2 })
    expect(result).toMatchObject({ ok: true, full: true, complete: true })
    expect(result.pages).toBeGreaterThan(1)
    expect(mirrored().map(r => r.remote_id)).toEqual(expected)
    expect(new Set(mirrored().map(r => r.origin_node))).toEqual(new Set(['NODE000']))
  })

  it('an incremental pull applies a tombstone the publisher emits', async () => {
    await addPeer()
    expect((await pull()).ok).toBe(true)
    expect(mirrored().map(r => r.remote_id)).toContain(idOf(1))

    vi.setSystemTime(new Date('2026-02-02T00:00:00.000Z'))
    publisher
      .prepare("UPDATE datasets SET retracted_at = '2026-02-01T12:00:00.000Z', updated_at = '2026-02-01T12:00:00.000Z' WHERE id = ?")
      .run(idOf(1))
    const result = await pull()
    expect(result).toMatchObject({ ok: true, full: false, tombstoned: 1 })
    expect(mirrored().map(r => r.remote_id)).not.toContain(idOf(1))
    expect(mirrored().map(r => r.remote_id)).toEqual(await feedIds())
  })

  it('serves a federated row over the feed as a full row a subscriber mirrors', async () => {
    // A `federated` dataset is withheld from the public catalog but
    // shared with subscribed peers. It must ride the feed as a *full*
    // row, never a tombstone — the whole point of the visibility. If
    // the feed judged visibility by the public-only predicate it would
    // ship this id under `tombstones` and the subscriber would never
    // mirror it.
    publisher.prepare("UPDATE datasets SET visibility = 'federated' WHERE id = ?").run(idOf(2))
    await addPeer()

    const res = await onRequestGet(makeCtx({ url: `${ORIGIN}/api/v1/federation/feed?limit=250`, env: publisherEnv }))
    const body = (await res.json()) as { datasets: Array<{ id: string }>; tombstones: string[] }
    expect(body.datasets.map(d => d.id)).toContain(idOf(2))
    expect(body.tombstones).not.toContain(idOf(2))

    expect(await pull({ pageLimit: 250 })).toMatchObject({ ok: true, full: true, complete: true })
    expect(mirrored().map(r => r.remote_id)).toContain(idOf(2))
  })

  it('ships a retracted federated row as a tombstone', async () => {
    publisher.prepare("UPDATE datasets SET visibility = 'federated' WHERE id = ?").run(idOf(3))
    await addPeer()
    expect((await pull()).ok).toBe(true)
    expect(mirrored().map(r => r.remote_id)).toContain(idOf(3))

    vi.setSystemTime(new Date('2026-02-02T00:00:00.000Z'))
    publisher
      .prepare("UPDATE datasets SET retracted_at = '2026-02-01T12:00:00.000Z', updated_at = '2026-02-01T12:00:00.000Z' WHERE id = ?")
      .run(idOf(3))
    expect(await pull()).toMatchObject({ ok: true, full: false, tombstoned: 1 })
    expect(mirrored().map(r => r.remote_id)).not.toContain(idOf(3))
  })

  it('hiding discloses no tombstone and removes the mirror only after a full scan and deferred sweep', async () => {
    await addPeer()
    expect((await pull()).ok).toBe(true)
    publisher.prepare('UPDATE datasets SET is_hidden = 1 WHERE id = ?').run(idOf(1))
    expect(await feedIds()).not.toContain(idOf(1))
    expect(await pull()).toMatchObject({ ok: true, tombstoned: 0 })
    expect(mirrored().map(row => row.remote_id)).toContain(idOf(1))
    expect(await pull({ full: true })).toMatchObject({ ok: true, reconcilePending: true })
    expect(mirrored().map(row => row.remote_id)).toContain(idOf(1))
    const pending = subscriber.prepare('SELECT sweep_after FROM federation_peers').get() as { sweep_after: number }
    vi.setSystemTime(new Date(pending.sweep_after + 1))
    expect(await pull()).toMatchObject({ ok: true, reconcilePending: false })
    expect(mirrored().map(row => row.remote_id)).not.toContain(idOf(1))
  })

  // A publisher whose serializer breaks cannot serve any row. It lists
  // each one as held, so the subscriber keeps its copies and the sweep
  // after the full sync drops nothing.
  it('a broken serializer on the publisher holds every row, and the mirror keeps them', async () => {
    await addPeer()
    expect((await pull()).ok).toBe(true)
    const stored = () => subscriber.prepare('SELECT remote_id, payload_json FROM federated_datasets ORDER BY remote_id').all()
    const before = stored()
    expect(before.length).toBeGreaterThan(1)
    // A non-finite number, which the feed's canonical JSON refuses, on every row.
    publisher.prepare('UPDATE datasets SET weight = ?').run(Infinity)
    expect(await pull({ full: true })).toMatchObject({
      ok: true,
      complete: true,
      upserted: 0,
      held: before.length,
      reconcilePending: true,
    })
    const pending = subscriber.prepare('SELECT sweep_after FROM federation_peers').get() as { sweep_after: number }
    vi.setSystemTime(new Date(pending.sweep_after + 1))

    expect(await pull()).toMatchObject({ ok: true, reconciled: 0, reconcilePending: false })
    expect(stored()).toEqual(before)
  })

  it('a page altered in transit fails verification and changes nothing', async () => {
    await addPeer()
    tamper = text => {
      const body = JSON.parse(text) as { datasets: Array<{ title: string }> }
      body.datasets[0].title = 'Altered'
      return JSON.stringify(body)
    }
    const result = await pull()
    expect(result.ok).toBe(false)
    expect(result.error).toBe('bad-signature')
    expect(mirrored()).toEqual([])
  })

  it('a peer pinned to another key fails verification and changes nothing', async () => {
    await addPeer(OTHER.wire)
    const result = await pull()
    expect(result.ok).toBe(false)
    expect(result.error).toBe('bad-signature')
    expect(mirrored()).toEqual([])
  })
})

// Phase 4a's gate (docs/VOLUMETRIC_PHASE4_PLAN.md): a volume row crosses
// the feed as an additive field, and an old reader shown it reads the 2D
// companion and nothing else.
describe('federation conformance: a volume row', () => {
  const feedSchema = JSON.parse(readFileSync(resolve(process.cwd(), 'public/schema/v1/feed.schema.json'), 'utf8')) as {
    properties: { datasets: { items: { properties: Record<string, unknown> } } }
  }
  const datasetSchema = feedSchema.properties.datasets.items
  /** A reader validating against v1 before `volume` existed: today's
   *  schema without the property. Not the file as it was published,
   *  which differs elsewhere too; what this shows is that the record
   *  stays valid to a schema that has never heard of `volume`, because
   *  v1 leaves additional properties open. */
  const { volume: _volume, ...olderProperties } = datasetSchema.properties
  const olderSchema = { ...datasetSchema, properties: olderProperties }
  const ajv = new Ajv({ strict: false })
  const validates = ajv.compile(datasetSchema)
  const validatedByOlder = ajv.compile(olderSchema)

  /** The volume row's companion: a data-luma video over the layout's box. */
  function makeCompanion(id: string) {
    publisher
      .prepare(
        `UPDATE datasets SET render_encoding = 'data-luma', color_scale = ?,
           bbox_n = ?, bbox_s = ?, bbox_w = ?, bbox_e = ? WHERE id = ?`,
      )
      .run(
        JSON.stringify({ ...VOLUME_SCALE, vmax: 5e-4, units: 'kg m-2' }),
        VOLUME_ROW_BOX.bbox_n, VOLUME_ROW_BOX.bbox_s, VOLUME_ROW_BOX.bbox_w, VOLUME_ROW_BOX.bbox_e,
        id,
      )
  }
  function addVolume(id: string) {
    const v = volumeColumns()
    publisher
      .prepare('UPDATE datasets SET volume_ref = ?, volume_codec = ?, volume_layout = ?, volume_color_scale = ? WHERE id = ?')
      .run(v.volume_ref, v.volume_codec, v.volume_layout, v.volume_color_scale, id)
  }
  const payloadOf = (id: string) => {
    const row = subscriber
      .prepare('SELECT payload_json FROM federated_datasets WHERE remote_id = ?')
      .get(id) as { payload_json: string } | undefined
    return row ? (JSON.parse(row.payload_json) as Record<string, unknown>) : undefined
  }

  it('mirrors the volume, and leaves every companion field as it was', async () => {
    makeCompanion(idOf(2))
    await addPeer()
    expect(await pull({ pageLimit: 250 })).toMatchObject({ ok: true, complete: true })
    const companion = payloadOf(idOf(2))!
    expect(companion.volume).toBeUndefined()

    addVolume(idOf(2))
    expect(await pull({ pageLimit: 250, full: true })).toMatchObject({ ok: true, complete: true })
    const mirrored = payloadOf(idOf(2))!
    expect(mirrored.volume).toMatchObject({ atlasLink: volumeColumns().volume_ref!.slice(4), codec: 'avc1.640033' })

    const { volume, ...rest } = mirrored
    expect(rest).toEqual(companion)
    // A subscriber that renders it runs the same parse and box rule.
    const box = mirrored.boundingBox as { n: number; s: number; w: number; e: number }
    expect(parseWireVolume(volume, {
      boundingBox: box,
      playbackFps: mirrored.playbackFps,
      celestialBody: mirrored.celestialBody,
      format: mirrored.format,
      renderEncoding: mirrored.renderEncoding,
    })).not.toBeNull()
  })

  it('validates against the v1 schema, and against the v1 schema from before the field', async () => {
    makeCompanion(idOf(2))
    addVolume(idOf(2))
    await addPeer()
    expect(await pull({ pageLimit: 250 })).toMatchObject({ ok: true, complete: true })
    const mirrored = payloadOf(idOf(2))!
    expect(mirrored.volume).toBeDefined()
    expect(validates(mirrored), JSON.stringify(validates.errors)).toBe(true)
    expect(validatedByOlder(mirrored), JSON.stringify(validatedByOlder.errors)).toBe(true)
  })

  it('a later layout version or kind still validates, and a reader shows the companion', async () => {
    // Why the kinds cross as strings and the version as a number: a
    // node built later may send them, and a reader validating against
    // v1 must keep the row (the maintainer's decision, 3 December 2026).
    makeCompanion(idOf(2))
    addVolume(idOf(2))
    await addPeer()
    expect(await pull({ pageLimit: 250 })).toMatchObject({ ok: true, complete: true })
    const mirrored = payloadOf(idOf(2))!
    const volume = mirrored.volume as { atlasLink: string; layout: Record<string, unknown> }
    const later = {
      ...mirrored,
      volume: {
        ...volume,
        codec: 'av01.0.16M.08',
        layout: {
          ...volume.layout,
          version: 2,
          projection: 'lambert-conformal',
          verticalDatum: 'msl',
          heightSource: 'sigma-hybrid',
          nearSurface: 'extrapolated',
          extinction: 'scatter',
          projectionParameters: { lat1: 38.5, lat2: 38.5, lon0: -97.5 },
        },
      },
    }
    expect(validates(later), JSON.stringify(validates.errors)).toBe(true)
    const box = mirrored.boundingBox as { n: number; s: number; w: number; e: number }
    const facts = { boundingBox: box, playbackFps: undefined, celestialBody: undefined, format: mirrored.format, renderEncoding: mirrored.renderEncoding }
    expect(parseWireVolume(later.volume, facts)).toBeNull()

    // Nor does a later *shape* fail the record: the schema requires no
    // member inside `volume` (docs/protocol/VOLUME.md §Version), so a
    // layout that drops the box and the levels, or a volume a producer
    // left half written, is still a valid v1 record, and a reader shows
    // its companion.
    const { box: _box, levels: _levels, grid: _grid, ...rest } = volume.layout
    for (const shape of [
      { ...volume, layout: { ...rest, version: 2, tile: { native: true } } },
      { atlasLink: volume.atlasLink },
      {},
    ]) {
      const record = { ...mirrored, volume: shape }
      expect(validates(record), JSON.stringify(validates.errors)).toBe(true)
      expect(parseWireVolume(shape, facts)).toBeNull()
    }
  })
})

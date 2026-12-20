// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The publish API's volume check (Phase 4b): the four columns written
 * through create and update, refused at publish and at every edit of a
 * live dataset when the catalog would not serve them, and served by
 * the catalog whenever they are accepted.
 */

import { describe, expect, it, vi } from 'vitest'
import type { DatasetRow, DecorationRows, NodeIdentityRow } from './catalog-store'
import { createDataset, publishDataset, retractDataset, updateDataset } from './dataset-mutations'
import { serializeDataset } from './dataset-serializer'
import type { PublisherRow } from './publisher-store'
import { resolveAssetRefStrict } from './r2-public-url'
import { asD1, makeKV, seedFixtures } from './test-helpers'
import type { DatasetDraftBody } from './validators'
import { bodyTouchesVolume, hasVolume, volumePublishErrors } from './volume-publish'
import { parseVolumeLayout } from '../../../../src/types/volume-layout'
import {
  twoFrameLayoutJson,
  VOLUME_ATLAS_URL,
  VOLUME_BOX,
  VOLUME_CODEC,
  VOLUME_SCALE,
  volumeColumns,
  volumeLayoutJson,
} from '../../../../src/types/volume-wire.test-fixtures'

const ADMIN: PublisherRow = {
  id: 'PUB-ADMIN',
  email: 'admin@example.com',
  display_name: 'Admin',
  affiliation: null,
  org_id: null,
  role: 'admin',
  is_admin: 1,
  status: 'active',
  created_at: '2026-01-01T00:00:00.000Z',
}

const R2_BASE = 'https://assets.example.org'

function setupEnv(over: { R2_PUBLIC_BASE?: string } = { R2_PUBLIC_BASE: R2_BASE }) {
  const sqlite = seedFixtures({ count: 0 })
  sqlite
    .prepare(
      `INSERT INTO publishers (id, email, display_name, role, is_admin, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ADMIN.id, ADMIN.email, ADMIN.display_name, ADMIN.role, ADMIN.is_admin, ADMIN.status, ADMIN.created_at)
  const env = { CATALOG_DB: asD1(sqlite), CATALOG_KV: makeKV(), ...over }
  return { sqlite, env }
}

/** A volume dataset ready to publish: a data-encoded video over the
 *  layout's box, licensed, with the four columns of the fixture. */
function volumeBody(over: DatasetDraftBody = {}): DatasetDraftBody {
  return {
    title: 'Smoke in 3D',
    format: 'video/mp4',
    data_ref: 'r2:videos/VOL/companion/master.m3u8',
    license_spdx: 'CC-BY-4.0',
    render_encoding: 'data-luma',
    color_scale: JSON.stringify({ ...VOLUME_SCALE, vmax: 5e-4, units: 'kg m-2' }),
    bounding_box: { ...VOLUME_BOX },
    ...volumeColumns(),
    ...over,
  }
}

const emptyDecoration: DecorationRows = { tags: [], categories: [], keywords: [], developers: [], related: [] }
const identity: NodeIdentityRow = {
  node_id: 'NODE000',
  display_name: 'Test Node',
  base_url: 'https://test.local',
  description: null,
  contact_email: null,
  public_key: 'ed25519:test',
  created_at: '2026-01-01T00:00:00.000Z',
}

/** What the catalog serves for a row, through the resolver it uses. */
function served(env: { R2_PUBLIC_BASE?: string }, row: DatasetRow) {
  return serializeDataset(row, emptyDecoration, identity, undefined, ref => resolveAssetRefStrict(env, ref))
}

async function created(env: ReturnType<typeof setupEnv>['env'], body: DatasetDraftBody) {
  const result = await createDataset(env, ADMIN, body)
  if (!result.ok) throw new Error(JSON.stringify(result.errors))
  return result.dataset
}

describe('hasVolume and bodyTouchesVolume', () => {
  it('counts any one of the four columns as a volume, and an empty string as none', () => {
    expect(hasVolume({})).toBe(false)
    expect(hasVolume({ volume_ref: null, volume_codec: '' })).toBe(false)
    expect(hasVolume({ volume_codec: VOLUME_CODEC })).toBe(true)
  })

  it('names the fields the rules read, and only those', () => {
    for (const field of ['volume_ref', 'bounding_box', 'playback_fps', 'celestial_body', 'format', 'render_encoding', 'color_scale']) {
      expect(bodyTouchesVolume({ [field]: null } as DatasetDraftBody)).toBe(true)
    }
    expect(bodyTouchesVolume({ title: 'x', data_ref: 'vimeo:1', abstract: 'y' })).toBe(false)
  })
})

describe('writing a volume', () => {
  it('stores the four columns on create, and clears them with null on update', async () => {
    const { env } = setupEnv()
    const row = await created(env, volumeBody())
    expect(row).toMatchObject(volumeColumns())
    const cleared = await updateDataset(env, ADMIN, row.id, {
      volume_ref: null, volume_codec: null, volume_layout: null, volume_color_scale: '',
    })
    expect(cleared).toMatchObject({
      ok: true,
      dataset: { volume_ref: null, volume_codec: null, volume_layout: null, volume_color_scale: null },
    })
  })

  it('takes a layout member written as null as one left out', async () => {
    const { env } = setupEnv()
    const layout = JSON.stringify({ ...volumeLayoutJson(), pressure: null })
    expect(await createDataset(env, ADMIN, volumeBody({ volume_layout: layout }))).toMatchObject({ ok: true })
  })

  it('lets a draft build its volume a field at a time', async () => {
    const { env } = setupEnv()
    const row = await created(env, { title: 'Half a volume', format: 'video/mp4', volume_layout: JSON.stringify(volumeLayoutJson()) })
    expect(row.volume_layout).toBe(JSON.stringify(volumeLayoutJson()))
    expect(row.volume_ref).toBeNull()
    const more = await updateDataset(env, ADMIN, row.id, { volume_codec: VOLUME_CODEC })
    expect(more).toMatchObject({ ok: true, dataset: { volume_codec: VOLUME_CODEC, volume_ref: null } })
  })

  it('names no volume column on a create without a volume, so a database without 0063 still takes it', async () => {
    const { env } = setupEnv()
    const prepare = env.CATALOG_DB.prepare.bind(env.CATALOG_DB)
    const seen: string[] = []
    const spy = vi.spyOn(env.CATALOG_DB, 'prepare').mockImplementation(sql => {
      if (sql.includes('INSERT INTO datasets')) seen.push(sql)
      return prepare(sql)
    })
    try {
      await created(env, { title: 'Flat', format: 'video/mp4' })
    } finally {
      spy.mockRestore()
    }
    expect(seen).toHaveLength(1)
    expect(seen[0]).not.toContain('volume_')
  })

  it.each([
    ['a ref of another scheme', { volume_ref: 'vimeo:123' }, 'volume_ref', 'invalid_ref'],
    ['an r2: ref that is not a playlist', { volume_ref: 'r2:videos/VOL/atlas.mp4' }, 'volume_ref', 'invalid_ref'],
    ['an r2: ref with a dot-dot segment', { volume_ref: 'r2:videos/../atlas/master.m3u8' }, 'volume_ref', 'invalid_ref'],
    ['a url: ref a page could not quote', { volume_ref: 'url:https://a.example/x"y/master.m3u8' }, 'volume_ref', 'invalid_ref'],
    ['a bare URL', { volume_ref: VOLUME_ATLAS_URL }, 'volume_ref', 'invalid_ref'],
    ['a ref past its cap', { volume_ref: `r2:${'a/'.repeat(520)}master.m3u8` }, 'volume_ref', 'too_long'],
    ['a url: ref that names one host and loads from another', { volume_ref: 'url:https://terraviz.example@elsewhere.example/a/master.m3u8' }, 'volume_ref', 'invalid_ref'],
    ['a url: ref with a password', { volume_ref: 'url:https://user:secret@a.example/a/master.m3u8' }, 'volume_ref', 'invalid_ref'],
    ['a codec list', { volume_codec: 'avc1.640033, mp4a.40.2' }, 'volume_codec', 'invalid_value'],
    ['a codec of a family no viewer here decodes', { volume_codec: 'av01.0.08M.08' }, 'volume_codec', 'unsupported'],
    ['a layout that is not JSON', { volume_layout: '{' }, 'volume_layout', 'invalid_value'],
    ['a version-2 layout', { volume_layout: JSON.stringify(volumeLayoutJson({ version: 2 })) }, 'volume_layout', 'invalid_value'],
    ['a layout past 16 KB', { volume_layout: JSON.stringify(volumeLayoutJson({ pad: 'x'.repeat(16_400) })) }, 'volume_layout', 'too_long'],
    ['a malformed surface tile, which the parser drops', { volume_layout: JSON.stringify(volumeLayoutJson({ surfaceTile: { at: { frame: 0, slot: 15 }, vmin: 4, vmax: 4 } })) }, 'volume_layout.surfaceTile', 'invalid_value'],
    ['a malformed pressure block', { volume_layout: JSON.stringify(volumeLayoutJson({ pressure: { surface: {} } })) }, 'volume_layout.pressure', 'invalid_value'],
    ['an out-of-range default exaggeration', { volume_layout: JSON.stringify(volumeLayoutJson({ defaultExaggeration: 5000 })) }, 'volume_layout.defaultExaggeration', 'invalid_value'],
    ['a scale that does not parse', { volume_color_scale: '{"stops":[],"vmin":0,"vmax":1}' }, 'volume_color_scale', 'invalid_value'],
    ['a scale past its cap', { volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, pad: 'x'.repeat(16_400) }) }, 'volume_color_scale', 'too_long'],
    ['a layout sent as an object', { volume_layout: volumeLayoutJson() as never }, 'volume_layout', 'invalid_type'],
  ] as const)('refuses %s on every write, draft or not', async (_label, over, field, code) => {
    const { env } = setupEnv()
    const refused = await createDataset(env, ADMIN, volumeBody(over as DatasetDraftBody))
    expect(refused).toMatchObject({ ok: false, status: 400, errors: [expect.objectContaining({ field, code })] })
    const row = await created(env, { title: 'Draft', format: 'video/mp4' })
    const update = await updateDataset(env, ADMIN, row.id, over as DatasetDraftBody)
    expect(update).toMatchObject({ ok: false, status: 400, errors: [expect.objectContaining({ field, code })] })
  })
})

describe('publishing a volume', () => {
  it('publishes a volume the catalog then serves, r2: atlas included', async () => {
    const { env } = setupEnv()
    const row = await created(env, volumeBody({ volume_ref: 'r2:videos/VOL/atlas/master.m3u8' }))
    const result = await publishDataset(env, row.id, { actor: null })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(served(env, result.dataset).volume).toEqual({
      atlasLink: `${R2_BASE}/videos/VOL/atlas/master.m3u8`,
      codec: VOLUME_CODEC,
      layout: parseVolumeLayout(volumeLayoutJson()),
      colorScale: VOLUME_SCALE,
    })
  })

  it('publishes a dataset with no volume exactly as before', async () => {
    const { env } = setupEnv()
    const row = await created(env, { title: 'Flat', format: 'video/mp4', data_ref: 'vimeo:1', license_spdx: 'CC-BY-4.0' })
    expect(await publishDataset(env, row.id, { actor: null })).toMatchObject({ ok: true })
  })

  it.each([
    ['a half-written volume', { volume_codec: null, volume_color_scale: null }, 'volume_codec', 'required'],
    ['a volume without a surface tile', { volume_layout: JSON.stringify(volumeLayoutJson({ surfaceTile: undefined })) }, 'volume_layout.surfaceTile', 'required'],
    ['a value volume in a mixing ratio', { volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, vmax: 80, units: 'µg/kg' }) }, 'volume_color_scale', 'mixing_ratio'],
    ['a value volume without units', { volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, units: undefined }) }, 'volume_color_scale.units', 'required'],
    ['a value volume whose units are blank', { volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, units: '  ' }) }, 'volume_color_scale.units', 'required'],
    ['a value volume whose scale does not start at 0', { volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, vmin: 1e-9 }) }, 'volume_color_scale', 'scale_not_from_zero'],
    ['a box other than the atlas’s', { bounding_box: { ...VOLUME_BOX, n: 54 } }, 'bounding_box', 'volume_box'],
    ['no box', { bounding_box: null }, 'bounding_box', 'volume_box'],
    ['another body', { celestial_body: 'Mars' }, 'celestial_body', 'volume_body'],
    ['two frames a timestep at the default 30 fps', { volume_layout: JSON.stringify(twoFrameLayoutJson()) }, 'playback_fps', 'volume_timing'],
    ['a rate that does not divide 30', { playback_fps: 7 }, 'playback_fps', 'volume_timing'],
    ['a companion that is a picture', { format: 'image/png', data_ref: 'url:https://a.example/x.png' }, 'format', 'volume_companion'],
    ['a companion that is not data-encoded', { render_encoding: null, color_scale: null }, 'render_encoding', 'volume_companion'],
  ] as const)('refuses %s, and leaves the row a draft', async (_label, over, field, code) => {
    const { env, sqlite } = setupEnv()
    const row = await created(env, volumeBody(over as DatasetDraftBody))
    const result = await publishDataset(env, row.id, { actor: null })
    expect(result).toMatchObject({ ok: false, status: 400, errors: expect.arrayContaining([expect.objectContaining({ field, code })]) })
    expect(sqlite.prepare('SELECT published_at FROM datasets WHERE id = ?').get(row.id)).toEqual({ published_at: null })
  })

  it('takes a palette volume in any units, and two frames a timestep at a rate that divides', async () => {
    const { env } = setupEnv()
    const palette = await created(env, volumeBody({
      volume_layout: JSON.stringify(volumeLayoutJson({ extinction: 'palette' })),
      volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, vmin: 200, vmax: 320, units: 'g/kg' }),
    }))
    expect(await publishDataset(env, palette.id, { actor: null })).toMatchObject({ ok: true })
    const twoFrame = await created(env, volumeBody({ volume_layout: JSON.stringify(twoFrameLayoutJson()), playback_fps: 3 }))
    expect(await publishDataset(env, twoFrame.id, { actor: null })).toMatchObject({ ok: true })
  })

  it('refuses an r2: atlas the node has no public link for, as the node\'s to fix, and says what to bind', async () => {
    const { env } = setupEnv({})
    const row = await created(env, volumeBody({ volume_ref: 'r2:videos/VOL/atlas/master.m3u8' }))
    const result = await publishDataset(env, row.id, { actor: null })
    expect(result).toMatchObject({ ok: false, status: 400, errors: [expect.objectContaining({ field: 'volume_ref', code: 'unconfigured' })] })
    if (result.ok) return
    expect(result.errors[0].message).toContain('R2_PUBLIC_BASE')
  })

  it('refuses an r2: atlas whose link comes out too long, as the ref\'s to fix', async () => {
    const { env } = setupEnv({ R2_PUBLIC_BASE: `https://assets.example.org/${'b'.repeat(1100)}` })
    const row = await created(env, volumeBody({ volume_ref: `r2:${'a/'.repeat(470)}master.m3u8` }))
    const result = await publishDataset(env, row.id, { actor: null })
    expect(result).toMatchObject({ ok: false, status: 400, errors: [expect.objectContaining({ field: 'volume_ref', code: 'unresolved' })] })
    if (result.ok) return
    expect(result.errors[0].message).not.toContain('R2_PUBLIC_BASE')
  })

  it('refuses a stored column that no longer passes its own rule, as written by direct SQL', async () => {
    const { env, sqlite } = setupEnv()
    const row = await created(env, volumeBody())
    sqlite.prepare('UPDATE datasets SET volume_codec = ? WHERE id = ?').run('av01.0.08M.08', row.id)
    expect(await publishDataset(env, row.id, { actor: null })).toMatchObject({
      ok: false, status: 400, errors: [expect.objectContaining({ field: 'volume_codec', code: 'unsupported' })],
    })
  })

  it('publishes a palette volume without units, whose opacity is the palette’s', async () => {
    const { env } = setupEnv()
    const row = await created(env, volumeBody({
      volume_layout: JSON.stringify(volumeLayoutJson({ extinction: 'palette' })),
      volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, units: undefined }),
    }))
    expect(await publishDataset(env, row.id, { actor: null })).toMatchObject({ ok: true })
  })

  it('reports the surface tile, the units and the serializer’s reason together', async () => {
    const { env } = setupEnv()
    const row = await created(env, volumeBody({
      volume_layout: JSON.stringify(volumeLayoutJson({ surfaceTile: undefined })),
      volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, units: 'kg kg-1' }),
      playback_fps: 7,
    }))
    const result = await publishDataset(env, row.id, { actor: null })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map(e => [e.field, e.code])).toEqual([
      ['playback_fps', 'volume_timing'],
      ['volume_layout.surfaceTile', 'required'],
      ['volume_color_scale', 'mixing_ratio'],
    ])
  })

  it('reports missing units among the rest', async () => {
    const { env } = setupEnv()
    const row = await created(env, volumeBody({
      volume_layout: JSON.stringify(volumeLayoutJson({ surfaceTile: undefined })),
      volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, units: undefined }),
      playback_fps: 7,
    }))
    const result = await publishDataset(env, row.id, { actor: null })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map(e => [e.field, e.code])).toEqual([
      ['playback_fps', 'volume_timing'],
      ['volume_layout.surfaceTile', 'required'],
      ['volume_color_scale.units', 'required'],
    ])
  })

  it('refuses a publish whose volume changed between its check and its write', async () => {
    const { env, sqlite } = setupEnv()
    const row = await created(env, volumeBody())
    const prepare = env.CATALOG_DB.prepare.bind(env.CATALOG_DB)
    let raced = false
    const spy = vi.spyOn(env.CATALOG_DB, 'prepare').mockImplementation(sql => {
      if (!raced && sql.includes('SET published_at = ?')) {
        raced = true
        sqlite.prepare('UPDATE datasets SET bbox_n = 54 WHERE id = ?').run(row.id)
      }
      return prepare(sql)
    })
    try {
      const result = await publishDataset(env, row.id, { actor: null })
      expect(raced).toBe(true)
      expect(result).toMatchObject({ ok: false, status: 409, errors: [expect.objectContaining({ field: 'volume', code: 'concurrent_update' })] })
    } finally {
      spy.mockRestore()
    }
    expect(sqlite.prepare('SELECT published_at FROM datasets WHERE id = ?').get(row.id)).toEqual({ published_at: null })
  })
})

describe('a volume written while a write is in flight', () => {
  /** Run `act` with `race` applied to the row just before the first
   *  statement whose SQL starts with `marker` is prepared. */
  async function racing<T>(
    env: ReturnType<typeof setupEnv>['env'],
    marker: (sql: string) => boolean,
    race: () => void,
    act: () => Promise<T>,
  ): Promise<T> {
    const prepare = env.CATALOG_DB.prepare.bind(env.CATALOG_DB)
    let raced = false
    const spy = vi.spyOn(env.CATALOG_DB, 'prepare').mockImplementation(sql => {
      if (!raced && marker(sql)) {
        raced = true
        race()
      }
      return prepare(sql)
    })
    try {
      const result = await act()
      expect(raced).toBe(true)
      return result
    } finally {
      spy.mockRestore()
    }
  }

  const writeVolume = (sqlite: ReturnType<typeof setupEnv>['sqlite'], id: string, over: Record<string, string> = {}) => {
    const columns = { ...volumeColumns(), ...over }
    sqlite
      .prepare('UPDATE datasets SET volume_ref = ?, volume_codec = ?, volume_layout = ?, volume_color_scale = ? WHERE id = ?')
      .run(columns.volume_ref, columns.volume_codec, columns.volume_layout, columns.volume_color_scale, id)
  }

  it('refuses a publish of a draft that had no volume when read and has one when written', async () => {
    const { env, sqlite } = setupEnv()
    const draft = volumeBody({ volume_ref: null, volume_codec: null, volume_layout: null, volume_color_scale: null })
    const row = await created(env, draft)
    // Unchecked, as a draft's edit is: no surface tile, and a mixing ratio.
    const unchecked = {
      volume_layout: JSON.stringify(volumeLayoutJson({ surfaceTile: undefined })),
      volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, units: 'kg kg-1' }),
    }
    const result = await racing(
      env,
      sql => sql.includes('SET published_at = ?'),
      () => writeVolume(sqlite, row.id, unchecked),
      () => publishDataset(env, row.id, { actor: null }),
    )
    expect(result).toMatchObject({ ok: false, status: 409, errors: [expect.objectContaining({ field: 'volume', code: 'concurrent_update' })] })
    expect(sqlite.prepare('SELECT published_at FROM datasets WHERE id = ?').get(row.id)).toEqual({ published_at: null })
  })

  it('refuses an edit to a live row with no volume when one was written in between', async () => {
    const { env, sqlite } = setupEnv()
    const row = await created(env, volumeBody({ volume_ref: null, volume_codec: null, volume_layout: null, volume_color_scale: null }))
    expect(await publishDataset(env, row.id, { actor: null })).toMatchObject({ ok: true })
    // The volume passes against the row as it stood; the stale edit's
    // rate would break its timing.
    const result = await racing(
      env,
      sql => sql.startsWith('UPDATE datasets SET'),
      () => writeVolume(sqlite, row.id),
      () => updateDataset(env, ADMIN, row.id, { playback_fps: 7 }),
    )
    expect(result).toMatchObject({ ok: false, status: 409, errors: [expect.objectContaining({ field: 'volume', code: 'concurrent_update' })] })
    expect(sqlite.prepare('SELECT playback_fps FROM datasets WHERE id = ?').get(row.id)).toEqual({ playback_fps: null })
  })

  it('names the volume, not the metadata, when a form save races a change to the volume', async () => {
    const { env, sqlite } = setupEnv()
    const row = await created(env, volumeBody())
    expect(await publishDataset(env, row.id, { actor: null })).toMatchObject({ ok: true })
    const result = await racing(
      env,
      sql => sql.startsWith('UPDATE datasets SET'),
      () => sqlite.prepare('UPDATE datasets SET volume_codec = ? WHERE id = ?').run('hvc1.1.6.H180.90', row.id),
      // What the portal sends on every save: format and playback_fps
      // always, whether or not they moved.
      () => updateDataset(env, ADMIN, row.id, { title: 'Smoke, renamed', format: 'video/mp4', playback_fps: null, visibility: 'public' }),
    )
    expect(result).toMatchObject({ ok: false, status: 409, errors: [expect.objectContaining({ field: 'volume', code: 'concurrent_update' })] })
  })
})

describe('editing a published volume', () => {
  async function live(env: ReturnType<typeof setupEnv>['env'], over: DatasetDraftBody = {}) {
    const row = await created(env, volumeBody(over))
    const result = await publishDataset(env, row.id, { actor: null })
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    return result.dataset
  }

  it.each([
    ['moves the box alone', { bounding_box: { ...VOLUME_BOX, s: 20 } }, 'bounding_box', 'volume_box'],
    ['sets a rate that does not divide 30', { playback_fps: 7 }, 'playback_fps', 'volume_timing'],
    ['clears one of the four', { volume_codec: null }, 'volume_codec', 'required'],
    ['turns the companion into a picture', { render_encoding: null, color_scale: null }, 'render_encoding', 'volume_companion'],
    ['drops the surface tile', { volume_layout: JSON.stringify(volumeLayoutJson({ surfaceTile: undefined })) }, 'volume_layout.surfaceTile', 'required'],
  ] as const)('refuses an edit that %s, and leaves the row as it was', async (_label, patch, field, code) => {
    const { env, sqlite } = setupEnv()
    const row = await live(env)
    const before = sqlite.prepare('SELECT * FROM datasets WHERE id = ?').get(row.id)
    const result = await updateDataset(env, ADMIN, row.id, patch as DatasetDraftBody)
    expect(result).toMatchObject({ ok: false, status: 400, errors: expect.arrayContaining([expect.objectContaining({ field, code })]) })
    expect(sqlite.prepare('SELECT * FROM datasets WHERE id = ?').get(row.id)).toEqual(before)
  })

  it('takes a new box and the layout packed over it together, and the catalog serves them', async () => {
    const { env } = setupEnv()
    const row = await live(env)
    const box = { ...VOLUME_BOX, s: 20 }
    const result = await updateDataset(env, ADMIN, row.id, {
      bounding_box: box,
      volume_layout: JSON.stringify(volumeLayoutJson({ box })),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(served(env, result.dataset!).volume?.layout?.box).toEqual(box)
  })

  it('takes a form save that sends the rule fields back unchanged, even when the stored volume no longer passes', async () => {
    const { env, sqlite } = setupEnv()
    const row = await live(env, { volume_ref: 'r2:videos/VOL/atlas/master.m3u8' })
    // The node loses its public R2 origin: the volume is withheld on
    // read now, and an edit to the title must still go through.
    const unbound = { ...env, R2_PUBLIC_BASE: undefined }
    const result = await updateDataset(unbound, ADMIN, row.id, {
      title: 'Smoke, renamed', format: 'video/mp4', playback_fps: null, visibility: 'public',
      bounding_box: { ...VOLUME_BOX }, render_encoding: 'data-luma', color_scale: volumeBody().color_scale,
    })
    expect(result).toMatchObject({ ok: true })
    expect(sqlite.prepare('SELECT title FROM datasets WHERE id = ?').get(row.id)).toEqual({ title: 'Smoke, renamed' })
    // A change to a field the rules read is checked, and refused.
    expect(await updateDataset(unbound, ADMIN, row.id, { playback_fps: 15 })).toMatchObject({
      ok: false, status: 400, errors: [expect.objectContaining({ field: 'volume_ref', code: 'unconfigured' })],
    })
  })

  it('keeps a full form save of a live volume within D1’s 100 binds a statement', async () => {
    const { env } = setupEnv()
    const row = await live(env)
    const prepare = env.CATALOG_DB.prepare.bind(env.CATALOG_DB)
    const counts: Array<{ sql: string; binds: number }> = []
    const spy = vi.spyOn(env.CATALOG_DB, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql)
      const bind = statement.bind.bind(statement)
      statement.bind = (...values: unknown[]) => {
        counts.push({ sql: sql.slice(0, 40), binds: values.length })
        return bind(...values)
      }
      return statement
    })
    try {
      const result = await updateDataset(env, ADMIN, row.id, {
        ...volumeBody(), slug: row.slug, abstract: 'An abstract', organization: 'Org',
        thumbnail_ref: 'https://x.example/t.png', legend_ref: 'https://x.example/l.png',
        caption_ref: 'https://x.example/c.vtt', color_table_ref: 'https://x.example/ct.png',
        bbox_provenance: 'unknown', temporal_semantics: 'unknown', resource_kind: 'unknown',
        celestial_body: 'Earth', lon_origin: 0, is_flipped_in_y: false, playback_fps: 30,
        website_link: 'https://x.example', start_time: '2026-01-01T00:00:00Z', end_time: '2026-01-02T00:00:00Z',
        period: 'PT1H', weight: 0, visibility: 'public', is_hidden: false, license_url: 'https://x.example/l',
        license_statement: 'x', attribution_text: 'x', rights_holder: 'x', doi: '10.1234/abc', citation_text: 'x',
        keywords: ['smoke'], tags: ['3d'], data_notice_id: 'none',
      })
      expect(result).toMatchObject({ ok: true })
    } finally {
      spy.mockRestore()
    }
    const update = counts.find(c => c.sql.startsWith('UPDATE datasets SET'))
    expect(update).toBeDefined()
    for (const count of counts) expect(count.binds, count.sql).toBeLessThanOrEqual(100)
  })

  it('takes clearing all four, and an edit that touches nothing the rules read', async () => {
    const { env } = setupEnv()
    const row = await live(env)
    expect(await updateDataset(env, ADMIN, row.id, { title: 'Renamed', abstract: 'New words' })).toMatchObject({ ok: true })
    const cleared = await updateDataset(env, ADMIN, row.id, {
      volume_ref: null, volume_codec: null, volume_layout: null, volume_color_scale: null,
    })
    expect(cleared.ok).toBe(true)
    if (!cleared.ok) return
    expect(served(env, cleared.dataset!).volume).toBeUndefined()
  })

  it('leaves a retracted dataset’s volume to the check at its next publish', async () => {
    const { env } = setupEnv()
    const row = await live(env)
    expect(await retractDataset(env, row.id, { actor: null })).toMatchObject({ ok: true })
    expect(await updateDataset(env, ADMIN, row.id, { playback_fps: 7 })).toMatchObject({ ok: true })
    expect(await publishDataset(env, row.id, { actor: null })).toMatchObject({
      ok: false, status: 400, errors: [expect.objectContaining({ code: 'volume_timing' })],
    })
  })

  it('refuses an edit to a draft that was published between its read and its write', async () => {
    const { env, sqlite } = setupEnv()
    const row = await created(env, volumeBody())
    const prepare = env.CATALOG_DB.prepare.bind(env.CATALOG_DB)
    let raced = false
    const spy = vi.spyOn(env.CATALOG_DB, 'prepare').mockImplementation(sql => {
      if (!raced && sql.startsWith('UPDATE datasets SET')) {
        raced = true
        sqlite.prepare("UPDATE datasets SET published_at = '2026-12-18T00:00:00.000Z' WHERE id = ?").run(row.id)
      }
      return prepare(sql)
    })
    try {
      const result = await updateDataset(env, ADMIN, row.id, { playback_fps: 7 })
      expect(raced).toBe(true)
      expect(result).toMatchObject({ ok: false, status: 409, errors: [expect.objectContaining({ field: 'volume', code: 'concurrent_update' })] })
    } finally {
      spy.mockRestore()
    }
    expect(sqlite.prepare('SELECT playback_fps FROM datasets WHERE id = ?').get(row.id)).toEqual({ playback_fps: null })
  })
})

describe('volumePublishErrors against the serializer', () => {
  // Every row the check accepts is a row the catalog serves a volume
  // for: the property the check exists to keep.
  const companion: Partial<DatasetRow> = {
    format: 'video/mp4',
    render_encoding: 'data-luma',
    color_scale: JSON.stringify({ ...VOLUME_SCALE, vmax: 5e-4, units: 'kg m-2' }),
    bbox_n: VOLUME_BOX.n, bbox_s: VOLUME_BOX.s, bbox_w: VOLUME_BOX.w, bbox_e: VOLUME_BOX.e,
  }
  const variants: Array<Partial<DatasetRow>> = [
    {},
    { volume_ref: 'r2:videos/VOL/atlas/master.m3u8' },
    { volume_ref: 'r2:videos/VOL/atlas/master.m3u8', playback_fps: 15, volume_layout: JSON.stringify(twoFrameLayoutJson()) },
    { playback_fps: 0.5 },
    { celestial_body: 'earth' },
    { volume_codec: 'hvc1.1.6.H180.90' },
    { volume_layout: JSON.stringify(volumeLayoutJson({ extinction: 'palette' })), volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, vmin: -5, units: 'ppbv' }) },
  ]
  it.each(variants.map((v, i) => [i, v] as const))('variant %i: accepted and served', async (_i, over) => {
    const { env } = setupEnv()
    const row = await created(env, { title: 'Probe', format: 'video/mp4' })
    const probe = { ...row, ...companion, ...volumeColumns(), ...over } as DatasetRow
    expect(volumePublishErrors(probe, ref => resolveAssetRefStrict(env, ref))).toEqual([])
    expect(served(env, probe).volume).toBeDefined()
  })
})

describe('on a database without migration 0063', () => {
  function withoutVolumeColumns() {
    const setup = setupEnv()
    for (const column of ['volume_ref', 'volume_codec', 'volume_layout', 'volume_color_scale']) {
      setup.sqlite.prepare(`ALTER TABLE datasets DROP COLUMN ${column}`).run()
    }
    return setup
  }

  it('creates, edits, clears and publishes a dataset without a volume', async () => {
    const { env } = withoutVolumeColumns()
    const row = await created(env, { title: 'Flat', format: 'video/mp4', data_ref: 'vimeo:1', license_spdx: 'CC-BY-4.0' })
    expect('volume_ref' in row).toBe(false)
    // A form save, which names the rule fields, and a clear of the four.
    expect(await updateDataset(env, ADMIN, row.id, { title: 'Flat, renamed', format: 'video/mp4', playback_fps: null })).toMatchObject({ ok: true })
    expect(await updateDataset(env, ADMIN, row.id, { volume_ref: null, volume_codec: '' })).toMatchObject({ ok: true })
    expect(await publishDataset(env, row.id, { actor: null })).toMatchObject({ ok: true })
    expect(await updateDataset(env, ADMIN, row.id, { playback_fps: 15 })).toMatchObject({ ok: true })
  })

  it('answers a volume with 503 migration_missing, on create and on update', async () => {
    const { env } = withoutVolumeColumns()
    expect(await createDataset(env, ADMIN, volumeBody())).toMatchObject({
      ok: false, status: 503, errors: [expect.objectContaining({ field: 'volume_ref', code: 'migration_missing' })],
    })
    const row = await created(env, { title: 'Flat', format: 'video/mp4' })
    expect(await updateDataset(env, ADMIN, row.id, { volume_codec: VOLUME_CODEC })).toMatchObject({
      ok: false, status: 503, errors: [expect.objectContaining({ field: 'volume_codec', code: 'migration_missing' })],
    })
  })
})

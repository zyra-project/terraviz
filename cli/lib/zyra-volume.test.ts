// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for `cli/lib/zyra-volume.ts`, the Zyra runner's checks on a
 * `volume-atlas` stage's outputs before it uploads anything.
 *
 * The layout below is the one `zyra visualize volume-atlas` wrote for
 * two real HRRR hours (15Z 7 June 2023, f01-f02, smoke over CONUS),
 * byte for byte, so the happy path is the producer's own output.
 */

import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkVolumeAgainstRow,
  listAtlasFrames,
  readVolumeSidecars,
  type PreparedVolume,
} from './zyra-volume'
import { parseVolumeLayout, VOLUME_LAYOUT_MAX_CHARS } from '../../src/types/volume-layout'
import { parseColorScale } from '../../src/types/color-scale'
import { MAX_IMAGE_SEQUENCE_BYTES, MAX_IMAGE_SEQUENCE_FRAMES } from '../../src/types/image-sequence-constants'

const HRRR_LAYOUT =
  '{"version":1,"box":{"n":53.0,"s":21.0,"w":-134.0,"e":-60.0},"frame":{"width":4096,"height":2048},' +
  '"framesPerStep":1,"grid":{"cols":4,"rows":4},"tile":{"width":1008,"height":496,"gutter":8,' +
  '"pitch":{"width":1024,"height":512}},"projection":"equirect","levels":[' +
  [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]
    .map((h, i) => `{"heightM":${h}.0,"at":{"frame":0,"slot":${i}}}`)
    .join(',') +
  '],"verticalDatum":"agl","heightSource":"model-geopotential","nearSurface":"held",' +
  '"surfaceTile":{"at":{"frame":0,"slot":15},"vmin":-100.0,"vmax":4000.0}}'

function scaleJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    stops: [
      { t: 0, rgba: [0, 0, 0, 255] },
      { t: 1, rgba: [255, 255, 255, 255] },
    ],
    vmin: 0,
    vmax: 335,
    units: 'ug m-3',
    ...over,
  })
}

function layoutWith(edit: (raw: Record<string, unknown>) => void): string {
  const raw = JSON.parse(HRRR_LAYOUT) as Record<string, unknown>
  edit(raw)
  return JSON.stringify(raw)
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'zvol-'))
}

function sidecars(layout: string, scale: string): { layoutPath: string; colorScalePath: string } {
  const dir = tmp()
  writeFileSync(join(dir, 'layout.json'), layout)
  writeFileSync(join(dir, 'scale.json'), scale)
  return { layoutPath: join(dir, 'layout.json'), colorScalePath: join(dir, 'scale.json') }
}

/** The first 33 bytes of a PNG: signature and IHDR, 8-bit grayscale
 *  unless told otherwise. */
function pngHead(width: number, height: number, bitDepth = 8, colourType = 0): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  b[24] = bitDepth
  b[25] = colourType
  return b
}

function framesDir(files: Record<string, Buffer | string>): string {
  const dir = join(tmp(), 'frames')
  mkdirSync(dir)
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes)
  return dir
}

describe('readVolumeSidecars', () => {
  it("reads the producer's layout and scale, trimmed as they will be stored", async () => {
    const result = await readVolumeSidecars(sidecars(`${HRRR_LAYOUT}\n`, `${scaleJson()}\n`))
    expect(result.layoutText).toBe(HRRR_LAYOUT)
    expect(result.layout.levels).toHaveLength(15)
    expect(result.layout.box).toEqual({ n: 53, s: 21, w: -134, e: -60 })
    expect(result.scaleText).toBe(scaleJson())
    expect(result.scale.vmax).toBe(335)
  })

  it('says which file is missing', async () => {
    const paths = sidecars(HRRR_LAYOUT, scaleJson())
    await expect(readVolumeSidecars({ ...paths, layoutPath: '/nonexistent/layout.json' })).rejects.toThrow(
      /layout file \/nonexistent\/layout.json is missing/,
    )
    await expect(readVolumeSidecars({ ...paths, colorScalePath: '/nonexistent/scale.json' })).rejects.toThrow(
      /colour scale file \/nonexistent\/scale.json is missing/,
    )
  })

  it('refuses a layout the node would not parse', async () => {
    const bad = layoutWith(raw => {
      raw.framesPerStep = 5
    })
    await expect(readVolumeSidecars(sidecars(bad, scaleJson()))).rejects.toThrow(/does not parse as a volume layout/)
  })

  it('refuses a layout with no surface tile, which this node will not publish', async () => {
    const bare = layoutWith(raw => {
      delete raw.surfaceTile
    })
    expect(parseVolumeLayout(bare)).not.toBeNull()
    await expect(readVolumeSidecars(sidecars(bare, scaleJson()))).rejects.toThrow(/no surfaceTile/)
  })

  it('refuses a malformed optional member the parser would drop, as the node does', async () => {
    const odd = layoutWith(raw => {
      raw.pressure = { nonsense: true }
    })
    // The reader takes it, without the member; the node's PATCH would not.
    expect(parseVolumeLayout(odd)?.pressure).toBeUndefined()
    await expect(readVolumeSidecars(sidecars(odd, scaleJson()))).rejects.toThrow(/malformed pressure/)
    const badTile = layoutWith(raw => {
      raw.surfaceTile = { at: { frame: 0, slot: 15 }, vmin: 4000, vmax: -100 }
    })
    await expect(readVolumeSidecars(sidecars(badTile, scaleJson()))).rejects.toThrow(/malformed surfaceTile/)
  })

  it('measures the layout as the node serves it, not as written', async () => {
    // 300 levels on a 20 x 20 grid, each height written as an exponent
    // that serves as 18 or more digits: under the cap as text, over it
    // as the parse the node stores.
    const raw = JSON.parse(HRRR_LAYOUT) as Record<string, unknown>
    raw.grid = { cols: 20, rows: 20 }
    raw.tile = { width: 112, height: 48, gutter: 8, pitch: { width: 128, height: 64 } }
    raw.levels = Array.from({ length: 300 }, (_, i) => ({ heightM: `H${i}`, at: { frame: 0, slot: i } }))
    raw.surfaceTile = { at: { frame: 0, slot: 399 }, vmin: -100, vmax: 4000 }
    const text = JSON.stringify(raw).replace(/"H(\d+)"/g, (_, i: string) => `${Number(i) + 1}e17`)
    expect(text.length).toBeLessThanOrEqual(VOLUME_LAYOUT_MAX_CHARS)
    const parsed = parseVolumeLayout(text)
    expect(parsed).not.toBeNull()
    expect(JSON.stringify(parsed).length).toBeGreaterThan(VOLUME_LAYOUT_MAX_CHARS)
    await expect(readVolumeSidecars(sidecars(text, scaleJson()))).rejects.toThrow(/as the node serves it/)
  })

  it('refuses a scale that does not rise from 0 under value extinction', async () => {
    const scale = scaleJson({ vmin: 5 })
    expect(parseColorScale(scale)).not.toBeNull()
    await expect(readVolumeSidecars(sidecars(HRRR_LAYOUT, scale))).rejects.toThrow(/scale from 0/)
  })

  it('refuses a mixing ratio, as the publish check does', async () => {
    await expect(readVolumeSidecars(sidecars(HRRR_LAYOUT, scaleJson({ units: 'kg kg-1' })))).rejects.toThrow(
      /mixing ratio/,
    )
  })

  it('refuses a value volume without units, as the publish check does', async () => {
    await expect(readVolumeSidecars(sidecars(HRRR_LAYOUT, scaleJson({ units: undefined })))).rejects.toThrow(
      /needs units in its scale/,
    )
  })

  it('lets palette extinction through every units rule', async () => {
    const palette = layoutWith(raw => {
      raw.extinction = 'palette'
    })
    const result = await readVolumeSidecars(sidecars(palette, scaleJson({ vmin: 5, units: 'kg kg-1' })))
    expect(result.layout.extinction).toBe('palette')
    // Nor does a palette volume need units at all.
    await expect(readVolumeSidecars(sidecars(palette, scaleJson({ units: undefined })))).resolves.toBeTruthy()
  })

  it('refuses a scale the node would not parse', async () => {
    await expect(readVolumeSidecars(sidecars(HRRR_LAYOUT, '{"stops":[]}'))).rejects.toThrow(
      /does not parse as a colour scale/,
    )
  })

  it('refuses a sidecar past the column cap', async () => {
    await expect(readVolumeSidecars(sidecars(' '.repeat(10) + 'x'.repeat(16_385), scaleJson()))).rejects.toThrow(
      /stores at most 16384/,
    )
  })
})

describe('listAtlasFrames', () => {
  const layout = parseVolumeLayout(HRRR_LAYOUT)!

  it('lists the frames in encode order', async () => {
    const dir = framesDir({ 'hrrr_f02.png': pngHead(4096, 2048), 'hrrr_f01.png': pngHead(4096, 2048) })
    expect(await listAtlasFrames(dir, layout)).toEqual(['hrrr_f01.png', 'hrrr_f02.png'])
  })

  it('refuses frames that are not PNG', async () => {
    const dir = framesDir({ 'a.png': pngHead(4096, 2048), 'b.jpg': 'x' })
    await expect(listAtlasFrames(dir, layout)).rejects.toThrow(/PNG sequence.*b\.jpg/)
  })

  it('refuses a frame of another size', async () => {
    const dir = framesDir({ 'a.png': pngHead(4096, 2048), 'b.png': pngHead(8192, 4096) })
    await expect(listAtlasFrames(dir, layout)).rejects.toThrow(/b\.png is 8192x4096, not the layout's 4096x2048/)
  })

  it('refuses colour and 16-bit frames, which the transcode refuses too', async () => {
    const colour = framesDir({ 'a.png': pngHead(4096, 2048), 'b.png': pngHead(4096, 2048, 8, 2) })
    await expect(listAtlasFrames(colour, layout)).rejects.toThrow(/b\.png is PNG colour type 2 at 8 bits/)
    const deep = framesDir({ 'a.png': pngHead(4096, 2048, 16, 0) })
    await expect(listAtlasFrames(deep, layout)).rejects.toThrow(/a\.png is PNG colour type 0 at 16 bits/)
  })

  it("refuses more frames than the node's upload cap, before reading any", async () => {
    const dir = join(tmp(), 'many')
    mkdirSync(dir)
    for (let i = 0; i <= MAX_IMAGE_SEQUENCE_FRAMES; i++) writeFileSync(join(dir, `f${String(i).padStart(5, '0')}.png`), '')
    await expect(listAtlasFrames(dir, layout)).rejects.toThrow(/10001 frames, and the node takes at most 10000/)
  })

  // Sparse files read as large without using the disk on Linux's
  // filesystems; elsewhere the truncate could allocate 10 GB.
  it.runIf(process.platform === 'linux')("refuses frames larger in all than the node's upload cap", async () => {
    const dir = framesDir({ 'a.png': pngHead(4096, 2048), 'b.png': pngHead(4096, 2048) })
    // Sparse: the size is what the check reads, and no disk is used.
    truncateSync(join(dir, 'a.png'), MAX_IMAGE_SEQUENCE_BYTES / 2 + 1)
    truncateSync(join(dir, 'b.png'), MAX_IMAGE_SEQUENCE_BYTES / 2)
    await expect(listAtlasFrames(dir, layout)).rejects.toThrow(/10\.00 GiB in all, and the node takes at most 10\.00 GiB/)
  })

  it('refuses a file that only claims to be a PNG', async () => {
    const dir = framesDir({ 'a.png': 'not a png at all, but long enough' })
    await expect(listAtlasFrames(dir, layout)).rejects.toThrow(/a\.png is not a PNG/)
  })

  it('refuses part of a timestep', async () => {
    const two = parseVolumeLayout(
      layoutWith(raw => {
        raw.framesPerStep = 2
        raw.grid = { cols: 4, rows: 3 }
        raw.tile = { width: 1008, height: 496, gutter: 8, pitch: { width: 1024, height: 512 } }
        raw.levels = (raw.levels as Array<{ heightM: number }>).map((l, i) => ({
          heightM: l.heightM,
          at: { frame: i % 2, slot: Math.floor(i / 2) },
        }))
        raw.surfaceTile = { at: { frame: 1, slot: 7 }, vmin: -100, vmax: 4000 }
        raw.header = { x: 0, y: 1984, blocks: 24 }
      }),
    )
    expect(two).not.toBeNull()
    const dir = framesDir({
      'a_f0.png': pngHead(4096, 2048),
      'a_f1.png': pngHead(4096, 2048),
      'b_f0.png': pngHead(4096, 2048),
    })
    await expect(listAtlasFrames(dir, two!)).rejects.toThrow(/2 frames to a timestep.*holds 3, 1 over/)
  })

  it('says when the stage left nothing', async () => {
    await expect(listAtlasFrames(framesDir({}), layout)).rejects.toThrow(/left no frames/)
    await expect(listAtlasFrames('/nonexistent/frames', layout)).rejects.toThrow(/missing or unreadable/)
  })
})

describe('checkVolumeAgainstRow', () => {
  const layout = parseVolumeLayout(HRRR_LAYOUT)!
  const volume = (over: Partial<PreparedVolume> = {}): PreparedVolume => ({
    stage: { stageIndex: 3, outputDir: '/w/volume/frames', layoutPath: '/w/volume/layout.json', colorScalePath: '/w/volume/scale.json' },
    layoutText: HRRR_LAYOUT,
    layout,
    scaleText: scaleJson(),
    scale: parseColorScale(scaleJson())!,
    atlasFrames: ['f01.png', 'f02.png'],
    companionFrames: 2,
    ...over,
  })
  /** A draft whose companion is a data-encoded video: a video format
   *  (the node takes a frame upload only on one) and the pair the
   *  run's PATCH sends beside the volume. */
  const draft = {
    published_at: null,
    retracted_at: null,
    volume_ref: null,
    playback_fps: null,
    format: 'video/mp4',
    render_encoding: 'data-luma',
    color_scale: scaleJson({ vmax: 2, units: 'mg m-2' }),
  }
  const box = { bbox_n: 53, bbox_s: 21, bbox_w: -134, bbox_e: -60 }

  it("gives the layout, the scale and the atlas's box for the PATCH", () => {
    const result = checkVolumeAgainstRow({ volume: volume(), row: { ...draft, ...box }, sidecarFields: {} })
    expect(result).toEqual({
      ok: true,
      fields: {
        volume_layout: HRRR_LAYOUT,
        volume_color_scale: scaleJson(),
        bounding_box: { n: 53, s: 21, w: -134, e: -60 },
      },
      warnings: [],
      replacesLayout: false,
    })
  })

  it("flags a run that changes an existing atlas's layout or colour scale, and not one that keeps them", () => {
    const withAtlas = {
      ...draft,
      ...box,
      volume_ref: 'r2:videos/01HXAAAAAAAAAAAAAAAAAAAAAA/01HXBBBBBBBBBBBBBBBBBBBBBB/master.m3u8',
      volume_layout: HRRR_LAYOUT,
      volume_color_scale: scaleJson(),
    }
    const same = checkVolumeAgainstRow({ volume: volume(), row: withAtlas, sidecarFields: {} })
    expect(same.ok && same.replacesLayout).toBe(false)
    const moved = checkVolumeAgainstRow({
      volume: volume(),
      row: { ...withAtlas, volume_layout: HRRR_LAYOUT.replace('"vmax":4000.0', '"vmax":3900.0') },
      sidecarFields: {},
    })
    expect(moved.ok && moved.replacesLayout).toBe(true)
    expect(moved.ok && moved.warnings).toEqual([
      expect.stringMatching(/changes the volume's layout; until its atlas lands .* read with the new layout$/),
    ])
    const rescaled = checkVolumeAgainstRow({
      volume: volume(),
      row: { ...withAtlas, volume_color_scale: scaleJson({ vmax: 300 }) },
      sidecarFields: {},
    })
    expect(rescaled.ok && rescaled.warnings[0]).toMatch(/changes the volume's colour scale/)
    // A first volume replaces no atlas, whatever the row held.
    const first = checkVolumeAgainstRow({ volume: volume(), row: { ...draft, ...box, volume_layout: 'old' }, sidecarFields: {} })
    expect(first.ok && first.replacesLayout).toBe(false)
  })

  it("refuses a layout change on a live dataset, but not a colour scale or exaggeration change", () => {
    const live = {
      ...draft,
      ...box,
      published_at: '2026-12-01T00:00:00Z',
      volume_ref: 'r2:videos/01HXAAAAAAAAAAAAAAAAAAAAAA/01HXBBBBBBBBBBBBBBBBBBBBBB/master.m3u8',
      volume_layout: HRRR_LAYOUT,
      volume_color_scale: scaleJson(),
    }
    const moved = checkVolumeAgainstRow({
      volume: volume(),
      row: { ...live, volume_layout: HRRR_LAYOUT.replace('"heightM":12000.0', '"heightM":11000.0') },
      sidecarFields: {},
    })
    expect(!moved.ok && moved.problems.join(' ')).toMatch(/live and this run changes how its atlas is read.*retract it/)
    // A stored layout that no longer parses is a change too.
    const unreadable = checkVolumeAgainstRow({ volume: volume(), row: { ...live, volume_layout: 'old' }, sidecarFields: {} })
    expect(unreadable.ok).toBe(false)
    // The same layout written differently reads the atlas alike.
    const respelled = checkVolumeAgainstRow({
      volume: volume(),
      row: { ...live, volume_layout: HRRR_LAYOUT.replaceAll('.0,', ',') },
      sidecarFields: {},
    })
    expect(respelled.ok).toBe(true)
    const exaggerated = checkVolumeAgainstRow({
      volume: volume(),
      row: {
        ...live,
        volume_layout: layoutWith(raw => {
          raw.defaultExaggeration = 10
        }),
      },
      sidecarFields: {},
    })
    expect(exaggerated.ok && exaggerated.replacesLayout).toBe(true)
    const rescaled = checkVolumeAgainstRow({
      volume: volume(),
      row: { ...live, volume_color_scale: scaleJson({ vmax: 300 }) },
      sidecarFields: {},
    })
    expect(rescaled.ok && rescaled.warnings[0]).toMatch(/changes the volume's colour scale/)
  })

  it("warns when the PATCH moves the dataset's box", () => {
    const result = checkVolumeAgainstRow({
      volume: volume(),
      row: { ...draft, bbox_n: 50, bbox_s: 20, bbox_w: -130, bbox_e: -60 },
      sidecarFields: {},
    })
    expect(result.ok && result.warnings).toEqual([
      'bounding_box moves from n=50, s=20, w=-130, e=-60 to n=53, s=21, w=-134, e=-60, the box the atlas was packed over',
    ])
    const none = checkVolumeAgainstRow({ volume: volume(), row: draft, sidecarFields: {} })
    expect(none.ok && none.warnings[0]).toMatch(/^bounding_box is set to/)
  })

  it('refuses a first volume on a live dataset, which the node would refuse half-written', () => {
    const live = { ...draft, ...box, published_at: '2026-12-01T00:00:00Z' }
    const result = checkVolumeAgainstRow({ volume: volume(), row: live, sidecarFields: {} })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.problems[0]).toMatch(/live and has no volume yet/)
  })

  it('lets a live dataset replace the volume it has, and a retracted one take its first', () => {
    const live = { ...draft, ...box, published_at: '2026-12-01T00:00:00Z' }
    expect(checkVolumeAgainstRow({
      volume: volume(),
      row: {
        ...live,
        volume_ref: 'r2:videos/01HXAAAAAAAAAAAAAAAAAAAAAA/01HXBBBBBBBBBBBBBBBBBBBBBB/master.m3u8',
        volume_layout: HRRR_LAYOUT,
      },
      sidecarFields: {},
    }).ok).toBe(true)
    expect(checkVolumeAgainstRow({
      volume: volume(),
      row: { ...live, retracted_at: '2026-12-02T00:00:00Z' },
      sidecarFields: {},
    }).ok).toBe(true)
  })

  it('refuses a node without the volume columns', () => {
    const result = checkVolumeAgainstRow({ volume: volume(), row: { published_at: null }, sidecarFields: {} })
    expect(!result.ok && result.problems[0]).toMatch(/migration 0063/)
  })

  it("refuses a template box that is not the atlas's, and takes one that is", () => {
    const other = checkVolumeAgainstRow({
      volume: volume(),
      row: { ...draft, ...box },
      sidecarFields: { bounding_box: { n: 53, s: 21, w: -135, e: -60 } },
    })
    expect(!other.ok && other.problems[0]).toMatch(/template sets bounding_box n=53, s=21, w=-135.*packed over n=53, s=21, w=-134/)
    const cleared = checkVolumeAgainstRow({ volume: volume(), row: draft, sidecarFields: { bounding_box: null } })
    expect(!cleared.ok && cleared.problems[0]).toMatch(/template sets bounding_box null/)
    const same = checkVolumeAgainstRow({
      volume: volume(),
      row: draft,
      sidecarFields: { bounding_box: { n: 53, s: 21, w: -134, e: -60 } },
    })
    expect(same.ok).toBe(true)
  })

  it("refuses what the node's atlas plan refuses, with the template's rate over the row's", () => {
    const slow = checkVolumeAgainstRow({ volume: volume(), row: { ...draft, playback_fps: 7 }, sidecarFields: {} })
    expect(!slow.ok && slow.problems.join(' ')).toMatch(/must divide 30/)
    const fixed = checkVolumeAgainstRow({ volume: volume(), row: { ...draft, playback_fps: 7 }, sidecarFields: { playback_fps: 10 } })
    expect(fixed.ok).toBe(true)
    const broken = checkVolumeAgainstRow({ volume: volume(), row: { ...draft, playback_fps: 10 }, sidecarFields: { playback_fps: 7 } })
    expect(broken.ok).toBe(false)
  })

  it("reads a template's null rate as the node does, 30, over the row's", () => {
    const cleared = checkVolumeAgainstRow({ volume: volume(), row: { ...draft, playback_fps: 7 }, sidecarFields: { playback_fps: null } })
    expect(cleared.ok).toBe(true)
  })

  it('refuses a template rate that is not a number', () => {
    const text = checkVolumeAgainstRow({ volume: volume(), row: draft, sidecarFields: { playback_fps: '10' } })
    expect(!text.ok && text.problems).toEqual(['the metadata template sets playback_fps "10", which is not a number'])
  })

  it('refuses an atlas shorter than its frame-sequence companion, and skips the rule for an MP4 one', () => {
    const short = checkVolumeAgainstRow({ volume: volume({ companionFrames: 3 }), row: draft, sidecarFields: {} })
    expect(!short.ok && short.problems.join(' ')).toMatch(/companion has 3 timesteps/)
    expect(checkVolumeAgainstRow({ volume: volume({ companionFrames: null }), row: draft, sidecarFields: {} }).ok).toBe(true)
  })

  it('refuses an 8K atlas, which the node does not transcode yet', () => {
    const eightK = layoutWith(raw => {
      raw.frame = { width: 8192, height: 4096 }
      raw.tile = { width: 2032, height: 1008, gutter: 8, pitch: { width: 2048, height: 1024 } }
    })
    const parsed = parseVolumeLayout(eightK)
    expect(parsed).not.toBeNull()
    const result = checkVolumeAgainstRow({
      volume: volume({ layoutText: eightK, layout: parsed! }),
      row: draft,
      sidecarFields: {},
    })
    expect(!result.ok && result.problems.join(' ')).toMatch(/4096×2048 \(H\.264\) only/)
  })

  it("refuses a body other than Earth, the template's over the row's", () => {
    const mars = checkVolumeAgainstRow({ volume: volume(), row: { ...draft, celestial_body: 'Mars' }, sidecarFields: {} })
    expect(!mars.ok && mars.problems.join(' ')).toMatch(/celestial_body is "Mars".*Earth's radius and terrain/)
    const fixed = checkVolumeAgainstRow({
      volume: volume(),
      row: { ...draft, celestial_body: 'Mars' },
      sidecarFields: { celestial_body: 'Earth' },
    })
    expect(fixed.ok).toBe(true)
    const moved = checkVolumeAgainstRow({ volume: volume(), row: draft, sidecarFields: { celestial_body: 'Moon' } })
    expect(moved.ok).toBe(false)
  })

  it('refuses a companion that is not a data-encoded video, as the row will be after the PATCH', () => {
    const picture = checkVolumeAgainstRow({ volume: volume(), row: { ...draft, format: 'image/png' }, sidecarFields: {} })
    expect(!picture.ok && picture.problems.join(' ')).toMatch(/"image\/png".*data-encoded video companion/)
    const noScale = { ...draft, render_encoding: null, color_scale: null }
    expect(checkVolumeAgainstRow({ volume: volume(), row: noScale, sidecarFields: {} }).ok).toBe(false)
    // The PATCH's own pair makes it one.
    const patched = checkVolumeAgainstRow({
      volume: volume(),
      row: noScale,
      sidecarFields: { render_encoding: 'data-luma', color_scale: scaleJson({ vmax: 2 }) },
    })
    expect(patched.ok).toBe(true)
    // Data-encoded in name only: the serializer serves it as a picture.
    const unparsed = checkVolumeAgainstRow({ volume: volume(), row: { ...draft, color_scale: 'not a scale' }, sidecarFields: {} })
    expect(!unparsed.ok && unparsed.problems.join(' ')).toMatch(/"data-luma" with no colour scale that parses/)
  })

  it('names both a picture companion and another body at once', () => {
    const result = checkVolumeAgainstRow({
      volume: volume(),
      row: { ...draft, format: 'image/png', celestial_body: 'Mars' },
      sidecarFields: {},
    })
    expect(!result.ok && result.problems).toHaveLength(2)
    expect(!result.ok && result.problems.join(' ')).toMatch(/data-encoded video companion.*celestial_body is "Mars"/)
  })

  it('refuses a template that sets a volume column the run writes', () => {
    const result = checkVolumeAgainstRow({
      volume: volume(),
      row: draft,
      sidecarFields: { volume_ref: 'r2:videos/x/y/master.m3u8', volume_codec: 'avc1.640033' },
    })
    expect(!result.ok && result.problems.join(' ')).toMatch(/template sets volume_ref, volume_codec/)
  })

  it('reports every problem at once', () => {
    const result = checkVolumeAgainstRow({
      volume: volume({ companionFrames: 3 }),
      row: { ...draft, published_at: '2026-12-01T00:00:00Z', playback_fps: 7 },
      sidecarFields: { bounding_box: { n: 1, s: 0, w: 0, e: 1 } },
    })
    expect(!result.ok && result.problems).toHaveLength(4)
  })
})

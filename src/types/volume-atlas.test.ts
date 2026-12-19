// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the volume atlas encode plan (Phase 4b-2): what the
 * transcode makes of a dataset's layout and rate, and every refusal
 * the publisher API and the runner share.
 */
import { describe, expect, it } from 'vitest'
import {
  atlasEncodedAs,
  atlasPngProblem,
  encodedAsPlanned,
  MAX_ATLAS_OUTPUT_FRAMES,
  planAtlasEncode,
  TRANSCODED_ATLAS_SHAPES,
  type AtlasPlanInput,
} from './volume-atlas'
import { twoFrameLayoutJson, volumeLayoutJson } from './volume-wire.test-fixtures'

function input(over: Partial<AtlasPlanInput> = {}): AtlasPlanInput {
  return {
    volumeLayout: JSON.stringify(volumeLayoutJson()),
    playbackFps: 2,
    atlasFrames: 24,
    companionFrames: 24,
    ...over,
  }
}

function codes(result: ReturnType<typeof planAtlasEncode>): string[] {
  return result.ok ? [] : result.problems.map(p => `${p.field}/${p.code}`)
}

describe('planAtlasEncode', () => {
  it('plans a one-frame-a-timestep atlas with no forced keyframes', () => {
    const r = planAtlasEncode(input())
    if (!r.ok) throw new Error(JSON.stringify(r.problems))
    expect(r.plan).toEqual({
      width: 4096,
      height: 2048,
      framesPerStep: 1,
      playbackFps: 2,
      inputFps: 2,
      heldCopies: 15,
      keyframeInterval: null,
      timesteps: 24,
    })
  })

  it('refuses a rate whose atlas frames are not held a whole number of output frames', () => {
    const r = planAtlasEncode(input({
      volumeLayout: JSON.stringify(twoFrameLayoutJson()),
      playbackFps: 4,
      atlasFrames: 48,
    }))
    expect(codes(r)).toEqual(['playback_fps/volume_timing'])
  })

  it('plans F=2 at 3 fps: input 6 fps, each frame held 5, a keyframe every 10', () => {
    const r = planAtlasEncode(input({
      volumeLayout: JSON.stringify(twoFrameLayoutJson()),
      playbackFps: 3,
      atlasFrames: 48,
    }))
    if (!r.ok) throw new Error(JSON.stringify(r.problems))
    expect(r.plan).toMatchObject({ inputFps: 6, heldCopies: 5, keyframeInterval: 10, timesteps: 24 })
  })

  it('reads an unset playback_fps as 30, and says so when that cannot divide', () => {
    const one = planAtlasEncode(input({ playbackFps: null }))
    if (!one.ok) throw new Error(JSON.stringify(one.problems))
    expect(one.plan).toMatchObject({ playbackFps: 30, inputFps: 30, heldCopies: 1 })

    const two = planAtlasEncode(input({
      volumeLayout: JSON.stringify(twoFrameLayoutJson()),
      playbackFps: null,
      atlasFrames: 48,
    }))
    expect(codes(two)).toEqual(['playback_fps/volume_timing'])
    if (two.ok) return
    expect(two.problems[0].message).toMatch(/unset playback_fps means 30/)
  })

  it('holds each frame a hundred times at 0.1 fps over three frames, despite float error', () => {
    // Three frames a timestep, built from the two-frame fixture's shape
    // (the parser wants the header and every frame used).
    const layout = {
      ...twoFrameLayoutJson(),
      framesPerStep: 3,
      levels: (twoFrameLayoutJson().levels as Array<{ heightM: number }>).map((l, i) => ({
        heightM: l.heightM,
        at: { frame: i % 3, slot: Math.floor(i / 3) },
      })),
      surfaceTile: { at: { frame: 2, slot: 5 }, vmin: -100, vmax: 4400 },
    }
    const r = planAtlasEncode(input({ volumeLayout: JSON.stringify(layout), playbackFps: 0.1, atlasFrames: 6, companionFrames: 2 }))
    if (!r.ok) throw new Error(JSON.stringify(r.problems))
    expect(r.plan).toMatchObject({ heldCopies: 100, keyframeInterval: 300, timesteps: 2 })
  })

  it('reports a missing layout alone, since every other rule reads it', () => {
    for (const volumeLayout of [null, undefined, '']) {
      const r = planAtlasEncode(input({ volumeLayout, playbackFps: 7, atlasFrames: 5 }))
      expect(codes(r)).toEqual(['volume_layout/required'])
    }
  })

  it('reports an unreadable layout alone', () => {
    const r = planAtlasEncode(input({ volumeLayout: '{"version":1}', playbackFps: 7 }))
    expect(codes(r)).toEqual(['volume_layout/invalid_value'])
  })

  it('refuses a frame shape the transcode does not encode, and points at a producer encode', () => {
    expect(TRANSCODED_ATLAS_SHAPES).toEqual([{ width: 4096, height: 2048 }])
    const eightK = volumeLayoutJson({
      frame: { width: 8192, height: 4096 },
      tile: { width: 2032, height: 1008, gutter: 8, pitch: { width: 2048, height: 1024 } },
    })
    const r = planAtlasEncode(input({ volumeLayout: JSON.stringify(eightK) }))
    expect(codes(r)).toEqual(['volume_layout.frame/not_transcoded'])
    if (r.ok) return
    expect(r.problems[0].message).toMatch(/volume_ref and volume_codec/)
  })

  it('refuses a frame count that leaves part of a timestep', () => {
    const r = planAtlasEncode(input({
      volumeLayout: JSON.stringify(twoFrameLayoutJson()),
      playbackFps: 3,
      atlasFrames: 47,
      companionFrames: 24,
    }))
    expect(codes(r)).toEqual(['frames/volume_frame_count'])
  })

  it('refuses an atlas that would not last as long as its companion', () => {
    const r = planAtlasEncode(input({
      volumeLayout: JSON.stringify(twoFrameLayoutJson()),
      playbackFps: 3,
      atlasFrames: 46,
      companionFrames: 24,
    }))
    expect(codes(r)).toEqual(['frames/volume_duration'])
    if (r.ok) return
    expect(r.problems[0].message).toMatch(/needs 48 frames/)
  })

  it('skips the duration rule when the companion length is unknown', () => {
    const r = planAtlasEncode(input({ atlasFrames: 7, companionFrames: null }))
    expect(r.ok).toBe(true)
  })

  it('refuses an atlas longer than a runner can encode, and plans one at the limit', () => {
    // At 2 fps each frame is held 15: 2400 frames make exactly the limit.
    expect(MAX_ATLAS_OUTPUT_FRAMES).toBe(36_000)
    expect(planAtlasEncode(input({ atlasFrames: 2400, companionFrames: null })).ok).toBe(true)
    const r = planAtlasEncode(input({ atlasFrames: 2401, companionFrames: null }))
    expect(codes(r)).toEqual(['frames/volume_too_long'])
    expect(r.ok ? '' : r.problems[0].message).toMatch(/36015 frames at 30 fps; the transcode encodes at most 36000 \(20 minutes\)/)
  })

  it('reports every problem it finds at once', () => {
    const eightK = volumeLayoutJson({
      frame: { width: 8192, height: 4096 },
      tile: { width: 2032, height: 1008, gutter: 8, pitch: { width: 2048, height: 1024 } },
    })
    const r = planAtlasEncode(input({ volumeLayout: JSON.stringify(eightK), playbackFps: 7, atlasFrames: 5, companionFrames: 6 }))
    expect(codes(r)).toEqual([
      'volume_layout.frame/not_transcoded',
      'playback_fps/volume_timing',
      'frames/volume_duration',
    ])
  })
})

describe('atlasEncodedAs / encodedAsPlanned', () => {
  it('reports a plan and matches it back', () => {
    const r = planAtlasEncode(input())
    if (!r.ok) throw new Error('plan')
    const encoded = atlasEncodedAs(r.plan)
    expect(encoded).toEqual({ width: 4096, height: 2048, frames_per_step: 1, playback_fps: 2 })
    expect(encodedAsPlanned(encoded, r.plan)).toBe(true)
  })

  it('does not match a plan whose rate or layout moved', () => {
    const r = planAtlasEncode(input())
    if (!r.ok) throw new Error('plan')
    const encoded = atlasEncodedAs(r.plan)
    expect(encodedAsPlanned({ ...encoded, playback_fps: 3 }, r.plan)).toBe(false)
    expect(encodedAsPlanned({ ...encoded, frames_per_step: 2 }, r.plan)).toBe(false)
    expect(encodedAsPlanned({ ...encoded, width: 8192 }, r.plan)).toBe(false)
    expect(encodedAsPlanned({ ...encoded, height: 4096 }, r.plan)).toBe(false)
  })
})

/** A PNG's first 26 bytes: signature, IHDR length and type, size, depth, colour type. */
function pngHeader(width: number, height: number, bitDepth = 8, colourType = 0): Uint8Array {
  const out = new Uint8Array(26)
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const view = new DataView(out.buffer)
  view.setUint32(8, 13)
  out.set([0x49, 0x48, 0x44, 0x52], 12)
  view.setUint32(16, width)
  view.setUint32(20, height)
  out[24] = bitDepth
  out[25] = colourType
  return out
}

describe('atlasPngProblem', () => {
  const PLAN = { width: 4096, height: 2048 }

  it('accepts an 8-bit grayscale PNG of the layout frame', () => {
    expect(atlasPngProblem(pngHeader(4096, 2048), PLAN)).toBeNull()
  })

  it('refuses a short read, a non-PNG and a PNG without IHDR first', () => {
    expect(atlasPngProblem(pngHeader(4096, 2048).subarray(0, 20), PLAN)).toBe('is not a PNG')
    const jpeg = pngHeader(4096, 2048)
    jpeg[0] = 0xff
    expect(atlasPngProblem(jpeg, PLAN)).toBe('is not a PNG')
    const noIhdr = pngHeader(4096, 2048)
    noIhdr.set([0x74, 0x45, 0x58, 0x74], 12)
    expect(atlasPngProblem(noIhdr, PLAN)).toBe('has no IHDR chunk first')
  })

  it('refuses a frame of another size, which the scaler would resample', () => {
    expect(atlasPngProblem(pngHeader(2048, 1024), PLAN)).toMatch(/2048x1024, not the layout's 4096x2048/)
  })

  it('refuses colour, alpha and 16-bit frames, whose luma the encoder would recompute', () => {
    expect(atlasPngProblem(pngHeader(4096, 2048, 8, 2), PLAN)).toMatch(/colour type 2/)
    expect(atlasPngProblem(pngHeader(4096, 2048, 8, 4), PLAN)).toMatch(/colour type 4/)
    expect(atlasPngProblem(pngHeader(4096, 2048, 16, 0), PLAN)).toMatch(/16 bits/)
    expect(atlasPngProblem(pngHeader(4096, 2048, 8, 3), PLAN)).toMatch(/colour type 3/)
  })

  it('reads a header that sits inside a larger buffer', () => {
    const big = new Uint8Array(64)
    big.set(pngHeader(4096, 2048), 10)
    expect(atlasPngProblem(big.subarray(10, 36), PLAN)).toBeNull()
  })
})

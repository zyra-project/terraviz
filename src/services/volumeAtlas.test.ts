// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the volume atlas's pure half: which tiles a frame carries
 * into which layers, and the rules that decide when a timestep is
 * whole, and the size a picture uploads at. The GL half is checked
 * against `frameTexels` on SwiftShader by `scripts/volume-parity/assembly.ts`,
 * since a unit test cannot run a copy.
 */
import { describe, expect, it } from 'vitest'
import { createVolumeAssembly, frameCopies, frameSourceSize } from './volumeAtlas'
import { fieldTexelInFrame, parseVolumeLayout, type VolumeLayout } from '../types/volume-layout'

const HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]

function layout(raw: Record<string, unknown>): VolumeLayout {
  const l = parseVolumeLayout(raw)
  if (!l) throw new Error('fixture did not parse')
  return l
}

const BASE = {
  version: 1,
  box: { n: 53, s: 21, w: -134, e: -60 },
  frame: { width: 8192, height: 4096 },
  projection: 'equirect',
  verticalDatum: 'agl',
  heightSource: 'model-geopotential',
  nearSurface: 'field',
}

/** near8k_g8: one frame a timestep, 4×4 slots. */
const near8k = () =>
  layout({
    ...BASE,
    framesPerStep: 1,
    grid: { cols: 4, rows: 4 },
    tile: { width: 2032, height: 1008, gutter: 8, pitch: { width: 2048, height: 1024 } },
    levels: HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
  })

/** native8k_g8: two frames a timestep, levels interleaved, a header. */
const native8k = () =>
  layout({
    ...BASE,
    framesPerStep: 2,
    grid: { cols: 3, rows: 3 },
    tile: { width: 2563, height: 1186, gutter: 8, pitch: { width: 2624, height: 1216 } },
    levels: HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: i % 2, slot: Math.floor(i / 2) } })),
    header: { x: 0, y: 3712, blocks: 24 },
  })

/** A tall box stored on its side: field 112×48, stored 48×112. */
const transposed = () =>
  layout({
    ...BASE,
    frame: { width: 4096, height: 2048 },
    framesPerStep: 1,
    grid: { cols: 4, rows: 4 },
    tile: { width: 112, height: 48, gutter: 8, pitch: { width: 64, height: 128 }, transposed: true },
    levels: [0, 500, 1000].map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
  })

describe('frameCopies', () => {
  it('carries every level of a one-frame layout from its slot, inside the gutter', () => {
    const l = near8k()
    const c = frameCopies(l, 0)
    expect(c.map(x => x.layer)).toEqual(HEIGHTS.map((_, i) => i))
    expect(c[0]).toEqual({ layer: 0, x: 8, y: 8, width: 2032, height: 1008, transposed: false })
    // Slot 5 is column 1, row 1.
    expect(c[5]).toMatchObject({ x: 2048 + 8, y: 1024 + 8 })
  })

  it('splits an interleaved layout between its frames, every level once', () => {
    const l = native8k()
    const f0 = frameCopies(l, 0)
    const f1 = frameCopies(l, 1)
    expect(f0.map(x => x.layer)).toEqual([0, 2, 4, 6, 8, 10, 12, 14])
    expect(f1.map(x => x.layer)).toEqual([1, 3, 5, 7, 9, 11, 13])
    // Level 3 sits in frame 1, slot 1.
    expect(f1[1]).toMatchObject({ layer: 3, x: 2624 + 8, y: 8, width: 2563, height: 1186 })
  })

  it('carries the surface tile into the layer after the levels, with the frame that holds it', () => {
    const one = layout({ ...JSON.parse(JSON.stringify(near8k())), surfaceTile: { at: { frame: 0, slot: 15 }, vmin: -100, vmax: 4400 } })
    const c = frameCopies(one, 0)
    expect(c.map(x => x.layer)).toEqual([...HEIGHTS.map((_, i) => i), HEIGHTS.length])
    // Slot 15 is column 3, row 3.
    expect(c[HEIGHTS.length]).toEqual({ layer: HEIGHTS.length, x: 3 * 2048 + 8, y: 3 * 1024 + 8, width: 2032, height: 1008, transposed: false })
    const two = layout({ ...JSON.parse(JSON.stringify(native8k())), surfaceTile: { at: { frame: 1, slot: 7 }, vmin: -100, vmax: 4400 } })
    expect(frameCopies(two, 0).map(x => x.layer)).toEqual([0, 2, 4, 6, 8, 10, 12, 14])
    expect(frameCopies(two, 1).map(x => x.layer)).toEqual([1, 3, 5, 7, 9, 11, 13, HEIGHTS.length])
  })

  it('reports a transposed tile at its stored size, whose corner is the field origin', () => {
    const l = transposed()
    const c = frameCopies(l, 0)
    expect(c[1]).toEqual({ layer: 1, x: 64 + 8, y: 8, width: 48, height: 112, transposed: true })
    // The field's (col, row) lands at the stored (x + row, y + col).
    expect(fieldTexelInFrame(l, c[1], 5, 2)).toEqual({ x: c[1].x + 2, y: c[1].y + 5 })
  })
})

describe('createVolumeAssembly', () => {
  it('shows every frame of a one-frame layout, which has no header to read', () => {
    const a = createVolumeAssembly(near8k())
    expect(a.offer(null)).toEqual({ kind: 'copy', frame: 0, step: null, completes: true })
    expect(a.offer(null)).toEqual({ kind: 'copy', frame: 0, step: null, completes: true })
  })

  it('shows a timestep when its last frame arrives in order', () => {
    const a = createVolumeAssembly(native8k())
    expect(a.offer({ step: 7, frame: 0 })).toEqual({ kind: 'copy', frame: 0, step: 7, completes: false })
    expect(a.offer({ step: 7, frame: 1 })).toEqual({ kind: 'copy', frame: 1, step: 7, completes: true })
    expect(a.offer({ step: 8, frame: 0 })).toMatchObject({ kind: 'copy', completes: false })
    expect(a.offer({ step: 8, frame: 1 })).toMatchObject({ kind: 'copy', step: 8, completes: true })
  })

  it('skips held copies, of a frame in progress and of the timestep shown', () => {
    const a = createVolumeAssembly(native8k())
    a.offer({ step: 3, frame: 0 })
    expect(a.offer({ step: 3, frame: 0 })).toEqual({ kind: 'skip', reason: 'held-copy' })
    expect(a.offer({ step: 3, frame: 1 })).toMatchObject({ kind: 'copy', completes: true })
    expect(a.offer({ step: 3, frame: 1 })).toEqual({ kind: 'skip', reason: 'held-copy' })
    // The whole timestep repeated, frame 0 included.
    expect(a.offer({ step: 3, frame: 0 })).toEqual({ kind: 'skip', reason: 'held-copy' })
  })

  it('refuses a frame whose header cannot be read, without losing the one in progress', () => {
    const a = createVolumeAssembly(native8k())
    a.offer({ step: 3, frame: 0 })
    expect(a.offer(null)).toEqual({ kind: 'skip', reason: 'unreadable-header' })
    expect(a.offer({ step: 3, frame: 1 })).toMatchObject({ kind: 'copy', completes: true })
  })

  it('does not tear a timestep: a dropped frame 0 leaves frame 1 out of order', () => {
    const a = createVolumeAssembly(native8k())
    a.offer({ step: 3, frame: 0 })
    a.offer({ step: 3, frame: 1 })
    // Step 4's frame 0 was dropped under load.
    expect(a.offer({ step: 4, frame: 1 })).toEqual({ kind: 'skip', reason: 'out-of-order' })
    expect(a.offer({ step: 5, frame: 0 })).toMatchObject({ kind: 'copy', step: 5, completes: false })
    expect(a.offer({ step: 5, frame: 1 })).toMatchObject({ kind: 'copy', step: 5, completes: true })
  })

  it('abandons a timestep whose next frame belongs to another', () => {
    const a = createVolumeAssembly(native8k())
    a.offer({ step: 3, frame: 0 })
    expect(a.offer({ step: 4, frame: 1 })).toEqual({ kind: 'skip', reason: 'out-of-order' })
    // Step 3's frame 1 no longer completes anything: its frame 0 was dropped with the fill.
    expect(a.offer({ step: 3, frame: 1 })).toEqual({ kind: 'skip', reason: 'out-of-order' })
  })

  it('starts again at a new frame 0, which replaces a timestep left half filled', () => {
    const a = createVolumeAssembly(native8k())
    a.offer({ step: 3, frame: 0 })
    expect(a.offer({ step: 9, frame: 0 })).toMatchObject({ kind: 'copy', step: 9, completes: false })
    expect(a.offer({ step: 9, frame: 1 })).toMatchObject({ kind: 'copy', step: 9, completes: true })
  })

  it('takes the timestep shown again after a reset, as after a seek back to it', () => {
    const a = createVolumeAssembly(native8k())
    a.offer({ step: 3, frame: 0 })
    a.offer({ step: 3, frame: 1 })
    a.reset()
    expect(a.offer({ step: 3, frame: 0 })).toMatchObject({ kind: 'copy', step: 3 })
  })
})

describe('frameSourceSize', () => {
  it("measures a video by its decoded size, not its element's", () => {
    const video = document.createElement('video')
    video.width = 640
    video.height = 320
    Object.defineProperty(video, 'videoWidth', { value: 4096 })
    Object.defineProperty(video, 'videoHeight', { value: 2048 })
    expect(frameSourceSize(video)).toEqual({ width: 4096, height: 2048 })
  })

  it('measures an image by its natural size', () => {
    const image = document.createElement('img')
    image.width = 10
    Object.defineProperty(image, 'naturalWidth', { value: 8192 })
    Object.defineProperty(image, 'naturalHeight', { value: 4096 })
    expect(frameSourceSize(image)).toEqual({ width: 8192, height: 4096 })
  })

  it('measures a canvas by its own size', () => {
    const canvas = document.createElement('canvas')
    canvas.width = 2048
    canvas.height = 1024
    expect(frameSourceSize(canvas)).toEqual({ width: 2048, height: 1024 })
  })
})

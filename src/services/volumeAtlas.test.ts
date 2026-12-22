// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the volume atlas's pure half: which tiles a frame carries
 * into which layers, and the rules that decide when a timestep is
 * whole, and the size a picture uploads at. The GL half is checked
 * against `frameTexels` on SwiftShader by `scripts/volume-parity/assembly.ts`,
 * since a unit test cannot run a copy. So are the readout's reads, for
 * what they read and the state they put back; what is here is when they
 * wait, on a context that answers as a test says (Phase 4e-3).
 */
import { describe, expect, it } from 'vitest'
import {
  createVolumeAssembly,
  frameCopies,
  frameSourceSize,
  keptPixelStore,
  saveVolumeGlState,
  VOLUME_READ_GIVE_UP_MS,
  VOLUME_READS_IN_FLIGHT,
  VOLUME_STALE_READS_BEFORE_WAIT,
  VolumeAtlas,
} from './volumeAtlas'
import type { TexelRect } from './volumeRaymarch'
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

/** A pixel buffer as the test's context keeps it: its size and the
 *  rectangles read into it, by byte offset. */
interface FakeBuffer {
  size: number
  writes: Array<{ offset: number; bytes: number }>
}

describe("the readout's reads, later or now", () => {
  const GL = {
    TIMEOUT_EXPIRED: 0x911b,
    ALREADY_SIGNALED: 0x911a,
    CONDITION_SATISFIED: 0x911c,
    WAIT_FAILED: 0x911d,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
  }
  /** Luma a read into a pixel buffer lands with, and one read now. */
  const LATER = 7
  const NOW = 9

  /** An atlas showing a timestep, on a context whose fences answer
   *  `ctl.status`, and that makes none while `ctl.fences` is false. */
  function atlasOn() {
    const ctl = {
      status: GL.TIMEOUT_EXPIRED,
      fences: true,
      lost: false,
      readsLater: 0,
      readsNow: 0,
      flushes: 0,
      buffersLeft: 0,
      buffersMade: 0,
      syncsLeft: 0,
      copies: 0,
      /** Land each rectangle of a buffer as `LATER + 1 + its place`. */
      tagged: false,
      lastBuffer: null as FakeBuffer | null,
      complete: true,
      statusChecks: 0,
      noBuffers: false,
      /** Lose the context in the middle of a read later. */
      loseOnRead: false,
      /** Every `getParameter`, by the constant's name. */
      asked: [] as string[],
      /** Every method called, by name. */
      called: [] as string[],
    }
    let bound: FakeBuffer | null = null
    // Each constant its own value, so an ask names what it asked for.
    const constants = new Map<string, number>()
    const names = new Map<number, string>()
    const constant = (k: string) => {
      if (k in GL) return GL[k as keyof typeof GL]
      let v = constants.get(k)
      if (v === undefined) {
        v = 0x10000 + constants.size
        constants.set(k, v)
        names.set(v, k)
      }
      return v
    }
    const calls: Record<string, (...a: never[]) => unknown> = {
      isContextLost: () => ctl.lost,
      getParameter: (...a: never[]) => {
        ctl.asked.push(names.get(a[0] as number) ?? String(a[0]))
        return null
      },
      checkFramebufferStatus: () => {
        ctl.statusChecks++
        return ctl.complete ? GL.FRAMEBUFFER_COMPLETE : 0
      },
      clientWaitSync: () => ctl.status,
      fenceSync: () => {
        if (!ctl.fences) return null
        ctl.syncsLeft++
        return {}
      },
      deleteSync: () => { ctl.syncsLeft-- },
      createBuffer: () => {
        if (ctl.noBuffers) return null
        ctl.buffersLeft++
        ctl.buffersMade++
        ctl.lastBuffer = { size: 0, writes: [] }
        return ctl.lastBuffer
      },
      deleteBuffer: () => { ctl.buffersLeft-- },
      bindBuffer: (...a: never[]) => { bound = (a[1] as FakeBuffer | null) ?? null },
      bufferData: (...a: never[]) => { if (bound) bound.size = a[1] as number },
      flush: () => { ctl.flushes++ },
      readPixels: (...a: never[]) => {
        const dst = a[6] as unknown
        if (dst instanceof Uint8Array) {
          dst.fill(NOW)
          ctl.readsNow++
        } else {
          ctl.readsLater++
          bound?.writes.push({ offset: dst as number, bytes: (a[2] as number) * (a[3] as number) * 4 })
          if (ctl.loseOnRead) ctl.lost = true
        }
      },
      // Copies `length` bytes from `src` on into `dst` at `dstOffset`, as
      // GL does, refusing a range past either end: a copy of the wrong
      // span lands the wrong bytes rather than passing.
      getBufferSubData: (...a: never[]) => {
        ctl.copies++
        const src = a[1] as number
        const dst = a[2] as Uint8Array
        const dstOffset = (a[3] as number | undefined) ?? 0
        const length = (a[4] as number | undefined) || dst.length - dstOffset
        if (!bound || src + length > bound.size || dstOffset + length > dst.length) throw new RangeError('getBufferSubData out of range')
        const content = new Uint8Array(bound.size).fill(LATER)
        if (ctl.tagged) bound.writes.forEach((w, i) => content.fill(LATER + 1 + i, w.offset, w.offset + w.bytes))
        dst.set(content.subarray(src, src + length), dstOffset)
      },
    }
    const method = (k: string, f: (...a: never[]) => unknown) => (...a: never[]) => {
      ctl.called.push(k)
      return f(...a)
    }
    // What the atlas assigns (`keptPixelStore`'s wrapper) reads back.
    const gl = new Proxy({} as Record<string, unknown>, {
      get: (target, k) => {
        if (typeof k !== 'string') return undefined
        if (Object.prototype.hasOwnProperty.call(target, k)) return target[k]
        if (/^[A-Z0-9_]+$/.test(k)) return constant(k)
        if (k in calls) return method(k, calls[k])
        return method(k, k.startsWith('create') ? () => ({}) : () => null)
      },
    }) as unknown as WebGL2RenderingContext
    const atlas = Object.create(VolumeAtlas.prototype) as VolumeAtlas
    Object.assign(atlas, {
      gl, layout: near8k(), arrays: [{}, {}], filling: 1, hasShown: true, disposed: false,
      shownGeneration: 1, readBacks: null, readFb: null, readFbComplete: false, readRgba: new Uint8Array(0),
      inFlight: [], readsWait: false, staleReads: 0, waitGeneration: null,
      frameTex: {}, frameFb: {}, layerFb: {}, levelLut: {}, transpose: null,
    })
    const next = () => { (atlas as unknown as { shownGeneration: number }).shownGeneration++ }
    return { atlas, ctl, next }
  }
  /** One rectangle on layer 3, `apart` texels along the row; others empty. */
  const ask = (apart = 0): TexelRect[][] =>
    Array.from({ length: HEIGHTS.length }, (_, k) => (k === 3 ? [{ col0: 10 + apart, row0: 10, col1: 12 + apart, row1: 11 }] : []))
  const value = (tx: unknown) => (tx as { fetch(l: number, c: number, r: number): number }).fetch(3, 11, 10)

  it('reads into a pixel buffer behind a fence, and lands it once the fence signals', () => {
    const { atlas, ctl } = atlasOn()
    expect(atlas.requestShown(ask())).toBe('pending')
    expect(ctl.readsLater).toBe(1)
    expect(ctl.readsNow).toBe(0)
    // Flushed, or the fence may never reach the GPU.
    expect(ctl.flushes).toBe(1)
    expect(atlas.readsPending).toBe(true)
    // Asked again before it lands: on its way already, so not read twice.
    expect(atlas.requestShown(ask())).toBe('pending')
    expect(ctl.readsLater).toBe(1)
    // Not yet signalled: nothing lands.
    expect(atlas.collectReads()).toBe(false)
    expect(atlas.readsPending).toBe(true)
    ctl.status = GL.ALREADY_SIGNALED
    expect(atlas.collectReads()).toBe(true)
    expect(atlas.readsPending).toBe(false)
    expect(ctl.buffersLeft).toBe(0)
    expect(ctl.syncsLeft).toBe(0)
    const tx = atlas.requestShown(ask())
    expect(value(tx)).toBe(LATER)
    expect(ctl.readsNow).toBe(0)
  })

  it('drops a read whose timestep has gone, and reads the rest of the pick now after a run of them', () => {
    const { atlas, ctl, next } = atlasOn()
    ctl.status = GL.CONDITION_SATISFIED
    for (let i = 0; i < VOLUME_STALE_READS_BEFORE_WAIT; i++) {
      expect(atlas.requestShown(ask())).toBe('pending')
      next()
      // Done with, though nothing landed: the readout asks again.
      expect(atlas.collectReads()).toBe(true)
      expect(atlas.readsPending).toBe(false)
    }
    expect(ctl.readsLater).toBe(VOLUME_STALE_READS_BEFORE_WAIT)
    // The timestep outran every read: this pick waits, and so does its
    // next ask, the levels' after the ground's over a lifted floor.
    expect(value(atlas.requestShown(ask()))).toBe(NOW)
    expect(ctl.readsNow).toBe(1)
    expect(atlas.requestShown(askMany(5, 1, 200))).not.toBe('pending')
    expect(ctl.readsNow).toBe(2)
    atlas.readoutAnswered()
    // And the next pick's new texels are read later again.
    expect(atlas.requestShown(ask(60))).toBe('pending')
    expect(ctl.readsNow).toBe(2)
    expect(atlas.collectReads()).toBe(true)
    const landed = atlas.requestShown(ask(60)) as { fetch(l: number, c: number, r: number): number }
    expect(landed.fetch(3, 71, 10)).toBe(LATER)
    atlas.readoutAnswered()
    // An answer ends a run: as many again as before it still read later.
    for (let i = 0; i < VOLUME_STALE_READS_BEFORE_WAIT - 1; i++) {
      expect(atlas.requestShown(ask(120))).toBe('pending')
      next()
      expect(atlas.collectReads()).toBe(true)
    }
    expect(atlas.requestShown(ask(120))).toBe('pending')
    expect(ctl.readsNow).toBe(2)
  })

  it('reads now after such a run though the ground landed each time, where the levels never did', () => {
    // Over a lifted floor: the ground's read lands on its timestep, then
    // the levels' goes out and lands on a timestep gone, pick after pick.
    // The ground's landing must not end the run, or no pick ever ends.
    const { atlas, ctl, next } = atlasOn()
    ctl.status = GL.CONDITION_SATISFIED
    const ground = (i: number) => askMany(5, 1, 300 + 10 * i)
    for (let i = 0; i < VOLUME_STALE_READS_BEFORE_WAIT; i++) {
      expect(atlas.requestShown(ground(i))).toBe('pending')
      expect(atlas.collectReads()).toBe(true)
      expect(atlas.requestShown(ground(i))).not.toBe('pending')
      expect(atlas.requestShown(ask(20 * i))).toBe('pending')
      next()
      expect(atlas.collectReads()).toBe(true)
    }
    expect(ctl.readsNow).toBe(0)
    // The next pick reads both of its asks now, and has its answer.
    expect(atlas.requestShown(ground(9))).not.toBe('pending')
    expect(value(atlas.requestShown(ask()))).toBe(NOW)
    expect(ctl.readsNow).toBe(2)
  })

  it('reads now only through the timestep the run made wait, when no answer comes', () => {
    const { atlas, ctl, next } = atlasOn()
    ctl.status = GL.CONDITION_SATISFIED
    for (let i = 0; i < VOLUME_STALE_READS_BEFORE_WAIT; i++) {
      expect(atlas.requestShown(ask(20 * i))).toBe('pending')
      next()
      expect(atlas.collectReads()).toBe(true)
    }
    expect(value(atlas.requestShown(ask()))).toBe(NOW)
    // A reader that never says it has its answer (the parity page's own
    // reads, say) reads later again from the next timestep.
    next()
    expect(atlas.requestShown(ask())).toBe('pending')
    expect(ctl.readsNow).toBe(1)
  })

  it(`queues no more than ${VOLUME_READS_IN_FLIGHT} batches, and asks for the rest once one lands`, () => {
    const { atlas, ctl } = atlasOn()
    for (let i = 0; i <= VOLUME_READS_IN_FLIGHT; i++) expect(atlas.requestShown(ask(100 * i))).toBe('pending')
    expect(ctl.readsLater).toBe(VOLUME_READS_IN_FLIGHT)
    ctl.status = GL.ALREADY_SIGNALED
    expect(atlas.collectReads()).toBe(true)
    expect(atlas.requestShown(ask(100 * VOLUME_READS_IN_FLIGHT))).toBe('pending')
    expect(ctl.readsLater).toBe(VOLUME_READS_IN_FLIGHT + 1)
  })

  it('reads now from here on once a fence goes unsignalled too long, fails, or is not made', () => {
    const slow = atlasOn()
    expect(slow.atlas.requestShown(ask())).toBe('pending')
    expect(slow.atlas.collectReads(performance.now() + VOLUME_READ_GIVE_UP_MS / 2)).toBe(false)
    expect(slow.atlas.collectReads(performance.now() + VOLUME_READ_GIVE_UP_MS + 1)).toBe(true)
    expect(slow.atlas.readsPending).toBe(false)
    expect(slow.ctl.buffersLeft).toBe(0)
    expect(value(slow.atlas.requestShown(ask()))).toBe(NOW)
    expect(value(slow.atlas.requestShown(ask(60)))).toBe(NOW)
    expect(slow.ctl.readsLater).toBe(1)

    const failed = atlasOn()
    expect(failed.atlas.requestShown(ask())).toBe('pending')
    failed.ctl.status = GL.WAIT_FAILED
    expect(failed.atlas.collectReads()).toBe(true)
    expect(value(failed.atlas.requestShown(ask()))).toBe(NOW)

    const none = atlasOn()
    none.ctl.fences = false
    expect(value(none.atlas.requestShown(ask()))).toBe(NOW)
    expect(none.ctl.buffersLeft).toBe(0)
    expect(none.atlas.readsPending).toBe(false)
  })

  /** `n` rectangles on layer `k`, 100 texels apart from `col`. */
  const askMany = (k: number, n: number, col = 0): TexelRect[][] =>
    Array.from({ length: HEIGHTS.length }, (_, j) =>
      j === k ? Array.from({ length: n }, (_, i) => ({ col0: col + 100 * i, row0: 10, col1: col + 100 * i + 2, row1: 11 })) : [])
  const land = (atlas: VolumeAtlas, ctl: { status: number }) => {
    ctl.status = GL.ALREADY_SIGNALED
    expect(atlas.collectReads()).toBe(true)
    ctl.status = GL.TIMEOUT_EXPIRED
  }

  it('reads a batch into one pixel buffer, copied out once, each rectangle from its own offset', () => {
    const { atlas, ctl } = atlasOn()
    ctl.tagged = true
    // Two rectangles on layer 3 and one on layer 5, in one ask.
    const rects = askMany(3, 2)
    rects[5] = [{ col0: 40, row0: 20, col1: 43, row1: 22 }]
    expect(atlas.requestShown(rects)).toBe('pending')
    expect(ctl.readsLater).toBe(3)
    expect(ctl.buffersMade).toBe(1)
    // Laid end to end, and the buffer holds them all.
    const buffer = ctl.lastBuffer as FakeBuffer
    let end = 0
    for (const w of buffer.writes) {
      expect(w.offset).toBe(end)
      expect(w.offset % 4).toBe(0)
      end += w.bytes
    }
    expect(buffer.size).toBe(end)
    land(atlas, ctl)
    expect(ctl.copies).toBe(1)
    expect(ctl.buffersLeft).toBe(0)
    const tx = atlas.requestShown(rects) as { fetch(l: number, c: number, r: number): number }
    expect(tx).not.toBe('pending')
    expect(tx.fetch(3, 1, 10)).toBe(LATER + 1)
    expect(tx.fetch(3, 101, 10)).toBe(LATER + 2)
    expect(tx.fetch(5, 41, 21)).toBe(LATER + 3)
    expect(ctl.readsNow).toBe(0)
  })

  it('checks the read framebuffer until a layer is complete, then not again', () => {
    const { atlas, ctl } = atlasOn()
    ctl.complete = false
    // Incomplete: nothing read, the cache dropped, no buffer or fence left.
    expect(atlas.requestShown(askMany(3, 2))).toBeNull()
    expect(ctl.readsLater).toBe(0)
    expect(ctl.buffersLeft).toBe(0)
    expect(ctl.syncsLeft).toBe(0)
    expect(ctl.statusChecks).toBe(1)
    ctl.complete = true
    const rects = askMany(3, 2)
    rects[5] = [{ col0: 40, row0: 20, col1: 43, row1: 22 }]
    expect(atlas.requestShown(rects)).toBe('pending')
    land(atlas, ctl)
    expect(atlas.requestShown(askMany(4, 3, 30))).toBe('pending')
    // Asked once more, for the first complete layer: five reads later
    // and none of them checked again, since the check waits on Chrome's
    // GPU process.
    expect(ctl.readsLater).toBe(6)
    expect(ctl.statusChecks).toBe(2)
  })

  it('leaves nothing behind when it cannot make a buffer, or the context goes mid-read', () => {
    const none = atlasOn()
    none.ctl.noBuffers = true
    expect(none.atlas.requestShown(ask())).toBeNull()
    expect(none.ctl.readsLater).toBe(0)
    expect(none.ctl.syncsLeft).toBe(0)
    expect(none.atlas.readsPending).toBe(false)

    const lost = atlasOn()
    lost.ctl.loseOnRead = true
    expect(lost.atlas.requestShown(askMany(3, 2))).toBeNull()
    expect(lost.ctl.buffersLeft).toBe(0)
    expect(lost.ctl.syncsLeft).toBe(0)
    expect(lost.atlas.readsPending).toBe(false)
  })

  it("asks GL nothing on the way to a read later, or landing one, that waits on Chrome's GPU process", () => {
    // What Chrome answers without the GPU process: the bindings and the
    // WebGL unpack flags Blink tracks, and ACTIVE_TEXTURE, UNPACK_ALIGNMENT
    // and the skips, which GLES2Implementation answers from its cache.
    // DRAW_FRAMEBUFFER_BINDING and TEXTURE_BINDING_2D_ARRAY are on that
    // cache's list of values it does not answer, and are free only because
    // Blink answers them first, so check Blink before "correcting" this
    // from GLES2Implementation alone. PACK_ALIGNMENT, the row lengths and
    // COLOR_WRITEMASK are answered by neither (Phase 4e-3 review).
    const held = new Set([
      'ACTIVE_TEXTURE', 'TEXTURE_BINDING_2D', 'TEXTURE_BINDING_2D_ARRAY',
      'READ_FRAMEBUFFER_BINDING', 'DRAW_FRAMEBUFFER_BINDING',
      'PIXEL_PACK_BUFFER_BINDING', 'PIXEL_UNPACK_BUFFER_BINDING', 'COPY_READ_BUFFER_BINDING',
      'UNPACK_ALIGNMENT', 'UNPACK_SKIP_ROWS', 'UNPACK_SKIP_PIXELS',
      'UNPACK_FLIP_Y_WEBGL', 'UNPACK_PREMULTIPLY_ALPHA_WEBGL', 'UNPACK_COLORSPACE_CONVERSION_WEBGL',
      'PACK_SKIP_ROWS', 'PACK_SKIP_PIXELS',
    ])
    const { atlas, ctl } = atlasOn()
    expect(atlas.requestShown(askMany(3, 2))).toBe('pending')
    land(atlas, ctl)
    // The first read asked the values it then keeps: the record works.
    expect(ctl.asked).toEqual(expect.arrayContaining(['PACK_ALIGNMENT', 'PACK_ROW_LENGTH', 'UNPACK_ROW_LENGTH']))
    expect(ctl.statusChecks).toBe(1)
    expect(ctl.called).toContain('checkFramebufferStatus')
    ctl.asked = []
    ctl.called = []
    for (let i = 1; i <= 3; i++) {
      expect(atlas.requestShown(askMany(3 + (i % 2), 2, 40 * i))).toBe('pending')
      land(atlas, ctl)
      expect(atlas.requestShown(askMany(3 + (i % 2), 2, 40 * i))).not.toBe('pending')
    }
    expect(ctl.readsLater).toBe(8)
    expect(ctl.readsNow).toBe(0)
    expect(ctl.asked.length).toBeGreaterThan(0)
    expect(ctl.asked.filter((name) => !held.has(name))).toEqual([])
    expect(ctl.statusChecks).toBe(1)
    // Nor any other call that waits: getError, isEnabled, the attachment
    // and buffer queries, finish, a read into memory. Only these, none of
    // which waits once the fence has signalled (clientWaitSync's answer
    // is Blink's, and the first copy out after it Chrome's own copy).
    const quiet = new Set([
      'activeTexture', 'bindTexture', 'bindFramebuffer', 'bindBuffer', 'bufferData', 'createBuffer', 'deleteBuffer',
      'framebufferTextureLayer', 'pixelStorei', 'readPixels', 'fenceSync', 'deleteSync', 'flush',
      'isContextLost', 'clientWaitSync', 'getBufferSubData', 'getParameter',
    ])
    expect([...new Set(ctl.called)].filter((name) => !quiet.has(name))).toEqual([])
  })

  it('trims no layer a read does not ask of, and waits for texels it trimmed after they landed', () => {
    const { atlas, ctl } = atlasOn()
    // Nine on layer 3, one more than a layer keeps for reads elsewhere.
    const a = askMany(3, 9)
    expect(atlas.requestShown(a)).toBe('pending')
    land(atlas, ctl)
    // A read of layer 4 alone leaves layer 3 as it was...
    expect(atlas.requestShown(askMany(4, 1))).toBe('pending')
    land(atlas, ctl)
    // ...so the first read is all there still, with nothing more read.
    expect(atlas.requestShown(a)).not.toBe('pending')
    expect(ctl.readsLater).toBe(10)
    expect(ctl.readsNow).toBe(0)
    // Nine more on layer 3 trim the oldest of the first nine, which had
    // landed: asked for again, it is read now rather than later, where
    // the trim could take it again before it was asked for.
    expect(atlas.requestShown(askMany(3, 9, 50))).toBe('pending')
    land(atlas, ctl)
    const again = atlas.requestShown(a) as { fetch(l: number, c: number, r: number): number }
    expect(again).not.toBe('pending')
    expect(ctl.readsNow).toBe(1)
    expect(again.fetch(3, 1, 10)).toBe(NOW)
    expect(again.fetch(3, 801, 10)).toBe(LATER)
  })

  it('keeps nothing on its way through a lost context, or past dispose', () => {
    const lost = atlasOn()
    expect(lost.atlas.requestShown(ask())).toBe('pending')
    lost.ctl.lost = true
    expect(lost.atlas.collectReads()).toBe(false)
    expect(lost.atlas.readsPending).toBe(false)
    expect(lost.atlas.requestShown(ask())).toBeNull()

    const gone = atlasOn()
    expect(gone.atlas.requestShown(ask())).toBe('pending')
    gone.atlas.dispose()
    expect(gone.atlas.readsPending).toBe(false)
    expect(gone.ctl.buffersLeft).toBe(0)
    expect(gone.ctl.syncsLeft).toBe(0)
  })
})

describe("the pixel-store values Chrome does not answer from its cache, kept without asking GL each time", () => {
  const PACK_ROW_LENGTH = 0x0d02
  const UNPACK_ROW_LENGTH = 0x0cf2
  const PACK_ALIGNMENT = 0x0d05
  const UNPACK_ALIGNMENT = 0x0cf5
  const KEPT = [PACK_ROW_LENGTH, UNPACK_ROW_LENGTH, PACK_ALIGNMENT]
  /** A context whose own state answers `getParameter`, counting the asks
   *  for a kept value, each of which in Chrome waits on the GPU process. */
  function contextOn() {
    const state: Record<number, number> = { [PACK_ROW_LENGTH]: 5, [UNPACK_ROW_LENGTH]: 3, [PACK_ALIGNMENT]: 8, [UNPACK_ALIGNMENT]: 4 }
    const ctl = { asks: 0, stores: 0, lost: false, onLost: null as (() => void) | null }
    const target: Record<string, unknown> = {
      PACK_ROW_LENGTH, UNPACK_ROW_LENGTH, PACK_ALIGNMENT, UNPACK_ALIGNMENT,
      getParameter: (p: number) => {
        if (KEPT.includes(p)) ctl.asks++
        return state[p] ?? null
      },
      pixelStorei: (p: number, v: number) => {
        ctl.stores++
        if (ctl.lost) return
        if ((p === PACK_ALIGNMENT || p === UNPACK_ALIGNMENT) && ![1, 2, 4, 8].includes(v)) return
        if ((p === PACK_ROW_LENGTH || p === UNPACK_ROW_LENGTH) && v < 0) return
        state[p] = Math.trunc(v)
      },
      isContextLost: () => ctl.lost,
      canvas: { addEventListener: (type: string, f: () => void) => { if (type === 'webglcontextlost') ctl.onLost = f } },
    }
    // Everything else a no-op; what is set on it, it keeps.
    const gl = new Proxy(target, {
      get: (t, k) => (typeof k === 'string' && !(k in t) ? (/^[A-Z0-9_]+$/.test(k) ? 0 : () => null) : t[k as string]),
    }) as unknown as WebGL2RenderingContext
    return { gl, state, ctl }
  }

  it('asks once a context, then follows what pixelStorei sets, passing every call on once', () => {
    const { gl, state, ctl } = contextOn()
    const kept = keptPixelStore(gl)
    expect(kept).toEqual({ packAlignment: 8, packRowLength: 5, unpackRowLength: 3 })
    expect(ctl.asks).toBe(3)
    // Asked again: the same values, and the context not wrapped twice.
    expect(keptPixelStore(gl)).toBe(kept)
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 7)
    expect(ctl.stores).toBe(1)
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 2.9)
    gl.pixelStorei(gl.PACK_ALIGNMENT, 2)
    expect(kept).toEqual({ packAlignment: 2, packRowLength: 7, unpackRowLength: 2 })
    expect(state[PACK_ROW_LENGTH]).toBe(7)
    // Another parameter passes through and changes none of them.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    expect(state[UNPACK_ALIGNMENT]).toBe(1)
    expect(kept).toEqual({ packAlignment: 2, packRowLength: 7, unpackRowLength: 2 })
    // What GL refuses, so does what is kept.
    gl.pixelStorei(gl.PACK_ROW_LENGTH, -1)
    gl.pixelStorei(gl.PACK_ALIGNMENT, 3)
    expect(kept).toEqual({ packAlignment: 2, packRowLength: 7, unpackRowLength: 2 })
    // A lost context sets nothing, and goes back to the defaults, which
    // a restored one starts from.
    ctl.lost = true
    ctl.onLost?.()
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 9)
    expect(kept).toEqual({ packAlignment: 4, packRowLength: 0, unpackRowLength: 0 })
    expect(ctl.asks).toBe(3)
  })

  it('asks again and wraps again once its wrapper is no longer on the context', () => {
    const { gl, ctl } = contextOn()
    const original = gl.pixelStorei
    keptPixelStore(gl)
    // A debugging tool puts back the method it found.
    gl.pixelStorei = original
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 6)
    const kept = keptPixelStore(gl)
    expect(ctl.asks).toBe(6)
    expect(kept.packRowLength).toBe(6)
    expect(gl.pixelStorei).not.toBe(original)
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 1)
    expect(keptPixelStore(gl).packRowLength).toBe(1)
    expect(ctl.asks).toBe(6)
  })

  it('follows only its own context, and through a wrapper put over its own', () => {
    const { gl, state, ctl } = contextOn()
    const kept = keptPixelStore(gl)
    // Called on another context: that context's state, not this one's.
    gl.pixelStorei.call({} as WebGL2RenderingContext, gl.PACK_ROW_LENGTH, 9)
    expect(kept.packRowLength).toBe(5)
    // A tool wraps the method and calls through: asked again and wrapped
    // over it, and a call passes on once, through both.
    const ours = gl.pixelStorei
    gl.pixelStorei = function (this: WebGL2RenderingContext, p: number, v: number | boolean) {
      ours.call(this, p, v as number)
    } as WebGL2RenderingContext['pixelStorei']
    const again = keptPixelStore(gl)
    expect(ctl.asks).toBe(6)
    const stores = ctl.stores
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 4)
    expect(ctl.stores).toBe(stores + 1)
    expect(state[PACK_ROW_LENGTH]).toBe(4)
    expect(again.packRowLength).toBe(4)
    expect(keptPixelStore(gl)).toBe(again)
  })

  it('takes the defaults on a context already lost, which answers nothing', () => {
    const { gl, ctl } = contextOn()
    ctl.lost = true
    expect(keptPixelStore(gl)).toEqual({ packAlignment: 4, packRowLength: 0, unpackRowLength: 0 })
    expect(ctl.asks).toBe(0)
  })

  it('saves and puts back what it keeps without asking GL for it again', () => {
    const { gl, state, ctl } = contextOn()
    saveVolumeGlState(gl, false)()
    expect(ctl.asks).toBe(3)
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 11)
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1)
    const restore = saveVolumeGlState(gl, false)
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0)
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4)
    restore()
    expect(state[PACK_ROW_LENGTH]).toBe(11)
    expect(state[UNPACK_ROW_LENGTH]).toBe(3)
    expect(state[PACK_ALIGNMENT]).toBe(1)
    expect(ctl.asks).toBe(3)
  })
})

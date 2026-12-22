// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The page half of the assembly check (`assembly.ts`): bundled by
 * esbuild with the real `volumeAtlas.ts` and run in headless Chromium.
 * Also imported by the Node half, which builds the same frames from the
 * same `framePlane` to work out what the layers should hold.
 *
 * The atlas is built and every offer made with the GL state set to
 * values nobody would choose (a pixel-unpack buffer bound, `UNPACK_FLIP_Y`
 * on, another texture unit active, different read and draw framebuffers,
 * a program and vertex array of the page's own, every capability the
 * other way from its default, a texture of the page's on each of the
 * first eight units), and the state is compared after, since the atlas
 * runs in a context MapLibre owns and caches the state of.
 *
 * The readout's reads that do not wait (`requestShown`, Phase 4e-3) are
 * checked frame by frame, so `runScenario` resolves once they land.
 */
import { VolumeAtlas, type AssemblyDecision } from '../../src/services/volumeAtlas'
import type { TexelRect } from '../../src/services/volumeRaymarch'
import {
  encodeVolumeHeader,
  parseVolumeLayout,
  VOLUME_HEADER_BLOCK,
  volumeLayerCount,
  type VolumeLayout,
} from '../../src/types/volume-layout'

/** A header to write into a frame; `corrupt` flips one bit so the check fails. */
export interface FrameHeader {
  step: number
  frame: number
  corrupt?: boolean
}

/**
 * A frame offered. `broken` offers one the atlas must refuse by
 * throwing, with nothing assembled and the state put back: a picture or
 * plane a pixel narrower than the layout, or a plane a byte short.
 * `loseContext` loses the context just before the offer.
 */
export interface Offer {
  seed: number
  header: FrameHeader | null
  broken?: 'narrow' | 'short'
  loseContext?: boolean
}

export interface Scenario {
  name: string
  layout: unknown
  source: 'plane' | 'canvas' | 'imagedata' | 'videoframe'
  /** A plane's row stride, when it is not the frame's width. */
  stride?: number
  offers: Offer[]
}

export interface OfferResult {
  decision: AssemblyDecision | null
  error: string | null
  glError: number
  stateDiffs: string[]
  step: number | null
  sinceShown: number
  /** Every layer's texels, level after level, row 0 north; `null` before
   *  the first timestep is shown. Base64. */
  layers: string | null
  /** The readout's readback of the same timestep (`readShown`), held to
   *  `layers` in the page; `null` where nothing is shown. */
  readShown: ReadShownResult | null
  /** The same without the wait (`requestShown`); `null` where nothing is
   *  shown. */
  requestShown: RequestShownResult | null
}

export interface RequestShownResult {
  /** Texels asked for that read other than `layers` holds, or threw;
   *  the probe left on its way by the last offer's check included. */
  wrong: number
  error: string | null
  glError: number
  /** State `requestShown` or `collectReads` left changed. */
  stateDiffs: string[]
  /** Whether the first ask came back `'pending'`, as texels nobody has
   *  read must. */
  pended: boolean
  /** Frames until they landed; `-1` if they had not in time. */
  landedIn: number
  /** `readPixels` calls when asked again once landed: none should be. */
  rereads: number
}

export interface ReadShownResult {
  /** Texels asked for that read other than `layers` holds, or threw. */
  wrong: number
  error: string | null
  glError: number
  stateDiffs: string[]
  /** Whether a texel never read back threw rather than reading as one. */
  outsideThrew: boolean
  /** `readPixels` calls made when more than a level's cache limit of
   *  rectangles, all just read, were asked for again: none should be. */
  rereads: number
}

export interface ScenarioResult {
  constructError: string | null
  /** State the constructor left changed. */
  constructDiffs: string[]
  offers: OfferResult[]
  params: Record<string, number>
  /** The level table as uploaded, float32, base64. */
  lut: string | null
}

/** Noise everywhere, gutters and margins included, so a copy one texel
 *  off cannot pass by luck. */
export function noise(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(seed + 1, 0x9e3779b1)
  h ^= h >>> 15
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  return h & 255
}

/** One decoded frame's luma, image space, with its header blocks drawn. */
export function framePlane(layout: VolumeLayout, seed: number, header: FrameHeader | null): Uint8Array {
  const { width, height } = layout.frame
  const plane = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) plane[y * width + x] = noise(x, y, seed)
  }
  if (header && layout.header) {
    const bits = encodeVolumeHeader(header.step, header.frame)
    if (header.corrupt) bits[0] ^= 1
    const B = VOLUME_HEADER_BLOCK
    for (let b = 0; b < layout.header.blocks; b++) {
      const v = bits[b] ? 255 : 0
      for (let y = layout.header.y; y < layout.header.y + B; y++) {
        plane.fill(v, y * width + layout.header.x + b * B, y * width + layout.header.x + (b + 1) * B)
      }
    }
  }
  return plane
}

function base64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

function rgbaOf(plane: Uint8Array): Uint8ClampedArray<ArrayBuffer> {
  const rgba = new Uint8ClampedArray(plane.length * 4)
  for (let i = 0; i < plane.length; i++) {
    rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = plane[i]
    rgba[i * 4 + 3] = 255
  }
  return rgba
}

/** The units the sentinel state binds and the snapshot reads. */
const UNITS = [0, 1, 2, 3, 4, 5, 6, 7]

/** Every capability, each set the other way from its default. */
const CAPS = { BLEND: true, DEPTH_TEST: true, STENCIL_TEST: true, SCISSOR_TEST: true, CULL_FACE: true, DITHER: false, RASTERIZER_DISCARD: true, POLYGON_OFFSET_FILL: true, SAMPLE_ALPHA_TO_COVERAGE: true, SAMPLE_COVERAGE: true } as const

interface Sentinels {
  textures: WebGLTexture[]
  arrays: WebGLTexture[]
  readFb: WebGLFramebuffer
  drawFb: WebGLFramebuffer
  program: WebGLProgram
  vao: WebGLVertexArrayObject
  pack: WebGLBuffer
  unpack: WebGLBuffer
  copyRead: WebGLBuffer
}

function sentinels(gl: WebGL2RenderingContext): Sentinels {
  const tex2d = () => {
    const t = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    return t
  }
  const tex2dArray = () => {
    const t = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 1, 1, 1)
    return t
  }
  const textures = UNITS.map(tex2d)
  const arrays = UNITS.map(tex2dArray)
  const framebuffer = () => {
    const fb = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex2d(), 0)
    return fb
  }
  const readFb = framebuffer()
  const drawFb = framebuffer()
  const shader = (type: number, src: string) => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, src)
    gl.compileShader(s)
    return s
  }
  const program = gl.createProgram()!
  gl.attachShader(program, shader(gl.VERTEX_SHADER, '#version 300 es\nvoid main() { gl_Position = vec4(0.0); }'))
  gl.attachShader(
    program,
    shader(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float;\nout vec4 c;\nvoid main() { c = vec4(1.0); }'),
  )
  gl.linkProgram(program)
  const vao = gl.createVertexArray()!
  const buffer = () => {
    const b = gl.createBuffer()!
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, b)
    gl.bufferData(gl.PIXEL_PACK_BUFFER, 16, gl.STREAM_READ)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    return b
  }
  return { textures, arrays, readFb, drawFb, program, vao, pack: buffer(), unpack: buffer(), copyRead: buffer() }
}

/** Counts `setSentinelState`, so the pack alignment and the row lengths
 *  differ from one call to the next: the atlas keeps them rather than
 *  asking GL each time (`keptPixelStore`), and must follow a change made
 *  between its calls. */
let sentinelCalls = 0

/** State nobody would leave for the atlas to inherit. */
function setSentinelState(gl: WebGL2RenderingContext, s: Sentinels): void {
  sentinelCalls++
  for (const unit of UNITS) {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, s.textures[unit])
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, s.arrays[unit])
  }
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, s.readFb)
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, s.drawFb)
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, s.pack)
  gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, s.unpack)
  gl.bindBuffer(gl.COPY_READ_BUFFER, s.copyRead)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2)
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 3 + (sentinelCalls % 4))
  gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 1)
  gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 1)
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL)
  gl.pixelStorei(gl.PACK_ALIGNMENT, [1, 2, 8][sentinelCalls % 3])
  gl.pixelStorei(gl.PACK_ROW_LENGTH, 5 + (sentinelCalls % 3))
  gl.pixelStorei(gl.PACK_SKIP_ROWS, 2)
  gl.pixelStorei(gl.PACK_SKIP_PIXELS, 2)
  gl.useProgram(s.program)
  gl.bindVertexArray(s.vao)
  gl.viewport(1, 2, 3, 4)
  gl.colorMask(true, false, true, false)
  for (const [cap, on] of Object.entries(CAPS)) {
    const c = gl[cap as keyof typeof CAPS]
    if (on) gl.enable(c)
    else gl.disable(c)
  }
  gl.activeTexture(gl.TEXTURE5)
}

function snapshot(gl: WebGL2RenderingContext): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const active = gl.getParameter(gl.ACTIVE_TEXTURE)
  out.ACTIVE_TEXTURE = active
  for (const unit of UNITS) {
    gl.activeTexture(gl.TEXTURE0 + unit)
    out[`TEXTURE_BINDING_2D@${unit}`] = gl.getParameter(gl.TEXTURE_BINDING_2D)
    out[`TEXTURE_BINDING_2D_ARRAY@${unit}`] = gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY)
  }
  gl.activeTexture(active)
  const names = [
    'READ_FRAMEBUFFER_BINDING',
    'DRAW_FRAMEBUFFER_BINDING',
    'PIXEL_PACK_BUFFER_BINDING',
    'PIXEL_UNPACK_BUFFER_BINDING',
    'COPY_READ_BUFFER_BINDING',
    'UNPACK_ALIGNMENT',
    'UNPACK_ROW_LENGTH',
    'UNPACK_SKIP_ROWS',
    'UNPACK_SKIP_PIXELS',
    'UNPACK_FLIP_Y_WEBGL',
    'UNPACK_PREMULTIPLY_ALPHA_WEBGL',
    'UNPACK_COLORSPACE_CONVERSION_WEBGL',
    'PACK_ALIGNMENT',
    'PACK_ROW_LENGTH',
    'PACK_SKIP_ROWS',
    'PACK_SKIP_PIXELS',
    'CURRENT_PROGRAM',
    'VERTEX_ARRAY_BINDING',
    'VIEWPORT',
    'COLOR_WRITEMASK',
  ] as const
  for (const n of names) out[n] = gl.getParameter(gl[n])
  for (const n of Object.keys(CAPS) as Array<keyof typeof CAPS>) out[n] = gl.isEnabled(gl[n])
  return out
}

function sameValue(a: unknown, b: unknown): boolean {
  if (ArrayBuffer.isView(a) || Array.isArray(a)) {
    const x = a as ArrayLike<unknown>
    const y = b as ArrayLike<unknown>
    if (!y || x.length !== y.length) return false
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false
    return true
  }
  return a === b
}

function readLayers(gl: WebGL2RenderingContext, layout: VolumeLayout, texture: WebGLTexture): Uint8Array {
  const { width, height } = layout.tile
  const n = volumeLayerCount(layout)
  const out = new Uint8Array(n * width * height)
  const rgba = new Uint8Array(width * height * 4)
  const fb = gl.createFramebuffer()
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb)
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
  gl.pixelStorei(gl.PACK_ALIGNMENT, 4)
  gl.pixelStorei(gl.PACK_ROW_LENGTH, 0)
  gl.pixelStorei(gl.PACK_SKIP_ROWS, 0)
  gl.pixelStorei(gl.PACK_SKIP_PIXELS, 0)
  for (let level = 0; level < n; level++) {
    gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, level)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
    for (let i = 0; i < width * height; i++) out[level * width * height + i] = rgba[i * 4]
  }
  gl.deleteFramebuffer(fb)
  return out
}

/**
 * `readShown` twice, each from the sentinel state, against the page's
 * own read of every layer. The first asks the same rectangles every
 * offer, so a readback kept across timesteps reads stale, and two apart
 * on level 4, as a ray past the limb asks; the second asks inside them
 * (served from what was read), the tile's far corner (where the margin
 * is cut short) and one whole layer.
 */
function readShownCheck(
  gl: WebGL2RenderingContext,
  atlas: VolumeAtlas,
  layout: VolumeLayout,
  layers: Uint8Array,
  sent: Sentinels,
): ReadShownResult {
  const { width: w, height: h } = layout.tile
  const n = volumeLayerCount(layout)
  const at = (k: number, col: number, row: number) => layers[(k * h + row) * w + col]
  const first: TexelRect[][] = Array.from({ length: n }, (_, k) => {
    if (k % 2) return []
    const col0 = (k * 7) % (w - 8)
    const row0 = (k * 5) % (h - 6)
    return [{ col0, row0, col1: col0 + 3, row1: row0 + 2 }]
  })
  if (n > 4) first[4].push({ col0: w - 6, row0: h - 5, col1: w - 4, row1: h - 3 })
  const second: TexelRect[][] = first.map(runs =>
    runs.length
      ? runs.map(r => ({ col0: r.col0 + 1, row0: r.row0 + 1, col1: r.col1 - 1, row1: r.row1 - 1 }))
      : [{ col0: w - 4, row0: h - 3, col1: w - 1, row1: h - 1 }],
  )
  second[1] = [{ col0: 0, row0: 0, col1: w - 1, row1: h - 1 }]
  const result: ReadShownResult = { wrong: 0, error: null, glError: 0, stateDiffs: [], outsideThrew: false, rereads: 0 }
  const diffs = new Set<string>()
  for (const rects of [first, second]) {
    setSentinelState(gl, sent)
    gl.getError()
    const before = snapshot(gl)
    let tx: ReturnType<VolumeAtlas['readShown']> = null
    try {
      tx = atlas.readShown(rects)
    } catch (e) {
      result.error ??= String(e)
    }
    result.glError ||= gl.getError()
    const after = snapshot(gl)
    for (const k of Object.keys(before)) if (!sameValue(before[k], after[k])) diffs.add(k)
    if (!tx) {
      result.error ??= 'read nothing'
      continue
    }
    rects.forEach((runs, k) => {
      for (const r of runs) {
        for (let row = r.row0; row <= r.row1; row++) {
          for (let col = r.col0; col <= r.col1; col++) {
            try {
              if (tx!.fetch(k, col, row) !== at(k, col, row)) result.wrong++
            } catch (e) {
              result.wrong++
              result.error ??= String(e)
            }
          }
        }
      }
    })
    if (rects === second) {
      // Level 3 was asked for only at the far corner, so its north-west
      // texel was never read.
      try {
        tx.fetch(3, 0, 0)
      } catch {
        result.outsideThrew = true
      }
    }
  }
  // Eleven single texels on level 2, none within the margin of another,
  // asked for twice: the second asks only for what the first read, so it
  // must read nothing, however many the level's cache keeps.
  const many: TexelRect[] = [0, 20, 40, 60, 80, 100].map((c, i) => ({ col: c, row: i % 2 ? h - 1 : 0 }))
    .concat([10, 30, 50, 70, 90].map(c => ({ col: c, row: Math.floor(h / 2) })))
    .map(({ col, row }) => ({ col0: Math.min(col, w - 1), row0: row, col1: Math.min(col, w - 1), row1: row }))
  const again: TexelRect[][] = Array.from({ length: n }, (_, k) => (k === 2 ? many : []))
  try {
    atlas.readShown(again)
    const original = gl.readPixels
    let calls = 0
    gl.readPixels = ((...args: unknown[]) => {
      calls++
      return (original as (...a: unknown[]) => void).apply(gl, args)
    }) as typeof gl.readPixels
    try {
      atlas.readShown(again)
    } finally {
      gl.readPixels = original
    }
    result.rereads = calls
  } catch (e) {
    result.error ??= String(e)
  }
  result.stateDiffs = [...diffs]
  return result
}

/** The next animation frame: a fence's status changes only between tasks. */
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))

/** How long the page waits for reads to land before calling them lost. */
const LANDING_DEADLINE_MS = 1500

/** The rectangle the check leaves on its way for the next offer, on
 *  level 0, apart from every rectangle `readShownCheck` reads. */
const probeRects = (n: number): TexelRect[][] =>
  Array.from({ length: n }, (_, k) => (k === 0 ? [{ col0: 60, row0: 30, col1: 63, row1: 32 }] : []))

/**
 * `requestShown` and `collectReads`, each from the sentinel state,
 * against the page's own read of every layer, after `readShownCheck`.
 *
 * First the probe the last offer's check left on its way: frames are
 * drawn until it lands or is dropped, then it is asked for and held to
 * this offer's layers whether it landed (the timestep is the same) or
 * was dropped and read again (a new one), so a read landing on a
 * timestep gone reads stale. Then rectangles on the
 * odd levels from 3 up, which `readShownCheck` never reads: the first
 * ask must pend, frames are drawn until they land, and asked again they
 * must read every texel right with no `readPixels`. Last, the probe is
 * asked for and left on its way.
 */
async function requestShownCheck(
  gl: WebGL2RenderingContext,
  atlas: VolumeAtlas,
  layout: VolumeLayout,
  layers: Uint8Array,
  sent: Sentinels,
): Promise<RequestShownResult> {
  const { width: w, height: h } = layout.tile
  const n = volumeLayerCount(layout)
  const at = (k: number, col: number, row: number) => layers[(k * h + row) * w + col]
  const result: RequestShownResult = { wrong: 0, error: null, glError: 0, stateDiffs: [], pended: false, landedIn: -1, rereads: 0 }
  const diffs = new Set<string>()
  /** Run `f` from the sentinel state, noting what it leaves changed. */
  const guarded = <T>(f: () => T): T | undefined => {
    setSentinelState(gl, sent)
    gl.getError()
    const before = snapshot(gl)
    let out: T | undefined
    try {
      out = f()
    } catch (e) {
      result.error ??= String(e)
    }
    result.glError ||= gl.getError()
    const after = snapshot(gl)
    for (const k of Object.keys(before)) if (!sameValue(before[k], after[k])) diffs.add(k)
    return out
  }
  const hold = (rects: TexelRect[][], tx: ReturnType<VolumeAtlas['requestShown']> | undefined) => {
    if (!tx || tx === 'pending') {
      result.error ??= `read ${tx ?? 'nothing'} once landed`
      return
    }
    rects.forEach((runs, k) => {
      for (const r of runs) {
        for (let row = r.row0; row <= r.row1; row++) {
          for (let col = r.col0; col <= r.col1; col++) {
            try {
              if (tx.fetch(k, col, row) !== at(k, col, row)) result.wrong++
            } catch (e) {
              result.wrong++
              result.error ??= String(e)
            }
          }
        }
      }
    })
  }
  /** Ask as the readout does: an answer, from texels or none, tells the
   *  atlas so (`readoutAnswered`, as `VolumePass` does after a pick),
   *  which ends its run of reads landed on a timestep gone. Without it
   *  the probe left on its way across every offer would make the atlas
   *  read now from the third. */
  const ask = (rects: TexelRect[][]) => {
    const tx = guarded(() => atlas.requestShown(rects))
    if (tx !== 'pending') atlas.readoutAnswered()
    return tx
  }
  /** Draw frames, collecting, until nothing is on its way. */
  const land = async (): Promise<number> => {
    const deadline = performance.now() + LANDING_DEADLINE_MS
    let frames = 0
    while (atlas.readsPending && performance.now() < deadline) {
      await nextFrame()
      frames++
      guarded(() => atlas.collectReads())
    }
    return atlas.readsPending ? -1 : frames
  }

  const probe = probeRects(n)
  if (atlas.readsPending) {
    // A fence signals only between tasks, and this offer ran in the task
    // that left the probe: draw frames until it lands, or is dropped for
    // a timestep gone, before asking for it, so what it landed is what
    // the ask reads.
    if ((await land()) < 0) result.error ??= 'the probe never landed'
    let tx = ask(probe)
    if (tx === 'pending') {
      if ((await land()) < 0) result.error ??= 'the probe never landed'
      tx = ask(probe)
    }
    hold(probe, tx)
  }

  // Clear of the corner `readShownCheck` reads on these levels and,
  // margin and all, of the texel on level 3 it holds was never read.
  const asked: TexelRect[][] = Array.from({ length: n }, (_, k) =>
    k >= 3 && k % 2 ? [{ col0: 40 + k, row0: 20 + (k % 4), col1: 47 + k, row1: 24 + (k % 4) }] : [])
  const first = ask(asked)
  result.pended = first === 'pending'
  if (first !== 'pending') hold(asked, first)
  else {
    result.landedIn = await land()
    const original = gl.readPixels
    let calls = 0
    gl.readPixels = ((...args: unknown[]) => {
      calls++
      return (original as (...a: unknown[]) => void).apply(gl, args)
    }) as typeof gl.readPixels
    let again: ReturnType<VolumeAtlas['requestShown']> | undefined
    try {
      again = ask(asked)
    } finally {
      gl.readPixels = original
    }
    result.rereads = calls
    hold(asked, again)
  }
  // Left on its way, for the next offer's check.
  ask(probe)
  result.stateDiffs = [...diffs]
  return result
}

function readLut(gl: WebGL2RenderingContext, atlas: VolumeAtlas): Float32Array {
  const fb = gl.createFramebuffer()
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb)
  gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, atlas.levelLut, 0)
  const rgba = new Float32Array(atlas.levelLutSize * 4)
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
  // Its own pack state: whatever ran last may have left the sentinel's.
  gl.pixelStorei(gl.PACK_ALIGNMENT, 4)
  gl.pixelStorei(gl.PACK_ROW_LENGTH, 0)
  gl.pixelStorei(gl.PACK_SKIP_ROWS, 0)
  gl.pixelStorei(gl.PACK_SKIP_PIXELS, 0)
  gl.readPixels(0, 0, atlas.levelLutSize, 1, gl.RGBA, gl.FLOAT, rgba)
  gl.deleteFramebuffer(fb)
  const lut = new Float32Array(atlas.levelLutSize)
  for (let i = 0; i < lut.length; i++) lut[i] = rgba[i * 4]
  return lut
}

/** The plane laid out at `stride`, the padding filled with a value no
 *  frame texel is checked against. */
function strided(plane: Uint8Array, width: number, height: number, stride: number): Uint8Array {
  const out = new Uint8Array(stride * height).fill(0xa5)
  for (let y = 0; y < height; y++) out.set(plane.subarray(y * width, (y + 1) * width), y * stride)
  return out
}

function pictureOf(plane: Uint8Array, width: number, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = width
  c.height = height
  c.getContext('2d')!.putImageData(new ImageData(rgbaOf(plane), width, height), 0, 0)
  return c
}

type Source = Parameters<VolumeAtlas['addFrame']>[0]

/** The offer's frame as the scenario's kind of source, and its release. */
function sourceFor(s: Scenario, layout: VolumeLayout, offer: Offer): { source: Source; release(): void } {
  const full = framePlane(layout, offer.seed, offer.header)
  const height = layout.frame.height
  const width = layout.frame.width - (offer.broken === 'narrow' ? 1 : 0)
  // A narrower frame is the full one with its last column cut off.
  const plane = width === layout.frame.width ? full : full.filter((_, i) => i % layout.frame.width < width)
  const none = { release() {} }
  if (s.source === 'plane') {
    const stride = s.stride ?? width
    let data = stride === width ? plane : strided(plane, width, height, stride)
    if (offer.broken === 'short') data = data.subarray(0, data.length - 1)
    return { source: { data, width, height, ...(s.stride ? { stride } : {}) }, ...none }
  }
  if (s.source === 'imagedata') return { source: new ImageData(rgbaOf(plane), width, height), ...none }
  const canvas = pictureOf(plane, width, height)
  if (s.source === 'canvas') return { source: canvas, ...none }
  const frame = new VideoFrame(canvas, { timestamp: 0 })
  return { source: frame, release: () => frame.close() }
}

export async function runScenario(s: Scenario): Promise<ScenarioResult> {
  const empty = { offers: [], constructDiffs: [], params: {}, lut: null }
  const layout = parseVolumeLayout(s.layout)
  if (!layout) return { ...empty, constructError: 'layout did not parse' }
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2')
  if (!gl) return { ...empty, constructError: 'no WebGL2' }
  if (!gl.getExtension('EXT_color_buffer_float')) return { ...empty, constructError: 'no EXT_color_buffer_float' }
  const sent = sentinels(gl)
  let atlas: VolumeAtlas
  setSentinelState(gl, sent)
  const beforeConstruct = snapshot(gl)
  try {
    atlas = new VolumeAtlas(gl, layout)
  } catch (e) {
    return { ...empty, constructError: String(e) }
  }
  const afterConstruct = snapshot(gl)
  const constructDiffs = Object.keys(beforeConstruct).filter(k => !sameValue(beforeConstruct[k], afterConstruct[k]))
  // Read while the context is whole: a scenario may lose it.
  let params: Record<string, number> = {}
  let lut: string | null = null
  const readTables = () => {
    params = {}
    const texture = atlas.texture
    if (texture) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture)
      for (const p of ['TEXTURE_MIN_FILTER', 'TEXTURE_MAG_FILTER', 'TEXTURE_WRAP_S', 'TEXTURE_WRAP_T'] as const) {
        params[p] = gl.getTexParameter(gl.TEXTURE_2D_ARRAY, gl[p]) as number
      }
    }
    lut = base64(new Uint8Array(readLut(gl, atlas).buffer))
  }
  const results: OfferResult[] = []
  for (const offer of s.offers) {
    const { source, release } = sourceFor(s, layout, offer)
    if (offer.loseContext) readTables()
    setSentinelState(gl, sent)
    gl.getError()
    const before = snapshot(gl)
    if (offer.loseContext) gl.getExtension('WEBGL_lose_context')!.loseContext()
    let decision: AssemblyDecision | null = null
    let error: string | null = null
    try {
      decision = atlas.addFrame(source)
    } catch (e) {
      error = String(e)
    }
    release()
    const glError = gl.getError()
    const after = snapshot(gl)
    const stateDiffs = Object.keys(before).filter(k => !sameValue(before[k], after[k]))
    const texture = atlas.texture
    const raw = texture && !gl.isContextLost() ? readLayers(gl, layout, texture) : null
    const layers = raw ? base64(raw) : null
    const readShown = raw ? readShownCheck(gl, atlas, layout, raw, sent) : null
    const requestShown = raw ? await requestShownCheck(gl, atlas, layout, raw, sent) : null
    results.push({
      decision, error, glError, stateDiffs, step: atlas.step, sinceShown: atlas.framesSinceShown, layers, readShown, requestShown,
    })
  }
  if (!gl.isContextLost()) readTables()
  atlas.dispose()
  return { constructError: null, constructDiffs, offers: results, params, lut }
}

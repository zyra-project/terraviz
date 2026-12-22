// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A volume's decoded frames, assembled into the array texture the march
 * samples (`docs/VOLUMETRIC_DATA_PLAN.md` §Assembly, Phase 2b).
 *
 * **One layer per level, in the layout's order**, each the level's raster
 * in field orientation with row 0 the box's north edge, and after them
 * the surface tile when the layout carries one (`surfaceLayer`): the
 * texture `VOLUME_SAMPLER_TYPES.uVolume` describes. The surface is
 * static, and copied with every timestep anyway, so it is swapped onto
 * the screen with the levels it was sent beside and a timestep is never
 * drawn over another's floor; a copy costs one tile. That is the spike's
 * arrangement, chosen over a layer per frame because it makes the
 * sampler's `CLAMP_TO_EDGE` the tile's own clamp (bilinear filtering
 * never reaches a gutter or a neighbour) and lets the march address a
 * level without the atlas's arithmetic; the memory is the same.
 *
 * A frame arrives as a picture (a `<video>` at a frame callback, or
 * bytes), is uploaded once into a single-channel frame texture, and its
 * tiles are copied out: `copyTexSubImage3D` for a tile stored as it is
 * read, a one-triangle draw that swaps axes for a transposed one, since
 * a copy cannot transpose. Two arrays are kept, one shown and one
 * filling, and a timestep is swapped onto the screen only when every
 * frame of it has been copied and all agree which timestep they are
 * (`createVolumeAssembly`), so a dropped callback costs a timestep rather
 * than tearing one timestep's levels into the next's.
 *
 * Not yet: showing frame 0 at once and refining as the rest arrive. That
 * needs the march to read a subset of levels, which the plan describes
 * and nothing builds yet; until then an incomplete timestep is not
 * shown at all.
 *
 * The frame is uploaded as `RED` straight from the picture, as the
 * spike's march page does, so the device bundle's upload timings are
 * this path's. If a browser turns out to take a slow route for a video
 * into `R8`, an `RGBA` frame texture (the `glLumaSampler` upload,
 * measured correct everywhere) is the fallback, at four times the
 * frame's memory. On `F > 1` a picture's header is read back with
 * `readPixels` before the decision, so every offered frame pays for its
 * upload and one wait for the GPU, held copies included: the second
 * thing to time on a device. A luma plane's header is read on the CPU,
 * and a plane the assembly skips is not uploaded.
 *
 * The decisions are pure and tested on their own; the GL class runs them
 * and saves and restores every piece of GL state it touches, because it
 * runs in a context MapLibre owns and caches the state of. It does not
 * survive a lost context: `addFrame` then returns a `context-lost` skip,
 * and only a new atlas, built once the context is back, draws again.
 * Nothing builds one yet: the globe's layer does not come back from a
 * lost context at all (its own textures are held the same way), so a
 * restore is that layer's to solve first.
 */

import {
  buildLevelLut,
  decodeVolumeHeader,
  levelsInFrame,
  rasterRect,
  readVolumeHeaderBits,
  surfaceLayer,
  VOLUME_HEADER_BLOCK,
  volumeLayerCount,
  type SlotRef,
  type VolumeLayout,
} from '../types/volume-layout'
import type { TexelRect, VolumeTexels } from './volumeRaymarch'

// --- the plan ------------------------------------------------------------------

/** One tile's move: from its stored raster in a frame (image space, y
 *  down) to its layer: a level's, or the surface tile's. */
export interface TileCopy {
  layer: number
  x: number
  y: number
  /** Stored size: the field's width and height, swapped when transposed. */
  width: number
  height: number
  transposed: boolean
}

/** The copies that carry frame `frame` of a timestep into its layers:
 *  its levels', and the surface tile's when the frame holds it. */
export function frameCopies(layout: VolumeLayout, frame: number): TileCopy[] {
  const transposed = layout.tile.transposed === true
  const copy = (layer: number, at: SlotRef): TileCopy => {
    const r = rasterRect(layout, at)
    return { layer, x: r.x, y: r.y, width: r.width, height: r.height, transposed }
  }
  const copies = levelsInFrame(layout, frame).map(level => copy(level, layout.levels[level].at))
  const surface = surfaceLayer(layout)
  const tile = layout.surfaceTile
  if (surface !== null && tile && tile.at.frame === frame) copies.push(copy(surface, tile.at))
  return copies
}

// --- the decisions -------------------------------------------------------------

export type AssemblySkip =
  /** The frame's header could not be read. */
  | 'unreadable-header'
  /** A frame already copied, or one of a timestep already shown: a held
   *  copy, which the encoder repeats to slow the timesteps down. */
  | 'held-copy'
  /** Not the frame the timestep in progress needs next: the one in
   *  progress is abandoned, and assembly waits for a frame 0. */
  | 'out-of-order'
  /** The WebGL context is lost: nothing was uploaded or copied. Not
   *  one of the assembly's rules; `VolumeAtlas` reports it. */
  | 'context-lost'

export type AssemblyDecision =
  | {
      kind: 'copy'
      /** Frame index within its timestep. */
      frame: number
      /** The timestep, or `null` for a single-frame layout, which has no header. */
      step: number | null
      /** The timestep is now complete: show it. */
      completes: boolean
    }
  | { kind: 'skip'; reason: AssemblySkip }

export interface VolumeAssembly {
  /** What to do with a frame, given its header (`null` when there is
   *  none to read, always so for a single-frame layout). */
  offer(header: { step: number; frame: number } | null): AssemblyDecision
  /** Forget the timestep in progress and the one shown, as after a seek. */
  reset(): void
}

/**
 * The assembly's rules. A single-frame layout shows every frame it is
 * offered: there is no header, and a held copy is the same picture, so
 * copying it again changes nothing (the caller skips it by media time
 * if it wants the copy saved). With `F > 1`, every frame must carry a
 * readable header, a timestep starts at its frame 0, its frames follow
 * in order with one timestep number, and it is shown when frame `F - 1`
 * arrives.
 */
export function createVolumeAssembly(layout: VolumeLayout): VolumeAssembly {
  const F = layout.framesPerStep
  let filling: { step: number; next: number } | null = null
  let shown: number | null = null
  return {
    offer(header) {
      if (F === 1) return { kind: 'copy', frame: 0, step: null, completes: true }
      if (!header) return { kind: 'skip', reason: 'unreadable-header' }
      if (header.step === shown && filling === null) return { kind: 'skip', reason: 'held-copy' }
      if (filling && header.step === filling.step && header.frame < filling.next) {
        return { kind: 'skip', reason: 'held-copy' }
      }
      if (header.frame === 0) {
        filling = { step: header.step, next: 1 }
        return { kind: 'copy', frame: 0, step: header.step, completes: false }
      }
      if (filling && header.step === filling.step && header.frame === filling.next) {
        filling.next++
        if (filling.next < F) return { kind: 'copy', frame: header.frame, step: header.step, completes: false }
        shown = filling.step
        filling = null
        return { kind: 'copy', frame: header.frame, step: header.step, completes: true }
      }
      filling = null
      return { kind: 'skip', reason: 'out-of-order' }
    },
    reset() {
      filling = null
      shown = null
    },
  }
}

// --- the GL side ---------------------------------------------------------------

/**
 * A luma plane: image space, one byte a texel, row `y` starting at
 * `y * stride` (`stride` defaults to `width`). **Full-range** luma, as
 * a browser hands a frame over after drawing it and as `frameTexels`
 * and the header reader expect: a WebCodecs `VideoFrame.copyTo` of the
 * Y plane is limited range (16 to 235) and must be expanded first.
 */
export interface LumaPlane {
  data: Uint8Array
  width: number
  height: number
  stride?: number
}

/** A decoded frame: anything WebGL uploads, or a luma plane. */
export type VolumeFrameSource = TexImageSource | LumaPlane

/** A plane rather than a picture. `ImageData` has a `data` too, but it
 *  is RGBA in a `Uint8ClampedArray`, which this refuses. */
function isLumaPlane(source: VolumeFrameSource): source is LumaPlane {
  return 'data' in source && (source as { data: unknown }).data instanceof Uint8Array
}

/** The size a picture uploads at: a video's decoded size, not its
 *  element's, and a bitmap's or canvas's own. */
export function frameSourceSize(source: TexImageSource): { width: number; height: number } {
  if (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement) {
    return { width: source.videoWidth, height: source.videoHeight }
  }
  if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
    return { width: source.naturalWidth, height: source.naturalHeight }
  }
  if (typeof VideoFrame !== 'undefined' && source instanceof VideoFrame) {
    return { width: source.displayWidth, height: source.displayHeight }
  }
  return { width: (source as { width: number }).width, height: (source as { height: number }).height }
}

const TRANSPOSE_VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

// The code is written a quarter step above itself, so a driver that
// truncates float to 8 bits lands on it as surely as one that rounds
// (ES 3.0 prefers rounding and does not require it).
const TRANSPOSE_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D uFrame;
uniform ivec2 uOrigin;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float code = floor(texelFetch(uFrame, uOrigin + p.yx, 0).r * 255.0 + 0.5);
  fragColor = vec4((code + 0.25) / 255.0, 0.0, 0.0, 1.0);
}`

/** The texture unit the assembly binds its own textures on. Any unit
 *  works, since the binding is restored afterwards. */
const UNIT = 0

/** The fixed-function switches a draw depends on, all turned off for the
 *  transposing draw and put back after. */
const DRAW_CAPS = ['BLEND', 'DEPTH_TEST', 'STENCIL_TEST', 'SCISSOR_TEST', 'CULL_FACE', 'DITHER', 'RASTERIZER_DISCARD'] as const

/** The pixel-store values Chrome's client does not answer from its own
 *  cache, as `keptPixelStore` keeps them for a context. */
export interface KeptPixelStore {
  packAlignment: number
  packRowLength: number
  unpackRowLength: number
}

interface PixelStoreRecord {
  values: KeptPixelStore
  /** The `pixelStorei` this module put on the context. */
  wrapper: WebGL2RenderingContext['pixelStorei']
}

const keptStores = new WeakMap<WebGL2RenderingContext, PixelStoreRecord>()

/**
 * A context's `PACK_ALIGNMENT`, `PACK_ROW_LENGTH` and `UNPACK_ROW_LENGTH`
 * without asking GL each time (Phase 4e-3). Of what `saveVolumeGlState`
 * saves, these three are the ones Chrome's client keeps but does not
 * answer `getParameter` from, so asking for any of them is a round trip
 * to the GPU process; on desktop Chrome the first in a frame cost a
 * whole frame on the 4K encode (plan, "As built (4e-3)"), which a read
 * that does not wait must not pay. So they are asked once a context,
 * then followed through the context's own `pixelStorei`, wrapped here,
 * through which anything on the page sets them (three.js sets the
 * unpack row length on its own context; MapLibre sets none of the
 * three). A value GL refuses leaves them as they were (a negative row
 * length, an alignment not 1, 2, 4 or 8), as does a call while the
 * context is lost; a lost context goes back to the defaults, which is
 * what a restored one starts from, and so does a first ask on one,
 * which GL answers with `null`. If the wrapper is no longer
 * on the context (a debugging tool put back the method it found), they
 * are asked again and the context wrapped again, rather than followed
 * no longer and put back stale.
 */
export function keptPixelStore(gl: WebGL2RenderingContext): KeptPixelStore {
  const kept = keptStores.get(gl)
  if (kept && gl.pixelStorei === kept.wrapper) return kept.values
  const values: KeptPixelStore = gl.isContextLost()
    ? { packAlignment: 4, packRowLength: 0, unpackRowLength: 0 }
    : {
        packAlignment: gl.getParameter(gl.PACK_ALIGNMENT) as number,
        packRowLength: gl.getParameter(gl.PACK_ROW_LENGTH) as number,
        unpackRowLength: gl.getParameter(gl.UNPACK_ROW_LENGTH) as number,
      }
  const pixelStorei = gl.pixelStorei
  const wrapper = function (this: WebGL2RenderingContext, pname: number, param: number | boolean) {
    pixelStorei.call(this, pname, param as number)
    if (this !== gl || gl.isContextLost()) return
    // WebIDL's conversions to GLenum and GLint.
    const name = Number(pname) >>> 0
    const value = Number(param) | 0
    if (name === gl.PACK_ALIGNMENT) {
      if (value === 1 || value === 2 || value === 4 || value === 8) values.packAlignment = value
    } else if (name === gl.PACK_ROW_LENGTH) {
      if (value >= 0) values.packRowLength = value
    } else if (name === gl.UNPACK_ROW_LENGTH) {
      if (value >= 0) values.unpackRowLength = value
    }
  }
  gl.pixelStorei = wrapper
  if (!kept) {
    const canvas = gl.canvas as (HTMLCanvasElement | OffscreenCanvas | undefined)
    canvas?.addEventListener?.('webglcontextlost', () => {
      const record = keptStores.get(gl)
      if (!record) return
      record.values.packAlignment = 4
      record.values.packRowLength = 0
      record.values.unpackRowLength = 0
    })
  }
  keptStores.set(gl, { values, wrapper })
  return values
}

/**
 * Saves the GL state the assembly changes and returns its restore. Kept
 * to what this module touches: texture unit 0's 2D and array bindings,
 * the active unit, framebuffers, pixel buffers and pixel-store
 * parameters, and with `forDraw` the program, vertex array, viewport,
 * colour mask and the fixed-function switches a draw depends on. Shared
 * with `volumePass`, whose uploads run outside MapLibre's render.
 * Without `forDraw` it asks GL nothing that waits on Chrome's GPU
 * process (`keptPixelStore`); with it, `COLOR_WRITEMASK` still does,
 * which only the uploads of a transposed layout ask, behind the header
 * read that waits for the GPU anyway.
 */
export function saveVolumeGlState(gl: WebGL2RenderingContext, forDraw: boolean): () => void {
  const active = gl.getParameter(gl.ACTIVE_TEXTURE) as number
  gl.activeTexture(gl.TEXTURE0 + UNIT)
  const tex2d = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null
  const tex2dArray = gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY) as WebGLTexture | null
  const readFb = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null
  const drawFb = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null
  const unpackBuffer = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING) as WebGLBuffer | null
  const packBuffer = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) as WebGLBuffer | null
  const kept = keptPixelStore(gl)
  const store: Array<[number, number | boolean]> = [
    gl.UNPACK_ALIGNMENT,
    gl.UNPACK_SKIP_ROWS,
    gl.UNPACK_SKIP_PIXELS,
    gl.UNPACK_FLIP_Y_WEBGL,
    gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
    gl.UNPACK_COLORSPACE_CONVERSION_WEBGL,
    gl.PACK_SKIP_ROWS,
    gl.PACK_SKIP_PIXELS,
  ].map((p): [number, number | boolean] => [p, gl.getParameter(p) as number | boolean])
  store.push(
    [gl.UNPACK_ROW_LENGTH, kept.unpackRowLength],
    [gl.PACK_ALIGNMENT, kept.packAlignment],
    [gl.PACK_ROW_LENGTH, kept.packRowLength],
  )
  let restoreDraw = () => {}
  if (forDraw) {
    const program = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null
    const vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null
    const viewport = gl.getParameter(gl.VIEWPORT) as Int32Array
    const colorMask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[]
    const caps = DRAW_CAPS.map(c => gl[c])
    const enabled = caps.map(c => gl.isEnabled(c))
    restoreDraw = () => {
      caps.forEach((c, i) => (enabled[i] ? gl.enable(c) : gl.disable(c)))
      gl.colorMask(colorMask[0], colorMask[1], colorMask[2], colorMask[3])
      gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3])
      gl.bindVertexArray(vao)
      gl.useProgram(program)
    }
  }
  return () => {
    restoreDraw()
    for (const [p, v] of store) gl.pixelStorei(p, v as number)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, packBuffer)
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, unpackBuffer)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFb)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFb)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex2dArray)
    gl.bindTexture(gl.TEXTURE_2D, tex2d)
    gl.activeTexture(active)
  }
}

function texture2d(gl: WebGL2RenderingContext, internal: number, width: number, height: number): WebGLTexture {
  const t = gl.createTexture()
  if (!t) throw new Error('volume: could not create a texture')
  gl.bindTexture(gl.TEXTURE_2D, t)
  gl.texStorage2D(gl.TEXTURE_2D, 1, internal, width, height)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return t
}

function compile(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const shaders: WebGLShader[] = []
  const shader = (type: number, src: string) => {
    const s = gl.createShader(type)
    if (!s) throw new Error('volume: could not create a shader')
    shaders.push(s)
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`volume: ${gl.getShaderInfoLog(s) ?? 'compile failed'}`)
    return s
  }
  const p = gl.createProgram()
  if (!p) throw new Error('volume: could not create a program')
  try {
    gl.attachShader(p, shader(gl.VERTEX_SHADER, vertex))
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fragment))
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`volume: ${gl.getProgramInfoLog(p) ?? 'link failed'}`)
    return p
  } catch (e) {
    gl.deleteProgram(p)
    throw e
  } finally {
    for (const s of shaders) gl.deleteShader(s)
  }
}

/** How many texels beyond what was asked a readback takes on each side,
 *  so a pointer moving a little reads nothing new. */
export const VOLUME_READ_MARGIN = 16

/** How many readbacks a level keeps for the timestep shown, newest
 *  first: a pointer moving about reads new places, and what it read a
 *  while ago is dropped rather than kept for the timestep's life. */
const READ_BACKS_PER_LEVEL = 8

/** One level's texels as read back: `data` holds the rectangle's luma,
 *  row by row from its north-west corner. */
interface ReadBack {
  rect: TexelRect
  data: Uint8Array
}

/** What a read needs (`planRead`): the array shown, the timestep's
 *  readbacks so far, and the rectangles none of them holds. */
interface ReadPlan {
  shown: WebGLTexture
  cached: ReadBack[][]
  wanted: Array<{ k: number; r: TexelRect }>
}

/** One rectangle on its way (`requestShown`): `bytes` of RGBA at
 *  `offset` in its batch's buffer. */
interface PendingRead {
  k: number
  rect: TexelRect
  offset: number
  bytes: number
}

/** Reads started together into one pixel buffer behind one fence, for
 *  the timestep shown then: `totalBytes` in all, copied out in one call.
 *  Chrome serves the first copy out of a `STREAM_READ` buffer after a
 *  signalled fence from a copy it already brought back, and then lets
 *  that copy go, so a second call on the same buffer is a round trip to
 *  the GPU process, which on the device passes cost about a frame
 *  (plan, "As built (4e-3)"). So never split the copy, and never reuse
 *  the buffer. */
interface PendingReads {
  generation: number
  sync: WebGLSync
  issuedAt: number
  buffer: WebGLBuffer
  totalBytes: number
  reads: PendingRead[]
}

/** How many batches of reads may be on their way at once
 *  (`requestShown`): a sweep across the smoke queues no more. */
export const VOLUME_READS_IN_FLIGHT = 4

/** How long a fence may go unsignalled before reading later is given up
 *  for an atlas, in milliseconds (`collectReads`). Phase 0's longest
 *  wait for a read behind a playing native atlas was about 250 ms. */
export const VOLUME_READ_GIVE_UP_MS = 1000

/** How many batches may land on a timestep no longer shown, with no
 *  readout answered between, before the readout's next ask reads now
 *  (`requestShown`, `readoutAnswered`). */
export const VOLUME_STALE_READS_BEFORE_WAIT = 3

/** How many landed rectangles a layer remembers for the timestep shown
 *  (`requestShown`): enough to see a read asked for again after the
 *  trim took what had landed for it. */
const LANDED_PER_LEVEL = 32

const contains = (outer: TexelRect, inner: TexelRect) =>
  inner.col0 >= outer.col0 && inner.col1 <= outer.col1 && inner.row0 >= outer.row0 && inner.row1 <= outer.row1

/**
 * The textures one volume dataset needs on a WebGL2 context: the frame
 * a picture is uploaded into, the two level arrays, and the
 * height-to-level table. `R8` frame and layers keep 8K at 32 MiB a
 * frame's worth, a quarter of RGBA; at native 8K with `F = 2` the three
 * come to about 255 MB, which a phone can refuse. The constructor then
 * throws (`gl.OUT_OF_MEMORY`), so its owner falls back to the 2D
 * companion rather than drawing an empty volume.
 */
export class VolumeAtlas {
  private readonly frameTex: WebGLTexture
  private readonly frameFb: WebGLFramebuffer
  private readonly layerFb: WebGLFramebuffer
  private readonly arrays: [WebGLTexture, WebGLTexture]
  private filling = 1
  private hasShown = false
  private shownStep: number | null = null
  private sinceShown = 0
  /** Counts the timesteps shown, so a readback knows what it was read from. */
  private shownGeneration = 0
  /** The readout's readbacks of the shown timestep, a list per layer
   *  (`readShown`), and the framebuffer they are read through, made on
   *  first use. */
  private readBacks: { generation: number; levels: ReadBack[][]; landed: TexelRect[][] } | null = null
  private readFb: WebGLFramebuffer | null = null
  /** A layer attached to `readFb` was found complete (`withReadFramebuffer`). */
  private readFbComplete = false
  private readRgba = new Uint8Array(0)
  /** `requestShown`'s reads on their way, oldest first. */
  private inFlight: PendingReads[] = []
  /** Reading later failed for this atlas: read now (`requestShown`). */
  private readsWait = false
  /** Batches that landed on a timestep gone since the readout last had
   *  an answer (`collectReads`, `readoutAnswered`). */
  private staleReads = 0
  /** The timestep a run of those made read now, until the readout has
   *  its answer: every ask of that pick waits, the ground's and then the
   *  levels' over a lifted floor (`requestShown`). */
  private waitGeneration: number | null = null
  private disposed = false
  private readonly transpose: { program: WebGLProgram; origin: WebGLUniformLocation | null; vao: WebGLVertexArrayObject } | null
  private readonly assembly: VolumeAssembly
  private readonly copies: TileCopy[][]
  /** The header strip as read back, and its luma: allocated once. */
  private readonly headerRgba: Uint8Array
  private readonly headerPlane: Uint8Array
  /** `buildLevelLut`'s table as an N × 1 `R32F` texture (`uVolumeLevelLut`). */
  readonly levelLut: WebGLTexture
  readonly levelLutSize: number

  constructor(
    private readonly gl: WebGL2RenderingContext,
    readonly layout: VolumeLayout,
  ) {
    if (gl.isContextLost()) throw new Error('volume: the WebGL context is lost')
    this.assembly = createVolumeAssembly(layout)
    this.copies = Array.from({ length: layout.framesPerStep }, (_, j) => frameCopies(layout, j))
    const headerTexels = layout.header ? layout.header.blocks * VOLUME_HEADER_BLOCK * VOLUME_HEADER_BLOCK : 0
    this.headerRgba = new Uint8Array(headerTexels * 4)
    this.headerPlane = new Uint8Array(headerTexels)
    const restore = saveVolumeGlState(gl, false)
    const made: Array<() => void> = []
    const own = <T>(x: T | null, free: (x: T) => void): T => {
      if (!x) throw new Error('volume: could not create a GL object')
      made.push(() => free(x))
      return x
    }
    const freeTexture = (t: WebGLTexture) => gl.deleteTexture(t)
    const freeFramebuffer = (f: WebGLFramebuffer) => gl.deleteFramebuffer(f)
    // Errors left by whoever ran before are not this constructor's to
    // report, and would be read below as its own.
    while (gl.getError() !== gl.NO_ERROR && !gl.isContextLost()) {
      /* drain */
    }
    try {
      this.frameTex = own(texture2d(gl, gl.R8, layout.frame.width, layout.frame.height), freeTexture)
      this.frameFb = own(gl.createFramebuffer(), freeFramebuffer)
      this.layerFb = own(gl.createFramebuffer(), freeFramebuffer)
      this.arrays = [own(this.levelArray(), freeTexture), own(this.levelArray(), freeTexture)]
      const lut = buildLevelLut(layout)
      this.levelLutSize = lut.length
      this.levelLut = own(texture2d(gl, gl.R32F, lut.length, 1), freeTexture)
      const error = gl.getError()
      if (error === gl.OUT_OF_MEMORY) throw new Error('volume: the GPU could not allocate the volume (OUT_OF_MEMORY)')
      if (error !== gl.NO_ERROR) throw new Error(`volume: GL error 0x${error.toString(16)} allocating the volume`)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.frameFb)
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.frameTex, 0)
      if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('volume: the frame texture cannot be read as a framebuffer')
      }
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0)
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, lut.length, 1, gl.RED, gl.FLOAT, lut)
      // Compiled here rather than at the first transposed frame, so a
      // failure is the construction's and not a frame the assembly has
      // already counted as copied.
      if (layout.tile.transposed) {
        const program = own(compile(gl, TRANSPOSE_VERTEX, TRANSPOSE_FRAGMENT), p => gl.deleteProgram(p))
        const vao = own(gl.createVertexArray(), v => gl.deleteVertexArray(v))
        this.transpose = { program, origin: gl.getUniformLocation(program, 'uOrigin'), vao }
      } else {
        this.transpose = null
      }
    } catch (e) {
      for (const free of made) free()
      throw e
    } finally {
      restore()
    }
  }

  private levelArray(): WebGLTexture | null {
    const { gl, layout } = this
    const t = gl.createTexture()
    if (!t) return null
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8, layout.tile.width, layout.tile.height, volumeLayerCount(layout))
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  }

  /** The array the march samples (`uVolume`): the last complete
   *  timestep, or `null` before the first and after `dispose`. */
  get texture(): WebGLTexture | null {
    return this.hasShown && !this.disposed ? this.arrays[1 - this.filling] : null
  }

  /** The timestep shown, `null` for a single-frame layout or before the first. */
  get step(): number | null {
    return this.shownStep
  }

  /**
   * Frames offered since a timestep was last shown. On `F > 1` a device
   * whose frame callbacks keep missing the same frame of every timestep
   * (one landing on frame 0 each time, never on frame 1) completes
   * none, and the volume stops advancing without an error: a caller
   * that sees this grow past a few timesteps' worth says the volume is
   * not keeping up rather than leaving it frozen.
   */
  get framesSinceShown(): number {
    return this.sinceShown
  }

  /**
   * Upload one decoded frame and assemble it. Returns what was done, so
   * a caller can count skips: a held copy is routine, an out-of-order
   * frame on a loaded device is the measurement the plan asks for. On a
   * lost context it does nothing and says so. A frame of the wrong size
   * or a short plane throws, with the GL state put back.
   *
   * On `F > 1` the header is read before the decision, so every offered
   * frame pays for its upload and, for a picture, a `readPixels` that
   * waits for the GPU; a luma plane's header is read on the CPU first,
   * and a skipped plane is not uploaded at all.
   */
  addFrame(source: VolumeFrameSource): AssemblyDecision {
    if (this.disposed) throw new Error('volume: addFrame after dispose')
    const { gl, layout } = this
    if (gl.isContextLost()) return { kind: 'skip', reason: 'context-lost' }
    this.sinceShown++
    const restore = saveVolumeGlState(gl, this.transpose !== null)
    try {
      const plane = isLumaPlane(source) ? this.checkPlane(source) : null
      let decision: AssemblyDecision
      if (plane) {
        decision = this.assembly.offer(layout.header ? this.headerFromPlane(plane) : null)
        if (decision.kind === 'copy') this.upload(plane)
      } else {
        this.upload(source as TexImageSource)
        decision = this.assembly.offer(layout.header ? this.readHeader() : null)
      }
      if (decision.kind === 'copy') {
        this.copyFrame(decision.frame)
        if (decision.completes) {
          this.filling = 1 - this.filling
          this.hasShown = true
          this.shownStep = decision.step
          this.sinceShown = 0
          this.shownGeneration++
        }
      }
      return decision
    } finally {
      restore()
    }
  }

  /**
   * Forget the timestep in progress; what is shown stays. Call it on a
   * seek and whenever the frames start coming from somewhere else (a
   * new element or dataset), since the assembly otherwise waits for the
   * previous source's next frame.
   */
  reset(): void {
    this.assembly.reset()
  }

  private checkPlane(plane: LumaPlane): Required<LumaPlane> {
    const { width, height } = this.layout.frame
    if (plane.width !== width || plane.height !== height) {
      throw new RangeError(`volume: a ${plane.width}x${plane.height} frame for a ${width}x${height} layout`)
    }
    const stride = plane.stride ?? width
    if (!Number.isInteger(stride) || stride < width) throw new RangeError(`volume: a luma plane's stride of ${stride}`)
    if (plane.data.length < stride * (height - 1) + width) throw new RangeError('volume: a luma plane shorter than its frame')
    return { data: plane.data, width, height, stride }
  }

  private headerFromPlane(plane: Required<LumaPlane>): { step: number; frame: number } | null {
    const header = this.layout.header
    return header ? decodeVolumeHeader(readVolumeHeaderBits(plane.data, plane.stride, header)) : null
  }

  private unpackDefaults(rowLength: number): void {
    const { gl } = this
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowLength)
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0)
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0)
    // Row 0 of the picture is texel row 0, the box's north edge; no
    // conversion may touch a luma code.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
    gl.bindTexture(gl.TEXTURE_2D, this.frameTex)
  }

  private upload(source: TexImageSource | Required<LumaPlane>): void {
    const { gl, layout } = this
    const { width, height } = layout.frame
    if (isLumaPlane(source)) {
      this.unpackDefaults(source.stride === width ? 0 : source.stride)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RED, gl.UNSIGNED_BYTE, source.data)
      return
    }
    // A picture of another size would upload a corner of itself, or
    // fail with a GL error nobody reads: a stream at a rendition the
    // layout was not written for is refused here instead.
    const size = frameSourceSize(source)
    if (size.width !== width || size.height !== height) {
      throw new RangeError(`volume: a ${size.width}x${size.height} frame for a ${width}x${height} layout`)
    }
    this.unpackDefaults(0)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RED, gl.UNSIGNED_BYTE, source)
  }

  private readHeader(): { step: number; frame: number } | null {
    const { gl } = this
    const header = this.layout.header
    if (!header) return null
    const w = header.blocks * VOLUME_HEADER_BLOCK
    const h = VOLUME_HEADER_BLOCK
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4)
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0)
    gl.pixelStorei(gl.PACK_SKIP_ROWS, 0)
    gl.pixelStorei(gl.PACK_SKIP_PIXELS, 0)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.frameFb)
    gl.readPixels(header.x, header.y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.headerRgba)
    const plane = this.headerPlane
    for (let i = 0; i < plane.length; i++) plane[i] = this.headerRgba[i * 4]
    return decodeVolumeHeader(readVolumeHeaderBits(plane, w, { x: 0, y: 0, blocks: header.blocks }))
  }

  private copyFrame(frame: number): void {
    const { gl } = this
    const target = this.arrays[this.filling]
    for (const c of this.copies[frame]) {
      if (!c.transposed) {
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, target)
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.frameFb)
        gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, c.layer, c.x, c.y, c.width, c.height)
      } else {
        this.drawTransposed(target, c)
      }
    }
  }

  private drawTransposed(target: WebGLTexture, c: TileCopy): void {
    const { gl } = this
    const t = this.transpose
    if (!t) throw new Error('volume: a transposed tile in a layout built without the transpose')
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.layerFb)
    gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, target, 0, c.layer)
    for (const cap of DRAW_CAPS) gl.disable(gl[cap])
    gl.colorMask(true, true, true, true)
    // The layer is the field: stored height across, stored width down.
    gl.viewport(0, 0, c.height, c.width)
    gl.useProgram(t.program)
    gl.uniform2i(t.origin, c.x, c.y)
    // The layer being drawn must not also be bound for sampling, even on
    // a target the program does not read.
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null)
    gl.bindTexture(gl.TEXTURE_2D, this.frameTex)
    gl.bindVertexArray(t.vao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  /**
   * The shown timestep's texels inside `rects` (any number per layer, in
   * layer order: the levels, then the surface tile when the layout
   * carries one), read back from the array the march samples: the
   * readout's snapshot (`docs/VOLUMETRIC_DATA_PLAN.md` Part 6), which
   * reads only where a ray goes (`marchFootprint`) because whole layers
   * are about half a gigabyte a timestep at native resolution. A
   * rectangle is read only when it is not inside one already read for
   * this timestep, and then `margin` texels wider each side, so a pointer
   * moving a little reads nothing. Each costs one `readPixels`, which
   * waits for the GPU to finish everything before it: 7 to 19 ms median
   * on desktop Chrome and 18 ms on an iPhone behind a playing native
   * atlas's upload (Phase 0's header reads, the same wait). So this is
   * for checks and for a context that cannot read later
   * (`requestShown`, which the readout uses).
   *
   * Fetching a texel outside what was read throws a `RangeError`: a
   * footprint that missed one is a bug to surface, not a zero to report
   * as a reading. `null` before the first timestep, after `dispose`, and
   * on a lost context. The GL state it touches is put back.
   */
  readShown(rects: ReadonlyArray<ReadonlyArray<TexelRect>>, margin = VOLUME_READ_MARGIN): VolumeTexels | null {
    const plan = this.planRead(rects)
    if (!plan) return null
    if (plan.wanted.length > 0 && !this.readNow(plan, margin)) return null
    return this.shownTexels(plan.cached)
  }

  /**
   * `readShown` without the wait (Phase 4e-3): what is already read for
   * the timestep shown, or `'pending'` while the rest is read into pixel
   * buffers behind a fence, which `collectReads` lands a frame or two
   * later. Ask again then: the same rectangles read from what landed. A
   * rectangle already on its way is not asked for twice, and no more
   * than `VOLUME_READS_IN_FLIGHT` batches are, so a pointer sweeping
   * across the smoke queues no backlog; what it skips it asks for again
   * once one lands. A read of a timestep no longer shown lands nowhere.
   *
   * Reads now (`readShown`) once reading later has failed for this
   * atlas (a fence that has not signalled in `VOLUME_READ_GIVE_UP_MS`, or
   * none made; a new volume builds a new atlas, which tries again); for
   * the rest of the readout's pick once `VOLUME_STALE_READS_BEFORE_WAIT`
   * batches have landed on a timestep gone with no answer between, since
   * at one frame a timestep and a fast playback rate the timestep can
   * change every frame, before any read lands, and the readout would
   * otherwise ask for good and show nothing; and for an ask of what
   * already landed for this timestep and was trimmed since. Those asks
   * wait, as every read did before Phase 4e-3. A pick over a lifted
   * floor asks twice, the ground and then the levels, so the read now
   * lasts until the readout says it has its answer (`readoutAnswered`),
   * or the timestep changes, rather than for one ask, which the ground
   * would take and leave the levels to pend; and a batch that lands
   * does not end the run, since the ground's can land while the levels'
   * go stale every time (PR 610 review).
   */
  requestShown(rects: ReadonlyArray<ReadonlyArray<TexelRect>>, margin = VOLUME_READ_MARGIN): VolumeTexels | 'pending' | null {
    if (this.readsWait) return this.readShown(rects, margin)
    const plan = this.planRead(rects)
    if (!plan) return null
    if (plan.wanted.length === 0) return this.shownTexels(plan.cached)
    if (this.staleReads >= VOLUME_STALE_READS_BEFORE_WAIT) {
      this.staleReads = 0
      this.waitGeneration = this.shownGeneration
    }
    if (this.waitGeneration === this.shownGeneration) return this.readShown(rects, margin)
    // Asked again for what already landed for this timestep and has since
    // been trimmed: reading it later again could be trimmed again before
    // it is asked for, so this ask waits and is sure to end.
    const landed = this.readBacks?.landed
    if (landed && plan.wanted.some(({ k, r }) => landed[k].some((x) => contains(x, r)))) {
      return this.readShown(rects, margin)
    }
    const generation = this.shownGeneration
    const unasked = plan.wanted.filter(({ k, r }) =>
      !this.inFlight.some((b) => b.generation === generation && b.reads.some((x) => x.k === k && contains(x.rect, r))))
    if (unasked.length > 0 && this.inFlight.length < VOLUME_READS_IN_FLIGHT && !this.readLater(plan, unasked, margin)) {
      return null
    }
    if (this.inFlight.length === 0) {
      // Nothing on its way to wait for: the context made no fence.
      this.readsWait = true
      return this.readShown(rects, margin)
    }
    return 'pending'
  }

  /**
   * Land the reads `requestShown` started whose fences have signalled,
   * into what the timestep shown has read; `true` when any batch is done
   * with, landed or dropped, so the readout asks again: for the same
   * texels, read now, or for its new timestep's. Call once a frame, from
   * the render loop, while `readsPending`: a fence's status changes only
   * between tasks, so it never signals within the task that set it. A
   * batch whose timestep is no longer shown is dropped unread. The GL
   * state it touches is put back.
   */
  collectReads(now = performance.now()): boolean {
    if (this.inFlight.length === 0) return false
    const { gl } = this
    if (gl.isContextLost()) {
      // Every object went with the context.
      this.inFlight = []
      return false
    }
    let settled = false
    const copyBuffer = gl.getParameter(gl.COPY_READ_BUFFER_BINDING) as WebGLBuffer | null
    let bound = false
    try {
      for (const batch of this.inFlight.slice()) {
        const status = gl.clientWaitSync(batch.sync, 0, 0)
        if (status === gl.TIMEOUT_EXPIRED) {
          if (now - batch.issuedAt > VOLUME_READ_GIVE_UP_MS) {
            // A fence that never signals would leave the readout waiting
            // for good: read now from here on.
            this.readsWait = true
            this.dropReads(batch)
            settled = true
          }
          continue
        }
        const cached = this.readBacks
        if (status === gl.WAIT_FAILED) {
          // A fence that failed says reading later does not work here.
          this.readsWait = true
        } else if (cached && cached.generation === batch.generation && batch.generation === this.shownGeneration) {
          if (this.readRgba.length < batch.totalBytes) this.readRgba = new Uint8Array(batch.totalBytes)
          gl.bindBuffer(gl.COPY_READ_BUFFER, batch.buffer)
          bound = true
          gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, this.readRgba, 0, batch.totalBytes)
          for (const read of batch.reads) {
            const data = new Uint8Array(read.bytes / 4)
            for (let i = 0; i < data.length; i++) data[i] = this.readRgba[read.offset + i * 4]
            cached.levels[read.k].unshift({ rect: read.rect, data })
            const landed = cached.landed[read.k]
            landed.push(read.rect)
            if (landed.length > LANDED_PER_LEVEL) landed.shift()
          }
        } else {
          this.staleReads++
        }
        this.dropReads(batch)
        settled = true
      }
    } finally {
      if (bound) gl.bindBuffer(gl.COPY_READ_BUFFER, copyBuffer)
    }
    // A context lost mid-read leaves the copies as they were.
    if (gl.isContextLost()) {
      this.readBacks = null
      this.inFlight = []
      return false
    }
    return settled
  }

  /**
   * The readout has its answer, from texels or with none to read: a pick
   * that did not come back `'pending'`. Ends a run of batches landed on
   * a timestep gone, and the read now such a run started
   * (`requestShown`). `VolumePass` says so after each pick.
   */
  readoutAnswered(): void {
    this.staleReads = 0
    this.waitGeneration = null
  }

  /** Reads `requestShown` started that have not landed or been dropped:
   *  while any are, the owner draws a frame to collect them. */
  get readsPending(): boolean {
    return this.inFlight.length > 0
  }

  /** What `rects` needs that the timestep shown has not read, against
   *  that timestep's readbacks, or `null` with nothing to read from. */
  private planRead(rects: ReadonlyArray<ReadonlyArray<TexelRect>>): ReadPlan | null {
    const { gl, layout } = this
    const shown = this.texture
    if (!shown || gl.isContextLost()) {
      this.readBacks = null
      return null
    }
    const width = layout.tile.width
    const height = layout.tile.height
    const layerCount = volumeLayerCount(layout)
    if (rects.length !== layerCount) throw new RangeError(`volume: rectangles for ${rects.length} layers, not ${layerCount}`)
    for (const r of rects.flat()) {
      const ok = [r.col0, r.col1, r.row0, r.row1].every(Number.isInteger) &&
        r.col0 >= 0 && r.col0 <= r.col1 && r.col1 < width && r.row0 >= 0 && r.row0 <= r.row1 && r.row1 < height
      if (!ok) throw new RangeError(`volume: a readback rectangle ${JSON.stringify(r)} outside ${width}x${height}`)
    }
    if (!this.readBacks || this.readBacks.generation !== this.shownGeneration) {
      this.readBacks = { generation: this.shownGeneration, levels: rects.map(() => []), landed: rects.map(() => []) }
    }
    const cached = this.readBacks.levels
    // Trimmed before this read rather than after it, so a read that needs
    // more than the limit on one level keeps all of them until the next,
    // and never of what this read asks for: over a lifted floor the
    // readout's second read asks again for ground the first read took,
    // which a plain trim dropped and read again on every pick. A layer
    // this read asks nothing of is left alone: trimming it would drop
    // what another read asked for, which would then read it again and
    // trim this one's, and neither would ever land for good.
    for (let k = 0; k < cached.length; k++) {
      if (cached[k].length <= READ_BACKS_PER_LEVEL || rects[k].length === 0) continue
      let others = 0
      cached[k] = cached[k].filter((b) => rects[k].some((r) => contains(b.rect, r)) || ++others <= READ_BACKS_PER_LEVEL)
    }
    const wanted = rects.flatMap((runs, k) =>
      runs.filter((r) => !cached[k].some((b) => contains(b.rect, r))).map((r) => ({ k, r })))
    return { shown, cached, wanted }
  }

  /** `r` widened by `margin` texels each side, inside the level. */
  private widened(r: TexelRect, margin: number): TexelRect {
    const { width, height } = this.layout.tile
    return {
      col0: Math.max(0, r.col0 - margin),
      row0: Math.max(0, r.row0 - margin),
      col1: Math.min(width - 1, r.col1 + margin),
      row1: Math.min(height - 1, r.row1 + margin),
    }
  }

  /**
   * Bind the read framebuffer and default pack state, run `each` with an
   * attach that puts layer `k` of the shown array on it (false on an
   * incomplete framebuffer, a lost context among the causes, though only
   * until one layer has passed: after that it is not checked, so a
   * context lost later is the caller's to see), then put the state
   * back. `false` when nothing could be read.
   */
  private withReadFramebuffer(shown: WebGLTexture, each: (attach: (k: number) => boolean) => boolean): boolean {
    const { gl } = this
    const restore = saveVolumeGlState(gl, false)
    let attached = false
    try {
      if (!this.readFb) {
        const fb = gl.createFramebuffer()
        if (!fb) return false
        this.readFb = fb
      }
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.readFb)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      gl.pixelStorei(gl.PACK_ALIGNMENT, 4)
      gl.pixelStorei(gl.PACK_ROW_LENGTH, 0)
      gl.pixelStorei(gl.PACK_SKIP_ROWS, 0)
      gl.pixelStorei(gl.PACK_SKIP_PIXELS, 0)
      return each((k) => {
        gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, shown, 0, k)
        attached = true
        // Checked until one layer is complete, then not again: every layer
        // of both arrays has one size and format, so one complete says all
        // are, and in Chrome the check waits on the GPU process, which a
        // read that does not wait must not (Phase 4e-3 review).
        if (!this.readFbComplete) {
          this.readFbComplete = gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
        }
        return this.readFbComplete
      })
    } finally {
      // Not left holding the array, which the next timestep fills.
      if (attached) gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, null, 0, 0)
      restore()
    }
  }

  /** Read what `plan` wants, waiting for each (`readShown`). */
  private readNow(plan: ReadPlan, margin: number): boolean {
    const { gl } = this
    const { cached } = plan
    const ok = this.withReadFramebuffer(plan.shown, (attach) => {
      for (const { k, r } of plan.wanted) {
        // A read earlier in this call, widened by the margin, may
        // already hold it (a stretch split by a skipped sample).
        if (cached[k].some((b) => contains(b.rect, r))) continue
        const rect = this.widened(r, margin)
        const w = rect.col1 - rect.col0 + 1
        const h = rect.row1 - rect.row0 + 1
        if (!attach(k)) return false
        if (this.readRgba.length < w * h * 4) this.readRgba = new Uint8Array(w * h * 4)
        // The layer's row 0 is the box's north edge, uploaded first, so
        // a texel's row is its y here: no flip.
        gl.readPixels(rect.col0, rect.row0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.readRgba)
        const data = new Uint8Array(w * h)
        for (let i = 0; i < data.length; i++) data[i] = this.readRgba[i * 4]
        cached[k].unshift({ rect, data })
      }
      return true
    })
    // A context lost mid-read leaves the buffers as they were: nothing
    // read then is a reading.
    if (!ok || gl.isContextLost()) {
      this.readBacks = null
      return false
    }
    return true
  }

  /**
   * Start reading `unasked` into one pixel buffer, a rectangle at an
   * offset each, and set one fence after them all (`requestShown`).
   * `readPixels` into a bound `PIXEL_PACK_BUFFER` returns without
   * waiting; the copy out waits for the fence (`collectReads`).
   */
  private readLater(plan: ReadPlan, unasked: ReadonlyArray<{ k: number; r: TexelRect }>, margin: number): boolean {
    const { gl } = this
    const reads: PendingRead[] = []
    let total = 0
    for (const { k, r } of unasked) {
      if (reads.some((x) => x.k === k && contains(x.rect, r))) continue
      const rect = this.widened(r, margin)
      // An RGBA row is 4 bytes a texel, so at PACK_ALIGNMENT 4 no row is
      // padded and a rectangle takes exactly w * h * 4 bytes.
      const bytes = (rect.col1 - rect.col0 + 1) * (rect.row1 - rect.row0 + 1) * 4
      reads.push({ k, rect, offset: total, bytes })
      total += bytes
    }
    if (reads.length === 0) return true
    const buffer = gl.createBuffer()
    const ok = !!buffer && this.withReadFramebuffer(plan.shown, (attach) => {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer)
      gl.bufferData(gl.PIXEL_PACK_BUFFER, total, gl.STREAM_READ)
      for (const { k, rect, offset } of reads) {
        if (!attach(k)) return false
        gl.readPixels(rect.col0, rect.row0, rect.col1 - rect.col0 + 1, rect.row1 - rect.row0 + 1, gl.RGBA, gl.UNSIGNED_BYTE, offset)
      }
      return true
    })
    const sync = ok && !gl.isContextLost() ? gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) : null
    if (!buffer || !sync) {
      if (buffer) gl.deleteBuffer(buffer)
      if (!ok || gl.isContextLost()) {
        this.readBacks = null
        return false
      }
      return true
    }
    // Without a flush the fence may sit unsubmitted, and never signal.
    gl.flush()
    this.inFlight.push({ generation: this.shownGeneration, sync, issuedAt: performance.now(), buffer, totalBytes: total, reads })
    return true
  }

  private dropReads(batch: PendingReads): void {
    const { gl } = this
    gl.deleteSync(batch.sync)
    gl.deleteBuffer(batch.buffer)
    this.inFlight = this.inFlight.filter((b) => b !== batch)
  }

  /** The shown timestep's readbacks as the readout fetches them. */
  private shownTexels(cached: ReadBack[][]): VolumeTexels {
    const { width, height } = this.layout.tile
    const levels = cached.map((list) => list.slice())
    return {
      width,
      height,
      levels: this.layout.levels.length,
      fetch(level, col, row) {
        const b = levels[level]?.find((x) =>
          col >= x.rect.col0 && col <= x.rect.col1 && row >= x.rect.row0 && row <= x.rect.row1)
        if (!b) throw new RangeError(`volume: texel (${level}, ${col}, ${row}) was not read back`)
        return b.data[(row - b.rect.row0) * (b.rect.col1 - b.rect.col0 + 1) + (col - b.rect.col0)]
      },
    }
  }

  /** Free everything; `texture` reads `null` after and `addFrame` throws. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const { gl } = this
    for (const t of [this.frameTex, ...this.arrays, this.levelLut]) gl.deleteTexture(t)
    gl.deleteFramebuffer(this.frameFb)
    gl.deleteFramebuffer(this.layerFb)
    if (this.readFb) gl.deleteFramebuffer(this.readFb)
    for (const batch of this.inFlight.slice()) this.dropReads(batch)
    this.readBacks = null
    if (this.transpose) {
      gl.deleteProgram(this.transpose.program)
      gl.deleteVertexArray(this.transpose.vao)
    }
  }
}

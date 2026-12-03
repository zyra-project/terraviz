// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The page half of the assembly check (`assembly.ts`): bundled by
 * esbuild with the real `volumeAtlas.ts` and run in headless Chromium.
 * Also imported by the Node half, which builds the same frames from the
 * same `framePlane` to work out what the layers should hold.
 *
 * Every offer is made with the GL state set to values nobody would
 * choose (a pixel-unpack buffer bound, `UNPACK_FLIP_Y` on, another
 * texture unit active, a framebuffer, program and vertex array of the
 * page's own), and the state is compared after, since the atlas runs in
 * a context MapLibre owns and caches the state of.
 */
import { VolumeAtlas, type AssemblyDecision } from '../../src/services/volumeAtlas'
import {
  encodeVolumeHeader,
  parseVolumeLayout,
  VOLUME_HEADER_BLOCK,
  type VolumeLayout,
} from '../../src/types/volume-layout'

/** A header to write into a frame; `corrupt` flips one bit so the check fails. */
export interface FrameHeader {
  step: number
  frame: number
  corrupt?: boolean
}

export interface Offer {
  seed: number
  header: FrameHeader | null
}

export interface Scenario {
  name: string
  layout: unknown
  source: 'plane' | 'canvas' | 'imagedata'
  offers: Offer[]
}

export interface OfferResult {
  decision: AssemblyDecision | null
  error: string | null
  glError: number
  stateDiffs: string[]
  step: number | null
  /** Every layer's texels, level after level, row 0 north; `null` before
   *  the first timestep is shown. Base64. */
  layers: string | null
}

export interface ScenarioResult {
  constructError: string | null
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

interface Sentinels {
  textures: WebGLTexture[]
  arrays: WebGLTexture[]
  fb: WebGLFramebuffer
  program: WebGLProgram
  vao: WebGLVertexArrayObject
  pack: WebGLBuffer
  unpack: WebGLBuffer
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
  const textures = [tex2d(), tex2d()]
  const arrays = [tex2dArray(), tex2dArray()]
  const fb = gl.createFramebuffer()!
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex2d(), 0)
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
  return { textures, arrays, fb, program, vao, pack: buffer(), unpack: buffer() }
}

/** State nobody would leave for the atlas to inherit. */
function setSentinelState(gl: WebGL2RenderingContext, s: Sentinels): void {
  for (const unit of [0, 5]) {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, s.textures[unit ? 1 : 0])
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, s.arrays[unit ? 1 : 0])
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb)
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, s.pack)
  gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, s.unpack)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2)
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 3)
  gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 1)
  gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 1)
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL)
  gl.pixelStorei(gl.PACK_ALIGNMENT, 8)
  gl.pixelStorei(gl.PACK_ROW_LENGTH, 5)
  gl.pixelStorei(gl.PACK_SKIP_ROWS, 2)
  gl.pixelStorei(gl.PACK_SKIP_PIXELS, 2)
  gl.useProgram(s.program)
  gl.bindVertexArray(s.vao)
  gl.viewport(1, 2, 3, 4)
  gl.colorMask(true, false, true, false)
  gl.enable(gl.BLEND)
  gl.enable(gl.SCISSOR_TEST)
  gl.enable(gl.CULL_FACE)
  gl.disable(gl.DITHER)
  gl.activeTexture(gl.TEXTURE5)
}

function snapshot(gl: WebGL2RenderingContext): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const active = gl.getParameter(gl.ACTIVE_TEXTURE)
  out.ACTIVE_TEXTURE = active
  for (const unit of [0, 5]) {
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
  for (const n of ['BLEND', 'DEPTH_TEST', 'STENCIL_TEST', 'SCISSOR_TEST', 'CULL_FACE', 'DITHER', 'RASTERIZER_DISCARD'] as const) {
    out[n] = gl.isEnabled(gl[n])
  }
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
  const n = layout.levels.length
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

function readLut(gl: WebGL2RenderingContext, atlas: VolumeAtlas): Float32Array {
  const fb = gl.createFramebuffer()
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb)
  gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, atlas.levelLut, 0)
  const rgba = new Float32Array(atlas.levelLutSize * 4)
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
  gl.readPixels(0, 0, atlas.levelLutSize, 1, gl.RGBA, gl.FLOAT, rgba)
  gl.deleteFramebuffer(fb)
  const lut = new Float32Array(atlas.levelLutSize)
  for (let i = 0; i < lut.length; i++) lut[i] = rgba[i * 4]
  return lut
}

export function runScenario(s: Scenario): ScenarioResult {
  const layout = parseVolumeLayout(s.layout)
  if (!layout) return { constructError: 'layout did not parse', offers: [], params: {}, lut: null }
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2')
  if (!gl) return { constructError: 'no WebGL2', offers: [], params: {}, lut: null }
  if (!gl.getExtension('EXT_color_buffer_float')) {
    return { constructError: 'no EXT_color_buffer_float', offers: [], params: {}, lut: null }
  }
  const sent = sentinels(gl)
  let atlas: VolumeAtlas
  try {
    setSentinelState(gl, sent)
    atlas = new VolumeAtlas(gl, layout)
  } catch (e) {
    return { constructError: String(e), offers: [], params: {}, lut: null }
  }
  const results: OfferResult[] = []
  for (const offer of s.offers) {
    const plane = framePlane(layout, offer.seed, offer.header)
    let source: Parameters<VolumeAtlas['addFrame']>[0]
    if (s.source === 'plane') {
      source = { data: plane, width: layout.frame.width, height: layout.frame.height }
    } else {
      const image = new ImageData(rgbaOf(plane), layout.frame.width, layout.frame.height)
      if (s.source === 'imagedata') {
        source = image
      } else {
        const c = document.createElement('canvas')
        c.width = layout.frame.width
        c.height = layout.frame.height
        c.getContext('2d')!.putImageData(image, 0, 0)
        source = c
      }
    }
    setSentinelState(gl, sent)
    gl.getError()
    const before = snapshot(gl)
    let decision: AssemblyDecision | null = null
    let error: string | null = null
    try {
      decision = atlas.addFrame(source)
    } catch (e) {
      error = String(e)
    }
    const glError = gl.getError()
    const after = snapshot(gl)
    const stateDiffs = Object.keys(before).filter(k => !sameValue(before[k], after[k]))
    const texture = atlas.texture
    const layers = texture ? base64(readLayers(gl, layout, texture)) : null
    results.push({ decision, error, glError, stateDiffs, step: atlas.step, layers })
  }
  const params: Record<string, number> = {}
  const texture = atlas.texture
  if (texture) {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture)
    for (const p of ['TEXTURE_MIN_FILTER', 'TEXTURE_MAG_FILTER', 'TEXTURE_WRAP_S', 'TEXTURE_WRAP_T'] as const) {
      params[p] = gl.getTexParameter(gl.TEXTURE_2D_ARRAY, gl[p]) as number
    }
  }
  const lut = base64(new Uint8Array(readLut(gl, atlas).buffer))
  atlas.dispose()
  return { constructError: null, offers: results, params, lut }
}

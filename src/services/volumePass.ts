// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The volume drawn on MapLibre's globe (`docs/VOLUMETRIC_DATA_PLAN.md`
 * Part 4, Phase 2c): `VOLUME_MARCH_GLSL` run once per pixel and blended
 * premultiplied (`ONE, ONE_MINUS_SRC_ALPHA`) over what the globe already
 * drew. `earthTileLayer` draws it after the surface and its clouds and
 * before the atmosphere, so the atmosphere tints distant smoke as it does
 * distant ground, and the Earth stays underneath: a volume is not a
 * surface dataset.
 *
 * **One triangle over the screen, not the shell mesh** the plan sketches.
 * The march intersects the shell analytically anyway, so the mesh would
 * only put fragments on the screen, and two things go wrong when it does:
 * the back faces of a shell around the planet lie beyond the globe, where
 * MapLibre's far plane may clip them (the atmosphere draws front faces
 * because it is thin), and a tessellated sphere's chords cut inside the
 * true one at the limb, so the volume's silhouette would follow the mesh.
 * A pixel the shell does not cover costs one ray–sphere test.
 *
 * **Every pixel's ray comes from MapLibre's matrix in double precision**
 * (`pixelRays`): the camera is the point the matrix sends to infinity,
 * and the direction through a pixel is linear in its normalised device
 * coordinates, so three vectors describe them all. That is the parity
 * page's camera (`scripts/volume-parity`), with its basis read off the
 * matrix rather than built, so the shader runs exactly the arithmetic
 * the parity harness checked. Positions cross into the march's frame
 * (`equirectRtt`'s: longitude 0 on +x, 90°E on +z) by swapping x and z,
 * since MapLibre's globe puts longitude 0 on +z and 90°E on +x; both
 * frames are in Earth radii.
 *
 * Not yet: the floor lifted by terrain (the march's floor is radius 1),
 * the controls, and the 2D companion when the atlas cannot be built.
 * Drawn whatever MapLibre's globe-to-Mercator transition is doing, as
 * the layer's other passes are; above that transition it is unchecked.
 */

import { buildColorScaleLut, type ColorScale } from '../types/color-scale'
import type { VolumeLayout } from '../types/volume-layout'
import { saveVolumeGlState, VolumeAtlas, type AssemblyDecision, type VolumeFrameSource } from './volumeAtlas'
import {
  VOLUME_MARCH_GLSL,
  VOLUME_MAX_STEPS,
  VOLUME_UNIFORM_TYPES,
  volumeUniforms,
  type MarchOptions,
} from './volumeRaymarch'

export type Vec3 = [number, number, number]

/**
 * The camera and the ray through every pixel, in MapLibre's globe frame
 * (unit sphere, longitude 0 on +z, 90°E on +x, north on +y): the ray
 * through normalised device coordinates `(x, y)` runs from `eye` along
 * `d0 + x · dx + y · dy`.
 */
export interface PixelRays {
  eye: Vec3
  d0: Vec3
  dx: Vec3
  dy: Vec3
}

/** `m` (column-major) inverted in double precision, or `null` when singular. */
export function invert4(m: ArrayLike<number>): Float64Array | null {
  const a = Array.from({ length: 16 }, (_, i) => m[i])
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = a
  const b00 = a00 * a11 - a01 * a10
  const b01 = a00 * a12 - a02 * a10
  const b02 = a00 * a13 - a03 * a10
  const b03 = a01 * a12 - a02 * a11
  const b04 = a01 * a13 - a03 * a11
  const b05 = a02 * a13 - a03 * a12
  const b06 = a20 * a31 - a21 * a30
  const b07 = a20 * a32 - a22 * a30
  const b08 = a20 * a33 - a23 * a30
  const b09 = a21 * a32 - a22 * a31
  const b10 = a21 * a33 - a23 * a31
  const b11 = a22 * a33 - a23 * a32
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06
  if (!Number.isFinite(det) || det === 0) return null
  const k = 1 / det
  return Float64Array.from([
    (a11 * b11 - a12 * b10 + a13 * b09) * k,
    (a02 * b10 - a01 * b11 - a03 * b09) * k,
    (a31 * b05 - a32 * b04 + a33 * b03) * k,
    (a22 * b04 - a21 * b05 - a23 * b03) * k,
    (a12 * b08 - a10 * b11 - a13 * b07) * k,
    (a00 * b11 - a02 * b08 + a03 * b07) * k,
    (a32 * b02 - a30 * b05 - a33 * b01) * k,
    (a20 * b05 - a22 * b02 + a23 * b01) * k,
    (a10 * b10 - a11 * b08 + a13 * b06) * k,
    (a01 * b08 - a00 * b10 - a03 * b06) * k,
    (a30 * b04 - a31 * b02 + a33 * b00) * k,
    (a21 * b02 - a20 * b04 - a23 * b00) * k,
    (a11 * b07 - a10 * b09 - a12 * b06) * k,
    (a00 * b09 - a01 * b07 + a02 * b06) * k,
    (a31 * b01 - a30 * b03 - a32 * b00) * k,
    (a20 * b03 - a21 * b01 + a22 * b00) * k,
  ])
}

/** `inv · (x, y, z, w)` divided through, or `null` at infinity. */
function unproject(inv: Float64Array, x: number, y: number, z: number, w: number): Vec3 | null {
  const p = [0, 1, 2, 3].map(r => inv[r] * x + inv[4 + r] * y + inv[8 + r] * z + inv[12 + r] * w)
  if (!Number.isFinite(p[3]) || Math.abs(p[3]) < 1e-300) return null
  return [p[0] / p[3], p[1] / p[3], p[2] / p[3]]
}

const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]

/**
 * The rays of a perspective `matrix` (world to clip, column-major), or
 * `null` for one that has no camera point (an orthographic matrix sends
 * nothing to infinity) or does not invert.
 *
 * The camera is the world point the matrix sends to `(0, 0, z, 0)`, so
 * it is `inv · (0, 0, 1, 0)`, whatever the projection's off-centre shift.
 * A pixel's ray then passes through its point on the near plane, which
 * is affine in `(x, y)`, so its direction is too.
 */
export function pixelRays(matrix: ArrayLike<number>): PixelRays | null {
  const inv = invert4(matrix)
  if (!inv) return null
  const eye = unproject(inv, 0, 0, 1, 0)
  const p0 = unproject(inv, 0, 0, -1, 1)
  const px = unproject(inv, 1, 0, -1, 1)
  const py = unproject(inv, 0, 1, -1, 1)
  if (!eye || !p0 || !px || !py) return null
  const d0 = minus(p0, eye)
  if (Math.hypot(...d0) === 0) return null
  return { eye, d0, dx: minus(px, p0), dy: minus(py, p0) }
}

/** A position or direction on MapLibre's globe in the march's frame. */
export function toMarchFrame(v: Vec3): Vec3 {
  return [v[2], v[1], v[0]]
}

/** How the volume is drawn: the march's options, less the jitter, which
 *  the shader takes from the pixel. */
export type VolumeView = Omit<MarchOptions, 'jitter'>

/** Until a sidecar or the controls say otherwise (Phase 2d): 50×, and an
 *  extinction of 0.1 per kilometre at full palette alpha, a moderate
 *  smoke (visibility about 30 km). */
export const DEFAULT_VOLUME_VIEW: VolumeView = { exaggeration: 50, densityPerKm: 0.1, steps: 64, voxels: false }

const VERTEX = `#version 300 es
out vec2 vNdc;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  vNdc = p;
  gl_Position = vec4(p, 0.0, 1.0);
}`

const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
${VOLUME_MARCH_GLSL}
uniform vec3 uVolumeEye;
uniform vec3 uVolumeRay0;
uniform vec3 uVolumeRayX;
uniform vec3 uVolumeRayY;
in vec2 vNdc;
out vec4 fragColor;
void main() {
  vec3 d = uVolumeRay0 + vNdc.x * uVolumeRayX + vNdc.y * uVolumeRayY;
  fragColor = volumeMarch(uVolumeEye, d, volumeJitter(gl_FragCoord.xy));
}`

/** The texture units the pass samples on; the layer's later passes bind their own. */
const UNITS = { uVolume: 0, uVolumeLut: 1, uVolumeLevelLut: 2 } as const

function compile(gl: WebGL2RenderingContext): WebGLProgram {
  const shaders: WebGLShader[] = []
  const shader = (type: number, src: string) => {
    const s = gl.createShader(type)
    if (!s) throw new Error('volume pass: could not create a shader')
    shaders.push(s)
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`volume pass: ${gl.getShaderInfoLog(s) ?? 'compile failed'}`)
    return s
  }
  const p = gl.createProgram()
  if (!p) throw new Error('volume pass: could not create a program')
  try {
    gl.attachShader(p, shader(gl.VERTEX_SHADER, VERTEX))
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, FRAGMENT))
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`volume pass: ${gl.getProgramInfoLog(p) ?? 'link failed'}`)
    return p
  } catch (e) {
    gl.deleteProgram(p)
    throw e
  } finally {
    for (const s of shaders) gl.deleteShader(s)
  }
}

/** What the pass is asked to draw. */
export interface VolumeSpec {
  layout: VolumeLayout
  scale: ColorScale
}

/**
 * The pass on one WebGL2 context: its program, the volume's atlas and
 * palette, and the view. Build it in the layer's `onAdd` and call `draw`
 * from its `render`. `setVolume` and `addFrame` may run outside a render
 * (a frame callback, say), so every piece of GL state they touch is put
 * back; `draw` runs inside one, where MapLibre marks its cached state
 * dirty after the layer, and leaves the program, vertex array, blend and
 * texture units 0 to 2 as it set them.
 */
export class VolumePass {
  private readonly program: WebGLProgram
  private readonly vao: WebGLVertexArrayObject
  private readonly locations = new Map<string, WebGLUniformLocation | null>()
  private atlas: VolumeAtlas | null = null
  private lut: WebGLTexture | null = null
  private spec: VolumeSpec | null = null
  private view: VolumeView = DEFAULT_VOLUME_VIEW
  private failed: string | null = null

  constructor(private readonly gl: WebGL2RenderingContext) {
    const restore = saveVolumeGlState(gl, true)
    try {
      this.program = compile(gl)
      const vao = gl.createVertexArray()
      if (!vao) {
        gl.deleteProgram(this.program)
        throw new Error('volume pass: could not create a vertex array')
      }
      this.vao = vao
      const names = [...Object.keys(VOLUME_UNIFORM_TYPES), ...Object.keys(UNITS), 'uVolumeEye', 'uVolumeRay0', 'uVolumeRayX', 'uVolumeRayY']
      for (const n of names) this.locations.set(n, gl.getUniformLocation(this.program, n))
    } finally {
      restore()
    }
  }

  /** Why the volume is not drawn, when it cannot be: the atlas or the
   *  palette could not be built (a lost context, the GPU out of memory). */
  get failure(): string | null {
    return this.failed
  }

  /** Whether a volume is set and assembled far enough to draw. */
  get ready(): boolean {
    return this.atlas?.texture != null && this.lut !== null
  }

  /** The atlas being filled, for a caller that counts its decisions. */
  get volumeAtlas(): VolumeAtlas | null {
    return this.atlas
  }

  /** Show a volume, or none. Builds its atlas and palette at once. */
  setVolume(spec: VolumeSpec | null): void {
    this.release()
    this.spec = spec
    this.failed = null
    if (!spec) return
    const { gl } = this
    try {
      this.atlas = new VolumeAtlas(gl, spec.layout)
      this.lut = this.paletteTexture(spec.scale)
    } catch (e) {
      this.release()
      this.failed = e instanceof Error ? e.message : String(e)
    }
  }

  /** Offer one decoded frame to the atlas; `null` with no volume set. */
  addFrame(source: VolumeFrameSource): AssemblyDecision | null {
    return this.atlas ? this.atlas.addFrame(source) : null
  }

  setView(view: VolumeView): void {
    if (!Number.isInteger(view.steps) || view.steps < 1 || view.steps > VOLUME_MAX_STEPS) {
      throw new RangeError(`volume pass: steps must be a whole number from 1 to ${VOLUME_MAX_STEPS}`)
    }
    this.view = { ...view }
  }

  /** A palette as the march samples it: 256 × 1, `NEAREST`, never decoded as sRGB. */
  private paletteTexture(scale: ColorScale): WebGLTexture {
    const { gl } = this
    const restore = saveVolumeGlState(gl, false)
    const t = gl.createTexture()
    try {
      if (!t) throw new Error('volume pass: could not create the palette')
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, t)
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0)
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, buildColorScaleLut(scale))
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      return t
    } catch (e) {
      if (t) gl.deleteTexture(t)
      throw e
    } finally {
      restore()
    }
  }

  /**
   * Draw over the current framebuffer with MapLibre's world-to-clip
   * `matrix`. Returns whether anything was drawn: nothing is before the
   * first timestep is assembled, or for a matrix with no camera.
   */
  draw(matrix: ArrayLike<number>): boolean {
    const { gl, atlas, lut, spec } = this
    const volume = atlas?.texture
    if (!atlas || !volume || !lut || !spec || gl.isContextLost()) return false
    const rays = pixelRays(matrix)
    if (!rays) return false
    gl.useProgram(this.program)
    const loc = (n: string) => this.locations.get(n) ?? null
    const values = volumeUniforms(spec, this.view)
    for (const [name, type] of Object.entries(VOLUME_UNIFORM_TYPES)) {
      const v = values[name as keyof typeof values]
      const l = loc(name)
      if (type === 'vec4') gl.uniform4fv(l, v as number[])
      else if (type === 'ivec4') gl.uniform4iv(l, v as number[])
      else if (type === 'vec2') gl.uniform2fv(l, v as number[])
      else if (type === 'float') gl.uniform1f(l, v as number)
      else if (type === 'int') gl.uniform1i(l, v as number)
      else gl.uniform1i(l, v ? 1 : 0)
    }
    gl.uniform3fv(loc('uVolumeEye'), toMarchFrame(rays.eye))
    gl.uniform3fv(loc('uVolumeRay0'), toMarchFrame(rays.d0))
    gl.uniform3fv(loc('uVolumeRayX'), toMarchFrame(rays.dx))
    gl.uniform3fv(loc('uVolumeRayY'), toMarchFrame(rays.dy))
    const bind = (unit: number, target: number, t: WebGLTexture) => {
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(target, t)
    }
    bind(UNITS.uVolume, gl.TEXTURE_2D_ARRAY, volume)
    bind(UNITS.uVolumeLut, gl.TEXTURE_2D, lut)
    bind(UNITS.uVolumeLevelLut, gl.TEXTURE_2D, atlas.levelLut)
    for (const [name, unit] of Object.entries(UNITS)) gl.uniform1i(loc(name), unit)
    gl.activeTexture(gl.TEXTURE0)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.disable(gl.CULL_FACE)
    gl.bindVertexArray(this.vao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    return true
  }

  private release(): void {
    this.atlas?.dispose()
    this.atlas = null
    if (this.lut) this.gl.deleteTexture(this.lut)
    this.lut = null
  }

  dispose(): void {
    this.release()
    this.spec = null
    this.gl.deleteProgram(this.program)
    this.gl.deleteVertexArray(this.vao)
  }
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The 3D volume on the VR globe (`docs/VOLUMETRIC_DATA_PLAN.md` Part 5,
 * Phase 3a): the flat globe's own pass (`VolumePass`, the same shader,
 * atlas and palette code) run on three.js's WebGL2 context once per
 * eye, **at half resolution**, into a texture of its own, then drawn
 * over the scene by a composite in the scene graph.
 *
 * **Half resolution from the start**, because the Quest 3 measured in
 * stereo (Phase 0, §Quest 3 in stereo) cannot afford the march at the
 * headset's full resolution: 64 steps took 21.8 ms a frame at
 * 1680 × 1760 per eye against an 11.1 ms frame at 90 Hz, and 11.1 ms
 * at half that in each direction. Smoke has no edges worth the
 * resolution, and the march's per-pixel jitter is noise a bilinear
 * enlargement smooths.
 *
 * **The flat globe's pass, not a three.js material.** The plan sketched
 * a `ShaderMaterial` on a shell mesh; the 2D pass found a triangle over
 * the screen better (Part 4: a shell mesh's back faces are clipped by
 * the far plane, its chords cut inside the sphere at the limb), and the
 * same holds here. So rather than restate the pass's uniforms in a
 * three.js material, this module runs `VolumePass` itself: each eye's
 * rays come from that eye's world-to-clip matrix in MapLibre's globe
 * frame (`globeClipMatrix`), which `pixelRays` reads exactly as it reads
 * MapLibre's, off-centre stereo projections included. The two globes
 * then draw one shader from one set of numbers. `VolumePass.draw`
 * leaves GL state as it set it, which MapLibre tolerates and three.js
 * does not, so after the eyes are drawn three's state cache is reset
 * and the frame's render target bound again (`march`).
 *
 * **A child of the globe** in effect: the matrix carries the globe's
 * world transform, so the volume turns with the grab-rotate and grows
 * with the pinch-zoom, as smoke attached to the ground must. The
 * atmosphere shell is deliberately not, since air does not spin with
 * the planet; the volume is.
 *
 * **The composite** is a triangle over each eye (`mesh`, `renderOrder`
 * 2: after the globe, its atmosphere (1) and borders (1), before the
 * tour overlays (8), the browse panel (9) and the HUD (10), all of
 * which draw with no depth test). It blends premultiplied, as the flat
 * globe's pass does, and writes no depth, but it is depth-tested at the
 * point each ray enters the shell's outer sphere, so a controller held
 * in front of the smoke stays in front of it. A hand inside the smoke is
 * covered by all of the smoke on that line of sight, not only the part
 * in front of it: an approximation that costs one sphere test a pixel.
 *
 * **No terrain in VR**, so the floor is the sphere and the march's
 * terrain exaggeration is 0, as on the flat globe with terrain off; its
 * disclosure is that globe's chip with terrain off (`vrVolumeStrip`).
 *
 * Imported on the first volume a VR session shows, never at start-up,
 * like the flat globe's pass: its shader is long and most sessions
 * never show a volume.
 */

import type * as THREE from 'three'
import type { VolumeFrameSource } from './volumeAtlas'
import {
  beginVolumeProgram,
  invert4,
  VolumePass,
  volumeProgramReady,
  type Vec3,
  type VolumeProgramCompile,
  type VolumeReadoutResult,
  type VolumeSpec,
} from './volumePass'
import { shellTopRadius } from './volumeRaymarch'
import { logger } from '../utils/logger'
import type { VolumeView } from './volumeView'

/** The shell's top in the globe's radii, for the session's fly-to,
 *  which frames the top of the smoke (`vrGlobeView.framingScale`):
 *  re-exported so it comes with this module, lazily. */
export { shellTopRadius }

/**
 * The most steps a ray takes in a headset. Phase 0's Quest 3 stereo run
 * held 90 Hz at 64 steps with the march at half resolution (11.1 ms,
 * p95 11.5) and 72 Hz with an 8K stream playing as well (14.0 ms).
 * A volume that plays at 90 Hz wants 48; that tier comes with the
 * playing volume's frame feed (Phase 4d), since nothing plays one yet.
 */
export const VR_VOLUME_STEPS = 64

/** The march's resolution against an eye's, in each direction. */
export const VR_VOLUME_SCALE = 0.5

/** What the host shows on the primary globe. */
export interface VrVolumeSource {
  spec: VolumeSpec
  view: VolumeView
  /**
   * The volume's one frame, for a volume that does not play (the dev
   * fixture's). `null` draws nothing until one arrives. A playing
   * volume's frames come from its video, which Phase 4d wires.
   */
  still: VolumeFrameSource | null
}

/** A rectangle in pixels, as `camera.viewport` holds one. */
export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

/** Where each eye's march goes in the shared texture, and its size. */
export interface MarchImageLayout {
  width: number
  height: number
  /** One per eye, in the order given: side by side from the left, at
   *  the bottom, each the eye's viewport scaled and rounded up. */
  rects: PixelRect[]
}

/**
 * The march's texture for a frame's eyes: each eye's viewport at
 * `scale`, rounded up (so a 1-pixel viewport keeps a pixel), side by
 * side. Empty for no eyes, and for a viewport of no size, which the
 * session reports before its first pose.
 */
export function marchImageLayout(viewports: readonly PixelRect[], scale = VR_VOLUME_SCALE): MarchImageLayout {
  const rects: PixelRect[] = []
  let x = 0
  let height = 0
  for (const vp of viewports) {
    if (!(vp.width > 0 && vp.height > 0)) return { width: 0, height: 0, rects: [] }
    const width = Math.max(1, Math.ceil(vp.width * scale))
    const h = Math.max(1, Math.ceil(vp.height * scale))
    rects.push({ x, y: 0, width, height: h })
    x += width
    height = Math.max(height, h)
  }
  return { width: x, height, rects }
}

/** `a · b`, 4 × 4 column-major, in double precision. */
export function multiply4(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16)
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]
      out[c * 4 + r] = s
    }
  }
  return out
}

/** MapLibre's globe frame in the sphere's own (`globeClipMatrix`):
 *  column-major, its axes swapped and scaled by the radius. */
const globeBasis = (radius: number): number[] => [0, 0, -radius, 0, 0, radius, 0, 0, radius, 0, 0, 0, 0, 0, 0, 1]

/**
 * One eye's world-to-clip matrix in MapLibre's globe frame, which
 * `VolumePass.draw` takes: the eye's `projection` and `viewInverse`
 * (three.js's `matrixWorldInverse`), the globe's `globeWorld` matrix,
 * and its sphere's `radius` in the globe's own units.
 *
 * MapLibre's globe is the unit sphere with longitude 0 on +z and 90°E
 * on +x. Three's `SphereGeometry`, as it wraps an equirectangular
 * texture and as `flyToOnGlobe` places a point, puts longitude 0 on +x
 * and 90°E on −z, north on +y in both. So MapLibre's +x is the sphere's
 * −z, its +z the sphere's +x, and every axis is scaled by the radius.
 */
export function globeClipMatrix(
  projection: ArrayLike<number>,
  viewInverse: ArrayLike<number>,
  globeWorld: ArrayLike<number>,
  radius: number,
): Float64Array {
  return multiply4(projection, multiply4(viewInverse, multiply4(globeWorld, globeBasis(radius))))
}

/**
 * A ray in the scene's world, from `origin` toward `direction`, in
 * MapLibre's globe frame as `globeClipMatrix` puts the globe there: the
 * inverse of the globe's `globeWorld` matrix times the same basis, so
 * the readout reads along the ray where the march drew it. `null` for a
 * matrix that does not invert. The direction keeps its length in the
 * globe's radii; the readout normalises it.
 */
export function globeFrameRay(
  globeWorld: ArrayLike<number>,
  radius: number,
  origin: readonly [number, number, number],
  direction: readonly [number, number, number],
): { origin: Vec3; direction: Vec3 } | null {
  const inv = invert4(multiply4(globeWorld, globeBasis(radius)))
  if (!inv) return null
  const apply = (v: readonly [number, number, number], w: number) =>
    [0, 1, 2].map(r => inv[r] * v[0] + inv[4 + r] * v[1] + inv[8 + r] * v[2] + inv[12 + r] * w)
  // The world matrix is affine, so a point's w stays 1.
  return { origin: apply(origin, 1) as Vec3, direction: apply(direction, 0) as Vec3 }
}

/**
 * `globeFrameRay`, or `null` for a ray the readout should not read: one
 * whose matrix does not invert, or that starts inside the Earth. A
 * controller reached into a globe grown past 1× meets no mesh there
 * (the sphere is drawn from outside), so its ray counts as open
 * (`vrInteraction`'s `openRays`), and the march's rule that a camera
 * inside the shell sees out would then read smoke on the far side,
 * through the planet. The eye is never in there to see it.
 */
export function readableGlobeRay(
  globeWorld: ArrayLike<number>,
  radius: number,
  origin: readonly [number, number, number],
  direction: readonly [number, number, number],
): { origin: Vec3; direction: Vec3 } | null {
  const ray = globeFrameRay(globeWorld, radius, origin, direction)
  return ray && Math.hypot(...ray.origin) >= 1 ? ray : null
}

/**
 * Where a sphere can show on an eye's screen, in normalised device
 * coordinates `[x0, y0, x1, y1]`, clamped to the screen: the box around
 * its bounding cube's eight corners, projected by the eye's
 * `projection` (column-major), with the sphere's `centre` in eye space.
 * The cube holds the sphere and projects to a convex outline that holds
 * the sphere's, so the box is conservative. A corner at or behind the
 * eye has no projection, and the box is then the whole screen. A sphere
 * off screen gives an empty box (`x0 >= x1` or `y0 >= y1`).
 */
export function shellScreenBounds(
  projection: ArrayLike<number>,
  centre: readonly [number, number, number],
  radius: number,
): [number, number, number, number] {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (let i = 0; i < 8; i++) {
    const x = centre[0] + (i & 1 ? radius : -radius)
    const y = centre[1] + (i & 2 ? radius : -radius)
    const z = centre[2] + (i & 4 ? radius : -radius)
    const w = projection[3] * x + projection[7] * y + projection[11] * z + projection[15]
    if (!(w > 1e-6)) return [-1, -1, 1, 1]
    const nx = (projection[0] * x + projection[4] * y + projection[8] * z + projection[12]) / w
    const ny = (projection[1] * x + projection[5] * y + projection[9] * z + projection[13]) / w
    x0 = Math.min(x0, nx)
    y0 = Math.min(y0, ny)
    x1 = Math.max(x1, nx)
    y1 = Math.max(y1, ny)
  }
  // A little over, for the float32 copy of the matrix the GPU uses.
  const pad = 0.01
  return [
    Math.max(-1, x0 - pad),
    Math.max(-1, y0 - pad),
    Math.min(1, x1 + pad),
    Math.min(1, y1 + pad),
  ]
}

/** A quad over the shell's box on the eye's screen (`shellScreenBounds`)
 *  rather than the whole eye: the fragment shader writes its depth, so
 *  no pixel it covers is skipped early, and smoke on a small globe is a
 *  small part of the view. */
const COMPOSITE_VERTEX = /* glsl */ `
in vec3 position;
uniform vec4 uBounds;
void main() {
  gl_Position = vec4(mix(uBounds.xy, uBounds.zw, position.xy), 0.0, 1.0);
}`

/**
 * Each eye's half of the march's texture over that eye's viewport, at
 * the depth where the pixel's ray enters the shell's outer sphere, so
 * what stands in front of the smoke (a controller) is not drawn over.
 * A pixel whose ray misses the sphere, or meets it only behind the eye,
 * has no smoke and is discarded. The sampled point is held half a texel
 * inside the eye's rectangle, so a bilinear tap never reads the other
 * eye's march.
 */
const COMPOSITE_FRAGMENT = /* glsl */ `
precision highp float;
uniform sampler2D uMarch;
uniform vec2 uMarchSize;
uniform vec4 uEyeRect;
uniform vec4 uEyeViewport;
uniform mat4 uEyeProjection;
uniform mat4 uEyeProjectionInverse;
uniform vec4 uShell;
out vec4 fragColor;
void main() {
  if (uEyeRect.z <= 0.0) discard;
  vec2 f = (gl_FragCoord.xy - uEyeViewport.xy) / uEyeViewport.zw;
  vec4 h = uEyeProjectionInverse * vec4(f * 2.0 - 1.0, -1.0, 1.0);
  vec3 nearPoint = h.xyz / h.w;
  vec3 d = normalize(nearPoint);
  // From the foot of the perpendicular, as the march's raySphere does.
  float b = dot(d, uShell.xyz);
  vec3 foot = d * b - uShell.xyz;
  float inside = uShell.w * uShell.w - dot(foot, foot);
  if (inside < 0.0) discard;
  float s = sqrt(inside);
  if (b + s <= 0.0) discard;
  float t = max(b - s, length(nearPoint));
  vec4 clip = uEyeProjection * vec4(d * t, 1.0);
  gl_FragDepth = clamp(clip.z / clip.w * 0.5 + 0.5, 0.0, 1.0);
  vec2 texel = clamp(f * uEyeRect.zw, vec2(0.5), uEyeRect.zw - 0.5);
  fragColor = texture(uMarch, (uEyeRect.xy + texel) / uMarchSize);
}`

/** What one eye drew this frame, for the composite. */
interface EyeDraw {
  rect: PixelRect
  /** The shell's outer sphere in the eye's space: centre and radius. */
  shell: [number, number, number, number]
  /** Where it can show on the eye's screen (`shellScreenBounds`). */
  bounds: [number, number, number, number]
}

/** An eye camera as the XR manager hands them over. */
export type VrEyeCamera = THREE.PerspectiveCamera & { viewport?: THREE.Vector4 }

export interface VrVolumeHandle {
  /** The composite; add it to the scene once. */
  readonly mesh: THREE.Mesh
  /** Show a volume, or none. The same `spec` and `still` again change
   *  nothing; a new view is applied at once. */
  setSource(source: VrVolumeSource | null): void
  /**
   * March the volume for this frame's `eyes` into the half-resolution
   * texture, from the globe's current world matrix; call it just before
   * the frame's `renderer.render`, with the eyes' world matrices
   * current. Returns whether anything was drawn; the composite shows
   * only then. Never throws: what goes wrong is `failure`.
   */
  march(eyes: readonly VrEyeCamera[], globe: THREE.Object3D, globeRadius: number): boolean
  /** Whether the last `march` drew anything: what the disclosure
   *  follows, so it never names a volume that is not on the globe. */
  readonly drawing: boolean
  /** Whether the last `march` landed, or gave up on, any of the
   *  readout's reads (Phase 4e-3): `pick` would read what came back, so
   *  the probe asks again at once rather than at its next tick. */
  readonly readsLanded: boolean
  /**
   * The readout along a ray in the scene's world, from `origin` toward
   * `direction` (a controller's, Phase 3d): the flat globe's
   * (`pickVolumeAlong`), over the picture the last `march` drew, with
   * the globe where that march stood it. `null` while nothing is drawn,
   * or where the volume draws nothing worth reading along the ray;
   * `'unread'` where it may show but could not be read; `null` too from
   * an origin inside the Earth. Texels the ray needs anew are read
   * without waiting for the GPU (Phase 4e-3): `'pending'` until a later
   * `march` lands them, and then asked for again. May throw, as the flat
   * globe's may: the caller logs it.
   */
  pick(origin: THREE.Vector3, direction: THREE.Vector3): VolumeReadoutResult
  /** Why the volume is not drawn, when it cannot be. */
  readonly failure: string | null
  /** The march's texture size last frame, for the dev readout. */
  readonly marchSize: { width: number; height: number }
  /** The steps a ray took last frame. */
  readonly steps: number
  dispose(): void
}

export interface VrVolumeOptions {
  /** The march's resolution against an eye's; `VR_VOLUME_SCALE`. */
  scale?: number
  /** The most steps a ray takes; `VR_VOLUME_STEPS`. */
  maxSteps?: number
  /** Every ray takes exactly this many steps, whatever the view asks
   *  (the dev server's `?vrVolumeSteps=`, to time other counts). */
  steps?: number
}

/**
 * Build the volume's pass on `renderer`'s context. Throws where there is
 * no WebGL2 context or the program cannot be started; the caller logs
 * it and shows no volume.
 *
 * The march's shader is long, and a driver can take a good part of a
 * second over it, which inside a headset's frame is a visible stall. So
 * the program is only started here (`beginVolumeProgram`), and the pass
 * is built on the first `march` after `KHR_parallel_shader_compile`
 * says it is done; until then nothing draws and `drawing` is false.
 * Without the extension the pass is built on the first `march`, and
 * that frame waits for the driver.
 */
export function createVrVolume(
  THREE_: typeof THREE,
  renderer: THREE.WebGLRenderer,
  options: VrVolumeOptions = {},
): VrVolumeHandle {
  const scale = options.scale ?? VR_VOLUME_SCALE
  const maxSteps = options.maxSteps ?? VR_VOLUME_STEPS
  const stepsFor = (view: VolumeView) => options.steps ?? Math.min(view.steps, maxSteps)
  const gl = renderer.getContext()
  if (!(typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext)) {
    throw new Error('VR volume: three.js is not on a WebGL2 context')
  }
  let compiling: VolumeProgramCompile | null = beginVolumeProgram(gl)
  let pass: VolumePass | null = null

  /** What is asked for. */
  let source: VrVolumeSource | null = null
  /** What the pass was last given, each kept even when giving it failed,
   *  so a refused view or frame is not offered again every frame. */
  let appliedSpec: VolumeSpec | null = null
  let appliedView: VolumeView | null = null
  let appliedStill: VolumeFrameSource | null = null
  /** The pass could not be built, or its texture made: the volume is
   *  done for the session. */
  let fatal: string | null = null
  let viewProblem: string | null = null
  let frameProblem: string | null = null
  let marchProblem: string | null = null
  let readsLanded = false
  let collectLogged = false
  let steps = 0
  let drawing = false
  /** The globe's world matrix and sphere radius the last march drew
   *  with, for `pick`; null while nothing is drawn. One matrix, copied
   *  into each frame rather than made anew at the headset's rate. */
  const drawnWorld = new Float64Array(16)
  let drawnRadius: number | null = null
  let image: { texture: WebGLTexture; framebuffer: WebGLFramebuffer; width: number; height: number } | null = null
  const eyes = new Map<THREE.Camera, EyeDraw>()

  const failureNow = () => fatal ?? pass?.failure ?? viewProblem ?? frameProblem ?? marchProblem
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

  const marchTexture = new THREE_.ExternalTexture(null)
  const uniforms = {
    uMarch: { value: marchTexture as THREE.Texture },
    uMarchSize: { value: new THREE_.Vector2(1, 1) },
    uEyeRect: { value: new THREE_.Vector4() },
    uEyeViewport: { value: new THREE_.Vector4(0, 0, 1, 1) },
    uEyeProjection: { value: new THREE_.Matrix4() },
    uEyeProjectionInverse: { value: new THREE_.Matrix4() },
    uShell: { value: new THREE_.Vector4() },
    uBounds: { value: new THREE_.Vector4() },
  }
  const material = new THREE_.RawShaderMaterial({
    glslVersion: THREE_.GLSL3,
    vertexShader: COMPOSITE_VERTEX,
    fragmentShader: COMPOSITE_FRAGMENT,
    uniforms,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    blending: THREE_.CustomBlending,
    blendEquation: THREE_.AddEquation,
    blendSrc: THREE_.OneFactor,
    blendDst: THREE_.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE_.OneFactor,
    blendDstAlpha: THREE_.OneMinusSrcAlphaFactor,
  })
  const geometry = new THREE_.BufferGeometry()
  // The unit square, which the vertex shader stretches over `uBounds`.
  geometry.setAttribute('position', new THREE_.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0], 3))
  const mesh = new THREE_.Mesh(geometry, material)
  mesh.frustumCulled = false
  mesh.renderOrder = 2
  mesh.visible = false
  mesh.name = 'vr-volume'
  mesh.onBeforeRender = (_renderer, _scene, camera) => {
    const eye = eyes.get(camera)
    if (!eye || !image) {
      uniforms.uEyeRect.value.set(0, 0, 0, 0)
      uniforms.uBounds.value.set(0, 0, 0, 0)
    } else {
      const vp = (camera as VrEyeCamera).viewport
      uniforms.uEyeRect.value.set(eye.rect.x, eye.rect.y, eye.rect.width, eye.rect.height)
      if (vp) uniforms.uEyeViewport.value.copy(vp)
      uniforms.uEyeProjection.value.copy(camera.projectionMatrix)
      uniforms.uEyeProjectionInverse.value.copy(camera.projectionMatrixInverse)
      uniforms.uShell.value.set(...eye.shell)
      uniforms.uBounds.value.set(...eye.bounds)
      uniforms.uMarchSize.value.set(image.width, image.height)
    }
    material.uniformsNeedUpdate = true
  }

  const releaseImage = () => {
    if (!image) return
    gl.deleteFramebuffer(image.framebuffer)
    gl.deleteTexture(image.texture)
    image = null
    marchTexture.sourceTexture = null
  }

  /** The march's texture at `width` × `height`, made or remade. Raw GL,
   *  with the bindings it touches put back, so three's cache holds. */
  const imageAt = (width: number, height: number) => {
    if (image && image.width === width && image.height === height) return image
    releaseImage()
    const texture = gl.createTexture()
    const framebuffer = gl.createFramebuffer()
    if (!texture || !framebuffer) {
      if (texture) gl.deleteTexture(texture)
      if (framebuffer) gl.deleteFramebuffer(framebuffer)
      throw new Error('VR volume: could not create the march texture')
    }
    const active = gl.getParameter(gl.ACTIVE_TEXTURE) as number
    gl.activeTexture(gl.TEXTURE0)
    const bound = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null
    const fb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null
    try {
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        gl.deleteFramebuffer(framebuffer)
        gl.deleteTexture(texture)
        throw new Error(`VR volume: the march texture is incomplete (0x${status.toString(16)})`)
      }
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
      gl.bindTexture(gl.TEXTURE_2D, bound)
      gl.activeTexture(active)
    }
    image = { texture, framebuffer, width, height }
    marchTexture.sourceTexture = texture
    return image
  }

  /** Bring the pass up to what is asked, each part on its own so a view
   *  the pass refuses does not keep a new frame from it. */
  const apply = () => {
    if (!pass) return
    if (!source) {
      if (appliedSpec) pass.setVolume(null)
      appliedSpec = null
      appliedStill = null
      viewProblem = null
      frameProblem = null
      return
    }
    if (appliedSpec !== source.spec) {
      appliedSpec = source.spec
      appliedStill = null
      frameProblem = null
      try {
        pass.setVolume(source.spec)
      } catch (e) {
        fatal = message(e)
        return
      }
    }
    if (pass.failure) return
    if (appliedView !== source.view) {
      appliedView = source.view
      try {
        pass.setView({ ...source.view, steps: stepsFor(source.view) })
        viewProblem = null
      } catch (e) {
        viewProblem = message(e)
      }
    }
    if (source.still && appliedStill !== source.still) {
      appliedStill = source.still
      try {
        pass.addFrame(source.still)
        frameProblem = null
      } catch (e) {
        frameProblem = message(e)
      }
    }
  }

  /** The pass, built once its program is ready; null until then. */
  const passNow = (): VolumePass | null => {
    if (pass || fatal || !compiling) return pass
    if (!volumeProgramReady(gl, compiling)) return null
    const done = compiling
    compiling = null
    try {
      pass = new VolumePass(gl, done)
    } catch (e) {
      fatal = message(e)
      return null
    }
    apply()
    return pass
  }

  const scratchCentre = new THREE_.Vector3()

  const marchEyes = (cameras: readonly VrEyeCamera[], globe: THREE.Object3D, globeRadius: number): boolean => {
    // Until Phase 4d a still is a volume's only frame, so with none the
    // atlas could hold only an earlier frame, which is not this one.
    if (!source || !source.still || !globe.visible || gl.isContextLost()) return false
    const p = passNow()
    if (!p || failureNow()) return false
    const layout = marchImageLayout(cameras.map(c => {
      const vp = c.viewport
      return vp ? { x: vp.x, y: vp.y, width: vp.z, height: vp.w } : { x: 0, y: 0, width: 0, height: 0 }
    }), scale)
    if (layout.rects.length === 0) return false
    let target
    try {
      target = imageAt(layout.width, layout.height)
    } catch (e) {
      fatal = message(e)
      return false
    }
    globe.updateWorldMatrix(true, false)
    const world = globe.matrixWorld.elements
    drawnWorld.set(world)
    drawnRadius = globeRadius
    const worldRadius = globeRadius * globe.getWorldScale(scratchCentre).x
    const outer = worldRadius * shellTopRadius(source.spec.layout, source.view.exaggeration)
    const previous = renderer.getRenderTarget()
    let drew = false
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer)
      gl.disable(gl.SCISSOR_TEST)
      gl.colorMask(true, true, true, true)
      gl.viewport(0, 0, target.width, target.height)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      cameras.forEach((camera, i) => {
        const rect = layout.rects[i]
        gl.viewport(rect.x, rect.y, rect.width, rect.height)
        const m = globeClipMatrix(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements, world, globeRadius)
        if (!p.draw(m)) return
        drew = true
        scratchCentre.setFromMatrixPosition(globe.matrixWorld).applyMatrix4(camera.matrixWorldInverse)
        const centre = [scratchCentre.x, scratchCentre.y, scratchCentre.z] as const
        eyes.set(camera, {
          rect,
          shell: [centre[0], centre[1], centre[2], outer],
          bounds: shellScreenBounds(camera.projectionMatrix.elements, centre, outer),
        })
      })
    } finally {
      // The pass leaves its program, blend, textures and framebuffer
      // bound; three's cache no longer matches, so reset it and bind
      // the frame's render target (the headset's) again.
      renderer.resetState()
      renderer.setRenderTarget(previous)
    }
    steps = drew ? stepsFor(source.view) : 0
    return drew
  }

  return {
    mesh,

    setSource(next) {
      if (next === source) return
      const newVolume = next?.spec !== source?.spec
      source = next
      marchProblem = null
      // A new volume has not drawn until its first march does, whatever
      // the last one did: the session flies to a volume as it first
      // draws, and the strip names only what is on the globe.
      if (!next || newVolume) {
        mesh.visible = false
        drawing = false
        drawnRadius = null
      }
      apply()
    },

    march(cameras, globe, globeRadius) {
      // Land the readout's reads that are done (`pick`), before this
      // frame's march: the XR loop draws every frame, so nothing else
      // need ask for one. A throw costs the readout, never the frame.
      try {
        readsLanded = pass?.collectReads() ?? false
      } catch (e) {
        readsLanded = false
        if (!collectLogged) logger.warn("[VR] the volume readout's reads could not be landed:", e)
        collectLogged = true
      }
      eyes.clear()
      mesh.visible = false
      steps = 0
      drawnRadius = null
      let drew = false
      try {
        drew = marchEyes(cameras, globe, globeRadius)
      } catch (e) {
        // A throw here would leave the frame unrendered, and every frame
        // after it: report it and draw the scene without the volume.
        marchProblem = message(e)
        eyes.clear()
        drew = false
      }
      mesh.visible = drew
      drawing = drew
      if (!drew) drawnRadius = null
      return drew
    },

    get drawing() {
      return drawing
    },

    get readsLanded() {
      return readsLanded
    },

    pick(origin, direction) {
      if (!drawing || drawnRadius === null || !pass || failureNow()) return null
      const ray = readableGlobeRay(drawnWorld, drawnRadius, [origin.x, origin.y, origin.z], [direction.x, direction.y, direction.z])
      return ray ? pass.pickAlong(ray.origin, ray.direction) : null
    },

    get failure() {
      return failureNow()
    },

    get marchSize() {
      return { width: image?.width ?? 0, height: image?.height ?? 0 }
    },

    get steps() {
      return steps
    },

    dispose() {
      eyes.clear()
      drawnRadius = null
      drawing = false
      mesh.removeFromParent()
      releaseImage()
      if (compiling) {
        gl.deleteProgram(compiling.program)
        for (const s of compiling.shaders) gl.deleteShader(s)
        compiling = null
      }
      pass?.dispose()
      pass = null
      material.dispose()
      geometry.dispose()
      marchTexture.dispose()
    },
  }
}

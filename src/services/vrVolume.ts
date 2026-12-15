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
import { VolumePass, type VolumeSpec } from './volumePass'
import { shellTopRadius } from './volumeRaymarch'
import type { VolumeView } from './volumeView'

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
  const basis = [0, 0, -radius, 0, 0, radius, 0, 0, radius, 0, 0, 0, 0, 0, 0, 1]
  return multiply4(projection, multiply4(viewInverse, multiply4(globeWorld, basis)))
}

const COMPOSITE_VERTEX = /* glsl */ `
in vec3 position;
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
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
   * only then.
   */
  march(eyes: readonly VrEyeCamera[], globe: THREE.Object3D, globeRadius: number): boolean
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
}

/**
 * Build the volume's pass on `renderer`'s context. Throws where
 * `VolumePass` cannot be built (no WebGL2, a lost context, a shader the
 * driver refuses); the caller logs it and shows no volume.
 */
export function createVrVolume(
  THREE_: typeof THREE,
  renderer: THREE.WebGLRenderer,
  options: VrVolumeOptions = {},
): VrVolumeHandle {
  const scale = options.scale ?? VR_VOLUME_SCALE
  const maxSteps = options.maxSteps ?? VR_VOLUME_STEPS
  const gl = renderer.getContext()
  if (!(typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext)) {
    throw new Error('VR volume: three.js is not on a WebGL2 context')
  }
  const pass = new VolumePass(gl)

  let source: VrVolumeSource | null = null
  let failure: string | null = null
  let steps = 0
  let image: { texture: WebGLTexture; framebuffer: WebGLFramebuffer; width: number; height: number } | null = null
  const eyes = new Map<THREE.Camera, EyeDraw>()

  const marchTexture = new THREE_.ExternalTexture(null)
  const uniforms = {
    uMarch: { value: marchTexture as THREE.Texture },
    uMarchSize: { value: new THREE_.Vector2(1, 1) },
    uEyeRect: { value: new THREE_.Vector4() },
    uEyeViewport: { value: new THREE_.Vector4(0, 0, 1, 1) },
    uEyeProjection: { value: new THREE_.Matrix4() },
    uEyeProjectionInverse: { value: new THREE_.Matrix4() },
    uShell: { value: new THREE_.Vector4() },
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
  geometry.setAttribute('position', new THREE_.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
  const mesh = new THREE_.Mesh(geometry, material)
  mesh.frustumCulled = false
  mesh.renderOrder = 2
  mesh.visible = false
  mesh.name = 'vr-volume'
  mesh.onBeforeRender = (_renderer, _scene, camera) => {
    const eye = eyes.get(camera)
    if (!eye || !image) {
      uniforms.uEyeRect.value.set(0, 0, 0, 0)
    } else {
      const vp = (camera as VrEyeCamera).viewport
      uniforms.uEyeRect.value.set(eye.rect.x, eye.rect.y, eye.rect.width, eye.rect.height)
      if (vp) uniforms.uEyeViewport.value.copy(vp)
      uniforms.uEyeProjection.value.copy(camera.projectionMatrix)
      uniforms.uEyeProjectionInverse.value.copy(camera.projectionMatrixInverse)
      uniforms.uShell.value.set(...eye.shell)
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

  const scratchCentre = new THREE_.Vector3()

  return {
    mesh,

    setSource(next) {
      if (!next) {
        if (source) pass.setVolume(null)
        source = null
        failure = null
        mesh.visible = false
        return
      }
      const sameVolume = source !== null && source.spec === next.spec
      const sameFrame = sameVolume && source!.still === next.still
      try {
        if (!sameVolume) {
          pass.setVolume(next.spec)
          failure = pass.failure
        }
        if (source?.view !== next.view) {
          pass.setView({ ...next.view, steps: Math.min(next.view.steps, maxSteps) })
        }
        if (!sameFrame && next.still && !failure) pass.addFrame(next.still)
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e)
      }
      source = next
    },

    march(cameras, globe, globeRadius) {
      eyes.clear()
      mesh.visible = false
      if (!source || failure || !globe.visible || gl.isContextLost()) return false
      const layout = marchImageLayout(cameras.map(c => {
        const vp = c.viewport
        return vp ? { x: vp.x, y: vp.y, width: vp.z, height: vp.w } : { x: 0, y: 0, width: 0, height: 0 }
      }), scale)
      if (layout.rects.length === 0) return false
      let target
      try {
        target = imageAt(layout.width, layout.height)
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e)
        return false
      }
      globe.updateWorldMatrix(true, false)
      const world = globe.matrixWorld.elements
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
          if (!pass.draw(m)) return
          drew = true
          scratchCentre.setFromMatrixPosition(globe.matrixWorld).applyMatrix4(camera.matrixWorldInverse)
          eyes.set(camera, { rect, shell: [scratchCentre.x, scratchCentre.y, scratchCentre.z, outer] })
        })
      } finally {
        // The pass leaves its program, blend, textures and framebuffer
        // bound; three's cache no longer matches, so reset it and bind
        // the frame's render target (the headset's) again.
        renderer.resetState()
        renderer.setRenderTarget(previous)
      }
      steps = drew ? Math.min(source.view.steps, maxSteps) : 0
      mesh.visible = drew
      return drew
    },

    get failure() {
      return failure
    },

    get marchSize() {
      return { width: image?.width ?? 0, height: image?.height ?? 0 }
    },

    get steps() {
      return steps
    },

    dispose() {
      eyes.clear()
      mesh.removeFromParent()
      releaseImage()
      pass.dispose()
      material.dispose()
      geometry.dispose()
      marchTexture.dispose()
    },
  }
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The page half of the pass check (`pass.ts`): bundled by esbuild with
 * the real `volumePass.ts` (and through it `volumeAtlas.ts` and the
 * march's GLSL) and run in headless Chromium. A case clears the canvas
 * to a known colour, builds a `VolumePass`, assembles one frame through
 * its atlas, sets GL state that would spoil the draw, draws with the
 * case's matrix and reads the canvas back.
 * Also imported by the Node half, which packs the same frame from the
 * same field to march it on the CPU.
 */
import { VolumePass } from '../../src/services/volumePass'
import { DEFAULT_VOLUME_VIEW, type VolumeView } from '../../src/services/volumeView'
import type { ColorScale } from '../../src/types/color-scale'
import { fieldTexelInFrame, parseVolumeLayout, rasterRect, type VolumeLayout } from '../../src/types/volume-layout'

export interface PassJob {
  layout: unknown
  scale: ColorScale
  view: VolumeView
  matrix: number[]
  width: number
  height: number
  /** The canvas's colour before the draw, 0 to 1. */
  background: [number, number, number]
}

export interface PassResult {
  error: string | null
  drawn: boolean
  /** The canvas, RGBA bytes, bottom row first. Base64. */
  pixels: string | null
}

/** A plume leaning east with height over a faint floor, with a ripple
 *  along all three axes; `u` west to east, `v` north to south. */
export function passFieldCode(level: number, levels: number, u: number, v: number): number {
  const h = level / (levels - 1)
  const cx = 0.25 + 0.35 * h
  const r = 0.3 * (1 - 0.5 * h)
  const g = Math.exp(-((u - cx) ** 2 + (v - 0.5) ** 2) / (r * r))
  const ripple = 0.5 + 0.5 * Math.sin(17 * u + 9 * v + 1.3 * level)
  return Math.max(0, Math.min(255, Math.round(24 + 200 * g * (1 - 0.4 * h) + 25 * ripple)))
}

/** The frame a producer would send for the field: each level's raster
 *  at its slot, gutters and margins left at zero. */
export function passFrame(layout: VolumeLayout): Uint8Array {
  const { width, height } = layout.frame
  const plane = new Uint8Array(width * height)
  const tw = layout.tile.width
  const th = layout.tile.height
  layout.levels.forEach((level, i) => {
    const rect = rasterRect(layout, level.at)
    for (let row = 0; row < th; row++) {
      for (let col = 0; col < tw; col++) {
        const p = fieldTexelInFrame(layout, rect, col, row)
        plane[p.y * width + p.x] = passFieldCode(i, layout.levels.length, (col + 0.5) / tw, (row + 0.5) / th)
      }
    }
  })
  return plane
}

function base64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

export function runPassCase(job: PassJob): PassResult {
  const layout = parseVolumeLayout(job.layout)
  if (!layout) return { error: 'layout did not parse', drawn: false, pixels: null }
  const canvas = document.createElement('canvas')
  canvas.width = job.width
  canvas.height = job.height
  const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true })
  if (!gl) return { error: 'no WebGL2', drawn: false, pixels: null }
  let pass: VolumePass | null = null
  try {
    gl.viewport(0, 0, job.width, job.height)
    gl.clearColor(job.background[0], job.background[1], job.background[2], 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    pass = new VolumePass(gl)
    pass.setView(job.view ?? DEFAULT_VOLUME_VIEW)
    pass.setVolume({ layout, scale: job.scale })
    if (pass.failure) return { error: pass.failure, drawn: false, pixels: null }
    const decision = pass.addFrame({ data: passFrame(layout), width: layout.frame.width, height: layout.frame.height })
    if (decision?.kind !== 'copy') return { error: `frame not assembled: ${JSON.stringify(decision)}`, drawn: false, pixels: null }
    // State nobody would choose, each piece of which would spoil the
    // draw: the pass must set what it depends on rather than inherit it.
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.NEVER)
    gl.enable(gl.STENCIL_TEST)
    gl.stencilFunc(gl.NEVER, 0, 0xff)
    gl.enable(gl.SCISSOR_TEST)
    gl.scissor(0, 0, 1, 1)
    gl.enable(gl.CULL_FACE)
    gl.cullFace(gl.FRONT_AND_BACK)
    gl.enable(gl.RASTERIZER_DISCARD)
    gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT)
    gl.colorMask(false, false, false, false)
    const drawn = pass.draw(job.matrix)
    gl.colorMask(true, true, true, true)
    gl.disable(gl.RASTERIZER_DISCARD)
    const pixels = new Uint8Array(job.width * job.height * 4)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
    gl.readPixels(0, 0, job.width, job.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    const glError = gl.getError()
    return { error: glError ? `GL error 0x${glError.toString(16)}` : null, drawn, pixels: base64(pixels) }
  } catch (e) {
    return { error: String(e), drawn: false, pixels: null }
  } finally {
    pass?.dispose()
  }
}

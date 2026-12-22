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
  /** Normalised device coordinates to ask the readout at after the draw. */
  picks: Array<[number, number]>
  /** The terrain's exaggeration for the draw, which is set back to 0
   *  after it, before the readout is asked. */
  terrain?: number
}

/** What `VolumePass.pick` answered at one point with a voxel. */
export interface PickOut {
  lat: number
  lon: number
  heightM: number
  value: number
  noData: boolean
}

/** A voxel, `'unread'` where the readout could not say, `null` for nothing. */
export type PickAnswer = PickOut | 'unread' | null

export interface PassResult {
  error: string | null
  drawn: boolean
  /** The canvas, RGBA bytes, bottom row first. Base64. */
  pixels: string | null
  /** The readout at each of the job's points, in order. */
  picks: PickAnswer[]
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

/** The surface tile's elevation code: a ridge running roughly north to
 *  south across the plume over plains, with sea (code 0) along the west
 *  and south edges. */
export function passGroundCode(u: number, v: number): number {
  if (u < 0.12 || v > 0.85) return 0
  const ridge = Math.exp(-((u - 0.45 - 0.08 * (v - 0.5)) ** 2) / 0.06 ** 2)
  return Math.max(0, Math.min(255, Math.round(55 + 170 * ridge + 12 * Math.sin(11 * u + 7 * v))))
}

/** The frame a producer would send for the field: each level's raster
 *  at its slot, and the surface tile's where the layout has one, gutters
 *  and margins left at zero. */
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
  if (layout.surfaceTile) {
    const rect = rasterRect(layout, layout.surfaceTile.at)
    for (let row = 0; row < th; row++) {
      for (let col = 0; col < tw; col++) {
        const p = fieldTexelInFrame(layout, rect, col, row)
        plane[p.y * width + p.x] = passGroundCode((col + 0.5) / tw, (row + 0.5) / th)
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

/** The next animation frame: the readout's reads land between tasks. */
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))

/** How long a pick may wait for its reads before it counts as unread. */
const PICK_DEADLINE_MS = 1500

/**
 * The readout at `(x, y)`, through reads that do not wait (Phase 4e-3):
 * asked, then asked again each frame after `collectReads` until the
 * texels have landed, as `MapRenderer` does once the layer says so.
 */
async function pickLanded(pass: VolumePass, x: number, y: number): Promise<ReturnType<VolumePass['pick']>> {
  const deadline = performance.now() + PICK_DEADLINE_MS
  let p = pass.pick(x, y)
  while (p === 'pending' && performance.now() < deadline) {
    await nextFrame()
    if (pass.collectReads()) p = pass.pick(x, y)
  }
  return p
}

export async function runPassCase(job: PassJob): Promise<PassResult> {
  const layout = parseVolumeLayout(job.layout)
  if (!layout) return { error: 'layout did not parse', drawn: false, pixels: null, picks: [] }
  const canvas = document.createElement('canvas')
  canvas.width = job.width
  canvas.height = job.height
  const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true })
  if (!gl) return { error: 'no WebGL2', drawn: false, pixels: null, picks: [] }
  let pass: VolumePass | null = null
  try {
    gl.viewport(0, 0, job.width, job.height)
    gl.clearColor(job.background[0], job.background[1], job.background[2], 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    pass = new VolumePass(gl)
    pass.setView(job.view ?? DEFAULT_VOLUME_VIEW)
    if (job.terrain) pass.setTerrainExaggeration(job.terrain)
    pass.setVolume({ layout, scale: job.scale })
    if (pass.failure) return { error: pass.failure, drawn: false, pixels: null, picks: [] }
    const decision = pass.addFrame({ data: passFrame(layout), width: layout.frame.width, height: layout.frame.height })
    if (decision?.kind !== 'copy') return { error: `frame not assembled: ${JSON.stringify(decision)}`, drawn: false, pixels: null, picks: [] }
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
    // The readout reads back from the GPU: the canvas is read first, so a
    // readback that spoiled it would show above rather than hide here.
    // The view changes after the draw, as a slider moved between frames
    // does, and the terrain goes, as the terrain toggle does: the readout
    // must answer for the frame on screen, so it uses the view and
    // terrain that frame was drawn with and these change nothing.
    const view = job.view ?? DEFAULT_VOLUME_VIEW
    pass.setView({ ...view, exaggeration: view.exaggeration * 2, densityPerKm: view.densityPerKm * 3 })
    pass.setTerrainExaggeration(0)
    const picks: PickAnswer[] = []
    let neverLanded = 0
    for (const [x, y] of job.picks) {
      const p = await pickLanded(pass, x, y)
      // Reads that never landed fail the case on their own, rather than
      // pass where the mirror could not say either.
      if (p === 'pending') neverLanded++
      if (p === 'unread' || p === 'pending') picks.push('unread')
      else picks.push(p ? { lat: p.lat, lon: p.lon, heightM: p.heightM, value: p.reading.value, noData: p.reading.noData } : null)
    }
    const glError = gl.getError()
    const error = glError
      ? `GL error 0x${glError.toString(16)}`
      : neverLanded > 0 ? `the reads of ${neverLanded} pick(s) never landed` : null
    return { error, drawn, pixels: base64(pixels), picks }
  } catch (e) {
    return { error: String(e), drawn: false, pixels: null, picks: [] }
  } finally {
    pass?.dispose()
  }
}

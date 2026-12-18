// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A frame-time readout for the VR scene, behind the dev server's
 * `?vrStats` (`docs/VOLUMETRIC_DATA_PLAN.md` Phase 3, whose gate is the
 * Quest's frame time measured in the real scene rather than the march
 * page's bare one). A small panel beside the HUD shows the median and
 * 95th percentile of the session's frame intervals over the last two
 * seconds, the frame rate they deliver and how many ran long, and, while a volume shows, its
 * march's size and steps and the GPU time the march took where the
 * browser offers `EXT_disjoint_timer_query_webgl2`, and how long the
 * controller ray's readout took on the CPU (Phase 3d), whose new
 * rectangles are each a synchronous `readPixels` inside the frame.
 *
 * Frame intervals come from the XR frame clock, as the march page's did,
 * so the two measure the same thing: a frame that misses the display's
 * deadline shows as a longer interval. The GPU time is the march alone,
 * into its half-resolution texture; the composite and the rest of the
 * scene are in the interval, not in it.
 *
 * Dead in a production build: the session imports it only under the dev
 * server.
 */

import type * as THREE from 'three'

/** Frames kept: two seconds at 90 Hz. */
const WINDOW = 180
/** How often the panel redraws, ms. */
const REDRAW_MS = 500

const CANVAS_W = 512
const CANVAS_H = 196
/** Readout picks kept: two seconds at the probe's 10 Hz. */
const PICK_WINDOW = 20
const WIDTH_M = 0.3

/** The median and 95th percentile of `values`, or `null` for none. */
export function frameSummary(values: readonly number[]): { median: number; p95: number } | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  return { median: s[Math.floor(s.length / 2)], p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] }
}

/**
 * The frames a second the `intervals` (ms) delivered: their count over
 * the time they span, not the reciprocal of a typical one, so a missed
 * deadline counts against it even when the median and p95 do not move
 * (a few doubled frames in a hundred). With how many intervals ran
 * past one and a half times the median, a missed deadline each, or
 * `null` for none.
 */
export function frameRate(intervals: readonly number[]): { fps: number; long: number } | null {
  const summary = frameSummary(intervals)
  if (!summary) return null
  const total = intervals.reduce((sum, v) => sum + v, 0)
  if (!(total > 0)) return null
  return {
    fps: (intervals.length * 1000) / total,
    long: intervals.filter(v => v > summary.median * 1.5).length,
  }
}

export interface VrMarchInfo {
  width: number
  height: number
  steps: number
}

export interface VrFrameStatsHandle {
  readonly mesh: THREE.Mesh
  /** Record a frame at the XR clock's `now`, ms. */
  frame(now: number): void
  /** Around the volume's march, to time it on the GPU. */
  beginMarch(): void
  endMarch(): void
  /** The march this frame, or `null` with no volume drawn. */
  setMarch(info: VrMarchInfo | null): void
  /** How long a readout along the controllers' rays took, ms, wall
   *  clock: the CPU march and any `readPixels` it waited on. */
  notePick(ms: number): void
  dispose(): void
}

export function createVrFrameStats(THREE_: typeof THREE, gl: WebGL2RenderingContext): VrFrameStatsHandle {
  const canvas = document.createElement('canvas')
  canvas.width = CANVAS_W
  canvas.height = CANVAS_H
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('[VR stats] 2D canvas context unavailable')
  const texture = new THREE_.CanvasTexture(canvas)
  texture.colorSpace = THREE_.SRGBColorSpace
  const material = new THREE_.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false })
  const geometry = new THREE_.PlaneGeometry(WIDTH_M, (WIDTH_M * CANVAS_H) / CANVAS_W)
  const mesh = new THREE_.Mesh(geometry, material)
  mesh.renderOrder = 10
  mesh.name = 'vr-frame-stats'

  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null
  const intervals: number[] = []
  const gpu: number[] = []
  const picks: number[] = []
  const pending: WebGLQuery[] = []
  let query: WebGLQuery | null = null
  let last: number | null = null
  let drawnAt = -Infinity
  let march: VrMarchInfo | null = null

  const keep = (list: number[], v: number) => {
    list.push(v)
    if (list.length > WINDOW) list.shift()
  }

  const collect = () => {
    if (!timer) return
    for (let i = pending.length - 1; i >= 0; i--) {
      const q = pending[i]
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) continue
      if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) keep(gpu, (gl.getQueryParameter(q, gl.QUERY_RESULT) as number) / 1e6)
      gl.deleteQuery(q)
      pending.splice(i, 1)
    }
  }

  const redraw = () => {
    const f = frameSummary(intervals)
    const rate = frameRate(intervals)
    const g = frameSummary(gpu)
    const pk = frameSummary(picks)
    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H)
    ctx.fillStyle = 'rgba(13, 13, 18, 0.85)'
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H)
    ctx.fillStyle = '#e8eaf0'
    ctx.font = '500 26px ui-monospace, SFMono-Regular, Menlo, monospace'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    const lines = [
      f ? `frame ${f.median.toFixed(1)} ms (p95 ${f.p95.toFixed(1)})` : 'frame —',
      rate ? `${rate.fps.toFixed(1)} fps · ${rate.long} long of ${intervals.length}` : '',
      march ? `march ${march.width}x${march.height} · ${march.steps} steps` : 'no volume drawn',
      march ? (timer ? (g ? `march gpu ${g.median.toFixed(2)} ms (p95 ${g.p95.toFixed(2)})` : 'march gpu …') : 'march gpu n/a') : '',
      march && pk ? `readout ${pk.median.toFixed(2)} ms (max ${Math.max(...picks).toFixed(2)})` : '',
    ]
    lines.forEach((line, i) => ctx.fillText(line, 16, 14 + i * 36))
    texture.needsUpdate = true
  }

  return {
    mesh,
    frame(now) {
      if (last !== null) keep(intervals, now - last)
      last = now
      collect()
      if (now - drawnAt >= REDRAW_MS) {
        drawnAt = now
        redraw()
      }
    },
    beginMarch() {
      if (!timer || query) return
      query = gl.createQuery()
      if (query) gl.beginQuery(timer.TIME_ELAPSED_EXT, query)
    },
    endMarch() {
      if (!timer || !query) return
      gl.endQuery(timer.TIME_ELAPSED_EXT)
      pending.push(query)
      query = null
    },
    setMarch(info) {
      march = info
      if (!info) {
        gpu.length = 0
        picks.length = 0
      }
    },
    notePick(ms) {
      picks.push(ms)
      if (picks.length > PICK_WINDOW) picks.shift()
    },
    dispose() {
      for (const q of pending) gl.deleteQuery(q)
      pending.length = 0
      texture.dispose()
      material.dispose()
      geometry.dispose()
    },
  }
}

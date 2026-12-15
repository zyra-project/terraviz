// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The 3D volume's strip on the VR HUD (`docs/VOLUMETRIC_DATA_PLAN.md`
 * Part 5, Phase 3a): the flat globe's disclosure chip, "Heights ×50 ·
 * 0–12 km", on a bar just above the HUD whenever the primary globe
 * shows a volume. Exaggeration is to a 3D view what colour limits are to
 * a 2D one, so the headset says it as the flat screen does, at every
 * factor, 1× included. Phase 3b puts the stepped Heights and Opacity
 * controls on this strip.
 *
 * The words are the chip's own (`volumeChipLabel`, which the host
 * builds), with no terrain, since the VR globe draws none: the chip as
 * the flat globe shows it with terrain off.
 *
 * A bar of its own rather than a line in the HUD's title column, for
 * the reason the data notice gives (`vrDataNotice.ts`): with a video
 * loaded that column is a third of the HUD wide, and the value readout
 * takes its second line whenever the controller aims at the globe. The
 * label is the notice bar's size, 38 px on a 1024 px canvas 0.6 m wide,
 * about 0.75 degrees at the HUD's distance; a label too long for one
 * line is cut with an ellipsis, which the chip's few words never need.
 */

import type * as THREE from 'three'

/** The canvas: the HUD's width in pixels, and one line high. */
const CANVAS_W = 1024
const CANVAS_H = 64
/** Pixels a metre, as the HUD and the notice bar are drawn. */
const PX_PER_M = CANVAS_W / 0.6
/** Between the HUD's top edge and the strip. */
const GAP_M = 0.008

export interface VrVolumeStripHandle {
  readonly mesh: THREE.Mesh
  /** The chip's words, or `null` to hide the strip. Redraws only on a
   *  change. */
  setLabel(label: string | null): void
  /** How far above the HUD's top edge the strip reaches, with its gap:
   *  0 while hidden. */
  heightAboveHud(): number
  dispose(): void
}

/** Draw `label` centred, cut to fit. */
export function drawVolumeStrip(ctx: CanvasRenderingContext2D, label: string): void {
  const w = CANVAS_W
  const h = CANVAS_H
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = 'rgba(13, 13, 18, 0.85)'
  ctx.fillRect(0, 0, w, h)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)'
  ctx.lineWidth = 2
  ctx.strokeRect(1, 1, w - 2, h - 2)
  ctx.fillStyle = '#e8eaf0'
  ctx.font = '500 38px system-ui, -apple-system, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const max = w - 48
  let text = label
  while (ctx.measureText(text).width > max && text.length > 4) text = text.slice(0, -2) + '…'
  ctx.fillText(text, w / 2, h / 2)
}

/** Build the strip for a HUD `hudHeight` metres tall; add `mesh` to the
 *  HUD's mesh. Starts hidden. */
export function createVrVolumeStrip(THREE_: typeof THREE, hudHeight: number): VrVolumeStripHandle {
  const canvas = document.createElement('canvas')
  canvas.width = CANVAS_W
  canvas.height = CANVAS_H
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('[VR volume strip] 2D canvas context unavailable')
  const texture = new THREE_.CanvasTexture(canvas)
  texture.colorSpace = THREE_.SRGBColorSpace
  texture.generateMipmaps = true
  texture.minFilter = THREE_.LinearMipmapLinearFilter
  texture.magFilter = THREE_.LinearFilter
  texture.anisotropy = 4
  // Over the globe and the volume, as the HUD is.
  const material = new THREE_.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false })
  const heightM = CANVAS_H / PX_PER_M
  const geometry = new THREE_.PlaneGeometry(CANVAS_W / PX_PER_M, heightM)
  const mesh = new THREE_.Mesh(geometry, material)
  mesh.name = 'vr-volume-strip'
  mesh.renderOrder = 10
  mesh.visible = false
  mesh.position.set(0, hudHeight / 2 + GAP_M + heightM / 2, 0)
  let drawn: string | null = null

  return {
    mesh,
    setLabel(label) {
      mesh.visible = label !== null
      if (label === null || label === drawn) return
      drawVolumeStrip(ctx, label)
      texture.needsUpdate = true
      drawn = label
    },
    heightAboveHud: () => (mesh.visible ? GAP_M + heightM : 0),
    dispose() {
      texture.dispose()
      material.dispose()
      geometry.dispose()
    },
  }
}

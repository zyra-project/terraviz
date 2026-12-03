// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * How a volume is drawn (`docs/VOLUMETRIC_DATA_PLAN.md` Part 4): its
 * vertical exaggeration, extinction, step count and "show voxels", and
 * the one rule for which views the pass draws. Its own module, and a
 * small one, because three places need it and only one of them may load
 * the march: the pass (`volumePass`, imported on the first volume), the
 * globe's layer (which must check a view before the pass exists) and
 * the controls (which are on the page from the start). Importing any of
 * this from `volumePass` instead would pull the march's shader into the
 * map's chunk for every session.
 */

import type { VolumeLayout } from '../types/volume-layout'
import type { MarchOptions } from './volumeRaymarch'

/** The most steps a ray takes: the shader's loop bound. */
export const VOLUME_MAX_STEPS = 512

/** How the volume is drawn: the march's options, less the jitter, which
 *  the shader takes from the pixel. */
export type VolumeView = Omit<MarchOptions, 'jitter'>

/** The exaggeration a viewer can choose: 1× is true scale, and 200× is
 *  where a 12 km column stands about as tall as CONUS is wide. */
export const VOLUME_EXAGGERATION_RANGE = Object.freeze({ min: 1, max: 200 })

/** Until a sidecar or the controls say otherwise: 50×, and an extinction
 *  of 0.4 per kilometre of path at the top of the scale. **A drawing
 *  choice tuned on the dev fixture**, whose opening view (50° tilt, 50×)
 *  then reads a median opacity of 0.37 with the plume's core at 0.78
 *  and nothing saturated; it is not a physical constant. It is set per
 *  scale top, so one concentration draws at different opacities in two
 *  volumes whose scales end in different places (real smoke at 4 m² g⁻¹
 *  would be 0.4 per km only where the scale ends at 100 µg m⁻³, the
 *  fixture's; HRRR's 335 would want 1.34). Readability on a real atlas
 *  is still to be checked. Under the first integration it was 0.1, on
 *  a different basis: opacity came from the palette's alpha. */
export const DEFAULT_VOLUME_VIEW: Readonly<VolumeView> = Object.freeze({
  exaggeration: 50,
  densityPerKm: 0.4,
  steps: 64,
  voxels: false,
})

/** Two significant figures: the precision the disclosure chip can
 *  honestly print, and so the precision the globe is given. Float noise
 *  (`0.30000000000000004`) is repaired on the way out. */
export function twoFigures(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return x
  const p = 10 ** (Math.floor(Math.log10(x)) - 1)
  return Number((Math.round(x / p) * p).toPrecision(12))
}

/** The view a volume opens at: the default, at the sidecar's
 *  `defaultExaggeration` where it gives one, held to the range a viewer
 *  can choose (the sidecar allows more than this renderer draws) and
 *  rounded as the slider rounds, so a sidecar's 125 is drawn at the 130
 *  the chip prints rather than printed as 130 and drawn at 125. */
export function volumeViewFor(layout: Pick<VolumeLayout, 'defaultExaggeration'>): VolumeView {
  const asked = layout.defaultExaggeration ?? DEFAULT_VOLUME_VIEW.exaggeration
  const { min, max } = VOLUME_EXAGGERATION_RANGE
  return { ...DEFAULT_VOLUME_VIEW, exaggeration: twoFigures(Math.min(max, Math.max(min, asked))) }
}

/** Why the pass would refuse a view, or `null` for one it draws. */
export function volumeViewProblem(view: VolumeView): string | null {
  if (!Number.isFinite(view.exaggeration) || view.exaggeration <= 0) return 'exaggeration must be a number above 0'
  if (!Number.isFinite(view.densityPerKm) || view.densityPerKm < 0) return 'densityPerKm must be a number of 0 or more'
  if (!Number.isInteger(view.steps) || view.steps < 1 || view.steps > VOLUME_MAX_STEPS) {
    return `steps must be a whole number from 1 to ${VOLUME_MAX_STEPS}`
  }
  if (view.voxels !== undefined && typeof view.voxels !== 'boolean') return 'voxels must be true or false'
  return null
}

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
 *  of 0.1 per kilometre at full palette alpha, a moderate smoke
 *  (visibility about 30 km). */
export const DEFAULT_VOLUME_VIEW: Readonly<VolumeView> = Object.freeze({
  exaggeration: 50,
  densityPerKm: 0.1,
  steps: 64,
  voxels: false,
})

/** The view a volume opens at: the default, at the sidecar's
 *  `defaultExaggeration` where it gives one, held to the range a viewer
 *  can choose (the sidecar allows more than this renderer draws). */
export function volumeViewFor(layout: Pick<VolumeLayout, 'defaultExaggeration'>): VolumeView {
  const asked = layout.defaultExaggeration ?? DEFAULT_VOLUME_VIEW.exaggeration
  const { min, max } = VOLUME_EXAGGERATION_RANGE
  return { ...DEFAULT_VOLUME_VIEW, exaggeration: Math.min(max, Math.max(min, asked)) }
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

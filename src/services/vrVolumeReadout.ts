// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The 3D volume's readout in the headset (`docs/VOLUMETRIC_DATA_PLAN.md`
 * Part 5, Phase 3d): what a controller's ray reads in the smoke on the
 * primary globe, worded for the HUD.
 *
 * **The flat globe's readout, from a ray rather than a pixel.** Each
 * open ray (`vrInteraction`'s `openRays`: on the primary globe or on
 * nothing, not on a panel) goes through `vrVolume`'s `pick`, which runs
 * the flat globe's `pickVolumeAlong` over the picture the last frame
 * drew. So the rules are Part 6's: the sample that shows most along the
 * ray names one cell, by its exact code; a ray that barely changes the
 * picture reads nothing and the surface's readout stands; and where the
 * value may show but cannot be read, the HUD says so rather than read
 * the surface behind the smoke.
 *
 * **The controller's ray is the line read along**, as a laser pointer
 * reads: the cell it reports is the one that shows most along that
 * line, not along the eye's line through the same smoke. The ray's
 * dot still lands where the ray ends (on the globe, or nowhere), which
 * can be well below the cell at a large zoom.
 *
 * **No place.** The flat globe's readout begins with the cell's
 * coordinates, since a pointer's place on a flat screen says little
 * about where in the column the cell is. In a headset the ray points at
 * it, and the HUD's column is narrow, so the reading is the value with
 * the level's height under it, as the surface's readout there is a
 * value alone.
 *
 * Rays are read in controller order, and the first that reads anything
 * (a cell, or a value it could not read) is the reading: either hand
 * can point, as at the surface. A pick that throws is logged once per
 * session by the caller's `onError` and reads as not available.
 */

import type * as THREE from 'three'
import type { VolumeReadout } from './volumePass'
import type { VrVolumeReadout } from './vrHud'
import { formatProbeReading } from './datasetProbe'
import { formatVolumeLevel, formatVolumeUnread } from '../ui/volumeControlsUI'

/** What the readout reads a ray with: `vrVolume`'s `pick`. */
export interface VrVolumePicker {
  pick(origin: THREE.Vector3, direction: THREE.Vector3): VolumeReadout
}

/**
 * The volume's reading along the first of `rays` that reads anything,
 * worded for the HUD, or `null` where none does (the surface's readout
 * then stands).
 */
export function readVolumeAlongRays(
  rays: readonly THREE.Ray[],
  volume: VrVolumePicker,
  onError: (e: unknown) => void,
): VrVolumeReadout | null {
  for (const ray of rays) {
    let readout: VolumeReadout
    try {
      readout = volume.pick(ray.origin, ray.direction)
    } catch (e) {
      onError(e)
      readout = 'unread'
    }
    if (readout === 'unread') return { unavailable: formatVolumeUnread() }
    if (readout) return { value: formatProbeReading(readout.reading), level: formatVolumeLevel(readout) }
  }
  return null
}

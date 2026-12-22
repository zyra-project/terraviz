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
 * Either hand can point, as at the surface. A cell read along any ray
 * is the reading, the first controller's where both read one; only
 * where none does do the words for a value that could not be read
 * stand, so one hand on the smoke's unreadable edge never hides what
 * the other reads. A pick that throws is logged once per session by
 * the caller's `onError` and reads as not available.
 *
 * **Held, briefly** (`holdVolumeReadout`). A reading stays up for
 * `VOLUME_READOUT_HOLD_MS` after the rays stop reading anything (to the
 * readout's next 10 Hz tick, so 450 to 550 ms), so a hand that drifts
 * off a wisp, or sweeps across thin smoke, does not flash the bar
 * between a value and the hint; a new reading replaces it at once. A
 * ray on the bar itself keeps it up for as long as it stays there,
 * since a viewer may point at what they are reading, as content stays
 * while a pointer is over it. While nothing has been read for that
 * long, the bar shows a hint to point at the smoke
 * (`volumeReadoutHint`), and only then does the surface's readout
 * return to the HUD, so two numbers from two layers never stand at
 * once.
 */

import type * as THREE from 'three'
import type { VolumeReadoutResult } from './volumePass'
import type { VrVolumeReadout } from './vrVolumeStrip'
import { formatProbeReading } from './datasetProbe'
import { formatVolumeLevel, formatVolumeUnread } from '../ui/volumeControlsUI'
import { t } from '../i18n'

/** What the readout reads a ray with: `vrVolume`'s `pick`. */
export interface VrVolumePicker {
  pick(origin: THREE.Vector3, direction: THREE.Vector3): VolumeReadoutResult
}

/**
 * The volume's reading along `rays`: a cell read along any of them, the
 * first ray's that reads one; else `'pending'` where a ray's texels are
 * still on their way from the GPU (Phase 4e-3), since that ray may yet
 * read a cell; else the words for a value that could not be read, where
 * any ray met one; else `null` (the surface's readout then stands).
 */
export function readVolumeAlongRays(
  rays: readonly THREE.Ray[],
  volume: VrVolumePicker,
  onError: (e: unknown) => void,
): VrVolumeReadout | 'pending' | null {
  let unread = false
  let pending = false
  for (const ray of rays) {
    let readout: VolumeReadoutResult
    try {
      readout = volume.pick(ray.origin, ray.direction)
    } catch (e) {
      onError(e)
      readout = 'unread'
    }
    if (readout === 'unread') unread = true
    else if (readout === 'pending') pending = true
    else if (readout) return { value: formatProbeReading(readout.reading), level: formatVolumeLevel(readout) }
  }
  if (pending) return 'pending'
  return unread ? { unavailable: formatVolumeUnread() } : null
}

/** How long a reading stays up after the rays stop reading anything. */
export const VOLUME_READOUT_HOLD_MS = 450

/** A reading held up (`holdVolumeReadout`): what shows, and when it was
 *  last read. */
export interface HeldVolumeReadout {
  shown: VrVolumeReadout | null
  readAt: number
}

/** Nothing held. */
export const NOTHING_HELD: HeldVolumeReadout = Object.freeze({ shown: null, readAt: -Infinity })

/**
 * What the bar shows at `now` (milliseconds) after reading `next`: a
 * reading at once, and none only `VOLUME_READOUT_HOLD_MS` after the last
 * one was read. With `keep` (a ray on the bar), what is held stays, and
 * its time runs from now.
 */
export function holdVolumeReadout(held: HeldVolumeReadout, next: VrVolumeReadout | null, now: number, keep = false): HeldVolumeReadout {
  if (next) return { shown: next, readAt: now }
  if (held.shown && keep) return { shown: held.shown, readAt: now }
  if (held.shown && now - held.readAt < VOLUME_READOUT_HOLD_MS) return held
  return held.shown ? { shown: null, readAt: held.readAt } : held
}

/** The bar's words while nothing is read. */
export function volumeReadoutHint(): VrVolumeReadout {
  return { hint: t('volume.readout.vrHint') }
}

/** One read of the volume for the reading bar (`probeVolume`). */
export interface VolumeProbe {
  /** What the bar holds now, for the next read. */
  held: HeldVolumeReadout
  /** Whether the bar shows a reading, read now or held: the surface's
   *  readout stands only while it does not. */
  showing: boolean
  /** What the bar shows: the reading held, or the hint. */
  bar: VrVolumeReadout
}

/**
 * Read the volume along `rays` at `now` for the bar, holding what was
 * last read (`holdVolumeReadout`, kept while `keep`: a ray on the bar)
 * and showing the hint while nothing is. A read still on its way reads
 * as nothing new this tick: what is held stays on its own clock, and the
 * session reads again on the frame after its reads land
 * (`VrVolume.readsLanded`), ahead of its next tick.
 */
export function probeVolume(
  held: HeldVolumeReadout,
  rays: readonly THREE.Ray[],
  volume: VrVolumePicker,
  now: number,
  onError: (e: unknown) => void,
  keep = false,
): VolumeProbe {
  const reading = readVolumeAlongRays(rays, volume, onError)
  const next = holdVolumeReadout(held, reading === 'pending' ? null : reading, now, keep)
  return { held: next, showing: next.shown !== null, bar: next.shown ?? volumeReadoutHint() }
}

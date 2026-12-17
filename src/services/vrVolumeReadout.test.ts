// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The volume's readout in the headset (Phase 3d): which of the open
 * rays reads, and what the HUD is given for a cell, for a value that
 * could not be read, and for a pick that throws.
 */

import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { readVolumeAlongRays, type VrVolumePicker } from './vrVolumeReadout'
import type { VolumePick, VolumeReadout } from './volumePass'

const CELL: VolumePick = {
  lat: 38,
  lon: -105,
  heightM: 2500,
  approximate: false,
  reading: { value: 42, units: 'ug m-3', noData: false, quantisationStep: 100 / 255 },
}

const ray = (x: number) => new THREE.Ray(new THREE.Vector3(x, 1, 0), new THREE.Vector3(0, 0, -1))

/** A picker that answers each ray by its origin's x. */
function picker(byX: Record<number, VolumeReadout | Error>): VrVolumePicker & { asked: number[] } {
  const asked: number[] = []
  return {
    asked,
    pick(origin) {
      asked.push(origin.x)
      const r = byX[origin.x]
      if (r instanceof Error) throw r
      return r ?? null
    },
  }
}

describe('readVolumeAlongRays', () => {
  it('gives the value with the height of its level under it, and no place', () => {
    const p = picker({ 0: CELL })
    expect(readVolumeAlongRays([ray(0)], p, () => {})).toEqual({ value: '42 ug m-3', level: '2.5 km above ground' })
  })

  it('reads the rays in order, and stops at the first that reads anything', () => {
    // The first hand points past the smoke, the second into it.
    const p = picker({ 1: CELL, 2: 'unread' })
    expect(readVolumeAlongRays([ray(0), ray(1), ray(2)], p, () => {})).toEqual({ value: '42 ug m-3', level: '2.5 km above ground' })
    expect(p.asked).toEqual([0, 1])
    // A value that could not be read stops it as well: what that ray is
    // on is smoke, not the surface.
    const q = picker({ 0: 'unread', 1: CELL })
    expect(readVolumeAlongRays([ray(0), ray(1)], q, () => {})).toEqual({ unavailable: '3D value not available here' })
  })

  it('reads nothing with no ray, or where no ray is on the smoke', () => {
    expect(readVolumeAlongRays([], picker({}), () => {})).toBeNull()
    expect(readVolumeAlongRays([ray(0), ray(1)], picker({}), () => {})).toBeNull()
  })

  it('reports a pick that throws, and says the value is not available there', () => {
    const onError = vi.fn()
    const failure = new RangeError('a readback rectangle outside the tile')
    const p = picker({ 0: failure, 1: CELL })
    expect(readVolumeAlongRays([ray(0), ray(1)], p, onError)).toEqual({ unavailable: '3D value not available here' })
    expect(onError).toHaveBeenCalledWith(failure)
  })

  it('words a cell in the no-data band as the 2D readout does', () => {
    const p = picker({ 0: { ...CELL, heightM: 0, reading: { ...CELL.reading, noData: true } } })
    expect(readVolumeAlongRays([ray(0)], p, () => {})).toEqual({ value: 'No data', level: 'near the ground' })
  })
})

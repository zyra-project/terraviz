// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The volume's readout in the headset (Phase 3d): which of the open
 * rays reads, what the reading bar is given for a cell, for a value that
 * could not be read and for a pick that throws, and how long a reading
 * is held once the rays leave the smoke.
 */

import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  holdVolumeReadout,
  NOTHING_HELD,
  probeVolume,
  readVolumeAlongRays,
  VOLUME_READOUT_HOLD_MS,
  volumeReadoutHint,
  type VrVolumePicker,
} from './vrVolumeReadout'
import type { VolumePick, VolumeReadoutResult } from './volumePass'

const CELL: VolumePick = {
  lat: 38,
  lon: -105,
  heightM: 2500,
  approximate: false,
  reading: { value: 42, units: 'ug m-3', noData: false, quantisationStep: 100 / 255 },
}

const ray = (x: number) => new THREE.Ray(new THREE.Vector3(x, 1, 0), new THREE.Vector3(0, 0, -1))

/** A picker that answers each ray by its origin's x. */
function picker(byX: Record<number, VolumeReadoutResult | Error>): VrVolumePicker & { asked: number[] } {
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

  it('reads the rays in order, and stops at the first that reads a cell', () => {
    // The first hand points past the smoke, the second into it.
    const p = picker({ 1: CELL, 2: 'unread' })
    expect(readVolumeAlongRays([ray(0), ray(1), ray(2)], p, () => {})).toEqual({ value: '42 ug m-3', level: '2.5 km above ground' })
    expect(p.asked).toEqual([0, 1])
  })

  it('gives a cell either hand reads over a value the other could not read', () => {
    // One hand on the smoke's unreadable edge never hides what the other
    // reads, whichever hand it is.
    const q = picker({ 0: 'unread', 1: CELL })
    expect(readVolumeAlongRays([ray(0), ray(1)], q, () => {})).toEqual({ value: '42 ug m-3', level: '2.5 km above ground' })
    // And only where no ray reads a cell, the words for one not read:
    // what that ray is on is smoke, not the surface.
    const r = picker({ 0: null, 1: 'unread' })
    expect(readVolumeAlongRays([ray(0), ray(1)], r, () => {})).toEqual({ unavailable: '3D value not available here' })
  })

  it('reads nothing with no ray, or where no ray is on the smoke', () => {
    expect(readVolumeAlongRays([], picker({}), () => {})).toBeNull()
    expect(readVolumeAlongRays([ray(0), ray(1)], picker({}), () => {})).toBeNull()
  })

  it('reports a pick that throws, and says the value is not available there', () => {
    const onError = vi.fn()
    const failure = new RangeError('a readback rectangle outside the tile')
    const p = picker({ 0: failure })
    expect(readVolumeAlongRays([ray(0)], p, onError)).toEqual({ unavailable: '3D value not available here' })
    expect(onError).toHaveBeenCalledWith(failure)
    // The other hand still reads.
    expect(readVolumeAlongRays([ray(0), ray(1)], picker({ 0: failure, 1: CELL }), () => {})).toEqual({ value: '42 ug m-3', level: '2.5 km above ground' })
  })

  it('waits on a ray whose texels are on their way, over one that could not be read', () => {
    // That ray may yet read a cell, which would win.
    expect(readVolumeAlongRays([ray(0), ray(1)], picker({ 0: 'unread', 1: 'pending' }), () => {})).toBe('pending')
    expect(readVolumeAlongRays([ray(0)], picker({ 0: 'pending' }), () => {})).toBe('pending')
    // A cell another ray reads now is the reading.
    expect(readVolumeAlongRays([ray(0), ray(1)], picker({ 0: 'pending', 1: CELL }), () => {})).toEqual({ value: '42 ug m-3', level: '2.5 km above ground' })
  })

  it('words a cell in the no-data band as the 2D readout does', () => {
    const p = picker({ 0: { ...CELL, heightM: 0, reading: { ...CELL.reading, noData: true } } })
    expect(readVolumeAlongRays([ray(0)], p, () => {})).toEqual({ value: 'No data', level: 'near the ground' })
  })
})

describe('holdVolumeReadout', () => {
  const A = { value: '42 ug m-3', level: '2.5 km above ground' }
  const B = { unavailable: '3D value not available here' }

  it('shows a reading at once, and replaces it at once', () => {
    const held = holdVolumeReadout(NOTHING_HELD, A, 1000)
    expect(held.shown).toBe(A)
    expect(holdVolumeReadout(held, B, 1100).shown).toBe(B)
  })

  it('holds the last reading for a moment once the rays read nothing, then lets it go', () => {
    let held = holdVolumeReadout(NOTHING_HELD, A, 1000)
    // A sweep across thin smoke at the readout's 10 Hz: nothing, nothing...
    for (let t = 1100; t < 1000 + VOLUME_READOUT_HOLD_MS; t += 100) {
      held = holdVolumeReadout(held, null, t)
      expect(held.shown).toBe(A)
    }
    held = holdVolumeReadout(held, null, 1000 + VOLUME_READOUT_HOLD_MS)
    expect(held.shown).toBeNull()
    // ...and a reading again shows at once.
    expect(holdVolumeReadout(held, A, 2000).shown).toBe(A)
  })

  it('holds from the last reading, not the first', () => {
    let held = holdVolumeReadout(NOTHING_HELD, A, 0)
    held = holdVolumeReadout(held, A, 400)
    expect(holdVolumeReadout(held, null, 400 + VOLUME_READOUT_HOLD_MS - 1).shown).toBe(A)
  })

  it('stays empty with nothing read', () => {
    expect(holdVolumeReadout(NOTHING_HELD, null, 5)).toBe(NOTHING_HELD)
  })
})

describe('probeVolume', () => {
  it('reads nothing new while texels are on their way: what is held stays, on its own clock', () => {
    const first = probeVolume(NOTHING_HELD, [ray(0)], picker({ 0: CELL }), 0, () => {})
    const waiting = probeVolume(first.held, [ray(0)], picker({ 0: 'pending' }), 100, () => {})
    expect(waiting.showing).toBe(true)
    expect(waiting.bar).toEqual(first.bar)
    expect(waiting.held.readAt).toBe(0)
    // Nothing held: the hint, and the surface's readout stands for the tick.
    const none = probeVolume(NOTHING_HELD, [ray(0)], picker({ 0: 'pending' }), 0, () => {})
    expect(none.showing).toBe(false)
    expect(none.bar).toEqual(volumeReadoutHint())
  })

  it('shows what the rays read, and says so, so the surface gives way', () => {
    const p = probeVolume(NOTHING_HELD, [ray(0)], picker({ 0: CELL }), 0, () => {})
    expect(p.showing).toBe(true)
    expect(p.bar).toEqual({ value: '42 ug m-3', level: '2.5 km above ground' })
  })

  it('holds a reading the rays have just left, and the surface waits until it goes', () => {
    const first = probeVolume(NOTHING_HELD, [ray(0)], picker({ 0: CELL }), 0, () => {})
    const next = probeVolume(first.held, [ray(0)], picker({}), 100, () => {})
    expect(next.showing).toBe(true)
    expect(next.bar).toEqual(first.bar)
    const gone = probeVolume(next.held, [ray(0)], picker({}), VOLUME_READOUT_HOLD_MS, () => {})
    expect(gone.showing).toBe(false)
    expect(gone.bar).toEqual(volumeReadoutHint())
  })

  it('keeps the reading while a ray is on the bar, however long, and holds it after', () => {
    let p = probeVolume(NOTHING_HELD, [ray(0)], picker({ 0: CELL }), 0, () => {})
    for (let t = 100; t <= 5000; t += 100) {
      p = probeVolume(p.held, [], picker({}), t, () => {}, true)
      expect(p.bar).toEqual({ value: '42 ug m-3', level: '2.5 km above ground' })
    }
    // Off the bar, the usual hold from there.
    expect(probeVolume(p.held, [], picker({}), 5000 + VOLUME_READOUT_HOLD_MS - 1, () => {}).showing).toBe(true)
    expect(probeVolume(p.held, [], picker({}), 5000 + VOLUME_READOUT_HOLD_MS, () => {}).showing).toBe(false)
    // And on the bar with nothing held, the hint stays the hint.
    expect(probeVolume(NOTHING_HELD, [], picker({}), 0, () => {}, true).bar).toEqual(volumeReadoutHint())
  })

  it('shows the hint while nothing has been read for a moment, or at all', () => {
    expect(volumeReadoutHint()).toEqual({ hint: 'Point at the 3D layer to read its value' })
    expect(probeVolume(NOTHING_HELD, [], picker({}), 0, () => {}).bar).toEqual(volumeReadoutHint())
    const first = probeVolume(NOTHING_HELD, [ray(0)], picker({ 0: 'unread' }), 0, () => {})
    expect(first.bar).toEqual({ unavailable: '3D value not available here' })
    expect(probeVolume(first.held, [ray(0)], picker({}), VOLUME_READOUT_HOLD_MS, () => {}).bar).toEqual(volumeReadoutHint())
  })
})

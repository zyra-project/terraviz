// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the data-encoded hover probe.
 *
 * The UV mapping carries the bug that has already shipped twice in
 * this codebase — an inverted V, which mirrors the data across the
 * equator and still looks like a plausible globe. So these check the
 * poles and the hemispheres explicitly rather than only round-tripping
 * a midpoint, which an inverted mapping would pass.
 */
import { describe, expect, it } from 'vitest'
import {
  formatProbeReading,
  latLonToTexelUv,
  lonSpanDegrees,
  sphereUvToLatLon,
  texelUvToLatLon,
  probeDatasetValue,
  uvToTexel,
  type LumaSampler,
  type ProbeReading,
  type TexelUv,
  type ProbeSource,
} from './datasetProbe'
import type { ColorScale, DatasetOverlayOptions } from '../types'
import { clippedBound } from '../types/color-scale'

const SCALE: ColorScale = {
  stops: [
    { t: 0, rgba: [0, 0, 0, 0] },
    { t: 1, rgba: [255, 255, 255, 255] },
  ],
  vmin: 0,
  vmax: 100,
  units: 'mg m-2',
  transparentRange: 12 / 256,
}

describe('latLonToTexelUv — full globe', () => {
  it('puts the north pole at the top of the image, not the bottom', () => {
    // v == 0 is the image's TOP row. An inverted mapping is the
    // failure this test exists for.
    expect(latLonToTexelUv(90, 0)?.v).toBeCloseTo(0, 6)
    expect(latLonToTexelUv(-90, 0)?.v).toBeCloseTo(1, 6)
    expect(latLonToTexelUv(0, 0)?.v).toBeCloseTo(0.5, 6)
  })

  it('maps the northern hemisphere above the equator', () => {
    const north = latLonToTexelUv(45, 0)
    const south = latLonToTexelUv(-45, 0)
    expect(north?.v).toBeLessThan(0.5)
    expect(south?.v).toBeGreaterThan(0.5)
  })

  it('centres longitude 0 at u = 0.5 and wraps at the dateline', () => {
    expect(latLonToTexelUv(0, 0)?.u).toBeCloseTo(0.5, 6)
    expect(latLonToTexelUv(0, -180)?.u).toBeCloseTo(0, 6)
    expect(latLonToTexelUv(0, 180)?.u).toBeCloseTo(0, 6)
  })

  it('shifts U by lonOrigin, wrapping like GLSL fract()', () => {
    // A dateline-centred dataset: lon 180 becomes the middle.
    const opts: DatasetOverlayOptions = { lonOrigin: 180 }
    expect(latLonToTexelUv(0, 180, opts)?.u).toBeCloseTo(0.5, 6)
    expect(latLonToTexelUv(0, 0, opts)?.u).toBeCloseTo(0, 6)
    // A negative intermediate must wrap forward like GLSL fract(),
    // not clamp and not stay negative. lon -90 sits 270 degrees east
    // of the dateline centre, so it lands on the texture's right
    // half: raw = -0.25, fract(-0.25) = 0.75.
    const u = latLonToTexelUv(0, -90, opts)?.u
    expect(u).toBeGreaterThanOrEqual(0)
    expect(u).toBeLessThan(1)
    expect(u).toBeCloseTo(0.75, 6)
    // …and the eastward direction is the mirror of it.
    expect(latLonToTexelUv(0, 90, opts)?.u).toBeCloseTo(0.25, 6)
  })

  it('honours isFlippedInY', () => {
    expect(latLonToTexelUv(90, 0, { isFlippedInY: true })?.v).toBeCloseTo(1, 6)
  })

  it('treats a worldwide bbox as the full-globe path', () => {
    // wireToDataset defaults every catalog row to this box.
    const global: DatasetOverlayOptions = {
      boundingBox: { n: 90, s: -90, w: -180, e: 180 },
    }
    expect(latLonToTexelUv(90, 0, global)?.v).toBeCloseTo(0, 6)
    expect(latLonToTexelUv(0, 0, global)?.u).toBeCloseTo(0.5, 6)
  })
})

describe('latLonToTexelUv — regional bbox', () => {
  // The RRFS smoke box, the dataset that motivated this work.
  const opts: DatasetOverlayOptions = { boundingBox: { n: 53, s: 21, w: -134, e: -60 } }

  it('maps the box corners to the texture corners', () => {
    expect(latLonToTexelUv(53, -134, opts)).toEqual({ u: 0, v: 0 })
    const se = latLonToTexelUv(21, -60, opts)
    expect(se?.u).toBeCloseTo(1, 6)
    expect(se?.v).toBeCloseTo(1, 6)
  })

  it('keeps north at the top inside the box', () => {
    const north = latLonToTexelUv(50, -100, opts)!
    const south = latLonToTexelUv(25, -100, opts)!
    expect(north.v).toBeLessThan(south.v)
  })

  it('returns null outside the box, matching the shader discard', () => {
    expect(latLonToTexelUv(60, -100, opts)).toBeNull() // north of n
    expect(latLonToTexelUv(10, -100, opts)).toBeNull() // south of s
    expect(latLonToTexelUv(37, 20, opts)).toBeNull() // east of e
  })

  it('handles an antimeridian-crossing box', () => {
    const pacific: DatasetOverlayOptions = { boundingBox: { n: 20, s: -20, w: 170, e: -170 } }
    expect(latLonToTexelUv(0, 170, pacific)?.u).toBeCloseTo(0, 6)
    expect(latLonToTexelUv(0, 180, pacific)?.u).toBeCloseTo(0.5, 6)
    expect(latLonToTexelUv(0, -170, pacific)?.u).toBeCloseTo(1, 6)
    expect(latLonToTexelUv(0, 0, pacific)).toBeNull()
  })
})

/** A sampler that reports a fixed luma, recording the UVs it was asked
 *  for so the lat/lon → texel mapping can be asserted through the whole
 *  path rather than only against the pure helper. */
function fakeSampler(luma: number, seen: TexelUv[] = []): LumaSampler {
  return (_source, uv) => {
    seen.push(uv)
    return luma
  }
}

const fakeVideo = (w = 4096, h = 2048): ProbeSource =>
  Object.assign(Object.create(HTMLVideoElement.prototype) as HTMLVideoElement, {
    videoWidth: w,
    videoHeight: h,
  })

describe('uvToTexel', () => {
  it('indexes the texel from the UV', () => {
    expect(uvToTexel(fakeVideo(4096, 2048), { u: 0.25, v: 0.75 })).toEqual({ sx: 1024, sy: 1536 })
  })

  it('clamps at the far edge rather than indexing out of bounds', () => {
    expect(uvToTexel(fakeVideo(100, 50), { u: 1, v: 1 })).toEqual({ sx: 99, sy: 49 })
  })

  it('returns null before a frame has decoded', () => {
    expect(uvToTexel(fakeVideo(0, 0), { u: 0.5, v: 0.5 })).toBeNull()
  })
})

describe('probeDatasetValue', () => {
  it('reports the physical value with units', () => {
    const sample = fakeSampler(255)
    const r = probeDatasetValue(0, 0, fakeVideo(), sample, { colorScale: SCALE })
    expect(r?.value).toBeCloseTo(100, 6)
    expect(r?.units).toBe('mg m-2')
    expect(r?.noData).toBe(false)
  })

  it('flags the no-data band instead of reporting a number near vmin', () => {
    const sample = fakeSampler(3) // 3/255 < 12/256
    expect(probeDatasetValue(0, 0, fakeVideo(), sample, { colorScale: SCALE })?.noData).toBe(true)
  })

  it('marks a sample under the transparent band alone as data too faint to draw', () => {
    // SCALE declares no no-data band, so code 3 is a small real value
    // the palette leaves undrawn: less than code 12's, the first drawn.
    const r = probeDatasetValue(0, 0, fakeVideo(), fakeSampler(3), { colorScale: SCALE })
    expect(r?.faint).toEqual({ bound: (12 / 255) * 100, side: 'below' })
    expect(r?.mayBeNoData).toBeUndefined()
    // 4.706 rounded up, so "less than" stays true.
    expect(formatProbeReading(r!)).toBe('less than 4.8 mg m-2, not colored')
  })

  it('says code 0 with no band declared may be no data, since the encoder writes no data there too', () => {
    // Outside HRRR's domain the field is no data, encoded as 0: a
    // confident "less than" there would report an amount where the
    // model has none.
    const r = probeDatasetValue(0, 0, fakeVideo(), fakeSampler(0), { colorScale: SCALE })
    expect(r?.mayBeNoData).toBe(true)
    expect(formatProbeReading(r!)).toBe('less than 4.8 mg m-2, not colored, or no data')
    expect(formatProbeReading(r!, { compact: true })).toBe('< 4.8 mg m-2 or no data')
  })

  it('reads the declared no-data band as no data, over the codes the band leaves', () => {
    const banded: ColorScale = { ...SCALE, dataMinLuma: 12 }
    const absent = probeDatasetValue(0, 0, fakeVideo(), fakeSampler(3), { colorScale: banded })
    expect(absent?.faint).toBeUndefined()
    expect(formatProbeReading(absent!)).toBe('No data')
    // 243 codes carry the scale, not 255.
    expect(absent?.quantisationStep).toBeCloseTo(100 / 243, 12)
  })

  it('says the top of the scale is a floor, half a step under vmax', () => {
    const r = probeDatasetValue(0, 0, fakeVideo(), fakeSampler(255), { colorScale: SCALE })
    expect(r?.clipped).toBe('atLeast')
    // The encoder rounds 99.9 up into code 255, so "at least 100" would
    // be false for it; a step is 100/255, so the floor is 99.80.
    expect(formatProbeReading(r!)).toBe('at least 99.8 mg m-2')
  })

  it('says an end bound that is true for values the encoder rounded into the end code', () => {
    // `encode-geotiff-sequence`'s forward map: Math.round inside the
    // scale, the band's first code at or under vmin.
    const encode = (v: number, scale: ColorScale) => {
      const lo = scale.dataMinLuma ?? 0
      const t = (v - scale.vmin) / (scale.vmax - scale.vmin)
      return t <= 0 ? lo : t >= 1 ? 255 : Math.round(lo + t * (255 - lo))
    }
    const top = probeDatasetValue(0, 0, fakeVideo(), fakeSampler(encode(99.9, SCALE)), { colorScale: SCALE })
    expect(formatProbeReading(top!)).toBe('at least 99.8 mg m-2')
    const banded: ColorScale = { ...SCALE, vmin: -10, vmax: 30, dataMinLuma: 12, transparentRange: undefined }
    const bottom = probeDatasetValue(0, 0, fakeVideo(), fakeSampler(encode(-9.99, banded)), { colorScale: banded })
    expect(bottom?.clipped).toBe('atMost')
    expect(formatProbeReading(bottom!)).toBe('at most -9.9 mg m-2')
  })

  it('returns null for a dataset that is not data-encoded', () => {
    // The backwards-compatibility guarantee for the readout: a
    // picture dataset reports nothing rather than a made-up number.
    const sample = fakeSampler(200)
    expect(probeDatasetValue(0, 0, fakeVideo(), sample, undefined)).toBeNull()
    expect(probeDatasetValue(0, 0, fakeVideo(), sample, { lonOrigin: 0 })).toBeNull()
  })

  it('returns null outside a regional dataset', () => {
    const sample = fakeSampler(200)
    const opts: DatasetOverlayOptions = {
      colorScale: SCALE,
      boundingBox: { n: 53, s: 21, w: -134, e: -60 },
    }
    expect(probeDatasetValue(0, 0, fakeVideo(), sample, opts)).toBeNull()
    expect(probeDatasetValue(37, -100, fakeVideo(), sample, opts)).not.toBeNull()
  })
})

describe('sphereUvToLatLon — the VR globe', () => {
  it('reads uv.y == 1 as the north pole, opposite the 2D convention', () => {
    // THREE's SphereGeometry puts uv.y == 1 at +Y. Copying the 2D
    // globe's form here mirrors the data across the equator — the
    // failure that has shipped twice in this codebase.
    expect(sphereUvToLatLon({ x: 0.5, y: 1 }).lat).toBeCloseTo(90, 6)
    expect(sphereUvToLatLon({ x: 0.5, y: 0 }).lat).toBeCloseTo(-90, 6)
    expect(sphereUvToLatLon({ x: 0.5, y: 0.5 }).lat).toBeCloseTo(0, 6)
  })

  it('is the inverse of the 2D mapping, not a copy of it', () => {
    // Round-tripping through latLonToTexelUv must land back where it
    // started. If both used the same sign the pair would be
    // self-consistently wrong, so assert the hemisphere explicitly
    // too: a northern sphere uv maps to the image's TOP half.
    const { lat, lon } = sphereUvToLatLon({ x: 0.75, y: 0.75 })
    expect(lat).toBeCloseTo(45, 6)
    const texel = latLonToTexelUv(lat, lon)
    expect(texel?.v).toBeCloseTo(0.25, 6) // north → top of the image
    expect(texel?.u).toBeCloseTo(0.75, 6)
  })

  it('maps longitude with 0.5 at the prime meridian', () => {
    expect(sphereUvToLatLon({ x: 0.5, y: 0.5 }).lon).toBeCloseTo(0, 6)
    expect(sphereUvToLatLon({ x: 0, y: 0.5 }).lon).toBeCloseTo(-180, 6)
    expect(sphereUvToLatLon({ x: 1, y: 0.5 }).lon).toBeCloseTo(180, 6)
  })

  it('round-trips back through the texel map, with V inverted', () => {
    // V inverts because the two conventions are opposites — that is
    // the whole point of having a separate function per renderer.
    for (const uv of [
      { x: 0, y: 0 },
      { x: 0.25, y: 0.6 },
      { x: 0.9, y: 0.1 },
      { x: 0.5, y: 0.5 },
    ]) {
      const { lat, lon } = sphereUvToLatLon(uv)
      const texel = latLonToTexelUv(lat, lon)!
      expect(texel.u).toBeCloseTo(uv.x, 5)
      expect(texel.v).toBeCloseTo(1 - uv.y, 5)
    }
  })

  it('wraps the dateline seam rather than round-tripping it', () => {
    // uv.x == 1 is lon 180, which the texel map wraps to u == 0 —
    // the same column as uv.x == 0. Both are the seam, so the round
    // trip above deliberately excludes it rather than asserting an
    // identity that does not hold on a repeating texture.
    const east = sphereUvToLatLon({ x: 1, y: 0.5 })
    expect(east.lon).toBeCloseTo(180, 6)
    expect(latLonToTexelUv(east.lat, east.lon)?.u).toBeCloseTo(0, 6)
  })
})

describe('texelUvToLatLon — the inverse', () => {
  // An inverted inverse is the same bug as an inverted forward map
  // wearing a different hat: it places every computed statistic in the
  // wrong hemisphere while leaving the globe looking correct. So the
  // poles are pinned explicitly, in both directions, before anything
  // round-trips.
  it('puts the image top at the north pole on a full globe', () => {
    expect(texelUvToLatLon({ u: 0.5, v: 0 }).lat).toBeCloseTo(90, 6)
    expect(texelUvToLatLon({ u: 0.5, v: 1 }).lat).toBeCloseTo(-90, 6)
    expect(texelUvToLatLon({ u: 0.5, v: 0.5 }).lat).toBeCloseTo(0, 6)
  })

  it('puts the image top at the box north edge on a regional dataset', () => {
    const opts: DatasetOverlayOptions = { boundingBox: { n: 85, s: 5, w: -175, e: -20 } }
    expect(texelUvToLatLon({ u: 0, v: 0 }, opts).lat).toBeCloseTo(85, 6)
    expect(texelUvToLatLon({ u: 0, v: 1 }, opts).lat).toBeCloseTo(5, 6)
    expect(texelUvToLatLon({ u: 0, v: 0 }, opts).lon).toBeCloseTo(-175, 6)
    expect(texelUvToLatLon({ u: 1, v: 0 }, opts).lon).toBeCloseTo(-20, 6)
  })

  it('honours the Y flip, mirroring latitude about the box centre', () => {
    const opts: DatasetOverlayOptions = {
      boundingBox: { n: 85, s: 5, w: -175, e: -20 },
      isFlippedInY: true,
    }
    expect(texelUvToLatLon({ u: 0, v: 0 }, opts).lat).toBeCloseTo(5, 6)
    expect(texelUvToLatLon({ u: 0, v: 1 }, opts).lat).toBeCloseTo(85, 6)
  })

  it('round-trips against latLonToTexelUv on a full globe', () => {
    for (const [lat, lon] of [
      [0, 0], [45, 90], [-45, -90], [80, 179], [-80, -179], [10, -1], [-10, 1],
    ] as const) {
      const uv = latLonToTexelUv(lat, lon)!
      const back = texelUvToLatLon(uv)
      expect(back.lat).toBeCloseTo(lat, 9)
      expect(back.lon).toBeCloseTo(lon, 9)
    }
  })

  it('round-trips on a regional dataset, flipped and not', () => {
    const box = { n: 85, s: 5, w: -175, e: -20 }
    for (const isFlippedInY of [false, true]) {
      const opts: DatasetOverlayOptions = { boundingBox: box, isFlippedInY }
      for (const [lat, lon] of [[85, -175], [5, -20], [45, -100], [70, -30]] as const) {
        const uv = latLonToTexelUv(lat, lon, opts)!
        const back = texelUvToLatLon(uv, opts)
        expect(back.lat).toBeCloseTo(lat, 9)
        expect(back.lon).toBeCloseTo(lon, 9)
      }
    }
  })

  it('round-trips across an antimeridian-crossing box', () => {
    // w > e: the box runs east from 150 through 180 to -150.
    const opts: DatasetOverlayOptions = { boundingBox: { n: 60, s: -60, w: 150, e: -150 } }
    for (const [lat, lon] of [[0, 150], [0, 179], [0, -179], [0, -150], [30, 170]] as const) {
      const uv = latLonToTexelUv(lat, lon, opts)!
      const back = texelUvToLatLon(uv, opts)
      expect(back.lat).toBeCloseTo(lat, 9)
      expect(back.lon).toBeCloseTo(lon, 9)
    }
  })

  it('round-trips a shifted lonOrigin', () => {
    const opts: DatasetOverlayOptions = { lonOrigin: 180 }
    for (const [lat, lon] of [[0, 180], [0, 0], [0, -90], [0, 90], [45, 120]] as const) {
      const uv = latLonToTexelUv(lat, lon, opts)!
      const back = texelUvToLatLon(uv, opts)
      expect(back.lat).toBeCloseTo(lat, 9)
      // lon 180 and -180 are the same meridian; the inverse normalises
      // to the -180 end of the range.
      const delta = Math.abs(((back.lon - lon + 540) % 360) - 180)
      expect(delta).toBeCloseTo(0, 9)
    }
  })

  it('normalises longitude into [-180, 180)', () => {
    // A dateline-centred dataset's right edge is lon 360 before wrapping.
    const opts: DatasetOverlayOptions = { lonOrigin: 180 }
    const lon = texelUvToLatLon({ u: 1, v: 0.5 }, opts).lon
    expect(lon).toBeGreaterThanOrEqual(-180)
    expect(lon).toBeLessThan(180)
  })
})

describe('lonSpanDegrees', () => {
  it('is a full turn for a global dataset, with or without a defaulted box', () => {
    expect(lonSpanDegrees()).toBe(360)
    expect(lonSpanDegrees({ boundingBox: { n: 90, s: -90, w: -180, e: 180 } })).toBe(360)
  })

  it('is the box width for a regional dataset', () => {
    expect(lonSpanDegrees({ boundingBox: { n: 85, s: 5, w: -175, e: -20 } })).toBe(155)
  })

  it('measures eastward through the antimeridian, not the long way round', () => {
    // w=150, e=-150 is a 60-degree box spanning the dateline, not a
    // 300-degree one spanning everything else. Reading it the other way
    // is exactly the bug the wrap arithmetic exists to prevent, so the
    // name says which of the two answers is correct.
    expect(lonSpanDegrees({ boundingBox: { n: 60, s: -60, w: 150, e: -150 } })).toBe(60)
  })
})

describe('a reading does not print digits the transport cannot carry', () => {
  // The live column-loading row spans 0 to 5e-4 over 256 codes, so one
  // luma step is about 1.96e-6. Three significant figures on a value of
  // 7e-5 renders "0.0000700" — resolution to 1e-7, on data quantised
  // fifty times more coarsely. The trailing digit is an artefact of the
  // divide, not a measurement, and it sits in the corner of the screen
  // next to a globe that looks authoritative.
  const STEP = 5e-4 / 255

  it('drops a digit finer than one luma step', () => {
    // 3 significant figures would render 0.0000734 — a final digit at
    // 1e-7 on a field quantised at ~2e-6.
    const shown = formatProbeReading({ value: 7.34e-5, units: 'kg m-2', noData: false, quantisationStep: STEP })
    expect(shown).toContain('0.000073')
    expect(shown).not.toContain('0.0000734')
  })

  it('keeps every digit the step does support', () => {
    // A coarse scale: 0..255 over 256 codes is a step of 1, so integers
    // are exactly what it can resolve.
    const shown = formatProbeReading({ value: 137, units: 'mg m-2', noData: false, quantisationStep: 1 })
    expect(shown).toContain('137')
  })

  it('still caps at three significant figures for a fine scale', () => {
    // A step far below the third digit must not license a fourth.
    const shown = formatProbeReading({ value: 1.23456, units: 'K', noData: false, quantisationStep: 1e-9 })
    expect(shown).toContain('1.23')
    expect(shown).not.toContain('1.2345')
  })

  it('formats at three significant figures when the step is not a usable number', () => {
    // readCode never makes one (the parser refuses vmin == vmax), but the
    // formatter does not divide by it or print it.
    const shown = formatProbeReading({ value: 7.34e-5, units: 'kg m-2', noData: false, quantisationStep: Number.NaN })
    expect(shown).toContain('0.0000734')
  })

  it('says no data regardless of the step', () => {
    expect(formatProbeReading({ value: 0, noData: true, quantisationStep: STEP })).toBeTruthy()
  })

  it('rounds the faint band\u2019s bound to the step, outward', () => {
    const shown = formatProbeReading({
      value: 0, units: 'kg m-2', noData: true, quantisationStep: STEP, faint: { bound: 2.35294e-5, side: 'below' },
    })
    expect(shown).toBe('less than 0.000024 kg m-2, not colored')
  })

  it('rounds a bound outward at three significant figures too, so "less than" stays true far from zero', () => {
    // vmin 1000, vmax 1100, cutoff 0.243: code 62 is the first drawn,
    // worth 1,024.31; codes under it reach about 1,024.1. Rounded to
    // nearest that read "less than 1,020", which is false.
    const r = probeDatasetValue(0, 0, fakeVideo(), fakeSampler(30), {
      colorScale: { ...SCALE, vmin: 1000, vmax: 1100, units: 'hPa', transparentRange: 0.243 },
    })
    expect(r?.faint?.bound).toBeCloseTo(1000 + (62 / 255) * 100, 9)
    expect(formatProbeReading(r!)).toBe('less than 1,030 hPa, not colored')
    // The falling side rounds down.
    const above: ProbeReading = { value: 0, units: 'hPa', noData: true, quantisationStep: 100 / 255, faint: { bound: 1075.69, side: 'above' } }
    expect(formatProbeReading(above)).toBe('more than 1,070 hPa, not colored')
    // A clipped end's bound (half a step inside: 1,024.11 and 1,024.51)
    // rounds away from the values it holds, at the step's place.
    expect(formatProbeReading({ value: 1024.31, units: 'hPa', noData: false, quantisationStep: 100 / 255, clipped: 'atLeast' }))
      .toBe('at least 1,024.1 hPa')
    expect(formatProbeReading({ value: 1024.31, units: 'hPa', noData: false, quantisationStep: 100 / 255, clipped: 'atMost' }))
      .toBe('at most 1,024.6 hPa')
  })
})

/**
 * A clipped end's printed bound, read back: on the true side of
 * `clippedBound` and within one step of it, on the scales the plan's own
 * examples use. Three significant figures would print "at least 309 K"
 * on a 250 to 310 K scale, under its neighbor's "310", and 1,099.8 hPa
 * as "1,100", which is false again.
 */
describe('a clipped end prints a bound that holds, within a step', () => {
  const scales: Array<[string, Partial<ColorScale>, string, string]> = [
    ['HRRR smoke, 0 to 100', { vmin: 0, vmax: 100 }, '', 'at least 99.8 u'],
    ['250 to 310 K', { vmin: 250, vmax: 310 }, 'at most 250.2 u, or no data', 'at least 309.8 u'],
    ['200 to 320 K', { vmin: 200, vmax: 320 }, 'at most 200.3 u, or no data', 'at least 319.7 u'],
    ['1000 to 1100 hPa', { vmin: 1000, vmax: 1100 }, 'at most 1,000.2 u, or no data', 'at least 1,099.8 u'],
    ['950 to 1000', { vmin: 950, vmax: 1000 }, 'at most 950.1 u, or no data', 'at least 999.9 u'],
    ['-10 to 30, band 12', { vmin: -10, vmax: 30, dataMinLuma: 12 }, 'at most -9.9 u', 'at least 29.9 u'],
    ['30 down to -10', { vmin: 30, vmax: -10 }, 'at least 29.9 u, or no data', 'at most -9.9 u'],
    ['0 to 0.0005', { vmin: 0, vmax: 5e-4 }, '', 'at least 0.000499 u'],
    ['0 to 4400', { vmin: 0, vmax: 4400 }, '', 'at least 4,390 u'],
  ]
  const parse = (said: string) =>
    Number(said.replace(/, or no data$/, '').replace(/^(at least|at most) /, '').replace(/ u$/, '').replace(/,/g, ''))
  for (const [name, over, bottomSaid, topSaid] of scales) {
    it(name, () => {
      const scale = { ...SCALE, transparentRange: undefined, units: 'u', ...over } as ColorScale
      const said: string[] = []
      for (const code of [scale.dataMinLuma ?? 0, 255]) {
        const r = probeDatasetValue(0, 0, fakeVideo(), fakeSampler(code), { colorScale: scale })!
        // A vmin of 0 on a rising scale is the quantity's floor, not clipped.
        if (!r.clipped) { said.push(''); continue }
        const bound = clippedBound(r)!
        const shown = formatProbeReading(r)
        said.push(shown)
        const printed = parse(shown)
        if (r.clipped === 'atLeast') {
          expect(printed).toBeLessThanOrEqual(bound)
          expect(printed).toBeGreaterThan(bound - r.quantisationStep)
        } else {
          expect(printed).toBeGreaterThanOrEqual(bound)
          expect(printed).toBeLessThan(bound + r.quantisationStep)
        }
      }
      expect(said).toEqual([bottomSaid, topSaid])
    })
  }
})

describe('a reading says what its code cannot', () => {
  const at = (over: Partial<ProbeReading>): ProbeReading => ({ value: 42, units: 'ug m-3', noData: false, quantisationStep: 1, ...over })

  it('says a clipped end is a floor or a ceiling half a step inside it, with its units', () => {
    // A step of 1: the end codes hold from 41.5 and up to -9.5.
    expect(formatProbeReading(at({ clipped: 'atLeast' }))).toBe('at least 41 ug m-3')
    expect(formatProbeReading(at({ clipped: 'atMost', value: -10 }))).toBe('at most -9 ug m-3')
    expect(formatProbeReading(at({ clipped: 'atLeast', units: undefined }))).toBe('at least 41')
    expect(formatProbeReading(at({ clipped: 'atLeast', quantisationStep: 0.1 }))).toBe('at least 41.9 ug m-3')
  })

  it('says data too faint to draw lies beyond the first value drawn, on the side the scale puts it', () => {
    expect(formatProbeReading(at({ noData: true, faint: { bound: 4.7, side: 'below' }, quantisationStep: 0.1 })))
      .toBe('less than 4.7 ug m-3, not colored')
    expect(formatProbeReading(at({ noData: true, faint: { bound: 95, side: 'above' } }))).toBe('more than 95 ug m-3, not colored')
  })

  it('adds "or no data" to whatever code 0 says when no band is declared', () => {
    expect(formatProbeReading(at({ value: -10, clipped: 'atMost', mayBeNoData: true }))).toBe('at most -9 ug m-3, or no data')
    expect(formatProbeReading(at({ value: 0, mayBeNoData: true }))).toBe('0 ug m-3, or no data')
    expect(formatProbeReading(at({ value: 0, mayBeNoData: true }), { compact: true })).toBe('0 ug m-3 or no data')
  })

  it('leaves a plain value plain', () => {
    expect(formatProbeReading(at({}))).toBe('42 ug m-3')
  })

  it('says the same in symbols for the headset\u2019s line, which cuts past about fourteen characters', () => {
    const compact = { compact: true }
    expect(formatProbeReading(at({ value: 100, clipped: 'atLeast', quantisationStep: 100 / 255 }), compact)).toBe('≥ 99.8 ug m-3')
    expect(formatProbeReading(at({ value: -10, clipped: 'atMost', quantisationStep: 40 / 255 }), compact)).toBe('≤ -9.9 ug m-3')
    expect(formatProbeReading(at({ noData: true, faint: { bound: 4.7, side: 'below' }, quantisationStep: 0.1 }), compact)).toBe('< 4.7 ug m-3')
    expect(formatProbeReading(at({ noData: true, faint: { bound: 95, side: 'above' } }), compact)).toBe('> 95 ug m-3')
    expect(formatProbeReading(at({}), compact)).toBe('42 ug m-3')
    expect(formatProbeReading(at({ noData: true }), compact)).toBe('No data')
  })
})

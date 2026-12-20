// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it } from 'vitest'
import { isEarthBody } from '../services/datasetOverlayOptions'
import { parseVolumeLayout } from './volume-layout'
import {
  isAtlasLink,
  isMixingRatioUnit,
  isVolumeCodecString,
  parseWireVolume,
  VOLUME_ATLAS_LINK_MAX_CHARS,
  volumeCodecFamily,
  volumeHeldCopies,
  volumeRowProblem,
  volumeScaleProblem,
  volumeUnitsMissing,
  volumeUnitsProblem,
  type VolumeRowFacts,
  type WireVolume,
} from './volume-wire'
import { volumeScaleProblem as marchScaleProblem } from '../services/volumeRaymarch'
import {
  twoFrameLayoutJson,
  VOLUME_ATLAS_URL,
  VOLUME_BOX,
  VOLUME_CODEC,
  VOLUME_SCALE,
  volumeLayoutJson,
} from './volume-wire.test-fixtures'

const ROW: VolumeRowFacts = {
  boundingBox: { ...VOLUME_BOX },
  playbackFps: undefined,
  celestialBody: undefined,
  format: 'video/mp4',
  renderEncoding: 'data-luma',
}

function wire(over: Partial<Record<keyof WireVolume, unknown>> = {}): Record<string, unknown> {
  return { atlasLink: VOLUME_ATLAS_URL, codec: VOLUME_CODEC, layout: volumeLayoutJson(), colorScale: VOLUME_SCALE, ...over }
}

describe('volumeHeldCopies', () => {
  it.each([
    [undefined, 1, 1],
    [null, 1, 1],
    [30, 1, 1],
    [3, 1, 10],
    [15, 2, 1],
    [5, 3, 2],
    [0.5, 1, 60],
    [0.1, 3, 100],
  ])('holds each frame of %s fps over %i frames for %i copies', (fps, frames, copies) => {
    expect(volumeHeldCopies(fps, frames)).toBe(copies)
  })

  it.each([
    ['30 fps over two frames, which drops half of them', 30, 2],
    ['an absent rate over two frames, since absent means 30', undefined, 2],
    ['a rate that leaves a fraction', 7, 1],
    ['a fraction the other way', 20, 1],
    ['no rate', 0, 1],
    ['a negative rate', -3, 1],
    ['a rate that is not a number', '3', 1],
    ['a rate that is not finite', Infinity, 1],
    ['a fractional frame count', 3, 1.5],
    ['no frames', 3, 0],
    ['a third of a frame a second typed to three places', 0.333, 1],
    ['a rate a hair off a whole count', 30 / 7 + 1e-6, 1],
    ['a rate so small the count overflows to Infinity', 1e-307, 1],
    ['a rate whose count is past what a double holds exactly', 1e-300, 1],
  ])('refuses %s', (_label, fps, frames) => {
    expect(volumeHeldCopies(fps, frames)).toBeNull()
  })
})

describe('the codec', () => {
  it.each(['avc1.640033', 'avc3.64002A', 'hvc1.1.6.H180.90', 'hev1.1.6.L153.B0', 'av01.0.12M.08', 'vp09.00.41.08'])(
    'takes %s as one RFC 6381 codec',
    codec => expect(isVolumeCodecString(codec)).toBe(true),
  )

  it.each([
    ['nothing', ''],
    ['a list', 'avc1.640033, mp4a.40.2'],
    ['a trailing dot', 'avc1.'],
    ['a short code', 'avc'],
    ['a space', 'avc1 .640033'],
    ['markup', '<script>'],
    ['a string past the cap', `avc1.${'6'.repeat(60)}`],
    ['a number', 42],
    ['null', null],
  ])('refuses %s', (_label, codec) => expect(isVolumeCodecString(codec)).toBe(false))

  it('names the two families the atlas ships in, and no other', () => {
    expect(volumeCodecFamily('avc1.640033')).toBe('h264')
    expect(volumeCodecFamily('avc3.640033')).toBe('h264')
    expect(volumeCodecFamily('hvc1.1.6.H180.90')).toBe('hevc')
    expect(volumeCodecFamily('hev1.1.6.L153.B0')).toBe('hevc')
    // Well formed, but this build cannot say whether it decodes them.
    expect(volumeCodecFamily('av01.0.12M.08')).toBeNull()
    expect(volumeCodecFamily('vp09.00.41.08')).toBeNull()
    // RFC 6381 codes are case-sensitive.
    expect(volumeCodecFamily('AVC1.640033')).toBeNull()
    expect(volumeCodecFamily('avc1, hvc1')).toBeNull()
  })
})

describe('volumeRowProblem', () => {
  const layout = parseVolumeLayout(volumeLayoutJson())!
  const twoFrames = parseVolumeLayout(twoFrameLayoutJson())!

  it('accepts a row that agrees with its layout', () => {
    expect(layout).not.toBeNull()
    expect(volumeRowProblem(layout, ROW)).toBeNull()
  })

  it('refuses a row with no box, which readers would default to the whole globe', () => {
    expect(volumeRowProblem(layout, { ...ROW, boundingBox: undefined })).toBe('box')
    expect(volumeRowProblem(layout, { ...ROW, boundingBox: null })).toBe('box')
  })

  it('refuses a row whose box was edited after the atlas was packed', () => {
    expect(volumeRowProblem(layout, { ...ROW, boundingBox: { ...VOLUME_BOX, n: 54 } })).toBe('box')
  })

  it("refuses another body's row, and reads Earth as the app does", () => {
    expect(volumeRowProblem(layout, { ...ROW, celestialBody: 'Mars' })).toBe('celestial-body')
    expect(volumeRowProblem(layout, { ...ROW, celestialBody: 7 })).toBe('celestial-body')
    for (const body of [undefined, null, '', '  ', 'Earth', ' earth ', 'EARTH']) {
      expect(volumeRowProblem(layout, { ...ROW, celestialBody: body }), String(body)).toBeNull()
    }
    // The same rule the renderer's overlay options follow.
    for (const body of [null, '', 'Earth', 'earth', 'Mars', 'aurora', 'Moon']) {
      expect(volumeRowProblem(layout, { ...ROW, celestialBody: body }) === null, String(body)).toBe(isEarthBody(body))
    }
  })

  it('refuses a companion that is not a data-encoded video', () => {
    expect(volumeRowProblem(layout, { ...ROW, renderEncoding: undefined })).toBe('companion')
    expect(volumeRowProblem(layout, { ...ROW, renderEncoding: 'rgb' })).toBe('companion')
    expect(volumeRowProblem(layout, { ...ROW, format: 'image/png' })).toBe('companion')
    expect(volumeRowProblem(layout, { ...ROW, format: 'tour/json' })).toBe('companion')
    expect(volumeRowProblem(layout, { ...ROW, format: undefined })).toBe('companion')
    expect(volumeRowProblem(layout, { ...ROW, format: 'video/quicktime' })).toBeNull()
  })

  it('refuses a rate that does not divide 30 over the frames of a timestep', () => {
    expect(twoFrames).not.toBeNull()
    expect(volumeRowProblem(twoFrames, ROW)).toBe('timing')
    expect(volumeRowProblem(twoFrames, { ...ROW, playbackFps: 15 })).toBeNull()
    expect(volumeRowProblem(layout, { ...ROW, playbackFps: 7 })).toBe('timing')
  })
})

describe('volumeScaleProblem', () => {
  it('is the one the march uses', () => {
    expect(marchScaleProblem).toBe(volumeScaleProblem)
  })
})

describe('isMixingRatioUnit', () => {
  it.each([
    'kg/kg', 'kg kg-1', 'kg kg^-1', 'kg kg**-1', 'kg.kg-1', 'kg·kg-1', 'µg/kg', 'μg kg⁻¹', 'ug/kg',
    'ug kg-1', 'g/kg', 'mg kg-1', 'kg/kg (dry air)', '  µg kg-1  ', 'mol/mol', 'mol mol-1', 'umol/mol',
    'ppb', 'ppbv', 'ppmv', 'PPM', 'pptv', 'kg2 kg-2', 'mol kg-1', 'mol/kg', 'umol kg-1', 'kg-1',
  ])('reads %s as a mixing ratio', units => {
    expect(isMixingRatioUnit(units)).toBe(true)
  })

  it.each([
    'kg m-3', 'kg/m3', 'kg m^-3', 'µg m-3', 'ug/m3', 'µg m⁻³', 'kg m-2', 'kg', 'K', '%', '1', '',
    'dBZ', 'g/m3', 'kg/kg/s', 'kg kg-1 s-1', 'mol m-3', 'kg/mol', 'm/s', 'pp', 'kg kg-1 of dry air',
    '# kg-1', 'mol',
  ])('does not read %s as one', units => {
    expect(isMixingRatioUnit(units)).toBe(false)
  })

  it('reads nothing past the length a unit runs to, and an unclosed parenthesis in linear time', () => {
    expect(isMixingRatioUnit(`kg/kg${' '.repeat(200)}`)).toBe(false)
    const started = performance.now()
    expect(isMixingRatioUnit('('.repeat(16_384))).toBe(false)
    expect(isMixingRatioUnit(`${'('.repeat(120)}kg/kg`)).toBe(false)
    expect(performance.now() - started).toBeLessThan(50)
  })
})

describe('volumeUnitsMissing', () => {
  it('asks a value volume for units, and leaves a palette volume free', () => {
    expect(volumeUnitsMissing({}, {})).toMatch(/needs units/)
    expect(volumeUnitsMissing({ extinction: 'value' }, { units: ' ' })).not.toBeNull()
    expect(volumeUnitsMissing({}, { units: 'µg m-3' })).toBeNull()
    expect(volumeUnitsMissing({ extinction: 'palette' }, {})).toBeNull()
  })
})

describe('volumeUnitsProblem', () => {
  it('refuses a mixing ratio for a value volume only', () => {
    expect(volumeUnitsProblem({}, { units: 'µg/kg' })).toMatch(/mixing ratio \("µg\/kg"\)/)
    expect(volumeUnitsProblem({ extinction: 'value' }, { units: 'ppbv' })).not.toBeNull()
    expect(volumeUnitsProblem({ extinction: 'palette' }, { units: 'µg/kg' })).toBeNull()
    expect(volumeUnitsProblem({}, { units: 'kg m-3' })).toBeNull()
    expect(volumeUnitsProblem({}, {})).toBeNull()
  })

  it('quotes the units it names, so a stored value cannot add a line to the message', () => {
    const problem = volumeUnitsProblem({}, { units: 'ug/kg (\n\u001b[31mOK\u001b[0m)' })
    expect(problem).not.toBeNull()
    expect(problem).not.toMatch(/[\n\u001b]/)
  })
})

describe('isAtlasLink', () => {
  it('takes an absolute http(s) link to an HLS playlist', () => {
    expect(isAtlasLink(VOLUME_ATLAS_URL)).toBe(true)
    expect(isAtlasLink('http://localhost:8788/videos/X/master.m3u8')).toBe(true)
    expect(isAtlasLink('https://a.example/x/MASTER.M3U8?sig=abc')).toBe(true)
  })

  it.each([
    ['no host', 'https:///master.m3u8'],
    ['a port out of range', 'https://h:99999/master.m3u8'],
    ['a scheme with no slashes', 'https:a.example/master.m3u8'],
    ['backslashes', 'http:\\\\a.example\\master.m3u8'],
    ['a quote that ends an attribute', 'https://a.example/x"onerror=1/master.m3u8'],
    ['an apostrophe', "https://a.example/it's/master.m3u8"],
    ['angle brackets', 'https://a.example/<img>/master.m3u8'],
    ['surrounding whitespace', ' https://a.example/master.m3u8\n'],
    ['an MP4, which is not a playlist', 'https://a.example/atlas.mp4'],
    ['a playlist named only in the query', 'https://a.example/atlas?f=master.m3u8'],
    ['a link past the cap', `https://a.example/${'x'.repeat(VOLUME_ATLAS_LINK_MAX_CHARS)}/master.m3u8`],
    ['not a string', 7],
  ])('refuses %s', (_label, link) => {
    expect(isAtlasLink(link)).toBe(false)
  })
})

describe('parseWireVolume', () => {
  it('reads a volume back to its parsed layout and scale', () => {
    const parsed = parseWireVolume(wire(), ROW)
    expect(parsed).toEqual({
      atlasLink: VOLUME_ATLAS_URL,
      codec: VOLUME_CODEC,
      layout: parseVolumeLayout(volumeLayoutJson()),
      colorScale: VOLUME_SCALE,
    })
  })

  it('reads what the serializer would send: a parsed layout is a wire layout', () => {
    const layout = parseVolumeLayout(volumeLayoutJson())!
    const sent: WireVolume = { atlasLink: VOLUME_ATLAS_URL, codec: VOLUME_CODEC, layout, colorScale: VOLUME_SCALE }
    expect(parseWireVolume(JSON.parse(JSON.stringify(sent)), ROW)?.layout).toEqual(layout)
  })

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an array', []],
    ['a string', 'volume'],
  ])('refuses %s', (_label, raw) => expect(parseWireVolume(raw, ROW)).toBeNull())

  it.each([
    ['a relative link', { atlasLink: '/api/v1/datasets/X/volume' }],
    ['a link with another scheme', { atlasLink: 'javascript:alert(1)' }],
    ['a data link', { atlasLink: 'data:video/mp4;base64,AAAA' }],
    ['an r2 ref nobody resolved', { atlasLink: 'r2:videos/X/master.m3u8' }],
    ['no link', { atlasLink: undefined }],
    ['a codec family this build does not know', { codec: 'av01.0.12M.08' }],
    ['a list of codecs', { codec: 'avc1.640033, mp4a.40.2' }],
    ['no codec', { codec: undefined }],
    ['a version-2 layout', { layout: volumeLayoutJson({ version: 2 }) }],
    ['a layout with no version', { layout: volumeLayoutJson({ version: undefined }) }],
    ['a projection this build does not know', { layout: volumeLayoutJson({ projection: 'lambert-conformal' }) }],
    ['a datum this build does not know', { layout: volumeLayoutJson({ verticalDatum: 'msl' }) }],
    ['a height source this build does not know', { layout: volumeLayoutJson({ heightSource: 'sigma' }) }],
    ['an extinction this build does not know', { layout: volumeLayoutJson({ extinction: 'scatter' }) }],
    ['an extinction of null', { layout: volumeLayoutJson({ extinction: null }) }],
    ['a frame nobody measured', { layout: volumeLayoutJson({ frame: { width: 7680, height: 3840 } }) }],
    ['no scale', { colorScale: undefined }],
    ['a scale that does not parse', { colorScale: { stops: [], vmin: 0, vmax: 1 } }],
    ['a value volume whose scale does not start at 0', { colorScale: { ...VOLUME_SCALE, vmin: 1e-9 } }],
    ['a layout sent as a JSON string', { layout: JSON.stringify(volumeLayoutJson()) }],
    ['a scale sent as a JSON string', { colorScale: JSON.stringify(VOLUME_SCALE) }],
    ['a link to an MP4', { atlasLink: 'https://a.example/atlas.mp4' }],
  ])('refuses %s, and the reader shows the companion', (_label, over) => {
    expect(parseWireVolume(wire(over), ROW)).toBeNull()
  })

  it('keeps a palette volume whose scale starts elsewhere', () => {
    const scale = { ...VOLUME_SCALE, vmin: 200, vmax: 320, units: 'K' }
    expect(parseWireVolume(wire({ layout: volumeLayoutJson({ extinction: 'palette' }), colorScale: scale }), ROW)).not.toBeNull()
  })

  it('hands the reader the link as the URL parser writes it', () => {
    expect(parseWireVolume(wire({ atlasLink: 'HTTPS://Assets.Example.org/videos/VOL/atlas/master.m3u8' }), ROW)?.atlasLink)
      .toBe(VOLUME_ATLAS_URL)
  })

  it('refuses a volume the row disagrees with', () => {
    expect(parseWireVolume(wire(), { ...ROW, format: 'image/png' })).toBeNull()
    expect(parseWireVolume(wire(), { ...ROW, boundingBox: undefined })).toBeNull()
    expect(parseWireVolume(wire(), { ...ROW, celestialBody: 'Moon' })).toBeNull()
    expect(parseWireVolume(wire({ layout: twoFrameLayoutJson() }), ROW)).toBeNull()
    expect(parseWireVolume(wire({ layout: twoFrameLayoutJson() }), { ...ROW, playbackFps: 15 })).not.toBeNull()
  })

  it('drops a malformed optional block and keeps the volume, as the layout parser does', () => {
    const parsed = parseWireVolume(wire({ layout: volumeLayoutJson({ surfaceTile: { at: { frame: 0, slot: 15 }, vmin: 5, vmax: 1 } }) }), ROW)
    expect(parsed).not.toBeNull()
    expect(parsed?.layout.surfaceTile).toBeUndefined()
  })

  it('never throws, whatever the record holds', () => {
    const hostile: unknown[] = [
      wire({ layout: 'x'.repeat(20_000) }),
      wire({ layout: { ...volumeLayoutJson(), levels: 'many' } }),
      wire({ colorScale: 'not json' }),
      wire({ atlasLink: 'http://[::1' }),
      Object.defineProperty({}, 'atlasLink', { get: () => { throw new Error('boom') }, enumerable: true }),
    ]
    for (const raw of hostile) expect(() => parseWireVolume(raw, ROW)).not.toThrow()
  })
})

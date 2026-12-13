// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for the publisher-API field validators.
 *
 * The validator surface is the system of record for the rules in
 * `CATALOG_PUBLISHING_TOOLS.md` "Validation rules" — mirroring it
 * here keeps the table and the runtime in lockstep when either
 * side changes.
 */

import { describe, expect, it } from 'vitest'
import {
  __internal,
  validateDraftCreate,
  validateDraftUpdate,
  validateMetadataAnnotations,
  type DatasetDraftBody,
  validateForPublish,
  validateTourDraft,
} from './validators'

describe('reserved category facets', () => {
  it.each(['__proto__', 'constructor'])('rejects %s at the writer boundary', facet => {
    expect(validateDraftUpdate({ categories: { [facet]: ['Ocean'] } }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ code: 'reserved' })]))
  })
})

describe('native timestamp ordering', () => {
  it.each([
    ['.0002Z', '.0001Z', true],
    ['.12Z', '.123Z', false],
    ['.123Z', '.12Z', true],
    ['Z', '.000Z', false],
    ['.000Z', 'Z', false],
    ['.1000Z', '.1Z', false],
  ])('orders %s to %s without losing precision', (start, end, reversed) => {
    const body = { start_time: `2026-09-12T00:00:00${start}`, end_time: `2026-09-12T00:00:00${end}` }
    for (const errors of [validateDraftUpdate(body), validateDraftCreate({ title: 'Dataset', format: 'image/png', ...body })]) {
      expect(errors.some(error => error.code === 'before_start')).toBe(reversed)
    }
  })
  it('does not add ordering errors to malformed or missing endpoints', () => {
    for (const start_time of ['garbage', '', undefined]) {
      expect(validateDraftUpdate({ start_time, end_time: '2026-09-12T00:00:00Z' }).some(error => error.code === 'before_start')).toBe(false)
    }
    expect(validateDraftUpdate({ start_time: '2026-09-12T00:00:00Z', end_time: 'garbage' })).toEqual([
      expect.objectContaining({ field: 'end_time', code: 'invalid_iso_date' }),
    ])
  })
})

describe('metadata annotations', () => {
  const draft = { title: 'A dataset', format: 'image/png' }
  const world = { n: 90, s: -90, w: -180, e: 180 }
  const regional = { n: 30, s: -20, w: 170, e: -170 }
  const represented: DatasetDraftBody = {
    temporal_semantics: 'represented', temporal_evidence: 'Observation timestamps in the source file.',
    start_time: '2024-02-29T00:00:00Z', end_time: '2024-03-01T00:00:00Z',
  }

  it('keeps legacy null/global-looking bounds and timestamps valid without inventing claims', () => {
    expect(validateDraftCreate({ ...draft, bounding_box: null })).toEqual([])
    expect(validateDraftCreate({ ...draft, bounding_box: world, start_time: '2026-01-01T00:00:00Z' })).toEqual([])
    expect(validateDraftCreate({ ...draft, bbox_provenance: null, temporal_semantics: null, resource_kind: null })).toEqual([])
  })

  for (const field of ['bbox_provenance', 'temporal_semantics', 'resource_kind'] as const) {
    it.each([false, 42, {}, [], '', 'bogus'])(`rejects invalid ${field}: %j`, value => {
      const body = { ...draft, [field]: value } as DatasetDraftBody
      for (const validate of [validateDraftCreate, validateDraftUpdate]) {
        expect(validate(body)).toEqual(expect.arrayContaining([
          expect.objectContaining({ field, code: typeof value === 'string' ? 'invalid_value' : 'invalid_type' }),
        ]))
      }
    })
  }

  for (const field of ['bbox_evidence', 'temporal_evidence'] as const) {
    it(`bounds ${field} and accepts null without coercing nonstrings`, () => {
      expect(validateDraftCreate({ ...draft, [field]: 'x'.repeat(2048) })).toEqual([])
      expect(validateDraftCreate({ ...draft, [field]: 'x'.repeat(2049) })).toContainEqual(expect.objectContaining({ field, code: 'too_long' }))
      for (const value of [1, false, {}, []]) {
        expect(validateDraftUpdate({ [field]: value } as DatasetDraftBody)).toContainEqual(expect.objectContaining({ field, code: 'invalid_type' }))
      }
      expect(validateDraftUpdate({ [field]: null })).toEqual([])
    })
  }

  it.each(['measured', 'imported', 'inferred'] as const)('requires complete finite bounds and evidence for %s', bbox_provenance => {
    const claim = { ...draft, bbox_provenance, bbox_evidence: 'Source inventory', bounding_box: regional }
    expect(validateDraftCreate(claim)).toEqual([])
    expect(validateDraftCreate({ ...claim, bounding_box: null })).not.toEqual([])
    expect(validateDraftCreate({ ...claim, bounding_box: { ...regional, n: NaN } })).not.toEqual([])
    expect(validateDraftCreate({ ...claim, bbox_evidence: ' \n\t' })).toContainEqual(expect.objectContaining({ field: 'bbox_evidence', code: 'required' }))
    expect(validateDraftCreate({ ...claim, bbox_evidence: null })).not.toEqual([])
  })

  it('accepts declared_global only for complete exact world bounds plus evidence', () => {
    const claim: DatasetDraftBody = { ...draft, bbox_provenance: 'declared_global', bbox_evidence: 'Curator confirmed global domain', bounding_box: world }
    expect(validateDraftCreate(claim)).toEqual([])
    for (const bounding_box of [null, regional, { ...world, n: 89.999 }, { ...world, w: 180, e: -180 }, { n: 90 }]) {
      expect(validateDraftCreate({ ...claim, bounding_box } as DatasetDraftBody)).not.toEqual([])
    }
    expect(validateDraftCreate({ ...claim, bbox_evidence: '' })).not.toEqual([])
  })

  it('accepts represented intervals and equal-endpoint instants, including equivalent fractional formatting', () => {
    expect(validateDraftCreate({ ...draft, ...represented })).toEqual([])
    expect(validateDraftCreate({ ...draft, ...represented, end_time: represented.start_time })).toEqual([])
    expect(validateDraftCreate({ ...draft, ...represented, start_time: '2024-02-29T00:00:00Z', end_time: '2024-02-29T00:00:00.000Z' })).toEqual([])
  })

  it.each([
    undefined, null, '', '2023-02-29T00:00:00Z', '2024-02-30T00:00:00Z',
    '2024-02-29T24:00:00Z', '2024-13-01T00:00:00Z', '2024-02-29',
    '2024-02-29T00:00:60Z', '2024-02-29T00:00:00+00:00',
  ])('rejects missing or invalid represented endpoint %j', value => {
    expect(validateDraftCreate({ ...draft, ...represented, start_time: value })).not.toEqual([])
    expect(validateDraftCreate({ ...draft, ...represented, end_time: value })).not.toEqual([])
  })

  it('rejects reversed represented intervals, schedule-only claims, and missing evidence', () => {
    expect(validateDraftCreate({ ...draft, ...represented, end_time: '2024-02-28T00:00:00Z' })).not.toEqual([])
    expect(validateDraftCreate({ ...draft, temporal_semantics: 'represented', period: 'P1D', temporal_evidence: 'Daily schedule' })).not.toEqual([])
    expect(validateDraftCreate({ ...draft, ...represented, temporal_evidence: ' ' })).not.toEqual([])
    expect(validateDraftCreate({ ...draft, ...represented, start_time: '2024-02-29T00:00:00.0002Z', end_time: '2024-02-29T00:00:00.0001Z' })).not.toEqual([])
  })

  it.each(['unknown', 'publication', 'schedule'] as const)('does not impose represented-time requirements on %s', temporal_semantics => {
    expect(validateDraftCreate({ ...draft, temporal_semantics, period: 'P1D' })).toEqual([])
  })

  it.each(['unknown', 'product', 'presentation'] as const)('accepts explicit resource_kind %s independently of format', resource_kind => {
    expect(validateDraftCreate({ ...draft, resource_kind })).toEqual([])
  })

  it('defers PATCH claim dependencies to merged validation', () => {
    expect(validateDraftUpdate({ bbox_provenance: 'measured' })).toEqual([])
    expect(validateDraftUpdate({ temporal_semantics: 'represented' })).toEqual([])
    expect(validateMetadataAnnotations({ bbox_provenance: 'measured' })).not.toEqual([])
    expect(validateMetadataAnnotations({ temporal_semantics: 'represented' })).not.toEqual([])
  })
})

describe('hasControlChars', () => {
  it('allows ordinary text and ws (HT/LF/CR)', () => {
    expect(__internal.hasControlChars('Hello, world!')).toBe(false)
    expect(__internal.hasControlChars('one\ttab\nnewline\rcr')).toBe(false)
  })
  it('rejects strings containing C0 control or DEL', () => {
    expect(__internal.hasControlChars('null\x00byte')).toBe(true)
    expect(__internal.hasControlChars('\x07bell')).toBe(true)
    expect(__internal.hasControlChars('escape\x1b[1m')).toBe(true)
    expect(__internal.hasControlChars('del\x7f')).toBe(true)
  })
})

describe('looksLikeUrl', () => {
  it('accepts http(s)', () => {
    expect(__internal.looksLikeUrl('https://example.com')).toBe(true)
    expect(__internal.looksLikeUrl('http://example.com:8080/path?q=1')).toBe(true)
  })
  it('rejects bare strings, ftp, and javascript: pseudo-URLs', () => {
    expect(__internal.looksLikeUrl('not a url')).toBe(false)
    expect(__internal.looksLikeUrl('ftp://example.com')).toBe(false)
    expect(__internal.looksLikeUrl('javascript:alert(1)')).toBe(false)
  })
})

describe('deriveSlug', () => {
  it('lowercases, hyphenates, and trims', () => {
    expect(__internal.deriveSlug('Hurricane Helene 2024')).toBe('hurricane-helene-2024')
    expect(__internal.deriveSlug('  --Polar--  Vortex--  ')).toBe('polar-vortex')
  })

  it('prefixes `dataset-` when the title leads with a digit (1d/J)', () => {
    // The 1d SOS bulk import surfaced this — drafts can omit `slug`,
    // so the publisher API derives one later from the title via
    // `deriveSlug`. The fix is here so the auto-derived slug is
    // always publish-ready, even when the title starts with a digit
    // (the validator's SLUG_RE requires a leading [a-z]).
    expect(__internal.deriveSlug('360 Media - National Marine Sanctuaries'))
      .toBe('dataset-360-media-national-marine-sanctuaries')
    expect(__internal.deriveSlug('120 Years of Earthquakes'))
      .toBe('dataset-120-years-of-earthquakes')
  })

  it('falls back to `dataset` when the title contains no slug-able chars', () => {
    expect(__internal.deriveSlug('---')).toBe('dataset')
    expect(__internal.deriveSlug('   ')).toBe('dataset')
  })

  it('respects the 64-char cap even with the dataset- prefix', () => {
    const slug = __internal.deriveSlug('9' + 'a'.repeat(80))
    expect(slug.length).toBeLessThanOrEqual(64)
    expect(slug.startsWith('dataset-')).toBe(true)
    expect(slug.endsWith('-')).toBe(false)
  })
})

describe('validateDraftCreate', () => {
  it('flags missing title and format', () => {
    const errors = validateDraftCreate({})
    const codes = errors.map(e => `${e.field}:${e.code}`)
    expect(codes).toContain('title:required')
    expect(codes).toContain('format:required')
  })

  it('rejects too-short and too-long titles', () => {
    expect(validateDraftCreate({ title: 'ab', format: 'video/mp4' }).map(e => e.code)).toContain(
      'too_short',
    )
    expect(
      validateDraftCreate({ title: 'a'.repeat(201), format: 'video/mp4' }).map(e => e.code),
    ).toContain('too_long')
  })

  it('bounds a title with the spaces around it, which the 200-character rule does not count', () => {
    // Stored as sent, so a padded title could reach the size of a row.
    const padded = 'Smoke' + ' '.repeat(1100)
    for (const errors of [validateDraftCreate({ title: padded, format: 'video/mp4' }), validateDraftUpdate({ title: padded })]) {
      expect(errors).toContainEqual(expect.objectContaining({ field: 'title', code: 'too_long' }))
    }
    // \v and \f are whitespace to trim() but control characters, refused
    // wherever they are.
    expect(validateDraftUpdate({ title: 'Smoke\v' })).toContainEqual(expect.objectContaining({ field: 'title', code: 'invalid_characters' }))
    expect(validateDraftUpdate({ title: '\fSmoke' })).toContainEqual(expect.objectContaining({ field: 'title', code: 'invalid_characters' }))
    // A title with a few stray spaces is still fine.
    expect(validateDraftUpdate({ title: '  Smoke  ' })).toEqual([])
    expect(validateDraftUpdate({ title: 'Smoke' + ' '.repeat(1019) })).toEqual([])
  })

  it('accepts a valid minimal payload', () => {
    expect(validateDraftCreate({ title: 'Hello world', format: 'video/mp4' })).toEqual([])
  })

  it('rejects an unknown format', () => {
    const errs = validateDraftCreate({ title: 'Hi there', format: 'video/avi' })
    expect(errs.some(e => e.field === 'format' && e.code === 'invalid_value')).toBe(true)
  })

  it('rejects malformed and reserved slugs', () => {
    expect(
      validateDraftCreate({ title: 'A title', format: 'video/mp4', slug: 'BAD SLUG' }).map(
        e => e.code,
      ),
    ).toContain('invalid_format')
    expect(
      validateDraftCreate({ title: 'A title', format: 'video/mp4', slug: 'admin' }).map(
        e => e.code,
      ),
    ).toContain('reserved')
  })

  it('rejects an unsafe abstract', () => {
    const errs = validateDraftCreate({
      title: 'A title',
      format: 'video/mp4',
      abstract: '<script>alert(1)</script>',
    })
    expect(errs.some(e => e.field === 'abstract' && e.code === 'unsafe_html')).toBe(true)
  })

  it('bounds category facet names and their number', () => {
    // A facet name too large for D1 failed the decorations write after
    // the row had changed, so the change landed with no audit row.
    for (const facet of ['F'.repeat(81), '', 'Theme\u0000']) {
      expect(validateDraftUpdate({ categories: { [facet]: ['x'] } })).toContainEqual(
        expect.objectContaining({ field: 'categories', code: 'invalid_facet' }),
      )
    }
    // Refused names are reported once, however many there are.
    const bad = validateDraftUpdate({ categories: { ['F'.repeat(81)]: [], ['G'.repeat(90)]: [], '': [] } })
    expect(bad.filter(e => e.code === 'invalid_facet')).toHaveLength(1)
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`Facet ${i}`, []]))
    expect(validateDraftUpdate({ categories: many })).toEqual([
      expect.objectContaining({ field: 'categories', code: 'too_many_facets' }),
    ])
    expect(validateDraftUpdate({ categories: Object.fromEntries(Object.entries(many).slice(0, 32)) })).toEqual([])
    expect(validateDraftUpdate({ categories: { ['F'.repeat(80)]: ['x'], Theme: [] } })).toEqual([])
  })

  it('caps categories at 6 entries', () => {
    const errs = validateDraftCreate({
      title: 'A title',
      format: 'video/mp4',
      categories: { Theme: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] },
    })
    expect(errs.some(e => e.field === 'categories' && e.code === 'too_many')).toBe(true)
  })

  it('flags invalid time range orientation', () => {
    const errs = validateDraftCreate({
      title: 'A title',
      format: 'video/mp4',
      start_time: '2026-02-01T00:00:00.000Z',
      end_time: '2026-01-01T00:00:00.000Z',
    })
    expect(errs.some(e => e.field === 'end_time' && e.code === 'before_start')).toBe(true)
  })

  it('accepts a legacy_id under 100 chars for bulk-imported rows', () => {
    expect(
      validateDraftCreate({
        title: 'Hurricane Helene',
        format: 'video/mp4',
        legacy_id: 'INTERNAL_SOS_768',
      }),
    ).toEqual([])
  })

  it('rejects an over-long legacy_id', () => {
    const errs = validateDraftCreate({
      title: 'Color table row',
      format: 'video/mp4',
      legacy_id: 'L'.repeat(101),
    })
    expect(errs.some(e => e.field === 'legacy_id' && e.code === 'too_long')).toBe(true)
  })

  it('rejects an empty / whitespace-only legacy_id (1d/O)', () => {
    // Pre-1d/O an empty string slipped past the createDataset 409
    // pre-check (which truthy-checks `body.legacy_id`) and only
    // failed at the SQLite UNIQUE-index level — opaque to the CLI.
    // Validator-level rejection keeps the mutation layer's
    // truthy-check honest.
    const empty = validateDraftCreate({ title: 'Color table row', format: 'video/mp4', legacy_id: '' })
    expect(empty.some(e => e.field === 'legacy_id' && e.code === 'too_short')).toBe(true)
    const ws = validateDraftCreate({ title: 'Color table row', format: 'video/mp4', legacy_id: '   ' })
    expect(ws.some(e => e.field === 'legacy_id' && e.code === 'too_short')).toBe(true)
  })

  it('accepts color_table_ref and bounds it at 1024 chars (3b/A)', () => {
    expect(
      validateDraftCreate({
        title: 'Color table row',
        format: 'video/mp4',
        color_table_ref: 'https://example.org/color.png',
      }),
    ).toEqual([])
    const errs = validateDraftCreate({
      title: 'Color table row',
      format: 'video/mp4',
      color_table_ref: 'x'.repeat(2000),
    })
    expect(errs.some(e => e.field === 'color_table_ref' && e.code === 'too_long')).toBe(true)
  })

  it('accepts well-formed JSON probing_info (3b/A) + typed bounding_box (3d/A)', () => {
    // probing_info still persists as JSON-stringified text (the
    // structured-rendering work is deferred — caller does the
    // stringify). bounding_box is the Phase 3d typed replacement
    // for the legacy `bounding_variables` JSON string.
    const probing = JSON.stringify({
      units: 'psu',
      minVal: 20,
      maxVal: 38,
      minPos: { x: 45, y: 99, XUnits: 'Pixels', YUnits: 'Pixels' },
      maxPos: { x: 277, y: 99, XUnits: 'Pixels', YUnits: 'Pixels' },
    })
    expect(
      validateDraftCreate({
        title: 'Color table row',
        format: 'video/mp4',
        probing_info: probing,
        bounding_box: { n: 52.621, s: 21.1381, w: -134.099, e: -60.9016 },
      }),
    ).toEqual([])
  })

  it('rejects malformed-JSON probing_info', () => {
    // Catch operator hand-edits or unstringified raw objects before
    // they hit D1 — the serializer parses these on read and
    // otherwise would silently drop them.
    expect(
      validateDraftCreate({
        title: 'Color table row',
        format: 'video/mp4',
        probing_info: 'not json {',
      }).some(e => e.field === 'probing_info' && e.code === 'invalid_json'),
    ).toBe(true)
  })

  it('caps probing_info length at 4096 chars', () => {
    // Length-cap belt-and-braces — even valid JSON shouldn't bloat
    // the row. The real-world payloads are <300 chars; the cap is
    // generous.
    const oversize = JSON.stringify({ blob: 'x'.repeat(5000) })
    expect(
      validateDraftCreate({
        title: 'Color table row',
        format: 'video/mp4',
        probing_info: oversize,
      }).some(e => e.field === 'probing_info' && e.code === 'too_long'),
    ).toBe(true)
  })

  it('rejects out-of-range bounding_box corners (3d/A)', () => {
    // Latitude (n, s) must be in [-90, 90]; longitude (w, e) in
    // [-180, 180]. Each violation pinpoints the specific sub-field
    // so the publisher API's 400 response is actionable.
    const errs = validateDraftCreate({
      title: 'Bad bbox',
      format: 'video/mp4',
      bounding_box: { n: 100, s: -91, w: -200, e: 999 },
    })
    expect(errs.some(e => e.field === 'bounding_box.n' && e.code === 'invalid_value')).toBe(true)
    expect(errs.some(e => e.field === 'bounding_box.s' && e.code === 'invalid_value')).toBe(true)
    expect(errs.some(e => e.field === 'bounding_box.w' && e.code === 'invalid_value')).toBe(true)
    expect(errs.some(e => e.field === 'bounding_box.e' && e.code === 'invalid_value')).toBe(true)
  })

  it('rejects bounding_box where n < s (flipped latitude box)', () => {
    const errs = validateDraftCreate({
      title: 'Flipped bbox',
      format: 'video/mp4',
      bounding_box: { n: -10, s: 10, w: -10, e: 10 },
    })
    expect(errs.some(e => e.field === 'bounding_box' && e.code === 'invalid_value')).toBe(true)
  })

  it('accepts antimeridian-crossing bounding_box (w > e is valid for Pacific boxes)', () => {
    // Boxes that wrap the antimeridian have w > e on purpose —
    // e.g. a Pacific window from w=170 to e=-170. The validator
    // must not reject this; the SPA's projection handles the wrap.
    expect(
      validateDraftCreate({
        title: 'Pacific bbox',
        format: 'video/mp4',
        bounding_box: { n: 50, s: -50, w: 170, e: -170 },
      }),
    ).toEqual([])
  })

  it('rejects non-finite bounding_box corners', () => {
    const errs = validateDraftCreate({
      title: 'NaN bbox',
      format: 'video/mp4',
      bounding_box: { n: NaN, s: 0, w: 0, e: 10 } as unknown as { n: number; s: number; w: number; e: number },
    })
    expect(errs.some(e => e.field === 'bounding_box.n' && e.code === 'invalid_type')).toBe(true)
  })

  it('validates 3d non-Earth metadata (celestial_body / radius_mi / lon_origin / is_flipped_in_y)', () => {
    // Happy path — all four populated with realistic values.
    expect(
      validateDraftCreate({
        title: 'Mars dataset',
        format: 'image/png',
        celestial_body: 'Mars',
        radius_mi: 2106.1,
        lon_origin: 180,
        is_flipped_in_y: true,
      }),
    ).toEqual([])

    // celestial_body too long (>64 chars)
    expect(
      validateDraftCreate({
        title: 'Long body',
        format: 'image/png',
        celestial_body: 'x'.repeat(65),
      }).some(e => e.field === 'celestial_body' && e.code === 'too_long'),
    ).toBe(true)

    // radius_mi non-positive
    expect(
      validateDraftCreate({
        title: 'Bad radius',
        format: 'image/png',
        radius_mi: -1,
      }).some(e => e.field === 'radius_mi' && e.code === 'invalid_value'),
    ).toBe(true)

    // radius_mi non-finite
    expect(
      validateDraftCreate({
        title: 'Inf radius',
        format: 'image/png',
        radius_mi: Infinity as unknown as number,
      }).some(e => e.field === 'radius_mi' && e.code === 'invalid_type'),
    ).toBe(true)

    // lon_origin out of range
    expect(
      validateDraftCreate({
        title: 'Bad lon',
        format: 'image/png',
        lon_origin: 200,
      }).some(e => e.field === 'lon_origin' && e.code === 'invalid_value'),
    ).toBe(true)

    // is_flipped_in_y wrong type
    expect(
      validateDraftCreate({
        title: 'Bad flip',
        format: 'image/png',
        is_flipped_in_y: 'yes' as unknown as boolean,
      }).some(e => e.field === 'is_flipped_in_y' && e.code === 'invalid_type'),
    ).toBe(true)

    // is_flipped_in_y null is accepted (clears the column on UPDATE)
    expect(
      validateDraftCreate({
        title: 'Clear flip',
        format: 'image/png',
        is_flipped_in_y: null,
      }),
    ).toEqual([])
  })
})

describe('weight', () => {
  // `{"weight":1e999}` parses to Infinity, and was stored as is: the
  // catalog then sorted by a non-number and the signed feed could not
  // carry the row. `null` hit the NOT NULL column as a 500.
  const weightErrors = (weight: unknown) =>
    validateDraftUpdate({ weight } as never).filter(e => e.field === 'weight').map(e => e.code)

  it('accepts whole numbers, including negative ones and the SOS default', () => {
    expect(weightErrors(10)).toEqual([])
    expect(weightErrors(0)).toEqual([])
    expect(weightErrors(-5)).toEqual([])
    expect(weightErrors(undefined)).toEqual([])
  })

  it('refuses what is not a whole number', () => {
    for (const bad of [JSON.parse('1e999'), -Infinity, Number.NaN, 1.5, '10', null]) {
      expect(weightErrors(bad)).toEqual(['invalid_type'])
    }
  })

  it('refuses a weight past the loose bound, either side', () => {
    expect(weightErrors(1_000_001)).toEqual(['invalid_value'])
    expect(weightErrors(1_000_000)).toEqual([])
    expect(weightErrors(-1_000_001)).toEqual(['invalid_value'])
    expect(weightErrors(-1_000_000)).toEqual([])
    // A whole number, so out of range rather than the wrong type.
    expect(weightErrors(1e20)).toEqual(['invalid_value'])
  })

  it('is checked on create as well as update', () => {
    const errs = validateDraftCreate({ title: 'Hello world', format: 'video/mp4', weight: JSON.parse('1e999') })
    expect(errs.some(e => e.field === 'weight' && e.code === 'invalid_type')).toBe(true)
  })
})

describe('validateDraftUpdate', () => {
  it('treats every field as optional', () => {
    expect(validateDraftUpdate({})).toEqual([])
  })
  it('still rejects malformed fields when present', () => {
    const errs = validateDraftUpdate({ slug: 'BadSlug', visibility: 'maybe' })
    expect(errs.some(e => e.field === 'slug')).toBe(true)
    expect(errs.some(e => e.field === 'visibility')).toBe(true)
  })
})

describe('validateForPublish', () => {
  it('requires title, slug, format, data_ref, visibility, and license', () => {
    const errs = validateForPublish({})
    const fields = new Set(errs.map(e => e.field))
    expect(fields).toContain('title')
    expect(fields).toContain('slug')
    expect(fields).toContain('format')
    expect(fields).toContain('data_ref')
    expect(fields).toContain('visibility')
    expect(fields).toContain('license')
  })

  it('passes when all required fields are set', () => {
    expect(
      validateForPublish({
        title: 'My dataset',
        slug: 'my-dataset',
        format: 'video/mp4',
        data_ref: 'vimeo:1234567',
        visibility: 'public',
        license_spdx: 'CC-BY-4.0',
      }),
    ).toEqual([])
  })

  it('accepts license_statement as a license fallback', () => {
    expect(
      validateForPublish({
        title: 'My dataset',
        slug: 'my-dataset',
        format: 'video/mp4',
        data_ref: 'vimeo:1234567',
        visibility: 'public',
        license_statement: 'All rights reserved by NOAA.',
      }),
    ).toEqual([])
  })
})

describe('validateTourDraft', () => {
  it('requires a title', () => {
    expect(validateTourDraft({}).map(e => e.field)).toContain('title')
  })
  it('accepts a minimal valid body', () => {
    expect(validateTourDraft({ title: 'My tour' })).toEqual([])
  })
})

describe('validateRenderEncoding (data-encoded video)', () => {
  const STOPS = [
    { t: 0, rgba: [0, 0, 0, 0] },
    { t: 1, rgba: [255, 255, 255, 255] },
  ]
  const scale = (over: Record<string, unknown> = {}): string =>
    JSON.stringify({ stops: STOPS, vmin: 0, vmax: 100, units: 'mg m-2', ...over })
  const base = { title: 'Smoke', format: 'video/mp4' }

  it('accepts a well-formed encoding + sidecar pair', () => {
    expect(
      validateDraftCreate({ ...base, render_encoding: 'data-luma', color_scale: scale() }),
    ).toEqual([])
  })

  it('leaves a legacy body — neither field set — untouched', () => {
    // The backwards-compatibility contract: an absent pair is not
    // an error, it is every dataset published so far.
    expect(validateDraftCreate(base)).toEqual([])
    expect(validateDraftUpdate({})).toEqual([])
  })

  it('rejects an unknown encoding', () => {
    expect(
      validateDraftCreate({ ...base, render_encoding: 'data-rgb', color_scale: scale() }).some(
        e => e.field === 'render_encoding' && e.code === 'invalid_value',
      ),
    ).toBe(true)
  })

  it('rejects each half of the pair without the other', () => {
    // 'data-luma' with no sidecar renders as raw grayscale…
    expect(
      validateDraftCreate({ ...base, render_encoding: 'data-luma' }).some(
        e => e.field === 'color_scale' && e.code === 'invalid_value',
      ),
    ).toBe(true)
    // …and a sidecar with no encoding is silently ignored.
    expect(
      validateDraftCreate({ ...base, color_scale: scale() }).some(
        e => e.field === 'render_encoding' && e.code === 'invalid_value',
      ),
    ).toBe(true)
  })

  it.each([
    ['unparseable JSON', '{nope'],
    ['a single stop', JSON.stringify({ stops: [STOPS[0]], vmin: 0, vmax: 1 })],
    ['a zero-width range', JSON.stringify({ stops: STOPS, vmin: 7, vmax: 7 })],
    ['a non-finite bound', JSON.stringify({ stops: STOPS, vmin: 0, vmax: null })],
  ])('rejects a sidecar with %s', (_label, color_scale) => {
    // Stricter than the neighbouring probing_info check, which only
    // asks for parseable JSON — this one decides pixel colours.
    expect(
      validateDraftCreate({ ...base, render_encoding: 'data-luma', color_scale }).some(
        e => e.field === 'color_scale',
      ),
    ).toBe(true)
  })

  it('rejects an over-long sidecar', () => {
    const huge = JSON.stringify({ stops: STOPS, vmin: 0, vmax: 1, units: 'x'.repeat(20_000) })
    expect(
      validateDraftCreate({ ...base, render_encoding: 'data-luma', color_scale: huge }).some(
        e => e.field === 'color_scale' && e.code === 'too_long',
      ),
    ).toBe(true)
  })

  it('allows an update to clear the pair back to a picture', () => {
    expect(validateDraftUpdate({ render_encoding: null, color_scale: null })).toEqual([])
  })

  it.each([
    ['a non-integer dataMinLuma', scale({ dataMinLuma: 11.5 })],
    ['a dataMinLuma past the 8-bit range', scale({ dataMinLuma: 255 })],
    ['a dataMinLuma that disagrees with transparentRange',
      scale({ dataMinLuma: 12, transparentRange: 0.2 })],
  ])('refuses %s at write time', (_label, color_scale) => {
    // The band decides what number every texel reports, so a sidecar
    // that gets it wrong must not reach a viewer to be discovered
    // there. `parseColorScale` fails closed and this inherits it.
    expect(
      validateDraftCreate({ ...base, render_encoding: 'data-luma', color_scale }).some(
        e => e.field === 'color_scale' && e.code === 'invalid_value',
      ),
    ).toBe(true)
  })

  it('round-trips a well-formed nodata band', () => {
    expect(
      validateDraftCreate({
        ...base,
        render_encoding: 'data-luma',
        color_scale: scale({ dataMinLuma: 12, transparentRange: 12 / 256 }),
      }),
    ).toEqual([])
  })
})

describe('playback_fps', () => {
  // Rejected rather than coerced. The transcode already falls back to
  // the default for a non-positive value, so a 0 would have produced an
  // accepted write that silently did not take effect — the form still
  // showing 0 while the video played at 30.
  const fps = (v: unknown) =>
    validateDraftUpdate({ playback_fps: v } as never).filter(e => e.field === 'playback_fps')

  it('accepts the sub-1 range, which is the useful one', () => {
    // 0.5 holds each frame two seconds — the point of the REAL column.
    for (const v of [0.25, 0.5, 1, 2, 30]) expect(fps(v)).toEqual([])
  })

  it('accepts null and absence as "use the catalog default"', () => {
    expect(fps(null)).toEqual([])
    expect(validateDraftUpdate({}).filter(e => e.field === 'playback_fps')).toEqual([])
  })

  it('rejects zero and negatives instead of silently defaulting', () => {
    for (const v of [0, -1, -0.5]) {
      expect(fps(v).map(e => e.code), `${v}`).toContain('invalid_value')
    }
  })

  it('rejects a rate above the output frame rate', () => {
    // Above 30 the `-r 30` on each rendition drops the extra source
    // frames rather than playing them faster, so the value would not
    // mean what it says.
    expect(fps(60).map(e => e.code)).toContain('invalid_value')
  })

  it('rejects non-finite and non-numeric values', () => {
    for (const v of [NaN, Infinity, '2', {}]) {
      expect(fps(v).map(e => e.code), String(v)).toContain('invalid_type')
    }
  })
})

describe('auxiliary asset references', () => {
  const draft = { title: 'Dataset', format: 'image/png' }
  const FIELDS = ['thumbnail_ref', 'legend_ref', 'caption_ref', 'color_table_ref'] as const

  it('accepts r2: keys and http(s) URLs, and leaves blanks alone', () => {
    for (const field of FIELDS) {
      for (const value of [
        'r2:datasets/01HXYZ/by-digest/sha256/' + 'a'.repeat(64) + '/legend.png',
        'r2:datasets/01HXYZ/legend.png',
        'https://d3sik7mbbzunjo.cloudfront.net/land/drought/colorbar-drought.png',
        'http://example.org/legacy/thumb.jpg',
        'https://example.org/a.png?v=2&size=large',
        // ERDDAP legends carry a literal `|`, which `new URL` keeps.
        // A Wikimedia file name can carry `'`; it is served as %27.
        "https://upload.wikimedia.org/wikipedia/commons/a/Earth's_City_Lights.jpg",
        'https://coastwatch.pfeg.noaa.gov/erddap/griddap/x.png?analysed_sst&.vars=longitude|latitude|time&.legend=Only',
        '',
        null,
        undefined,
      ]) {
        expect(validateDraftCreate({ ...draft, [field]: value }), `${field}=${value}`).toEqual([])
        expect(validateDraftUpdate({ [field]: value }), `${field}=${value}`).toEqual([])
      }
    }
  })

  it('refuses anything that would break out of an attribute or run as a URL', () => {
    for (const field of FIELDS) {
      for (const value of [
        'x" onerror="alert(1)',
        "https://example.org/a.png' onerror='alert(1)",
        'https://example.org/a.png" onerror="alert(1)',
        'https://example.org/<script>',
        'https://example.org/a b.png',
        'javascript:alert(1)',
        'data:image/svg+xml,<svg onload=alert(1)>',
        'r2:../other/legend.png',
        'r2:datasets//legend.png',
        'r2:datasets/x/legend.png"',
        'r2:',
        // The URL parser repairs these; the served form would drop them.
        'https:example.org/a.png',
        'https:/example.org/a.png',
        '/relative/legend.png',
        'https://example.org/a.png\u0000',
      ]) {
        for (const errors of [validateDraftCreate({ ...draft, [field]: value }), validateDraftUpdate({ [field]: value })]) {
          expect(errors, `${field}=${value}`).toContainEqual(expect.objectContaining({ field, code: 'invalid_ref' }))
        }
      }
      expect(validateDraftUpdate({ [field]: 'https://example.org/' + 'a'.repeat(1024) })).toContainEqual(
        expect.objectContaining({ field, code: 'too_long' }),
      )
      expect(validateDraftUpdate({ [field]: 42 } as never)).toContainEqual(
        expect.objectContaining({ field, code: 'invalid_type' }),
      )
    }
  })

  it('holds a stored ref to the rule when the dataset is published', () => {
    const publishable = {
      title: 'Dataset', slug: 'a-dataset', format: 'image/png', data_ref: 'r2:datasets/x/a.png',
      visibility: 'public', license_spdx: 'CC0-1.0', abstract: 'An abstract.',
    }
    expect(validateForPublish({ ...publishable, legend_ref: 'r2:datasets/x/legend.png' })
      .filter(e => e.field.endsWith('_ref'))).toEqual([])
    expect(validateForPublish({ ...publishable, legend_ref: 'x" onerror="alert(1)' })).toContainEqual(
      expect.objectContaining({ field: 'legend_ref', code: 'invalid_ref' }),
    )
  })

  it('holds a tour thumbnail to the same rule', () => {
    expect(validateTourDraft({ title: 'Tour', thumbnail_ref: 'r2:tours/01HXYZ/thumbnail.jpg' })).toEqual([])
    expect(validateTourDraft({ title: 'Tour', thumbnail_ref: 'javascript:alert(1)' })).toContainEqual(
      expect.objectContaining({ field: 'thumbnail_ref', code: 'invalid_ref' }),
    )
  })
})

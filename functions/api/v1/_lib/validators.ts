// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Field-level validators for the publisher-API write paths.
 *
 * Mirrors the table in `CATALOG_PUBLISHING_TOOLS.md` "Validation
 * rules". Inline rather than `ajv` because the rule set is small,
 * bounded, and benefits from being read alongside the doc — the
 * single source of truth is the table the doc maintains, and a
 * 200-line file that mirrors it row-for-row is easier to audit than
 * a JSON schema indirection.
 *
 * Two validation tiers correspond to the doc's "Required-vs-
 * recommended split":
 *   - `validateDraftCreate` / `validateDraftUpdate` accept a partial
 *     body — only title and format are required to persist a draft.
 *   - `validateForPublish` is the stricter check the publish handler
 *     runs before stamping `published_at`. Adds slug, data_ref,
 *     visibility, license; matches Phase-3's full required set.
 *
 * Returns are an array of `ValidationError` objects — empty array
 * means "ok, write it". The publisher API surfaces errors as
 * `{ errors: [{ field, code, message }] }` per the doc.
 */

import {
  COLOR_SCALE_MAX_CHARS,
  parseColorScale,
  RENDER_ENCODING_DATA_LUMA,
} from '../../../../src/types/color-scale'
import { parseVolumeLayout, VOLUME_LAYOUT_MAX_CHARS } from '../../../../src/types/volume-layout'
import { isAtlasLink, isVolumeCodecString, volumeCodecFamily } from '../../../../src/types/volume-wire'

const RESERVED_SLUGS = new Set([
  'api',
  'publish',
  'assets',
  'tours',
  'well-known',
  'admin',
])

const VISIBILITY_VALUES = new Set(['public', 'federated', 'restricted', 'private'])
export const FORMAT_VALUES: ReadonlySet<string> = new Set([
  'video/mp4',
  'image/png',
  'image/jpeg',
  'image/webp',
  'tour/json',
])

export const SLUG_RE = /^[a-z][a-z0-9-]{2,63}$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

export type BboxProvenance = 'unknown' | 'measured' | 'declared_global' | 'imported' | 'inferred'
export type TemporalSemantics = 'unknown' | 'represented' | 'publication' | 'schedule'
export type ResourceKind = 'unknown' | 'product' | 'presentation'

const BBOX_PROVENANCE_VALUES = new Set(['unknown', 'measured', 'declared_global', 'imported', 'inferred'])
const TEMPORAL_SEMANTICS_VALUES = new Set(['unknown', 'represented', 'publication', 'schedule'])
const RESOURCE_KIND_VALUES = new Set(['unknown', 'product', 'presentation'])

export interface ValidationError {
  field: string
  code: string
  message: string
}

export interface DatasetDraftBody {
  title?: string
  slug?: string
  abstract?: string
  organization?: string
  format?: string
  data_ref?: string
  thumbnail_ref?: string
  legend_ref?: string
  caption_ref?: string
  /** Fourth auxiliary-asset URL: the color ramp used for
   * interactive probing. Same shape rules as the other `_ref`
   * fields (clipped to 1024 chars). Phase 3b restores this from
   * the SOS `colorTableLink` field. */
  color_table_ref?: string
  /** JSON-stringified probing metadata (pixel coords → data
   * value mapping). The validator accepts the *stringified* form
   * — callers JSON.stringify before sending. Bound on length so
   * a malformed blob can't bloat the column. */
  probing_info?: string
  /** Geographic bounding box (NSWE in degrees) for the dataset's
   * spatial extent. Phase 3d replaced the 3b `bounding_variables`
   * JSON string with this typed object. Validation: n/s in
   * [-90, 90], w/e in [-180, 180], n >= s. */
  bounding_box?: { n: number; s: number; w: number; e: number } | null
  /** Optional assertions. Null resets enums to unknown; omission preserves
   * them on PATCH unless the underlying bounds/time change. Evidence is
   * curator/source text, not a trusted or fetched URL. */
  bbox_provenance?: BboxProvenance | null
  bbox_evidence?: string | null
  temporal_semantics?: TemporalSemantics | null
  temporal_evidence?: string | null
  resource_kind?: ResourceKind | null
  /** Celestial body the dataset visualises. Free-form string
   * (Earth / Mars / Moon / Sun / …) bounded to 64 chars. NULL /
   * empty == Earth. */
  celestial_body?: string
  /** Radius of the celestial body in miles. Pair with
   * `celestial_body` for non-Earth datasets. Must be a positive
   * finite number. */
  radius_mi?: number
  /** Globe longitude rotation reference in degrees, [-180, 180]. */
  lon_origin?: number
  /** Image Y-axis flip flag for inverted-Y imagery. `null`
   * clears the column on UPDATE; omission leaves it untouched. */
  is_flipped_in_y?: boolean | null
  /** How the frames encode their pixels — `'data-luma'`, or `null`
   * to clear the column on UPDATE. Omission leaves it untouched,
   * and an absent value means the dataset is a picture. */
  render_encoding?: string | null
  /** JSON sidecar (palette + scale) for data-encoded datasets. */
  color_scale?: string | null
  /** Source frames per second for an image-sequence encode — each
   *  frame is held 1/playback_fps seconds. Null clears the column on
   *  UPDATE; absent leaves it untouched. Independent of the
   *  data-encoded pair above: a picture published as a frame
   *  sequence wants a readable speed too. */
  playback_fps?: number | null
  /** A 3D volume beside the 2D companion the dataset's video is
   *  (`docs/protocol/VOLUME.md`, migration 0063): the atlas asset as
   *  `r2:<key>` or `url:<http(s) URL>` of an HLS master playlist, its
   *  RFC 6381 codec, and the `VolumeLayout` and the volume's own
   *  `ColorScale`, each JSON-stringified as `color_scale` is. Each is
   *  checked on its own at every write (`validateVolumeFields`); the
   *  four together, against the row, when the dataset is published or
   *  a published one is edited (`volume-publish.ts`). `null` clears a
   *  column on UPDATE; omission leaves it untouched. */
  volume_ref?: string | null
  volume_codec?: string | null
  volume_layout?: string | null
  volume_color_scale?: string | null
  website_link?: string
  start_time?: string | null
  end_time?: string | null
  period?: string | null
  weight?: number
  visibility?: string
  is_hidden?: boolean
  run_tour_on_load?: string
  license_spdx?: string
  license_url?: string
  license_statement?: string
  attribution_text?: string
  rights_holder?: string
  doi?: string
  citation_text?: string
  categories?: Record<string, string[]>
  keywords?: string[]
  tags?: string[]
  /**
   * Idempotency key for bulk-imported rows. Phase 1d's
   * `terraviz import-snapshot` sets this from the SOS snapshot's
   * internal id (e.g. `INTERNAL_SOS_768`). NULL on rows the
   * publisher created by hand.
   */
  legacy_id?: string
  /**
   * The dataset's data notice (`docs/DATA_DISCLAIMER_PLAN.md`): a
   * library entry's id, or `'none'` for an explicit "No notice"
   * (notice ids are server-minted ULIDs, so `'none'` is never one).
   * `null` means no assigned notice, as a read returns it: it takes
   * an assigned notice off (recorded as "No notice") and otherwise
   * changes nothing, so a row read and sent back unchanged keeps an
   * undecided dataset undecided. Omission leaves the choice as it is,
   * which on create is undecided. Checked for shape here; whether the
   * id names an entry is the mutation's to check.
   */
  data_notice_id?: string | null
}

/**
 * Every field a dataset draft body can carry. A key not listed here is
 * ignored by create and update, so the update's audit row records
 * only these: recording the body's own keys let a caller pad the
 * request with enough junk keys to make the audit row too large to
 * write, with the change itself still committed.
 */
export const DATASET_DRAFT_FIELDS = [
  'title', 'slug', 'abstract', 'organization', 'format', 'data_ref',
  'thumbnail_ref', 'legend_ref', 'caption_ref', 'color_table_ref',
  'probing_info', 'bounding_box', 'bbox_provenance', 'bbox_evidence',
  'temporal_semantics', 'temporal_evidence', 'resource_kind',
  'celestial_body', 'radius_mi', 'lon_origin', 'is_flipped_in_y',
  'render_encoding', 'color_scale', 'playback_fps',
  'volume_ref', 'volume_codec', 'volume_layout', 'volume_color_scale', 'website_link',
  'start_time', 'end_time', 'period', 'weight', 'visibility', 'is_hidden',
  'run_tour_on_load', 'license_spdx', 'license_url', 'license_statement',
  'attribution_text', 'rights_holder', 'doi', 'citation_text',
  'categories', 'keywords', 'tags', 'legacy_id', 'data_notice_id',
] as const satisfies readonly (keyof DatasetDraftBody)[]

/** Fails to compile when a field is added to `DatasetDraftBody`
 *  without being listed in `DATASET_DRAFT_FIELDS`. A constraint rather
 *  than a value, since an empty array is assignable to every array
 *  type and so would check nothing. */
type AssertNoneMissing<T extends never> = T
type _DraftFieldsAreExhaustive = AssertNoneMissing<
  Exclude<keyof DatasetDraftBody, (typeof DATASET_DRAFT_FIELDS)[number]>
>

const DRAFT_FIELD_SET: ReadonlySet<string> = new Set(DATASET_DRAFT_FIELDS)

/**
 * The fields a body names, as an audit row records them: the
 * recognised keys, sorted, and how many others the body carried
 * (ignored by the write, and counted rather than listed so the row
 * stays bounded whatever the body holds).
 */
export function auditedDraftFields(body: Record<string, unknown>): { fields: string[]; ignoredFields?: number } {
  const keys = Object.keys(body)
  const fields = keys.filter(key => DRAFT_FIELD_SET.has(key)).sort()
  const ignored = keys.length - fields.length
  return ignored ? { fields, ignoredFields: ignored } : { fields }
}

/**
 * What the publish rule reads besides the row (`validateForPublish`):
 * how many entries the node's data-notice library holds, and what a
 * visitor reaching the row would be shown. `publishDataset` reads them
 * (`readPublishNoticeState`); the validator stays pure.
 */
export interface PublishNoticeContext {
  libraryCount: number
  /** As the read path resolves the row, and counting only an entry a
   *  reader can draw: `notice`, one it can (the row's own, or the
   *  default an undecided row shows); `none`, the row is decided "No
   *  notice"; `nothing`, the row is undecided and shows nothing, the
   *  node showing no default or one a reader cannot draw; and
   *  `unreadable`, the row's own entry is one a reader cannot draw
   *  (`noticeId`). */
  shows: 'notice' | 'none' | 'nothing' | 'unreadable'
  noticeId?: string
}

export interface TourDraftBody {
  title?: string
  slug?: string
  description?: string
  tour_json_ref?: string
  thumbnail_ref?: string
  visibility?: string
}

function err(field: string, code: string, message: string): ValidationError {
  return { field, code, message }
}

function hasControlChars(s: string): boolean {
  // Disallow C0 controls except CR (\x0D), LF (\x0A), and HT
  // (\x09), plus DEL (\x7F). Written as explicit `\xHH` escapes
  // (rather than embedded raw control bytes) for two reasons:
  //   • CodeQL's "overly permissive regular expression range" rule
  //     can't always tell from raw bytes that a `\x00-\x08` span is
  //     intentional; spelling the bounds out hex-by-hex makes the
  //     classification obvious and silences alert #21.
  //   • A future editor that visualises the file with non-printables
  //     hidden won't accidentally widen the range.
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(s)
}

export function looksLikeUrl(s: string): boolean {
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Turn a title into a default slug. The publisher can override.
 *
 * The slug must satisfy `SLUG_RE` (`/^[a-z][a-z0-9-]{2,63}$/`) —
 * a lowercase-letter lead, 3-64 chars total. Titles that start
 * with a digit (e.g. "360 Media — National Marine Sanctuaries",
 * "120 Years of Earthquakes") would otherwise produce an invalid
 * digit-leading slug and trip `validateForPublish` at flip-to-
 * published time, even though `validateDraftCreate` accepted the
 * row. The Phase-1d SOS bulk import surfaced exactly this case;
 * the fix is to fall back to a `dataset-` prefix when the leading
 * character of the derived slug isn't a letter.
 */
export function deriveSlug(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/^-+|-+$/g, '')
  if (!base) return 'dataset'
  if (!/^[a-z]/.test(base)) {
    // Reserve room for the `dataset-` prefix within the 64-char cap.
    return `dataset-${base}`.slice(0, 64).replace(/-+$/, '')
  }
  return base
}

/** The most a title may be with the whitespace around it, which the
 *  200-character rule does not count. The title is stored as sent, so
 *  without this a title padded with spaces could reach the size of a
 *  row (found in review, where it made an audit row too large to
 *  write). Generous enough that no title a person types reaches it. */
const TITLE_RAW_MAX = 1024

function validateTitle(title: unknown, errors: ValidationError[]): void {
  if (typeof title !== 'string') {
    errors.push(err('title', 'required', 'Title is required.'))
    return
  }
  const trimmed = title.trim()
  if (trimmed.length < 3) {
    errors.push(err('title', 'too_short', 'Title must be at least 3 characters.'))
  } else if (trimmed.length > 200) {
    errors.push(err('title', 'too_long', 'Title must be at most 200 characters.'))
  } else if (title.length > TITLE_RAW_MAX) {
    errors.push(err('title', 'too_long', `Title must be at most ${TITLE_RAW_MAX} characters with the spaces around it.`))
  }
  // The whole title, not the trimmed one: `trim()` takes \v and \f as
  // whitespace, so a title padded with them passed while each one
  // grows six-fold in an audit row's JSON (found in review).
  if (hasControlChars(title)) {
    errors.push(err('title', 'invalid_characters', 'Title contains control characters.'))
  }
}

function validateSlug(slug: unknown, errors: ValidationError[], required: boolean): void {
  if (slug == null || slug === '') {
    if (required) errors.push(err('slug', 'required', 'Slug is required.'))
    return
  }
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    errors.push(
      err(
        'slug',
        'invalid_format',
        'Slug must match /^[a-z][a-z0-9-]{2,63}$/.',
      ),
    )
    return
  }
  if (RESERVED_SLUGS.has(slug)) {
    errors.push(err('slug', 'reserved', `Slug "${slug}" is reserved.`))
  }
}

function validateAbstract(abstract: unknown, errors: ValidationError[]): void {
  if (abstract == null) return
  if (typeof abstract !== 'string') {
    errors.push(err('abstract', 'invalid_type', 'Abstract must be a string.'))
    return
  }
  if (abstract.length > 8000) {
    errors.push(err('abstract', 'too_long', 'Abstract must be at most 8000 characters.'))
  }
  // Lightweight script-tag rejection. The portal's markdown
  // pipeline applies a stricter allow-list at render time; this
  // catches the obvious injection at the API edge.
  if (/<\s*script\b/i.test(abstract)) {
    errors.push(err('abstract', 'unsafe_html', 'Abstract may not contain raw script tags.'))
  }
}

function validateFormat(format: unknown, errors: ValidationError[], required: boolean): void {
  if (format == null) {
    if (required) errors.push(err('format', 'required', 'Format is required.'))
    return
  }
  if (typeof format !== 'string' || !FORMAT_VALUES.has(format)) {
    errors.push(
      err('format', 'invalid_value', `Format must be one of: ${[...FORMAT_VALUES].join(', ')}.`),
    )
  }
}

function validateVisibility(
  visibility: unknown,
  errors: ValidationError[],
  required: boolean,
): void {
  if (visibility == null) {
    if (required) errors.push(err('visibility', 'required', 'Visibility is required.'))
    return
  }
  if (typeof visibility !== 'string' || !VISIBILITY_VALUES.has(visibility)) {
    errors.push(
      err(
        'visibility',
        'invalid_value',
        `Visibility must be one of: ${[...VISIBILITY_VALUES].join(', ')}.`,
      ),
    )
  }
}

function validateOptionalString(
  field: string,
  value: unknown,
  maxLen: number,
  errors: ValidationError[],
): void {
  if (value == null) return
  if (typeof value !== 'string') {
    errors.push(err(field, 'invalid_type', `${field} must be a string.`))
    return
  }
  if (value.length > maxLen) {
    errors.push(err(field, 'too_long', `${field} must be at most ${maxLen} characters.`))
  }
}

/**
 * legacy_id has tighter rules than the generic optional-string set:
 * empty / whitespace-only values bypass the createDataset 409
 * pre-check (which truthy-checks `body.legacy_id`) and would later
 * fail as an opaque SQLite UNIQUE-constraint error on the second
 * row that lands as ''. Reject blanks at the validator edge so the
 * mutation layer never sees them.
 */
function validateLegacyId(value: unknown, errors: ValidationError[]): void {
  if (value == null) return
  if (typeof value !== 'string') {
    errors.push(err('legacy_id', 'invalid_type', 'legacy_id must be a string.'))
    return
  }
  if (value.trim().length === 0) {
    errors.push(
      err('legacy_id', 'too_short', 'legacy_id may not be empty or whitespace-only.'),
    )
    return
  }
  if (value.length > 100) {
    errors.push(err('legacy_id', 'too_long', 'legacy_id must be at most 100 characters.'))
  }
}

function validateUrlField(field: string, value: unknown, errors: ValidationError[]): void {
  if (value == null || value === '') return
  if (typeof value !== 'string' || !looksLikeUrl(value)) {
    errors.push(err(field, 'invalid_url', `${field} must be a well-formed http(s) URL.`))
  }
}

/** An `r2:` key as every server and CLI path mints one
 *  (`datasets/<ULID>/…`): segments of letters, digits, `.`, `_` and
 *  `-`, none empty. `.` and `..` segments are refused separately. */
const R2_REF_KEY_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/

/** Characters refused in a stored ref because they could end the
 *  attribute or tag a client writes it into: whitespace, double quote,
 *  angle brackets, backtick and backslash. The serializer holds served
 *  links to the same set (`toServableLink`), so a ref that saves is a
 *  ref that is served; a single quote is allowed (a Wikimedia file name
 *  can carry one) and served percent-encoded. `| ^ { }` are allowed:
 *  real URLs carry them (an ERDDAP legend's
 *  `.vars=longitude|latitude|sst`), and none can break out of an
 *  escaped, quoted attribute. */
const NOT_IN_A_URL_RE = /[\s"<>`\\]/

/** Whether a value is an `r2:` reference or an http(s) URL a client can
 *  safely write into markup, within `maxLen` characters. */
export function isValidAssetRef(value: string, maxLen = 1024): boolean {
  if (value.length > maxLen || hasControlChars(value) || NOT_IN_A_URL_RE.test(value)) return false
  if (value.startsWith('r2:')) {
    const key = value.slice('r2:'.length)
    return R2_REF_KEY_RE.test(key) && !key.split('/').some(s => s === '.' || s === '..')
  }
  // A literal `http://` or `https://`: the URL parser repairs
  // `https:example.org/a.png`, which the served form would then drop.
  return /^https?:\/\//i.test(value) && looksLikeUrl(value)
}

/**
 * An auxiliary asset reference (`thumbnail_ref`, `legend_ref`,
 * `caption_ref`): `r2:<key>`, or an http(s) URL. Those are the two
 * shapes `resolveAssetRef` understands; anything else it passes to the
 * client verbatim, where it is written into the info panel's markup.
 * `http:` stays allowed because the form re-sends a stored value on
 * every save, and a rule stricter than what is stored would block
 * unrelated edits.
 */
export function validateAssetRef(field: string, value: unknown, errors: ValidationError[]): void {
  if (value == null || value === '') return
  if (typeof value !== 'string') {
    errors.push(err(field, 'invalid_type', `${field} must be a string.`))
    return
  }
  if (value.length > 1024) {
    errors.push(err(field, 'too_long', `${field} must be at most 1024 characters.`))
    return
  }
  if (!isValidAssetRef(value)) {
    errors.push(err(
      field,
      'invalid_ref',
      `${field} must be an r2: reference or an http(s) URL starting http:// or https://, with no spaces, double quotes, angle brackets, backticks or backslashes (percent-encode them).`,
    ))
  }
}

/**
 * Validate a JSON-stringified blob column. Used for Phase 3b's
 * `probing_info` — arrives as a plain string on the wire (caller
 * does the JSON.stringify) but must parse as well-formed JSON
 * before D1 accepts it, so the serializer's `JSON.parse` on read
 * never throws. Length-capped to keep a runaway blob from
 * bloating the row.
 */
function validateJsonStringField(
  field: string,
  value: unknown,
  maxLen: number,
  errors: ValidationError[],
): void {
  if (value == null || value === '') return
  if (typeof value !== 'string') {
    errors.push(err(field, 'invalid_type', `${field} must be a JSON-stringified string.`))
    return
  }
  if (value.length > maxLen) {
    errors.push(err(field, 'too_long', `${field} must be at most ${maxLen} characters.`))
    return
  }
  try {
    JSON.parse(value)
  } catch {
    errors.push(err(field, 'invalid_json', `${field} must be a JSON-stringified value.`))
  }
}

/**
 * Validate the typed `bounding_box: { n, s, w, e }` field. Phase 3d.
 *
 *   - Each corner must be a finite number.
 *   - Latitudes (n, s) in [-90, 90]; longitudes (w, e) in [-180, 180].
 *   - n must be >= s (a box where the "north" edge sits south of
 *     the "south" edge is malformed; the SPA's regional projection
 *     would silently flip it).
 *   - w may be > e (antimeridian-crossing boxes are valid — e.g.
 *     a Pacific box can have w=170, e=-170; the SPA wraps).
 *
 * Each violation produces a distinct `invalid_value` error
 * pinpointing the offending sub-field so the publisher API's
 * 400 response tells the caller exactly which corner is wrong.
 */
function validateBoundingBox(value: unknown, errors: ValidationError[]): void {
  if (value == null) return
  if (typeof value !== 'object' || Array.isArray(value)) {
    errors.push(err('bounding_box', 'invalid_type', 'bounding_box must be an object { n, s, w, e }.'))
    return
  }
  const v = value as Record<string, unknown>
  const corners: Array<['n' | 's' | 'w' | 'e', number, number]> = [
    ['n', -90, 90],
    ['s', -90, 90],
    ['w', -180, 180],
    ['e', -180, 180],
  ]
  const nums: Partial<Record<'n' | 's' | 'w' | 'e', number>> = {}
  for (const [key, min, max] of corners) {
    const raw = v[key]
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      errors.push(
        err(`bounding_box.${key}`, 'invalid_type', `bounding_box.${key} must be a finite number.`),
      )
      continue
    }
    if (raw < min || raw > max) {
      errors.push(
        err(
          `bounding_box.${key}`,
          'invalid_value',
          `bounding_box.${key} must be in [${min}, ${max}] (got ${raw}).`,
        ),
      )
      continue
    }
    nums[key] = raw
  }
  if (nums.n !== undefined && nums.s !== undefined && nums.n < nums.s) {
    errors.push(
      err(
        'bounding_box',
        'invalid_value',
        `bounding_box.n must be >= bounding_box.s (got n=${nums.n}, s=${nums.s}).`,
      ),
    )
  }
}

/**
 * Validate `render_encoding` and its `color_scale` sidecar.
 *
 * Stricter than the neighbouring `probing_info` check, which only
 * asks for parseable JSON under a length cap. `probing_info` is
 * documentation of an SOS payload that nothing renders; `color_scale`
 * decides what colour every pixel of a published dataset is and what
 * number the globe reports under the cursor, so a malformed one has
 * to be refused at write time rather than discovered by a viewer.
 *
 * The pairing is enforced in both directions: `data-luma` without a
 * sidecar renders as raw grayscale, and a sidecar without `data-luma`
 * is silently ignored — both are almost certainly a publishing
 * mistake, so both are errors.
 */
function validateRenderEncoding(
  encoding: unknown,
  colorScale: unknown,
  errors: ValidationError[],
): void {
  const hasEncoding = encoding != null && encoding !== ''
  if (hasEncoding) {
    if (typeof encoding !== 'string') {
      errors.push(err('render_encoding', 'invalid_type', 'render_encoding must be a string.'))
      return
    }
    if (encoding !== RENDER_ENCODING_DATA_LUMA) {
      errors.push(
        err(
          'render_encoding',
          'invalid_value',
          `render_encoding must be '${RENDER_ENCODING_DATA_LUMA}' (got '${encoding}').`,
        ),
      )
      return
    }
  }

  const hasScale = colorScale != null && colorScale !== ''
  if (hasScale) {
    if (typeof colorScale !== 'string') {
      errors.push(
        err(
          'color_scale',
          'invalid_type',
          'color_scale must be a JSON-stringified object (palette stops + scale), sent as a string.',
        ),
      )
      return
    }
    if (colorScale.length > COLOR_SCALE_MAX_CHARS) {
      errors.push(
        err('color_scale', 'too_long', `color_scale must be at most ${COLOR_SCALE_MAX_CHARS} characters.`),
      )
      return
    }
    if (parseColorScale(colorScale) === null) {
      errors.push(
        err(
          'color_scale',
          'invalid_value',
          'color_scale must be a JSON object with >= 2 palette stops ' +
            '({ t, rgba }, in any order — they are sorted on parse) and ' +
            'finite, distinct vmin / vmax. An optional dataMinLuma must be ' +
            'an integer in 0..254, and must agree with transparentRange ' +
            'about where data starts when both are given.',
        ),
      )
      return
    }
  }

  if (hasEncoding && !hasScale) {
    errors.push(
      err(
        'color_scale',
        'invalid_value',
        `color_scale is required when render_encoding is '${RENDER_ENCODING_DATA_LUMA}' — ` +
          'without it the frames render as raw grayscale.',
      ),
    )
  }
  if (hasScale && !hasEncoding) {
    errors.push(
      err(
        'render_encoding',
        'invalid_value',
        `render_encoding must be '${RENDER_ENCODING_DATA_LUMA}' when color_scale is set; ` +
          'otherwise the sidecar is ignored.',
      ),
    )
  }
}

/** Longest `volume_ref` stored, as for every other ref column. An
 *  `r2:` ref resolves to the public base and the key, and a `url:` one
 *  to its URL, both well inside the atlas link's own cap
 *  (`VOLUME_ATLAS_LINK_MAX_CHARS`, 2,048). */
export const VOLUME_REF_MAX_CHARS = 1024

/**
 * Whether a value is a `volume_ref` this node stores: `r2:<key>` under
 * `isValidAssetRef`'s key rules, or `url:` and an atlas link
 * (`isAtlasLink`), each naming an HLS master playlist (`.m3u8`), the
 * only atlas there is (`docs/protocol/VOLUME.md` §The atlas). Another
 * scheme, a `vimeo:` or `stream:` above all, delivers an ABR ladder,
 * and a different rung moves every tile.
 *
 * A `url:` link with a user name or password is refused, though a
 * reader takes one: `https://node.example@elsewhere.example/a.m3u8`
 * reads as one host and loads from another, which is a trap for
 * whoever reviews the draft, and credentials have no place in a link
 * served to every reader. `http:` stays allowed, as for every other
 * ref, since a node on a local network serves over it.
 */
export function isVolumeRef(value: string): boolean {
  if (value.length > VOLUME_REF_MAX_CHARS) return false
  if (value.startsWith('r2:')) return isValidAssetRef(value) && /\.m3u8$/i.test(value)
  if (value.startsWith('url:')) {
    const link = value.slice('url:'.length)
    if (!isAtlasLink(link)) return false
    const url = new URL(link)
    return url.username === '' && url.password === ''
  }
  return false
}

/** The layout's optional members the parser drops when they are
 *  malformed rather than refusing the layout (`parseVolumeLayout`). */
const DROPPABLE_LAYOUT_MEMBERS = ['surfaceTile', 'pressure', 'nearSurface', 'defaultExaggeration'] as const

/**
 * The volume's four columns, each on its own: its type, its cap, and
 * that it parses. Whether they agree with each other and with the row
 * is the publish check's (`volume-publish.ts`), since a draft is built
 * a field at a time; this only keeps out what could never be right.
 *
 * A layout member the parser would drop is refused here: a malformed
 * `pressure` block, say, parses to a layout without one, so the volume
 * would publish without what its producer sent, and nobody would be
 * told. Unknown members are not checked, as the parser ignores them.
 */
export function validateVolumeFields(body: DatasetDraftBody, errors: ValidationError[]): void {
  const ref: unknown = body.volume_ref
  if (ref != null && ref !== '') {
    if (typeof ref !== 'string') {
      errors.push(err('volume_ref', 'invalid_type', 'volume_ref must be a string.'))
    } else if (ref.length > VOLUME_REF_MAX_CHARS) {
      errors.push(err('volume_ref', 'too_long', `volume_ref must be at most ${VOLUME_REF_MAX_CHARS} characters.`))
    } else if (!isVolumeRef(ref)) {
      errors.push(err(
        'volume_ref',
        'invalid_ref',
        'volume_ref must be r2:<key> or url:<http(s) URL> of an HLS master playlist (a path ending .m3u8), ' +
          'with no user name or password, spaces, quotes, angle brackets, backticks or backslashes. Another ' +
          'scheme delivers an adaptive ladder, and a different rung moves every tile.',
      ))
    }
  }

  const codec: unknown = body.volume_codec
  if (codec != null && codec !== '') {
    if (typeof codec !== 'string') {
      errors.push(err('volume_codec', 'invalid_type', 'volume_codec must be a string.'))
    } else if (!isVolumeCodecString(codec)) {
      errors.push(err(
        'volume_codec',
        'invalid_value',
        'volume_codec must be one codec as RFC 6381 writes it, the form of an HLS CODECS attribute ' +
          '(avc1.640033), at most 64 characters. A list is not one codec.',
      ))
    } else if (volumeCodecFamily(codec) === null) {
      // The serializer serves any family, so a peer's newer one is
      // additive; but a volume this node's own viewers cannot decode
      // would never be drawn here, so the node does not accept one.
      errors.push(err(
        'volume_codec',
        'unsupported',
        `volume_codec ${codec} is not H.264 (avc1, avc3) or HEVC (hvc1, hev1), the families this node's viewers decode.`,
      ))
    }
  }

  const layout: unknown = body.volume_layout
  if (layout != null && layout !== '') {
    if (typeof layout !== 'string') {
      errors.push(err('volume_layout', 'invalid_type', 'volume_layout must be a JSON-stringified object, sent as a string.'))
    } else if (layout.length > VOLUME_LAYOUT_MAX_CHARS) {
      errors.push(err('volume_layout', 'too_long', `volume_layout must be at most ${VOLUME_LAYOUT_MAX_CHARS} characters.`))
    } else {
      const parsed = parseVolumeLayout(layout)
      if (!parsed) {
        errors.push(err(
          'volume_layout',
          'invalid_value',
          'volume_layout must be a version-1 VolumeLayout that parses: the rules are in docs/protocol/VOLUME.md ' +
            '(a measured frame size, a 64-aligned tile pitch with gutters of at least 8, ascending heights ' +
            'interleaved across the frames, no two tiles in one slot, and a header when a timestep spans frames).',
        ))
      } else if (JSON.stringify(parsed).length > VOLUME_LAYOUT_MAX_CHARS) {
        // What is served is the parse, which can be longer than the
        // text (an exponent written out in full), and the serializer
        // measures it again.
        errors.push(err('volume_layout', 'too_long', `volume_layout must be at most ${VOLUME_LAYOUT_MAX_CHARS} characters as served.`))
      } else {
        // null is taken as absent, as JSON writers use it.
        const raw = JSON.parse(layout) as Record<string, unknown>
        for (const member of DROPPABLE_LAYOUT_MEMBERS) {
          if (raw[member] == null || parsed[member] !== undefined) continue
          errors.push(err(
            `volume_layout.${member}`,
            'invalid_value',
            `volume_layout's ${member} would be dropped as malformed, so the volume would publish without it. ` +
              'Fix it, or leave it out (docs/protocol/VOLUME.md).',
          ))
        }
      }
    }
  }

  const scale: unknown = body.volume_color_scale
  if (scale != null && scale !== '') {
    if (typeof scale !== 'string') {
      errors.push(err('volume_color_scale', 'invalid_type', 'volume_color_scale must be a JSON-stringified object, sent as a string.'))
    } else if (scale.length > COLOR_SCALE_MAX_CHARS) {
      errors.push(err('volume_color_scale', 'too_long', `volume_color_scale must be at most ${COLOR_SCALE_MAX_CHARS} characters.`))
    } else if (parseColorScale(scale) === null) {
      errors.push(err(
        'volume_color_scale',
        'invalid_value',
        "volume_color_scale must be a ColorScale that parses, under the same rules as color_scale: >= 2 palette " +
          'stops and finite, distinct vmin / vmax. It is the volume\'s own scale, not the companion\'s.',
      ))
    }
  }
}

/**
 * Validate `lon_origin` (degrees, [-180, 180]). Phase 3d. */
function validateLonOrigin(value: unknown, errors: ValidationError[]): void {
  if (value == null) return
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(err('lon_origin', 'invalid_type', 'lon_origin must be a finite number.'))
    return
  }
  if (value < -180 || value > 180) {
    errors.push(
      err('lon_origin', 'invalid_value', `lon_origin must be in [-180, 180] (got ${value}).`),
    )
  }
}

/**
 * Validate `playback_fps` (source frames per second).
 *
 * Rejected rather than silently coerced. The transcode already falls
 * back to the catalog default for a non-positive value, but a publisher
 * who typed 0 would get a dataset that plays at 30 fps with the form
 * still showing 0 — an accepted write that did not take effect. A
 * structured 400 says so at the point of the mistake.
 *
 * Sub-1 is valid and is the interesting range: 0.5 holds each frame two
 * seconds. The upper bound is the output rate, above which extra source
 * frames would be dropped by the `-r 30` on each rendition rather than
 * shown faster. Kept as a local constant rather than importing
 * OUTPUT_FRAME_RATE: `functions/` must not depend on `cli/`. */
const MAX_PLAYBACK_FPS = 30

function validatePlaybackFps(value: unknown, errors: ValidationError[]): void {
  if (value == null) return
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(err('playback_fps', 'invalid_type', 'playback_fps must be a finite number.'))
    return
  }
  if (value <= 0 || value > MAX_PLAYBACK_FPS) {
    errors.push(
      err(
        'playback_fps',
        'invalid_value',
        `playback_fps must be in (0, ${MAX_PLAYBACK_FPS}] (got ${value}).`,
      ),
    )
  }
}

/**
 * Validate `radius_mi` (positive finite number; bounded loosely
 * at 1e9 so an absurd publisher-side bug surfaces before D1
 * accepts it). Phase 3d. */
function validateRadiusMi(value: unknown, errors: ValidationError[]): void {
  if (value == null) return
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(err('radius_mi', 'invalid_type', 'radius_mi must be a finite number.'))
    return
  }
  if (value <= 0 || value > 1_000_000_000) {
    errors.push(
      err('radius_mi', 'invalid_value', `radius_mi must be positive and < 1e9 (got ${value}).`),
    )
  }
}

/** Loose bound on `weight`, like `radius_mi`'s: SOS rows use 10. */
export const MAX_WEIGHT_MAGNITUDE = 1_000_000

/** Whether `value` is a weight the publish API accepts. */
export function isValidWeight(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= MAX_WEIGHT_MAGNITUDE
}

/**
 * Validate `weight`, the catalog's ordering hint: a whole number in
 * ±`MAX_WEIGHT_MAGNITUDE`. It was never checked, and a JSON body can
 * carry `1e999`, which parses to `Infinity`. That was stored as is,
 * then sorted the catalog by a non-number, broke `exhibit-reads.ts`'s
 * comparator (`Infinity - Infinity` is `NaN`), and is refused by the
 * signed feed's canonical JSON. `null` is refused too: the column is
 * `NOT NULL`, so on an update it surfaced as a D1 error, a 500.
 */
function validateWeight(value: unknown, errors: ValidationError[]): void {
  if (value === undefined) return
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    errors.push(err('weight', 'invalid_type', 'weight must be a whole number.'))
    return
  }
  if (Math.abs(value) > MAX_WEIGHT_MAGNITUDE) {
    errors.push(
      err('weight', 'invalid_value', `weight must be between -${MAX_WEIGHT_MAGNITUDE} and ${MAX_WEIGHT_MAGNITUDE} (got ${value}).`),
    )
  }
}

function validateIsoDate(field: string, value: unknown, errors: ValidationError[]): void {
  if (value == null || value === '') return
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) {
    errors.push(err(field, 'invalid_iso_date', `${field} must be an ISO 8601 timestamp.`))
  }
}

/** Strict calendar validation for represented-time claims only. Do not
 * reinterpret legacy timestamps, publication dates, or schedule strings.
 * Date.parse alone accepts impossible dates such as February 30. */
function isRepresentedTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false
  const millis = Date.parse(value)
  if (!Number.isFinite(millis)) return false
  return new Date(millis).toISOString().slice(0, 19) === value.slice(0, 19)
}

/** Keep sub-millisecond precision and compare equivalent forms (.0 / no
 * fraction) equally. Inputs have already passed the UTC syntax check. */
function utcTimestampKey(value: string): string {
  const fraction = value.slice(19, -1).replace(/0+$/, '').replace(/\.$/, '')
  return value.slice(0, 19) + fraction
}

function validateMetadataEnum(
  field: string, value: unknown, values: Set<string>, errors: ValidationError[],
): void {
  if (value == null) return
  if (typeof value !== 'string') {
    errors.push(err(field, 'invalid_type', `${field} must be a string or null.`))
  } else if (!values.has(value)) {
    errors.push(err(field, 'invalid_value', `${field} must be one of: ${[...values].join(', ')}.`))
  }
}

/** On create validate claims immediately. PATCH first validates field shapes,
 * then dataset-mutations validates claims against the merged persisted row.
 * Equal endpoints encode an instant; one endpoint is not a complete claim. */
export function validateMetadataAnnotations(
  body: DatasetDraftBody, checkClaims = true,
): ValidationError[] {
  const errors: ValidationError[] = []
  validateMetadataEnum('bbox_provenance', body.bbox_provenance, BBOX_PROVENANCE_VALUES, errors)
  validateMetadataEnum('temporal_semantics', body.temporal_semantics, TEMPORAL_SEMANTICS_VALUES, errors)
  validateMetadataEnum('resource_kind', body.resource_kind, RESOURCE_KIND_VALUES, errors)
  validateOptionalString('bbox_evidence', body.bbox_evidence, 2048, errors)
  validateOptionalString('temporal_evidence', body.temporal_evidence, 2048, errors)
  if (!checkClaims) return errors

  if (body.bbox_provenance && body.bbox_provenance !== 'unknown' &&
      BBOX_PROVENANCE_VALUES.has(body.bbox_provenance)) {
    if (body.bounding_box == null) {
      errors.push(err('bounding_box', 'required', 'An asserted bbox provenance requires complete bounds.'))
    } else {
      validateBoundingBox(body.bounding_box, errors)
      const b = body.bounding_box
      if (body.bbox_provenance === 'declared_global' &&
          (b.n !== 90 || b.s !== -90 || b.w !== -180 || b.e !== 180)) {
        errors.push(err('bbox_provenance', 'invalid_value', 'declared_global requires exact whole-world bounds (90, -90, -180, 180).'))
      }
    }
    if (typeof body.bbox_evidence !== 'string' || !body.bbox_evidence.trim()) {
      errors.push(err('bbox_evidence', 'required', 'An asserted bbox provenance requires nonempty evidence.'))
    }
  }
  if (body.temporal_semantics === 'represented') {
    if (!isRepresentedTimestamp(body.start_time) || !isRepresentedTimestamp(body.end_time)) {
      errors.push(err('temporal_semantics', 'invalid_time', 'Represented time requires valid start/end UTC timestamps; use equal endpoints for an instant.'))
    } else if (utcTimestampKey(body.end_time) < utcTimestampKey(body.start_time)) {
      errors.push(err('end_time', 'before_start', 'end_time must be ≥ start_time.'))
    }
    if (typeof body.temporal_evidence !== 'string' || !body.temporal_evidence.trim()) {
      errors.push(err('temporal_evidence', 'required', 'Represented time requires nonempty evidence.'))
    }
  }
  return errors
}

function validateTimeRange(body: DatasetDraftBody, errors: ValidationError[]): void {
  validateIsoDate('start_time', body.start_time, errors)
  validateIsoDate('end_time', body.end_time, errors)
  if (
    typeof body.start_time === 'string' && ISO_DATE_RE.test(body.start_time) &&
    typeof body.end_time === 'string' && ISO_DATE_RE.test(body.end_time) &&
    utcTimestampKey(body.start_time) > utcTimestampKey(body.end_time)
  ) {
    errors.push(err('end_time', 'before_start', 'end_time must be ≥ start_time.'))
  }
  // The doc's "both-or-neither" rule. A draft that only has
  // start_time is fine — the editor may be filling them in — but a
  // publish-readiness check will trip if they're not paired.
}

/** The most category facets a body may name. Six values at most are
 *  allowed in all, so a body naming more facets than this is sending
 *  empty ones. */
const MAX_CATEGORY_FACETS = 32

function validateCategories(value: unknown, errors: ValidationError[]): void {
  if (value == null) return
  if (typeof value !== 'object' || Array.isArray(value)) {
    errors.push(err('categories', 'invalid_type', 'Categories must be an object of facet→values.'))
    return
  }
  let total = 0
  const facets = Object.entries(value as Record<string, unknown>)
  // Facet names were unbounded, and the decorations were then written
  // after the row: a facet name too large for D1 failed that write with
  // the row already changed, so a move landed with a 500 and no audit
  // row (found in review). They are in the row's batch now, so such a
  // failure takes the row with it, but a body is still refused before
  // anything is written: the names are held to the values' length, 1-80
  // characters, and refused with a control character in them, and the
  // facets are bounded in number.
  if (facets.length > MAX_CATEGORY_FACETS) {
    errors.push(err('categories', 'too_many_facets', `Datasets may have at most ${MAX_CATEGORY_FACETS} category facets.`))
    return
  }
  let badFacet = false
  for (const [facet, values] of facets) {
    if (facet.length === 0 || facet.length > 80 || hasControlChars(facet)) {
      // Named `categories`, not after the facet, so the error does not
      // echo a name it refused for its size, and said once however many
      // names it refused.
      if (!badFacet) {
        errors.push(err('categories', 'invalid_facet', 'Each category facet name must be 1-80 characters, with no control characters.'))
        badFacet = true
      }
      continue
    }
    if (facet === '__proto__' || facet === 'constructor') {
      errors.push(err(`categories.${facet}`, 'reserved', 'This category facet name is reserved.'))
      continue
    }
    if (!Array.isArray(values)) {
      errors.push(err(`categories.${facet}`, 'invalid_type', 'Each facet must be an array of strings.'))
      continue
    }
    for (const v of values) {
      if (typeof v !== 'string' || v.length === 0 || v.length > 80) {
        errors.push(
          err(
            `categories.${facet}`,
            'invalid_value',
            'Each category value must be 1-80 characters.',
          ),
        )
      }
      total++
    }
  }
  if (total > 6) {
    errors.push(err('categories', 'too_many', 'Datasets may have at most 6 categories.'))
  }
}

function validateStringArray(
  field: string,
  value: unknown,
  maxItems: number,
  perItemMax: number,
  errors: ValidationError[],
): void {
  if (value == null) return
  if (!Array.isArray(value)) {
    errors.push(err(field, 'invalid_type', `${field} must be an array of strings.`))
    return
  }
  if (value.length > maxItems) {
    errors.push(err(field, 'too_many', `${field} may have at most ${maxItems} entries.`))
  }
  for (const v of value) {
    if (typeof v !== 'string' || v.length === 0 || v.length > perItemMax) {
      errors.push(
        err(field, 'invalid_value', `Each ${field} entry must be 1-${perItemMax} characters.`),
      )
    }
  }
}

/** A data notice id (a non-empty string of at most 64 characters with
 *  no control characters), `'none'`, or `null`. */
function validateDataNoticeId(value: unknown, errors: ValidationError[]): void {
  if (value === undefined || value === null) return
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || hasControlChars(value)) {
    errors.push(
      err('data_notice_id', 'invalid', 'data_notice_id must be a data notice id, or "none" for No notice.'),
    )
  }
}

/**
 * Validate the body of `POST /publish/datasets` (create draft).
 * Required: title, format. Slug is optional (will be derived).
 * Everything else is graded as a draft — the publish handler
 * re-runs `validateForPublish` before flipping `published_at`.
 */
export function validateDraftCreate(body: DatasetDraftBody): ValidationError[] {
  const errors: ValidationError[] = []
  errors.push(...validateMetadataAnnotations(body))
  validateTitle(body.title, errors)
  validateFormat(body.format, errors, /* required */ true)
  validateSlug(body.slug, errors, /* required */ false)
  validateAbstract(body.abstract, errors)
  validateOptionalString('organization', body.organization, 100, errors)
  validateVisibility(body.visibility, errors, /* required */ false)
  validateOptionalString('data_ref', body.data_ref, 1024, errors)
  validateOptionalString('color_table_ref', body.color_table_ref, 1024, errors)
  validateAssetRef('thumbnail_ref', body.thumbnail_ref, errors)
  validateAssetRef('legend_ref', body.legend_ref, errors)
  validateAssetRef('caption_ref', body.caption_ref, errors)
  validateAssetRef('color_table_ref', body.color_table_ref, errors)
  validateJsonStringField('probing_info', body.probing_info, 4096, errors)
  validateBoundingBox(body.bounding_box, errors)
  validateOptionalString('celestial_body', body.celestial_body, 64, errors)
  validateRadiusMi(body.radius_mi, errors)
  validateLonOrigin(body.lon_origin, errors)
  validatePlaybackFps(body.playback_fps, errors)
  validateWeight(body.weight, errors)
  validateRenderEncoding(body.render_encoding, body.color_scale, errors)
  validateVolumeFields(body, errors)
  // null is allowed (clears the column on UPDATE; treated as
  // the column's default "no flip" on INSERT). Anything else
  // non-boolean is a type error.
  if (
    body.is_flipped_in_y !== undefined &&
    body.is_flipped_in_y !== null &&
    typeof body.is_flipped_in_y !== 'boolean'
  ) {
    errors.push(err('is_flipped_in_y', 'invalid_type', 'is_flipped_in_y must be a boolean.'))
  }
  validateUrlField('website_link', body.website_link, errors)
  validateTimeRange(body, errors)
  validateCategories(body.categories, errors)
  validateStringArray('keywords', body.keywords, 20, 40, errors)
  validateStringArray('tags', body.tags, 20, 40, errors)
  validateOptionalString('license_spdx', body.license_spdx, 100, errors)
  validateUrlField('license_url', body.license_url, errors)
  validateOptionalString('license_statement', body.license_statement, 4000, errors)
  validateOptionalString('attribution_text', body.attribution_text, 1000, errors)
  validateOptionalString('rights_holder', body.rights_holder, 200, errors)
  validateOptionalString('doi', body.doi, 200, errors)
  validateOptionalString('citation_text', body.citation_text, 4000, errors)
  validateLegacyId(body.legacy_id, errors)
  validateDataNoticeId(body.data_notice_id, errors)
  return errors
}

/**
 * Validate the body of `PUT /publish/datasets/{id}` (edit). Same
 * surface as create except every field is optional — a partial
 * patch is the intended shape.
 */
export function validateDraftUpdate(body: DatasetDraftBody): ValidationError[] {
  const errors: ValidationError[] = []
  errors.push(...validateMetadataAnnotations(body, false))
  if (body.title !== undefined) validateTitle(body.title, errors)
  if (body.format !== undefined) validateFormat(body.format, errors, /* required */ false)
  if (body.slug !== undefined) validateSlug(body.slug, errors, /* required */ false)
  if (body.abstract !== undefined) validateAbstract(body.abstract, errors)
  validateOptionalString('organization', body.organization, 100, errors)
  if (body.visibility !== undefined) validateVisibility(body.visibility, errors, false)
  validateOptionalString('data_ref', body.data_ref, 1024, errors)
  validateOptionalString('color_table_ref', body.color_table_ref, 1024, errors)
  validateAssetRef('thumbnail_ref', body.thumbnail_ref, errors)
  validateAssetRef('legend_ref', body.legend_ref, errors)
  validateAssetRef('caption_ref', body.caption_ref, errors)
  validateAssetRef('color_table_ref', body.color_table_ref, errors)
  validateJsonStringField('probing_info', body.probing_info, 4096, errors)
  validateBoundingBox(body.bounding_box, errors)
  validateOptionalString('celestial_body', body.celestial_body, 64, errors)
  validateRadiusMi(body.radius_mi, errors)
  validateLonOrigin(body.lon_origin, errors)
  validatePlaybackFps(body.playback_fps, errors)
  validateWeight(body.weight, errors)
  validateRenderEncoding(body.render_encoding, body.color_scale, errors)
  validateVolumeFields(body, errors)
  // null is allowed (clears the column on UPDATE; treated as
  // the column's default "no flip" on INSERT). Anything else
  // non-boolean is a type error.
  if (
    body.is_flipped_in_y !== undefined &&
    body.is_flipped_in_y !== null &&
    typeof body.is_flipped_in_y !== 'boolean'
  ) {
    errors.push(err('is_flipped_in_y', 'invalid_type', 'is_flipped_in_y must be a boolean.'))
  }
  validateUrlField('website_link', body.website_link, errors)
  validateTimeRange(body, errors)
  validateCategories(body.categories, errors)
  validateStringArray('keywords', body.keywords, 20, 40, errors)
  validateStringArray('tags', body.tags, 20, 40, errors)
  validateOptionalString('license_spdx', body.license_spdx, 100, errors)
  validateUrlField('license_url', body.license_url, errors)
  validateOptionalString('license_statement', body.license_statement, 4000, errors)
  validateLegacyId(body.legacy_id, errors)
  validateDataNoticeId(body.data_notice_id, errors)
  return errors
}

/**
 * Stricter validation run by the publish handler before flipping
 * `published_at`. Requires the full Phase-3 required set: title,
 * slug, format, data_ref, visibility, license.
 *
 * With `notice`, also the data-notice rule
 * (`docs/DATA_DISCLAIMER_PLAN.md` §Undecided datasets): on a node
 * whose library holds an entry, a dataset nobody has decided for may
 * not go public showing nothing, so it needs a decision (a notice, or
 * an explicit "No notice") unless the node shows its default on
 * undecided datasets. A server rule, so a CLI or service-token
 * publish meets it too. Never applied to an update: only the publish
 * step passes `notice`.
 */
export function validateForPublish(
  body: DatasetDraftBody,
  notice?: PublishNoticeContext,
): ValidationError[] {
  const errors: ValidationError[] = []
  validateTitle(body.title, errors)
  // A row stored before refs were validated must not be published as is.
  validateAssetRef('thumbnail_ref', body.thumbnail_ref, errors)
  validateAssetRef('legend_ref', body.legend_ref, errors)
  validateAssetRef('caption_ref', body.caption_ref, errors)
  validateAssetRef('color_table_ref', body.color_table_ref, errors)
  validateSlug(body.slug, errors, /* required */ true)
  validateFormat(body.format, errors, /* required */ true)
  validateVisibility(body.visibility, errors, /* required */ true)
  if (!body.data_ref) {
    errors.push(err('data_ref', 'required', 'A data_ref is required to publish.'))
  } else {
    validateOptionalString('data_ref', body.data_ref, 1024, errors)
  }
  if (!body.license_spdx && !body.license_statement) {
    errors.push(
      err(
        'license',
        'required',
        'Either license_spdx or license_statement must be set to publish.',
      ),
    )
  }
  // Taking a notice off, or replacing it with another, needs an editor
  // or admin, and the change gate counts a default or an entry a reader
  // cannot draw as shown (it errs toward keeping a notice), so the
  // messages naming one do not offer No notice or another notice to
  // everyone (`docs/DATA_DISCLAIMER_PLAN.md`, question 18).
  if (notice && notice.libraryCount > 0 && notice.shows === 'nothing') {
    errors.push(
      err(
        'data_notice',
        'required',
        notice.noticeId
          ? `This node's default data notice ${notice.noticeId} can't be read, so this dataset would show ` +
              'visitors nothing. Before publishing, an editor or admin must give it another notice or No notice, ' +
              'or an admin must save the default again under Data notices on the Node profile page, with every ' +
              'field filled in.'
          : 'Choose a data notice for this dataset, or No notice, before publishing.',
      ),
    )
  }
  if (notice && notice.shows === 'unreadable') {
    errors.push(
      err(
        'data_notice',
        'unreadable',
        `The data notice ${notice.noticeId} can't be read, so this dataset would show visitors nothing. ` +
          'Before publishing, an editor or admin must give it another notice or No notice, or an admin must ' +
          'save that notice again under Data notices on the Node profile page, with every field filled in.',
      ),
    )
  }
  validateAbstract(body.abstract, errors)
  validateTimeRange(body, errors)
  validateCategories(body.categories, errors)
  validateStringArray('keywords', body.keywords, 20, 40, errors)
  validateStringArray('tags', body.tags, 20, 40, errors)
  return errors
}

export function validateTourDraft(body: TourDraftBody): ValidationError[] {
  const errors: ValidationError[] = []
  validateTitle(body.title, errors)
  validateSlug(body.slug, errors, /* required */ false)
  validateOptionalString('description', body.description, 8000, errors)
  validateOptionalString('tour_json_ref', body.tour_json_ref, 1024, errors)
  validateAssetRef('thumbnail_ref', body.thumbnail_ref, errors)
  if (body.visibility !== undefined) validateVisibility(body.visibility, errors, false)
  return errors
}

/** Internal — re-exported for tests. */
export const __internal = { hasControlChars, looksLikeUrl, deriveSlug }

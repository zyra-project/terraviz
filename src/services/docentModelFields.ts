// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The fields of a tool result that Orbit's model may see.
 *
 * Every tool result `docentService` hands back to the model passes
 * through `forModel`, which copies only the fields listed here and
 * drops the rest. A field added to a result later, by this app or by a
 * node's API, stays out of the model's input until someone lists it.
 *
 * The lists used to run the other way. `docentService` removed named
 * fields (`scope`, `datasetId`, the bare numbers) from the value tools'
 * results and passed everything else through, and the two discovery
 * tools forwarded the node's JSON untouched. That kept out only what
 * someone had thought to name. A field put on a result for the app, as
 * `datasetId` was for the data-notice line (`chatNotice.ts`), reached
 * the model unless the same change remembered to strip it; and a field
 * a node starts sending reached it with no change here at all, from a
 * peer's catalog once federation lands (CONTRIBUTING.md §LLM
 * Integrations: external content in model input is data, never
 * instructions). The maintainer chose the allowlist, 2026-12-14
 * (`docs/DATA_DISCLAIMER_PLAN.md`, Phase 3).
 *
 * Each list is the shape Orbit's system prompt tells the model to
 * expect (`docentContext.ts`), so a field listed here is one the prompt
 * already explains; adding one is a prompt decision as well as a code
 * one.
 *
 * A listed field is copied only if its value has the listed shape:
 * - `'value'`: a string, number, boolean or null, or a list of those.
 *   A listed field holding an object or a list of objects is dropped,
 *   so a node cannot send a whole record under a listed name. A list
 *   keeps only its plain elements.
 * - `{ object }`: an object, copied with only its own listed fields.
 * - `{ listOf }`: a list of objects, each copied with only its listed
 *   fields. Anything in the list that is not an object is dropped.
 *
 * Only own properties are read, so nothing inherited is copied.
 */

import type { CatalogSearchResult, EventSearchResult, FeaturedDatasetHit, SearchDatasetsHit } from './docentService'
import type { FindExtremumResult, ProbeValueResult, SummarizeRegionResult } from './docentAnalysisTools'

/** How a listed field may look for it to be copied. See the header. */
export type FieldRule =
  | 'value'
  | { readonly object: FieldList }
  | { readonly listOf: FieldList }

/** The fields of one object that the model may see, by name. */
export type FieldList = { readonly [field: string]: FieldRule | undefined }

/** The tools whose results go back to the model. */
export type ModelTool =
  | 'search_datasets'
  | 'list_featured_datasets'
  | 'search_events'
  | 'search_catalog'
  | 'probe_value'
  | 'summarize_region'
  | 'find_extremum'

// Typed lists, so a misspelt or removed field fails type-check rather
// than silently dropping a field the prompt relies on. Type-check does
// not catch a `'value'` rule on a field that holds an object; the tests
// do, because such a field never reaches the model.
type Element<T> = T extends readonly (infer E)[] ? E : T
type RuleFor<T> =
  | 'value'
  | { readonly object: FieldsOf<NonNullable<T>> }
  | { readonly listOf: FieldsOf<Element<NonNullable<T>>> }
type FieldsOf<T> = { readonly [K in keyof T]?: RuleFor<T[K]> }

/** An image sequence's frame count and time origin. The prompt offers
 *  `<<LOAD_FRAME:…>>` only for a row whose result carries `frames`. */
const FRAMES = {
  object: { count: 'value', startTime: 'value', period: 'value' },
} as const satisfies { readonly object: FieldsOf<NonNullable<SearchDatasetsHit['frames']>> }

const SEARCH_DATASETS_HIT = {
  id: 'value',
  title: 'value',
  abstract_snippet: 'value',
  categories: 'value',
  peer_id: 'value',
  score: 'value',
  frames: FRAMES,
} as const satisfies FieldsOf<SearchDatasetsHit>

const FEATURED_DATASET_HIT = {
  id: 'value',
  title: 'value',
  abstract_snippet: 'value',
  thumbnail_url: 'value',
  categories: 'value',
  position: 'value',
} as const satisfies FieldsOf<FeaturedDatasetHit>

/** No dataset id: `<<EVENT:ID>>` resolves the dataset in the app, so
 *  the model has no id to print. */
const EVENT_SEARCH_RESULT = {
  id: 'value',
  title: 'value',
  source_name: 'value',
  occurred: 'value',
} as const satisfies FieldsOf<EventSearchResult>

const CATALOG_SEARCH_RESULT = {
  id: 'value',
  title: 'value',
  categories: 'value',
  description: 'value',
  isTour: 'value',
  timeRange: 'value',
  frames: FRAMES,
} as const satisfies FieldsOf<CatalogSearchResult>

// The value tools (`docs/DATA_ANALYSIS_PLAN.md` §A6).
//
// Not listed, on purpose:
// - `datasetId`: for the app's data-notice line (`chatNotice.ts`). An
//   internal id in the model's input invites the model to print it.
// - `scope`: for the app, to decide whether to offer the Analyze chip.
//   In the prompt it reads like something to quote.
// - `value`, `units`, and the bare statistics (`mean`, `median`, `min`,
//   `max`, `p10`, `p90`): every number that has a unit already arrives
//   written out with it (`valueText`, `meanText`, `distributionText`).
//   A prompt rule asking the model to prefer the written form over
//   `value` + `units` failed twice against a unit it found more
//   plausible for the subject. A rule it can decline is a rule; a field
//   that isn't there is a constraint. What is listed is what has no
//   unit to get wrong: coordinates, coverage, an area named in its own
//   key, and the prose caveats.
// - `pinLabel`: the map pin's text. The model has `valueText`.

const PROBE_VALUE_RESULT = {
  ok: 'value',
  error: 'value',
  dataset: 'value',
  frameTime: 'value',
  lat: 'value',
  lon: 'value',
  valueText: 'value',
  noData: 'value',
  precision: 'value',
} as const satisfies FieldsOf<ProbeValueResult>

const SUMMARIZE_REGION_RESULT = {
  ok: 'value',
  error: 'value',
  dataset: 'value',
  frameTime: 'value',
  region: 'value',
  meanText: 'value',
  distributionText: 'value',
  coverage: 'value',
  areaWithDataKm2: 'value',
  precision: 'value',
  caveat: 'value',
} as const satisfies FieldsOf<SummarizeRegionResult>

const FIND_EXTREMUM_RESULT = {
  ok: 'value',
  error: 'value',
  dataset: 'value',
  frameTime: 'value',
  region: 'value',
  kind: 'value',
  lat: 'value',
  lon: 'value',
  valueText: 'value',
  saturated: 'value',
  plateau: 'value',
  precision: 'value',
} as const satisfies FieldsOf<FindExtremumResult>

/** Each tool's whole result, as the model may see it. */
export const MODEL_FIELDS: { readonly [T in ModelTool]: FieldRule } = {
  search_datasets: { object: { datasets: { listOf: SEARCH_DATASETS_HIT } } },
  list_featured_datasets: { object: { datasets: { listOf: FEATURED_DATASET_HIT } } },
  search_events: { object: { events: { listOf: EVENT_SEARCH_RESULT } } },
  search_catalog: { listOf: CATALOG_SEARCH_RESULT },
  probe_value: { object: PROBE_VALUE_RESULT },
  summarize_region: { object: SUMMARIZE_REGION_RESULT },
  find_extremum: { object: FIND_EXTREMUM_RESULT },
}

type Plain = string | number | boolean | null

function isPlain(value: unknown): value is Plain {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pickFields(source: Record<string, unknown>, fields: FieldList): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const name of Object.keys(fields)) {
    const rule = fields[name]
    if (rule === undefined || !Object.prototype.hasOwnProperty.call(source, name)) continue
    const copied = applyRule(source[name], rule)
    if (copied !== undefined) out[name] = copied
  }
  return out
}

/** The value as the rule allows it, or `undefined` when it has another
 *  shape and must not be sent. */
function applyRule(value: unknown, rule: FieldRule): unknown {
  if (rule === 'value') {
    if (isPlain(value)) return value
    if (Array.isArray(value)) return value.filter(isPlain)
    return undefined
  }
  if ('object' in rule) return isRecord(value) ? pickFields(value, rule.object) : undefined
  if (!Array.isArray(value)) return undefined
  return value.filter(isRecord).map(item => pickFields(item, rule.listOf))
}

/**
 * A tool result with only the fields the model may see. What goes into
 * the `tool` message is this, never the result itself.
 *
 * A result that does not have the tool's shape at all becomes an empty
 * one (`{}`, or `[]` for `search_catalog`), which the model reads as
 * finding nothing.
 */
export function forModel(tool: ModelTool, result: unknown): unknown {
  const rule = MODEL_FIELDS[tool]
  const copied = applyRule(result, rule)
  if (copied !== undefined) return copied
  return rule !== 'value' && 'listOf' in rule ? [] : {}
}

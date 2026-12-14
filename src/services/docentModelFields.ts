// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The fields of a tool result that Orbit's model may see.
 *
 * `docentService` sends a tool result to the model in two ways, and
 * both go through `forModel`, which copies only the fields listed here
 * and drops the rest:
 * - a `tool` message answering the model's call, which only
 *   `toolResultMessage` builds;
 * - the `[RELEVANT DATASETS]` block, a `search_datasets` result the app
 *   asked for before the model's first round, whose rows come from
 *   `searchHitsForPrompt`.
 * A field added to a result later, by this app or by a node's API,
 * stays out of the model's input until someone lists it. (`[MEASURED]`,
 * the other result the app runs first, is written field by field from
 * fields on `find_extremum`'s list.)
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
 * Each list is what the model was already sent when the lists were
 * made, less the search tool's `degraded` flag, which is the app's.
 * Most of it is described to the model in the system prompt
 * (`docentContext.ts`); listing a new field is a decision about the
 * prompt as well as the code.
 *
 * A listed field is copied only if its value has the listed shape:
 * - `'scalar'`: a string, number, boolean or null.
 * - `'list'`: a list of those. Anything else in it is dropped.
 * - `{ object }`: an object, copied with only its own listed fields.
 * - `{ listOf }`: a list of objects, each copied with only its listed
 *   fields. Anything in the list that is not an object is dropped.
 * Any other value is dropped with its field, so a node cannot send a
 * whole record, or a list where one value belongs, under a listed name.
 *
 * Only own properties are read, of the result and of the rules, so
 * nothing inherited is copied or obeyed.
 */

import type { LLMMessage } from './llmProvider'
import type { CatalogSearchResult, EventSearchResult, FeaturedDatasetHit, SearchDatasetsHit } from './docentService'
import type { FindExtremumResult, ProbeValueResult, SummarizeRegionResult } from './docentAnalysisTools'

/** How a listed field may look for it to be copied. See the header. */
export type FieldRule =
  | 'scalar'
  | 'list'
  | { readonly object: FieldList }
  | { readonly listOf: FieldList }

/** The fields of one object that the model may see, by name. */
export type FieldList = { readonly [field: string]: FieldRule | undefined }

/** The tools whose results go back to the model. `docentService`
 *  queues a tool call for a reply only if its name is here, so a tool
 *  cannot be answered before it has a list. */
export const MODEL_TOOLS = [
  'search_datasets',
  'list_featured_datasets',
  'search_events',
  'search_catalog',
  'probe_value',
  'summarize_region',
  'find_extremum',
] as const

export type ModelTool = typeof MODEL_TOOLS[number]

export function isModelTool(name: string): name is ModelTool {
  return (MODEL_TOOLS as readonly string[]).includes(name)
}

// Typed lists, so a misspelt or removed field fails type-check rather
// than silently dropping a field the prompt relies on. Type-check does
// not catch a rule of the wrong shape for its field; the tests do,
// because such a field never reaches the model.
type Element<T> = T extends readonly (infer E)[] ? E : T
type RuleFor<T> =
  | 'scalar'
  | 'list'
  | { readonly object: FieldsOf<NonNullable<T>> }
  | { readonly listOf: FieldsOf<Element<NonNullable<T>>> }
type FieldsOf<T> = { readonly [K in keyof T]?: RuleFor<T[K]> }

/** An image sequence's frame count and time origin. The prompt offers
 *  `<<LOAD_FRAME:…>>` only for a row whose result carries `frames`. */
const FRAMES = {
  object: { count: 'scalar', startTime: 'scalar', period: 'scalar' },
} as const satisfies { readonly object: FieldsOf<NonNullable<SearchDatasetsHit['frames']>> }

const SEARCH_DATASETS_HIT = {
  id: 'scalar',
  title: 'scalar',
  abstract_snippet: 'scalar',
  categories: 'list',
  peer_id: 'scalar',
  score: 'scalar',
  frames: FRAMES,
} as const satisfies FieldsOf<SearchDatasetsHit>

const FEATURED_DATASET_HIT = {
  id: 'scalar',
  title: 'scalar',
  abstract_snippet: 'scalar',
  thumbnail_url: 'scalar',
  categories: 'list',
  position: 'scalar',
} as const satisfies FieldsOf<FeaturedDatasetHit>

/** No dataset id: `<<EVENT:ID>>` resolves the dataset in the app, so
 *  the model has no id to print. */
const EVENT_SEARCH_RESULT = {
  id: 'scalar',
  title: 'scalar',
  source_name: 'scalar',
  occurred: 'scalar',
} as const satisfies FieldsOf<EventSearchResult>

const CATALOG_SEARCH_RESULT = {
  id: 'scalar',
  title: 'scalar',
  categories: 'list',
  description: 'scalar',
  isTour: 'scalar',
  timeRange: 'scalar',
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
  ok: 'scalar',
  error: 'scalar',
  dataset: 'scalar',
  frameTime: 'scalar',
  lat: 'scalar',
  lon: 'scalar',
  valueText: 'scalar',
  noData: 'scalar',
  precision: 'scalar',
} as const satisfies FieldsOf<ProbeValueResult>

const SUMMARIZE_REGION_RESULT = {
  ok: 'scalar',
  error: 'scalar',
  dataset: 'scalar',
  frameTime: 'scalar',
  region: 'scalar',
  meanText: 'scalar',
  distributionText: 'scalar',
  coverage: 'scalar',
  areaWithDataKm2: 'scalar',
  precision: 'scalar',
  caveat: 'scalar',
} as const satisfies FieldsOf<SummarizeRegionResult>

const FIND_EXTREMUM_RESULT = {
  ok: 'scalar',
  error: 'scalar',
  dataset: 'scalar',
  frameTime: 'scalar',
  region: 'scalar',
  kind: 'scalar',
  lat: 'scalar',
  lon: 'scalar',
  valueText: 'scalar',
  saturated: 'scalar',
  plateau: 'scalar',
  precision: 'scalar',
} as const satisfies FieldsOf<FindExtremumResult>

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner)
    Object.freeze(value)
  }
  return value
}

/** Each tool's whole result, as the model may see it. Frozen, so no
 *  code can widen a list at run time. */
export const MODEL_FIELDS: { readonly [T in ModelTool]: FieldRule } = deepFreeze({
  search_datasets: { object: { datasets: { listOf: SEARCH_DATASETS_HIT } } },
  list_featured_datasets: { object: { datasets: { listOf: FEATURED_DATASET_HIT } } },
  search_events: { object: { events: { listOf: EVENT_SEARCH_RESULT } } },
  search_catalog: { listOf: CATALOG_SEARCH_RESULT },
  probe_value: { object: PROBE_VALUE_RESULT },
  summarize_region: { object: SUMMARIZE_REGION_RESULT },
  find_extremum: { object: FIND_EXTREMUM_RESULT },
})

type Scalar = string | number | boolean | null

function isScalar(value: unknown): value is Scalar {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key)
}

function pickFields(source: Record<string, unknown>, fields: FieldList): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const name of Object.keys(fields)) {
    const rule = fields[name]
    if (rule === undefined || !hasOwn(source, name)) continue
    const copied = applyRule(source[name], rule)
    if (copied !== undefined) out[name] = copied
  }
  return out
}

/** The value as the rule allows it, or `undefined` when it has another
 *  shape and must not be sent. */
function applyRule(value: unknown, rule: FieldRule): unknown {
  if (rule === 'scalar') return isScalar(value) ? value : undefined
  if (rule === 'list') return Array.isArray(value) ? value.filter(isScalar) : undefined
  if (hasOwn(rule, 'object')) {
    return isRecord(value) ? pickFields(value, (rule as { readonly object: FieldList }).object) : undefined
  }
  if (hasOwn(rule, 'listOf') && Array.isArray(value)) {
    const fields = (rule as { readonly listOf: FieldList }).listOf
    return value.filter(isRecord).map(item => pickFields(item, fields))
  }
  return undefined
}

/**
 * A tool result with only the fields the model may see.
 *
 * A result that does not have the tool's shape at all becomes an empty
 * one (`{}`, or `[]` for `search_catalog`), which the model reads as
 * finding nothing.
 */
export function forModel(tool: ModelTool, result: unknown): unknown {
  const rule = MODEL_FIELDS[tool]
  const copied = applyRule(result, rule)
  if (copied !== undefined) return copied
  return hasOwn(rule as object, 'listOf') ? [] : {}
}

/**
 * The `tool` message answering a call, carrying only the listed fields
 * of its result. The one place `docentService` builds a `tool` message,
 * so a new tool branch cannot write its result into one directly; a
 * test fails if `docentService.ts` spells `role: 'tool'` itself.
 */
export function toolResultMessage(callId: string, tool: ModelTool, result: unknown): LLMMessage {
  return { role: 'tool', tool_call_id: callId, content: JSON.stringify(forModel(tool, result)) }
}

/** One `[RELEVANT DATASETS]` row: the listed fields of a search hit. */
export interface SearchHitForPrompt {
  id: string
  title: string
  categories: string[]
  snippet: string
}

/**
 * The rows of the `[RELEVANT DATASETS]` block, from a `search_datasets`
 * result the app asked for itself. Read through `forModel`, so the
 * block can only ever carry fields on `search_datasets`'s list, and a
 * row without a text id and title is left out rather than written as
 * "undefined".
 */
export function searchHitsForPrompt(result: unknown): SearchHitForPrompt[] {
  const listed = forModel('search_datasets', result) as { datasets?: Array<Record<string, unknown>> }
  const rows: SearchHitForPrompt[] = []
  for (const hit of listed.datasets ?? []) {
    if (typeof hit.id !== 'string' || typeof hit.title !== 'string') continue
    rows.push({
      id: hit.id,
      title: hit.title,
      categories: Array.isArray(hit.categories)
        ? hit.categories.filter((c): c is string => typeof c === 'string')
        : [],
      snippet: typeof hit.abstract_snippet === 'string' ? hit.abstract_snippet : '',
    })
  }
  return rows
}

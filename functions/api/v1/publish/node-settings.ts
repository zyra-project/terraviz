// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /api/v1/publish/node-settings — the per-node feature toggles, the
 * embedding policy (which sites may frame the public app) and the
 * data-notice options (`docs/DATA_DISCLAIMER_PLAN.md`).
 *
 * GET → `{ features, embedding, dataNotices, updatedBy, updatedAt }`: the effective
 *       feature map (all keys, defaults filled) and the embedding
 *       policy (`{ mode, origins }`, `any` when never set). Any
 *       signed-in publisher may read it — gated pages render their
 *       "feature disabled" card from authoritative data, not just the
 *       sidebar's copy, and the Embedding card shows the policy
 *       read-only to non-admins. `embedding` is the policy as
 *       enforced; `embeddingProblem` is present when that differs from
 *       what was saved: `unreadable` (corrupt, so `any` is enforced) or
 *       `refused` (it no longer validates, so a narrower policy is).
 *       `embedding` is absent on a database that has not applied
 *       migration 0057, which the portal reads as "this node has no
 *       policy yet" and hides the card.
 *       `dataNotices` is `{ undecided: 'none' | 'default', output:
 *       'allow' | 'refuse' }`, the defaults when never set, and absent
 *       on a database without migration 0062.
 *       `updatedBy` / `updatedAt` describe the row: whichever section
 *       was saved last.
 * PUT → Replace one section or more. Body:
 *       `{ features?: { <key>: boolean, ... }, embedding?: { mode, origins },
 *          dataNotices?: { undecided, output } }`
 *       — at least one; with none, a 400 field error on the
 *       pseudo-field `body`. An unknown top-level key is ignored.
 *       Each section given is **replaced whole**, and a section left
 *       out is untouched, so the two portal cards save independently.
 *       Within `features` an omitted key is written as `true`, so it
 *       re-enables a feature that was off: send the complete map.
 *       `embedding` is validated by `src/types/node-embedding.ts`,
 *       whose output goes into a response header on every page;
 *       there is no `null` reset, send `{ mode: 'any', origins: [] }`.
 *       400 `{ errors }` for body problems (the publisher-API
 *       field-error envelope), each refused origin named by index the
 *       way the rest of the API names list entries
 *       (`embedding.origins[2]`), with a code from
 *       `EmbedOriginErrorCode` or `duplicate`. 503 `migration_missing`
 *       for an `embedding` write on a database without 0057.
 *       `dataNotices` needs both keys. `undecided: 'default'` with no
 *       default entry in the library is 409 `no_default_notice` and
 *       writes nothing; turning `undecided` on or off touches every
 *       undecided dataset's `updated_at` in the same batch (while a
 *       default exists) so peers receive the change, and busts the
 *       catalog snapshot. 503 `migration_missing` for a `dataNotices`
 *       write without 0062. The response is the GET shape.
 *       Every response, errors included, is `private, no-store`.
 *
 * Writes are **admin-only** (`isAdmin`, stricter than the node
 * profile's `isPrivileged`) — a service token must not be able to
 * flip node-level features or open the node to framing. Writes are
 * audit-logged (`node_settings.update`; the data-notice options as
 * `dataNotices: { previous, next }`) and bust every cache that
 * carries either section: effective features, the public node-profile
 * payload (which ships the feature map to the SPA), and the effective
 * embedding policy the root middleware reads.
 */

import type { CatalogEnv } from '../_lib/env'
import type { PublisherData } from './_middleware'
import {
  bustNodeEmbeddingCache,
  bustNodeFeaturesCache,
  disabledKeys,
  embedPolicyFromStored,
  featuresFromRow,
  getNodeSettings,
  getStoredDataNoticeOptions,
  getStoredEmbedPolicyJson,
  NoDefaultNoticeError,
  setNodeSettings,
  validateDataNoticeOptionsInput,
  validateFeaturesInput,
  type DataNoticeOptions,
  type EmbedPolicyProblem,
  type NodeSettingsUpdate,
} from '../_lib/node-settings-store'
import { DataNoticeMigrationMissingError } from '../_lib/data-notice-store'
import { isMissingDataNoticeSchema } from '../_lib/catalog-store'
import { invalidateSnapshot } from '../_lib/snapshot'
import { bustNodeProfileCache, type FieldError } from '../_lib/node-profile-store'
import { validateEmbedPolicyInput, type EmbedPolicy } from '../../../../src/types/node-embedding'
import { isAdmin } from '../_lib/publisher-store'
import { writeAuditEvent } from '../_lib/audit-store'

const CONTENT_TYPE = 'application/json; charset=utf-8'

/** Every answer here is about one signed-in admin's request, errors
 *  included, so none may be cached by anyone. */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'private, no-store' },
  })
}

function jsonError(status: number, error: string, message: string): Response {
  return json(status, { error, message })
}

/** The stored policy as enforced, with any problem reading it, or
 *  `undefined` on a database that has not applied 0057 (the column is
 *  missing, so the read throws). */
async function readEmbedding(
  db: D1Database,
): Promise<{ policy: EmbedPolicy; problem?: EmbedPolicyProblem } | undefined> {
  try {
    return embedPolicyFromStored(await getStoredEmbedPolicyJson(db))
  } catch {
    return undefined
  }
}

/** The data-notice options, or `undefined` on a database without 0062.
 *  Any other failure is thrown: answering it as "no library" would hide
 *  the node's options from the portal and drop them from the audit. */
async function readDataNoticeOptions(db: D1Database): Promise<DataNoticeOptions | undefined> {
  try {
    return await getStoredDataNoticeOptions(db)
  } catch (err) {
    if (isMissingDataNoticeSchema(err)) return undefined
    throw err
  }
}

/** The GET / PUT response: every section, defaults filled. */
async function settingsResponse(db: D1Database): Promise<Response> {
  const row = await getNodeSettings(db)
  const embedding = await readEmbedding(db)
  const dataNotices = await readDataNoticeOptions(db)
  return json(200, {
    features: featuresFromRow(row),
    // Left out, not null, when the policy cannot be read at all.
    embedding: embedding?.policy,
    embeddingProblem: embedding?.problem,
    // Left out without 0062, which the portal reads as no library.
    dataNotices,
    updatedBy: row?.updated_by ?? null,
    updatedAt: row?.updated_at ?? null,
  })
}

/** Validate whichever sections the body carries. At least one is
 *  required; an unknown top-level key is ignored, as it always was. */
function validateSettingsInput(
  raw: unknown,
): { ok: true; value: NodeSettingsUpdate } | { ok: false; errors: FieldError[] } {
  const body = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const hasFeatures = 'features' in body
  const hasEmbedding = 'embedding' in body
  const hasDataNotices = 'dataNotices' in body
  if (!hasFeatures && !hasEmbedding && !hasDataNotices) {
    return {
      ok: false,
      errors: [
        { field: 'body', code: 'required', message: 'Send `features`, `embedding`, `dataNotices`, or more than one.' },
      ],
    }
  }
  const errors: FieldError[] = []
  const value: NodeSettingsUpdate = {}
  if (hasFeatures) {
    const features = validateFeaturesInput(body)
    if (features.ok) value.features = features.value
    else errors.push(...features.errors)
  }
  if (hasEmbedding) {
    const embedding = validateEmbedPolicyInput(body.embedding)
    if (embedding.ok) value.embedding = embedding.value
    else errors.push(...embedding.errors)
  }
  if (hasDataNotices) {
    const dataNotices = validateDataNoticeOptionsInput(body.dataNotices)
    if (dataNotices.ok) value.dataNotices = dataNotices.value
    else errors.push(...dataNotices.errors)
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value }
}

export const onRequestGet: PagesFunction<CatalogEnv> = async context => {
  if (!context.env.CATALOG_DB) {
    return jsonError(503, 'binding_missing', 'CATALOG_DB binding is not configured on this deployment.')
  }
  return settingsResponse(context.env.CATALOG_DB)
}

export const onRequestPut: PagesFunction<CatalogEnv> = async context => {
  if (!context.env.CATALOG_DB) {
    return jsonError(503, 'binding_missing', 'CATALOG_DB binding is not configured on this deployment.')
  }
  const publisher = (context.data as unknown as PublisherData).publisher
  if (!isAdmin(publisher)) {
    return jsonError(403, 'forbidden_role', 'Editing node settings is restricted to admins.')
  }

  let body: unknown
  try {
    body = await context.request.json()
  } catch {
    return jsonError(400, 'invalid_json', 'Request body is not valid JSON.')
  }

  const validation = validateSettingsInput(body)
  if (!validation.ok) return json(400, { errors: validation.errors })

  const update = validation.value
  if (update.embedding && (await readEmbedding(context.env.CATALOG_DB)) === undefined) {
    return jsonError(
      503,
      'migration_missing',
      'Apply catalog migration 0057 before saving an embedding policy.',
    )
  }
  // The options as they were, for the audit row. Read before the write,
  // so a write landing in between can blur which save changed what; the
  // library's own writes audit in their batch, these options do not.
  const dataNoticesBefore = update.dataNotices ? await readDataNoticeOptions(context.env.CATALOG_DB) : undefined
  try {
    await setNodeSettings(context.env.CATALOG_DB, publisher, update)
  } catch (err) {
    if (err instanceof NoDefaultNoticeError) return json(409, { error: 'no_default_notice', message: err.message })
    if (err instanceof DataNoticeMigrationMissingError) {
      return jsonError(503, 'migration_missing', 'Apply catalog migration 0062 before saving data-notice options.')
    }
    throw err
  }

  // Metadata names only the sections this write replaced.
  const metadata: Record<string, unknown> = {}
  if (update.features) metadata.disabled = disabledKeys(update.features)
  if (update.embedding) metadata.embedding = update.embedding
  if (update.dataNotices) metadata.dataNotices = { previous: dataNoticesBefore ?? null, next: update.dataNotices }
  await writeAuditEvent(context.env.CATALOG_DB, {
    actor_kind: 'publisher',
    actor_id: publisher.id,
    action: 'node_settings.update',
    subject_kind: 'node_settings',
    subject_id: null,
    metadata_json: JSON.stringify(metadata),
  })
  // Every hot path that carries either section: the middleware and
  // public-handler gate read node-features:v1, the public node-profile
  // payload ships the map to the SPA, and the root middleware reads
  // node-embedding:v1. Busting all three on any write is three KV
  // deletes on a rare admin action, and cannot leave one stale.
  await bustNodeFeaturesCache(context.env.CATALOG_KV)
  await bustNodeProfileCache(context.env.CATALOG_KV)
  await bustNodeEmbeddingCache(context.env.CATALOG_KV)
  // The undecided option changes what the catalog serves for every
  // undecided dataset.
  if (update.dataNotices) await invalidateSnapshot(context.env)

  return settingsResponse(context.env.CATALOG_DB)
}

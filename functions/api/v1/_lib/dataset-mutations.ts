// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Publisher-API write paths for the `datasets` table.
 *
 * Pure data-access on top of D1, mirroring `catalog-store.ts` for
 * the read side. Wraps the row-mutation SQL plus the cross-cutting
 * concerns: ULID minting, slug uniqueness checks, decoration
 * upsert, role-aware visibility filters.
 *
 * Authorisation model:
 *   - Reads (list + single-row fetch) are open to every
 *     authenticated publisher: everyone sees the whole node catalog.
 *   - Writes (update / publish / retract / delete / preview / reindex)
 *     stay owner-scoped: `admin` and the synthetic `service` role may
 *     mutate any row; `publisher` / `readonly` (and any role we don't
 *     recognise) may mutate only rows where `publisher_id = caller.id`.
 *
 * The split is enforced by two helpers:
 *   - `getDatasetById` — unscoped read used by the list + detail
 *     endpoints.
 *   - `getDatasetForPublisher` — the owner-scoped gate the mutation
 *     handlers pre-check with; returns null (→ 404) for a row the
 *     caller may not mutate.
 * `canMutateDataset` exposes the same rule to the route layer so the
 * list / detail responses can stamp a per-row `can_edit` flag the
 * portal uses to show or hide the Edit / Retract / Delete controls.
 *
 * Phase 1a is metadata-only: `data_ref` / `thumbnail_ref` /
 * `legend_ref` / `caption_ref` are bare strings supplied by the
 * caller (typically the CLI). Asset upload + content-digest
 * verification land in Phase 1b.
 */

import { type PublisherRow, isPrivileged } from './publisher-store'
import { can, canOwnOrAny } from './capabilities'
import { normalizeRole } from '../../../../src/types/publisher-roles'
import {
  RESOLVED_DATA_NOTICE_ID_SQL,
  UNDECIDED_DATA_NOTICE_ID_SQL,
  dataNoticeChoice,
  withDataNotices,
  type DatasetRow,
} from './catalog-store'
import { invalidateSnapshot } from './snapshot'
import {
  auditRowText,
  auditRowWritten,
  changedValue,
  datasetAuditNoticeStatement,
  datasetAuditStatement,
} from './audit-store'
import type { CatalogEnv } from './env'
import { newUlid } from './ulid'
import {
  auditedDraftFields,
  deriveSlug,
  validateDraftCreate,
  validateDraftUpdate,
  validateForPublish,
  validateMetadataAnnotations,
  type DatasetDraftBody,
  type ValidationError,
} from './validators'
import type { JobQueue } from './job-queue'
import {
  embedDatasetJob,
  type EmbedDatasetEnv,
  type EmbedDatasetJobPayload,
} from './embed-dataset-job'
import { deleteEmbedding } from './vectorize-store'
import {
  DataNoticeMigrationMissingError,
  readNoticeChoiceState,
  readPublishNoticeState,
  unreadableNotice,
} from './data-notice-store'
import { resolveAssetRefStrict } from './r2-public-url'
import {
  bodyTouchesVolume,
  hasVolume,
  hasVolumeColumns,
  isMissingVolumeSchema,
  VOLUME_COLUMNS,
  VOLUME_EMPTY_GUARD,
  volumeMigrationMissing,
  volumePublishErrors,
  volumeRuleChanged,
  volumeRulesGuard,
  type VolumeGuard,
} from './volume-publish'
import { atlasUploadsSupersededByEdit } from './volume-atlas'

/**
 * Optional dependencies the mutation functions accept so the route
 * layer can wire post-response background work (`WaitUntilJobQueue`)
 * and tests can inject a `CapturingJobQueue` to assert on enqueue
 * shape without exercising the job body.
 *
 * `jobQueue` carries the embed / delete-embedding work for Phase 1c.
 * When omitted, mutations run their D1 + KV side effects only;
 * embedding work is silently skipped. That keeps the existing
 * pre-1c test surface working unchanged and makes the integration
 * opt-in at the route layer.
 */
export interface MutationDeps {
  jobQueue?: JobQueue
}

/** A publish or retract's dependencies, and who is acting, for the
 *  audit row written in the write's own batch. Required, so a new
 *  caller has to choose: the routes pass the signed-in publisher, and
 *  `null`, which writes no audit row, is for tests (found in review). */
export interface PublishDeps extends MutationDeps {
  actor: { id: string } | null
}

function datasetNotFound(id: string): DraftCreateOutcome {
  return { ok: false, status: 404, errors: [{ field: 'id', code: 'not_found', message: `Dataset ${id} not found.` }] }
}

/** Job-queue task name for embed work. Stable across phases. */
export const EMBED_JOB_NAME = 'embed_dataset'

/** Job-queue task name for vector deletion. */
export const DELETE_EMBEDDING_JOB_NAME = 'delete_dataset_embedding'

interface DeleteEmbeddingJobPayload {
  dataset_id: string
}

/**
 * Whether the embed pipeline has the bindings (or mock flags) it
 * needs to do its work. When false, the enqueue helpers return
 * early without scheduling a job — a deploy that hasn't wired
 * Vectorize / Workers AI yet keeps publishing and retracting
 * normally, with only the docent's search surface degraded.
 *
 * Exported for the route layer's test injection point and for
 * future operator-side health-check endpoints.
 */
export function isEmbedConfigured(env: CatalogEnv): boolean {
  const haveAi = env.AI != null || env.MOCK_AI === 'true'
  const haveVec = env.CATALOG_VECTORIZE != null || env.MOCK_VECTORIZE === 'true'
  return haveAi && haveVec
}

async function enqueueEmbed(
  deps: MutationDeps,
  env: CatalogEnv,
  datasetId: string,
): Promise<void> {
  if (!deps.jobQueue) return
  if (!isEmbedConfigured(env)) return
  await deps.jobQueue.enqueue<EmbedDatasetJobPayload>(
    EMBED_JOB_NAME,
    (jobEnv, payload) => embedDatasetJob(jobEnv as EmbedDatasetEnv, payload),
    { dataset_id: datasetId },
  )
}

async function enqueueDeleteEmbedding(
  deps: MutationDeps,
  env: CatalogEnv,
  datasetId: string,
): Promise<void> {
  if (!deps.jobQueue) return
  // Vector deletion needs only the Vectorize binding; AI is irrelevant
  // here. Still gate on the binding so a Vectorize-less deploy doesn't
  // log a ConfigurationError on every retract.
  const haveVec = env.CATALOG_VECTORIZE != null || env.MOCK_VECTORIZE === 'true'
  if (!haveVec) return
  await deps.jobQueue.enqueue<DeleteEmbeddingJobPayload>(
    DELETE_EMBEDDING_JOB_NAME,
    (jobEnv, payload) => deleteEmbedding(jobEnv as CatalogEnv, payload.dataset_id),
    { dataset_id: datasetId },
  )
}

export interface DraftCreateResult {
  ok: true
  dataset: DatasetRow
  /** Set when the write changed the dataset's data-notice choice, as
   *  its audit row records it. */
  dataNotice?: DataNoticeChange
}

/** The columns that decide which dataset a visitor reaches and whether
 *  they reach it, and the title they know it by. The row keeps only
 *  the new value, so an update's audit row records each one it
 *  changed, before and after: with the notice each row resolves to,
 *  that is how a dataset moved onto a row without a notice is followed
 *  (`docs/DATA_DISCLAIMER_PLAN.md`, question 19). Each is bounded by
 *  its validator, so the audit row stays small. */
export const IDENTITY_COLUMNS = ['slug', 'title', 'data_ref', 'legacy_id', 'visibility', 'is_hidden'] as const
type IdentityColumn = (typeof IDENTITY_COLUMNS)[number]

/** A change to a dataset's data-notice choice: `from` and `to` are each
 *  a notice id, `none` ("No notice") or `undecided`, and `shownBefore`
 *  is the notice the row resolved to before the write (the assigned
 *  one, or the default an undecided dataset resolves to), or null. */
export interface DataNoticeChange {
  from: string
  to: string
  shownBefore: string | null
}
export interface DraftCreateFailure {
  ok: false
  status: number
  errors: ValidationError[]
}
export type DraftCreateOutcome = DraftCreateResult | DraftCreateFailure

/** An update's outcome. Its `dataset` is null when a delete landed after
 *  the write's batch committed: the write and its audit row stand, the
 *  route answers 404, and the type makes every reader say so. */
export type UpdateOutcome =
  | DraftCreateFailure
  | (Omit<DraftCreateResult, 'dataset'> & { dataset: DatasetRow | null })

/**
 * Apply the role-aware *mutation* predicate to an existing query.
 * Returns the WHERE fragment + binds to splice into the caller's
 * SQL. The fragment is a no-op (`'1=1'`) for privileged callers so
 * the caller can keep the SQL shape uniform. Reads no longer use
 * this (the whole catalog is visible to every publisher); it now
 * only gates the owner-scoped write path via `getDatasetForPublisher`.
 */
function publisherScope(publisher: PublisherRow): { sql: string; binds: unknown[] } {
  // The mutation-visibility gate: callers who may edit any row see the
  // whole table; everyone else only their own. (Editors gain
  // `content.edit.any` in a later phase; today only admin/service hold
  // it, so this is behavior-identical to the old isPrivileged check.)
  if (can(publisher, 'content.edit.any')) return { sql: '1=1', binds: [] }
  return { sql: 'publisher_id = ?', binds: [publisher.id] }
}

/**
 * Whether `publisher` may mutate (edit / publish / retract / delete /
 * preview / reindex) the given row. Privileged callers may mutate
 * anything; everyone else only their own rows. This is the single
 * source of truth for the write rule — the mutation gate
 * (`getDatasetForPublisher`) and the route layer's `can_edit` flag
 * both derive from it.
 */
export function canMutateDataset(
  publisher: PublisherRow,
  row: Pick<DatasetRow, 'publisher_id'>,
): boolean {
  return canOwnOrAny(publisher, row.publisher_id, 'content.edit.own', 'content.edit.any')
}

/**
 * Collapse undefined / null / empty / whitespace-only strings to
 * NULL on the way to D1. Used by Phase 3d's `celestial_body`
 * column so a publisher posting `""` is treated the same as
 * omission (the "Earth implicit" convention) — defense in depth
 * for both the SOS importer (which already strips empties) and
 * the future publisher-portal client.
 */
/** Accept only a finite positive rate; anything else stores NULL.
 *  The validator rejects these before they reach here, so this is the
 *  second line rather than the first — but the value ends up as an
 *  ffmpeg argument and as the chunk-grid divisor, where a 0 is a
 *  division by zero rather than a cosmetic wrong. */
function sanePlaybackFps(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (value == null) return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

export interface ListOptions {
  status?: 'draft' | 'published' | 'retracted'
  /** The data-notice choice to list (0062): a library entry's id
   *  (datasets **assigned** that entry, not undecided rows showing it
   *  as the default), `none` for datasets marked *No notice*, or
   *  `undecided` for datasets nobody has decided for. The portal's
   *  triage worklist (`docs/DATA_DISCLAIMER_PLAN.md`, the follow-ups 1a
   *  leaves for 1c). On a database without 0062 the query throws, which
   *  the route answers with 503 `migration_missing`. */
  notice?: string
  limit?: number
  cursor?: string
}

/** Whether a row is live: published and not retracted, so an edit to
 *  it reaches the catalog at once. */
function isLive(row: Pick<DatasetRow, 'published_at' | 'retracted_at'>): boolean {
  return row.published_at != null && row.retracted_at == null
}

/** The asset resolver the catalog serves with, so the volume check
 *  resolves an `r2:` atlas exactly as a read will. */
function catalogResolver(env: CatalogEnv) {
  return (ref: string | null | undefined) => resolveAssetRefStrict(env, ref)
}

/** Whether the row as stored still passes a volume guard, for telling
 *  a refusal by it from the write's other guards. */
async function volumeGuardHolds(db: D1Database, id: string, guard: VolumeGuard): Promise<boolean> {
  const held = await db
    .prepare(`SELECT 1 AS held FROM datasets WHERE id = ? AND ${guard.sql}`)
    .bind(id, ...guard.binds)
    .first()
  return held !== null
}

function volumeChanged(): ValidationError {
  return {
    field: 'volume',
    code: 'concurrent_update',
    message: 'The dataset, or its volume, changed while the volume was being checked. Nothing was saved; reload and retry.',
  }
}

export async function listDatasetsForPublisher(
  db: D1Database,
  // Every authenticated publisher sees the whole node catalog, so the
  // list is no longer owner-scoped. The caller is retained in the
  // signature because the route layer still needs it to stamp the
  // per-row `can_edit` flag (see `canMutateDataset`), and to keep the
  // call sites stable.
  _publisher: PublisherRow,
  options: ListOptions = {},
): Promise<{ datasets: DatasetRow[]; next_cursor: string | null }> {
  const where: string[] = []
  const binds: unknown[] = []

  if (options.status === 'draft') {
    where.push('published_at IS NULL AND retracted_at IS NULL')
  } else if (options.status === 'published') {
    where.push('published_at IS NOT NULL AND retracted_at IS NULL')
  } else if (options.status === 'retracted') {
    where.push('retracted_at IS NOT NULL')
  }

  if (options.notice === 'undecided') {
    where.push('data_notice_id IS NULL AND data_notice_decided_at IS NULL')
  } else if (options.notice === 'none') {
    where.push('data_notice_id IS NULL AND data_notice_decided_at IS NOT NULL')
  } else if (options.notice) {
    where.push('data_notice_id = ?')
    binds.push(options.notice)
  }

  if (options.cursor) {
    where.push('id > ?')
    binds.push(options.cursor)
  }

  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200)
  // With no status/cursor filter the predicate list is empty, so omit
  // the WHERE clause entirely rather than emit a dangling `WHERE`.
  // Each predicate is parenthesised so one that ever gains an `OR`
  // cannot bind across its neighbours.
  const whereClause = where.length ? `WHERE ${where.map(w => `(${w})`).join(' AND ')}` : ''
  const sql = `
    SELECT * FROM datasets
    ${whereClause}
    ORDER BY id ASC
    LIMIT ?
  `
  const result = await db
    .prepare(sql)
    .bind(...binds, limit + 1)
    .all<DatasetRow>()
  const rows = result.results ?? []
  const hasMore = rows.length > limit
  const datasets = hasMore ? rows.slice(0, limit) : rows
  const next_cursor = hasMore ? datasets[datasets.length - 1].id : null
  return { datasets, next_cursor }
}

/**
 * Unscoped single-row read by id. Backs the list + detail read
 * endpoints, which are open to every authenticated publisher. Returns
 * null only when the row genuinely does not exist. Mutation handlers
 * must not use this — they gate on `getDatasetForPublisher` so the
 * owner boundary is preserved.
 */
export async function getDatasetById(
  db: D1Database,
  id: string,
): Promise<DatasetRow | null> {
  const row = await db
    .prepare('SELECT * FROM datasets WHERE id = ? LIMIT 1')
    .bind(id)
    .first<DatasetRow>()
  return row ?? null
}

export async function getDatasetForPublisher(
  db: D1Database,
  publisher: PublisherRow,
  id: string,
): Promise<DatasetRow | null> {
  const scope = publisherScope(publisher)
  const row = await db
    .prepare(`SELECT * FROM datasets WHERE id = ? AND ${scope.sql} LIMIT 1`)
    .bind(id, ...scope.binds)
    .first<DatasetRow>()
  return row ?? null
}

async function slugInUse(db: D1Database, slug: string, excludingId?: string): Promise<boolean> {
  const sql = excludingId
    ? 'SELECT id FROM datasets WHERE slug = ? AND id != ? LIMIT 1'
    : 'SELECT id FROM datasets WHERE slug = ? LIMIT 1'
  const binds = excludingId ? [slug, excludingId] : [slug]
  const row = await db
    .prepare(sql)
    .bind(...binds)
    .first<{ id: string }>()
  return row != null
}

async function ensureUniqueSlug(
  db: D1Database,
  desired: string,
  excludingId?: string,
): Promise<string> {
  let candidate = desired
  let n = 1
  while (await slugInUse(db, candidate, excludingId)) {
    n++
    candidate = `${desired}-${n}`.slice(0, 64)
    if (n > 100) throw new Error('Could not allocate a unique slug')
  }
  return candidate
}

/**
 * The statements that replace a dataset's categories, keywords and
 * tags, for its write's batch. Replace-all semantics: a missing field
 * leaves the decoration alone, a present one replaces it. The CLI sends
 * the full set on each PUT so a partial patch on the wire never
 * silently drops rows it didn't include.
 *
 * Each runs only where `written` holds (the write's audit row exists),
 * so the decorations land exactly when the write does. In the batch,
 * not after it: written one statement a value after the row committed,
 * a PUT naming 6 categories, 20 keywords and 20 tags made 55 to 58 D1
 * calls, past the 50 the Free plan allows an invocation, and could
 * commit the row and fail partway through its tags with no audit row
 * (found in security review). Each kind is one statement over a JSON
 * list, so a batch is the same size whatever the body names. Each list
 * is deduplicated first, since the tables' primary keys refuse a
 * repeat and the refusal would fail the whole write.
 */
function decorationStatements(
  db: D1Database,
  id: string,
  body: DatasetDraftBody,
  written: { sql: string; binds: unknown[] },
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = []
  const replace = (table: string, columns: string, values: string, rows: unknown[]) => {
    statements.push(
      db.prepare(`DELETE FROM ${table} WHERE dataset_id = ? AND ${written.sql}`).bind(id, ...written.binds),
    )
    if (!rows.length) return
    statements.push(
      db
        .prepare(
          `INSERT INTO ${table} (dataset_id, ${columns})
           SELECT ?, ${values} FROM json_each(?) WHERE ${written.sql}`,
        )
        .bind(id, JSON.stringify(rows), ...written.binds),
    )
  }
  if (body.categories !== undefined) {
    const pairs = Object.entries(body.categories ?? {}).flatMap(([facet, values]) =>
      [...new Set(values)].map(value => [facet, value]),
    )
    replace('dataset_categories', 'facet, value', "json_extract(value, '$[0]'), json_extract(value, '$[1]')", pairs)
  }
  if (body.keywords !== undefined) {
    replace('dataset_keywords', 'keyword', 'value', [...new Set(body.keywords ?? [])])
  }
  if (body.tags !== undefined) {
    replace('dataset_tags', 'tag', 'value', [...new Set(body.tags ?? [])])
  }
  return statements
}

/**
 * Gate the `legacy_id` field to privileged callers (staff / service
 * tokens). The field is bulk-import provenance metadata; community
 * publishers have no legitimate use case for setting it, and
 * allowing it would leak existence of out-of-scope rows through
 * the unique-constraint conflict path (the 409 message includes
 * the existing dataset id). Returns a 403 outcome when an
 * unprivileged caller tries to set it; returns null when the
 * caller is allowed to proceed.
 */
function checkLegacyIdAllowed(
  publisher: PublisherRow,
  body: DatasetDraftBody,
): DraftCreateFailure | null {
  if (body.legacy_id === undefined) return null
  if (isPrivileged(publisher)) return null
  return {
    ok: false,
    status: 403,
    errors: [
      {
        field: 'legacy_id',
        code: 'forbidden',
        message: 'legacy_id may only be set by privileged publishers (staff / service token).',
      },
    ],
  }
}

/**
 * Whether `publisher` may change the data notice a dataset shows, by
 * taking it off or by replacing it with another library entry: an
 * editor or admin (`content.publish.any`). Taking one off was the
 * plan's rule from the start; replacing one joined it on 2026-12-13
 * (`docs/DATA_DISCLAIMER_PLAN.md`, question 18), since a swap traded a
 * strict notice for a milder one as surely as a removal, and a service
 * token could do it across the catalog. Anyone who may edit a dataset
 * may still give a notice to one that shows none, or choose the notice
 * it already shows. A service token
 * holds that capability too but is a machine credential, so it never
 * may, on create as well as on update: a create exemption let a leaked
 * token delete a dataset and create it again as "No notice" while the
 * node showed its default (found in review; the maintainer dropped the
 * exemption, 2026-12-09). A token may still mark a dataset "No notice"
 * when nothing showed before, which is every new dataset while the
 * node shows no default. The gate reads only the row being written, so
 * a dataset moved onto a row without a notice (deleted and created
 * again with the option off, or its data given to another row) is not
 * refused. The maintainer accepted that and asked that the audit show
 * it: every dataset audit row records the notice of the row it touches
 * (`audit-store.ts`), a delete the slug and legacy_id of the row it
 * removed, and an update the identity columns it changed
 * (`docs/DATA_DISCLAIMER_PLAN.md`, question 19).
 */
function mayChangeShownNotice(publisher: PublisherRow): boolean {
  return can(publisher, 'content.publish.any') && normalizeRole(publisher.role) !== 'service'
}

/** What a create or update writes to the notice columns: the id to
 *  record (null is "No notice"), stamped as a decision, and what the
 *  write must hold to land. */
interface NoticeWrite {
  id: string | null
  /** The choice and the shown notice as read, which the write holds (an
   *  update in its WHERE, a create as the default an undecided dataset
   *  shows). `change`, the audit row and the change gate are judged
   *  from them, so a write landing after another writer changed either
   *  would record the wrong change, or none, or take off or replace a
   *  notice the gate would refuse. Required, so no write can go
   *  unguarded. */
  expect: { id: string | null; decided: boolean; shown: string | null }
  /** The caller may not change a shown notice, so the write is allowed
   *  only because it leaves what the dataset showed when read: nothing,
   *  or the entry chosen. A write refused because the dataset now shows
   *  a different notice is answered 403 rather than 409. */
  guardChange: boolean
}

type NoticeChoiceOutcome =
  | DraftCreateFailure
  | {
      ok: true
      /** Absent: the notice columns are left as they are. */
      write?: NoticeWrite
      change?: DataNoticeChange
    }

/**
 * Judge the `data_notice_id` a create or update was sent
 * (`docs/DATA_DISCLAIMER_PLAN.md` §API). An id assigns that notice and
 * `'none'` records "No notice". `null` is the value a read returns for
 * a dataset with no assigned notice, so it takes an assigned notice off
 * (recorded as "No notice") and otherwise changes nothing: a row sent
 * back as it was read keeps an undecided dataset undecided.
 *
 * The library must exist to record anything (503 `migration_missing`
 * without 0062), an id must name an entry (400 `unknown`) that shows
 * visitors something (400 `unreadable`, unless the dataset already
 * holds it), and taking a shown notice off or choosing a different entry
 * in its place needs {@link mayChangeShownNotice} (403 `forbidden`).
 * "Shown" means what the dataset showed before the write: its assigned
 * notice, or, while undecided (a create included), the default the node
 * shows on undecided datasets, counted even when a reader cannot draw
 * it, as the removal rule always has (it errs toward keeping a notice).
 * `current` is the row before the write, null on create.
 */
async function checkDataNoticeChoice(
  db: D1Database,
  publisher: PublisherRow,
  body: DatasetDraftBody,
  current: DatasetRow | null,
): Promise<NoticeChoiceOutcome> {
  const sent = body.data_notice_id
  if (sent === undefined) return { ok: true }
  // A null against no assigned notice changes nothing, and asks nothing
  // of the database (a round trip on a node without 0062 keeps working).
  if (sent === null && !current?.data_notice_id) return { ok: true }
  const chosen: string | null = sent === null || sent === 'none' ? null : sent
  let state: Awaited<ReturnType<typeof readNoticeChoiceState>>
  try {
    state = await readNoticeChoiceState(db, chosen)
  } catch (err) {
    if (!(err instanceof DataNoticeMigrationMissingError)) throw err
    return {
      ok: false,
      status: 503,
      errors: [{ field: 'data_notice_id', code: 'migration_missing', message: err.message }],
    }
  }
  if (state.entry === 'missing') {
    return {
      ok: false,
      status: 400,
      errors: [{ field: 'data_notice_id', code: 'unknown', message: `No data notice with id ${chosen}.` }],
    }
  }
  // Only a change of assignment is refused: a row sent back with the
  // entry it already holds changes nothing visitors see, and refusing
  // it would block every other edit to that dataset until an admin
  // repairs the library.
  if (chosen !== null && state.entry === 'unreadable' && chosen !== current?.data_notice_id) {
    return { ok: false, status: 400, errors: [unreadableNotice('data_notice_id', chosen)] }
  }
  const before = dataNoticeChoice(current)
  const shownBefore =
    current?.data_notice_id ?? (before === 'undecided' ? state.undecidedShows : null)
  const mayChange = mayChangeShownNotice(publisher)
  // A removal (chosen null) and a swap (another entry) alike: only the
  // shown notice itself, or a notice where none showed, is anyone's.
  if (shownBefore !== null && chosen !== shownBefore && !mayChange) return noticeChangeForbidden()
  const after = chosen ?? 'none'
  return {
    ok: true,
    write: {
      id: chosen,
      expect: {
        id: current?.data_notice_id ?? null,
        decided: current?.data_notice_decided_at != null,
        shown: shownBefore,
      },
      guardChange: !mayChange,
    },
    change: after === before ? undefined : { from: before, to: after, shownBefore },
  }
}

/** A write that failed on the notice's foreign key: the notice was
 *  deleted between the check and the write. */
function isNoticeForeignKeyFailure(err: unknown): boolean {
  return /FOREIGN KEY constraint failed/i.test(err instanceof Error ? err.message : String(err))
}

function noticeChangeForbidden(): DraftCreateFailure {
  return {
    ok: false,
    status: 403,
    errors: [
      {
        field: 'data_notice_id',
        code: 'forbidden',
        message:
          'Only an editor or admin signed in as themselves can take a dataset\'s data notice off or replace it ' +
          'with another; a service token never may. Leave the notice as it is and ask an editor or admin to ' +
          'change it.',
      },
    ],
  }
}

/** Whether a guarded write that lost a race is refused by the change
 *  gate: the dataset now shows a notice other than the one chosen. */
function changeNowForbidden(write: NoticeWrite | undefined, shown: string | null | undefined): boolean {
  return write?.guardChange === true && shown != null && shown !== write.id
}

function noticeGone(id: string): DraftCreateFailure {
  return {
    ok: false,
    status: 400,
    errors: [{ field: 'data_notice_id', code: 'unknown', message: `No data notice with id ${id}.` }],
  }
}

/**
 * Insert a new draft dataset. Returns either the inserted row
 * (`ok: true`) or a 4xx outcome with validation errors.
 */
export async function createDataset(
  env: CatalogEnv,
  publisher: PublisherRow,
  body: DatasetDraftBody,
): Promise<DraftCreateOutcome> {
  const errors = validateDraftCreate(body)
  if (errors.length) return { ok: false, status: 400, errors }

  const legacyIdGate = checkLegacyIdAllowed(publisher, body)
  if (legacyIdGate) return legacyIdGate

  const db = env.CATALOG_DB!
  const noticeChoice = await checkDataNoticeChoice(db, publisher, body, null)
  if (!noticeChoice.ok) return noticeChoice
  const desiredSlug = body.slug ?? deriveSlug(body.title!)
  const slug = await ensureUniqueSlug(db, desiredSlug)

  const id = newUlid()
  const now = new Date().toISOString()

  // The unique partial index on `legacy_id` (migration 0008) means
  // a duplicate import would surface as a SQLite UNIQUE-constraint
  // failure. Pre-check so the importer gets a structured 409 with
  // the existing row's id rather than an opaque write error. Only
  // staff reach this branch (the privilege gate above blocks
  // community callers), so the existing-id surfaced in the message
  // isn't a cross-tenant existence leak.
  if (body.legacy_id) {
    const existing = await db
      .prepare('SELECT id FROM datasets WHERE legacy_id = ? LIMIT 1')
      .bind(body.legacy_id)
      .first<{ id: string }>()
    if (existing) {
      return {
        ok: false,
        status: 409,
        errors: [
          {
            field: 'legacy_id',
            code: 'conflict',
            message: `legacy_id "${body.legacy_id}" already imported as ${existing.id}.`,
          },
        ],
      }
    }
  }

  // The notice columns (0062) are named only when the body makes a
  // choice, so a create that makes none still works on a database
  // without the migration. A choice is stamped with when and by whom.
  const noticeWrite = noticeChoice.write
  const noticeChosen = noticeWrite !== undefined
  const noticeColumns = noticeChosen ? ', data_notice_id, data_notice_decided_at, data_notice_decided_by' : ''
  const noticeMarks = noticeChosen ? ',?,?,?' : ''
  // A new dataset is undecided until this lands, so the notice it showed
  // before the choice is the node's undecided default, and the change
  // gate and the audit row were judged against that default as read.
  // The insert holds it, as an update holds its row: a default turned
  // on, off or moved since the read leaves nothing written, and the
  // caller is refused below (403 when the gate no longer passes, else
  // 409).
  const noticeExpect = noticeWrite?.expect
  const noticeGuard = noticeExpect ? `\n       WHERE ${UNDECIDED_DATA_NOTICE_ID_SQL} IS ?` : ''
  // The volume's columns (0063), likewise named only when the body sets
  // one, so a create without a volume works on a database without them.
  const volumeChosen = VOLUME_COLUMNS.some(column => body[column] != null && body[column] !== '')
  const volumeColumns = volumeChosen ? `, ${VOLUME_COLUMNS.join(', ')}` : ''
  const volumeMarks = volumeChosen ? ',?,?,?,?' : ''
  // And the legend's description (0066), for the same reason.
  const legendDescription = normalizeOptionalString(body.legend_description ?? undefined)
  const legendColumn = legendDescription ? ', legend_description' : ''
  const legendMark = legendDescription ? ',?' : ''
  const insert = db
    .prepare(
      `INSERT INTO datasets (
         id, slug, origin_node, title, abstract, organization, format, data_ref,
         thumbnail_ref, legend_ref, caption_ref, color_table_ref, website_link,
         start_time, end_time, period, weight, visibility, is_hidden, run_tour_on_load,
         license_spdx, license_url, license_statement, attribution_text,
         rights_holder, doi, citation_text, legacy_id,
         probing_info,
         bbox_n, bbox_s, bbox_w, bbox_e,
         celestial_body, radius_mi, lon_origin, is_flipped_in_y,
         render_encoding, color_scale, playback_fps,
         bbox_provenance, bbox_evidence, temporal_semantics, temporal_evidence, resource_kind,
         schema_version, created_at, updated_at, published_at, publisher_id${legendColumn}${volumeColumns}${noticeColumns}
       ) SELECT ?,?,(SELECT node_id FROM node_identity LIMIT 1),?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?${legendMark}${volumeMarks}${noticeMarks}${noticeGuard}`,
    )
    .bind(
      id,
      slug,
      body.title,
      body.abstract ?? null,
      body.organization ?? null,
      body.format,
      // The schema declares data_ref NOT NULL because production
      // rows always carry a backing reference. Drafts allow it to
      // be empty so the publisher can fill it in before flipping
      // to published — the publish-readiness validator refuses
      // empty data_ref.
      body.data_ref ?? '',
      body.thumbnail_ref ?? null,
      body.legend_ref ?? null,
      body.caption_ref ?? null,
      body.color_table_ref ?? null,
      body.website_link ?? null,
      body.start_time ?? null,
      body.end_time ?? null,
      body.period ?? null,
      body.weight ?? 0,
      body.visibility ?? 'public',
      body.is_hidden ? 1 : 0,
      body.run_tour_on_load ?? null,
      body.license_spdx ?? null,
      body.license_url ?? null,
      body.license_statement ?? null,
      body.attribution_text ?? null,
      body.rights_holder ?? null,
      body.doi ?? null,
      body.citation_text ?? null,
      body.legacy_id ?? null,
      // Phase 3b restored probing_info from the SOS snapshot.
      // Validated upstream as a plain JSON-stringified blob; D1
      // stores it verbatim and the serializer hands it back to
      // callers unchanged. NULL on rows that don't carry it.
      body.probing_info ?? null,
      // Phase 3d typed bbox + non-Earth metadata. NULL when
      // omitted; the serializer surfaces them only on populated
      // rows so the wire stays terse for the common case.
      body.bounding_box?.n ?? null,
      body.bounding_box?.s ?? null,
      body.bounding_box?.w ?? null,
      body.bounding_box?.e ?? null,
      // celestial_body: blank/whitespace collapses to NULL so the
      // "Earth implicit" convention is preserved on the read side.
      // (The SOS importer already strips empties, but a publisher-
      // portal caller could still post `""` and we want defense in
      // depth.)
      normalizeOptionalString(body.celestial_body),
      body.radius_mi ?? null,
      body.lon_origin ?? null,
      // is_flipped_in_y: both undefined and explicit null map to
      // NULL (the column's default state); booleans round-trip
      // through 0/1.
      body.is_flipped_in_y == null ? null : body.is_flipped_in_y ? 1 : 0,
      // render_encoding / color_scale: NULL means "a picture",
      // which is every row created before this pair existed and
      // every row a publisher creates without opting in.
      normalizeOptionalString(body.render_encoding ?? undefined),
      normalizeOptionalString(body.color_scale ?? undefined),
      // Presentation only, consulted by the image-sequence transcode.
      // NULL is "hold each frame 1/30 s" — what every existing
      // dataset already does. Clamped as well as validated: this value
      // becomes an ffmpeg argument and the chunk-grid divisor, and a 0
      // reaching either is worse than a rejected write.
      sanePlaybackFps(body.playback_fps),
      body.bbox_provenance ?? 'unknown',
      normalizeOptionalString(body.bbox_evidence),
      body.temporal_semantics ?? 'unknown',
      normalizeOptionalString(body.temporal_evidence),
      body.resource_kind ?? 'unknown',
      1,
      now,
      now,
      null,
      publisher.id,
      ...(legendDescription ? [legendDescription] : []),
      // A draft's volume is checked a field at a time (the validator);
      // the four together are the publish check's (`volume-publish.ts`).
      ...(volumeChosen ? VOLUME_COLUMNS.map(column => normalizeOptionalString(body[column] ?? undefined)) : []),
      ...(noticeWrite ? [noticeWrite.id, now, publisher.id] : []),
      ...(noticeExpect ? [noticeExpect.shown] : []),
    )
  // What identifies the new row, which a row created in place of a
  // deleted one can share with it: its slug, title, legacy_id or data
  // (question 19).
  const auditMetadata = {
    slug,
    title: body.title,
    ...(body.legacy_id ? { legacy_id: body.legacy_id } : {}),
    ...(body.data_ref ? { data_ref: body.data_ref } : {}),
    format: body.format,
    visibility: body.visibility ?? 'public',
    ...(noticeChoice.change ? { dataNotice: noticeChoice.change } : {}),
  }
  let inserted: D1Result
  try {
    inserted = await withDataNotices(async withNotices => {
      // Selected from the new row, after the insert in its batch: written
      // exactly when the row is, with the notice the row starts with.
      const audit = datasetAuditStatement(db, {
        actorId: publisher.id,
        action: 'dataset.create',
        datasetId: id,
        now,
        metadata: auditMetadata,
        notice: withNotices,
      })
      const [result] = await db.batch([
        insert,
        audit.statement,
        ...decorationStatements(db, id, body, auditRowWritten(audit.id)),
      ])
      return result
    })
  } catch (err) {
    if (noticeWrite?.id && isNoticeForeignKeyFailure(err)) return noticeGone(noticeWrite.id)
    if (volumeChosen && isMissingVolumeSchema(err)) {
      const field = VOLUME_COLUMNS.find(column => body[column] != null && body[column] !== '')!
      return { ok: false, status: 503, errors: [volumeMigrationMissing(field)] }
    }
    throw err
  }
  if (noticeExpect && (inserted.meta?.changes ?? 0) === 0) {
    const held = await db
      .prepare(`SELECT ${UNDECIDED_DATA_NOTICE_ID_SQL} AS shown`)
      .first<{ shown: string | null }>()
    if (changeNowForbidden(noticeWrite, held?.shown)) return noticeChangeForbidden()
    return {
      ok: false,
      status: 409,
      errors: [
        {
          field: 'data_notice_id',
          code: 'concurrent_update',
          message: "The node's default data notice changed while saving. Nothing was saved; send the request again.",
        },
      ],
    }
  }

  const row = await db
    .prepare('SELECT * FROM datasets WHERE id = ?')
    .bind(id)
    .first<DatasetRow>()
  return { ok: true, dataset: row!, ...(noticeChoice.change ? { dataNotice: noticeChoice.change } : {}) }
}

function resolveMetadataEvidence(
  current: string | null, supplied: string | null | undefined,
  reset: boolean, changed: boolean, assertion: string | null | undefined,
): string | null {
  if (reset) return null
  if (supplied !== undefined) return normalizeOptionalString(supplied)
  if (changed || assertion === null || assertion === 'unknown') return null
  return current
}

/**
 * Patch an existing draft (or published) dataset. The handler
 * pre-checks ownership via `getDatasetForPublisher`; this function
 * trusts the caller has already proven access.
 */
export async function updateDataset(
  env: CatalogEnv,
  publisher: PublisherRow,
  id: string,
  body: DatasetDraftBody,
  deps: MutationDeps = {},
): Promise<UpdateOutcome> {
  const errors = validateDraftUpdate(body)
  if (errors.length) return { ok: false, status: 400, errors }

  const legacyIdGate = checkLegacyIdAllowed(publisher, body)
  if (legacyIdGate) return legacyIdGate

  const db = env.CATALOG_DB!

  // Validate the final metadata state, not just this partial request. In
  // particular, clearing evidence alone must not leave an asserted claim.
  const currentMetadata = await getDatasetForPublisher(db, publisher, id)
  if (!currentMetadata) {
    return { ok: false, status: 404, errors: [{ field: 'id', code: 'not_found', message: 'Dataset not found.' }] }
  }
  // Whether the database has run 0063, read off the row (`SELECT *`).
  const volumeColumns = hasVolumeColumns(currentMetadata)
  const hasLegendDescription = 'legend_description' in currentMetadata
  if (!hasLegendDescription && body.legend_description?.trim()) {
    return {
      ok: false,
      status: 400,
      errors: [{ field: 'legend_description', code: 'unavailable', message: 'This node cannot store a legend description until migration 0066 is applied.' }],
    }
  }
  // A pending stamp does not identify which source a PATCH describes: failure
  // may restore/retain the old asset. Refuse assertions (even same-value
  // reaffirmations or evidence-only edits) until it settles. Clearing remains
  // allowed, and untouched facts survive verified same-source re-encoding.
  // All these inputs make metadataTouched true below; its atomic comparison
  // includes transcoding + active upload so a stamp after this read also fails.
  if (currentMetadata.transcoding === 1) {
    const assertionFields = [
      ...(['bbox_provenance', 'temporal_semantics', 'resource_kind'] as const).filter(
        field => body[field] != null && body[field] !== 'unknown',
      ),
      ...(['bbox_evidence', 'temporal_evidence'] as const).filter(
        field => normalizeOptionalString(body[field]) !== null,
      ),
    ]
    if (assertionFields.length) {
      return {
        ok: false, status: 409,
        errors: assertionFields.map(field => ({
          field, code: 'transcoding_in_progress',
          message: 'Cannot assert source metadata while a transcode is in flight. Wait for it to finish, then retry.',
        })),
      }
    }
  }
  // A publisher's explicit source swap can designate a different product.
  // Internal upload/transcode transitions have their own source-aware policy.
  const formatChanges = body.format !== undefined && body.format !== currentMetadata.format
  const dataRefChanges = body.data_ref !== undefined && body.data_ref !== currentMetadata.data_ref
  const sourceChanged = formatChanges || dataRefChanges
  const bboxTouched = sourceChanged || body.bounding_box !== undefined || body.bbox_provenance !== undefined || body.bbox_evidence !== undefined
  const timeTouched = sourceChanged || body.start_time !== undefined || body.end_time !== undefined || body.period !== undefined ||
    body.temporal_semantics !== undefined || body.temporal_evidence !== undefined
  const metadataTouched = bboxTouched || timeTouched || body.resource_kind !== undefined ||
    body.format !== undefined || body.data_ref !== undefined
  const bboxChanged = body.bounding_box !== undefined && (
    (body.bounding_box?.n ?? null) !== currentMetadata.bbox_n ||
    (body.bounding_box?.s ?? null) !== currentMetadata.bbox_s ||
    (body.bounding_box?.w ?? null) !== currentMetadata.bbox_w ||
    (body.bounding_box?.e ?? null) !== currentMetadata.bbox_e
  )
  const timeChanged = (['start_time', 'end_time', 'period'] as const).some(
    field => body[field] !== undefined && body[field] !== currentMetadata[field],
  )
  const resetBbox = (bboxChanged || sourceChanged) && body.bbox_provenance === undefined
  const resetTime = (timeChanged || sourceChanged) && body.temporal_semantics === undefined
  const mergedMetadata: DatasetDraftBody = {
    // A partially populated legacy row must fail a new assertion rather
    // than having missing corners silently filled with world bounds.
    bounding_box: body.bounding_box !== undefined ? body.bounding_box :
      currentMetadata.bbox_n !== null && currentMetadata.bbox_s !== null &&
      currentMetadata.bbox_w !== null && currentMetadata.bbox_e !== null ? {
        n: currentMetadata.bbox_n, s: currentMetadata.bbox_s,
        w: currentMetadata.bbox_w, e: currentMetadata.bbox_e,
      } : null,
    bbox_provenance: resetBbox ? 'unknown' : body.bbox_provenance !== undefined
      ? body.bbox_provenance ?? 'unknown' : currentMetadata.bbox_provenance,
    bbox_evidence: resolveMetadataEvidence(
      currentMetadata.bbox_evidence, body.bbox_evidence, resetBbox,
      bboxChanged || sourceChanged, body.bbox_provenance,
    ),
    start_time: body.start_time !== undefined ? body.start_time : currentMetadata.start_time,
    end_time: body.end_time !== undefined ? body.end_time : currentMetadata.end_time,
    period: body.period !== undefined ? body.period : currentMetadata.period,
    temporal_semantics: resetTime ? 'unknown' : body.temporal_semantics !== undefined
      ? body.temporal_semantics ?? 'unknown' : currentMetadata.temporal_semantics,
    temporal_evidence: resolveMetadataEvidence(
      currentMetadata.temporal_evidence, body.temporal_evidence, resetTime,
      timeChanged || sourceChanged, body.temporal_semantics,
    ),
    resource_kind: body.resource_kind !== undefined ? body.resource_kind ?? 'unknown' : sourceChanged ? 'unknown' : currentMetadata.resource_kind,
  }
  const metadataErrors = validateMetadataAnnotations(mergedMetadata)
  if (metadataErrors.length) return { ok: false, status: 400, errors: metadataErrors }

  const noticeChoice = await checkDataNoticeChoice(db, publisher, body, currentMetadata)
  if (!noticeChoice.ok) return noticeChoice

  // Asset-coupled field guard: refuse `format` or `data_ref`
  // mutations while the row is mid-transcode. Without these an
  // editor could
  //   • swap `video/mp4` → `image/png` and end up with the
  //     workflow's eventual HLS data_ref contradicting the new
  //     format, or
  //   • paste a manual `vimeo:` / `url:` / `r2:videos/...`
  //     value into data_ref that the workflow's
  //     /transcode-complete callback will overwrite as soon as
  //     it finishes (and which any /publish or /preview hit
  //     between the manual edit and the callback would
  //     transiently surface).
  // The dataset form's UI gate already prevents both through
  // the supported path (the format radio is disabled in /W,
  // the data_ref input is replaced by a read-only notice in /Q),
  // but the server is the authoritative check — a direct API
  // call could otherwise bypass the UI. Both rejections share
  // the same 409 envelope so the client treats them uniformly.
  // PR #112 followup — dataset-form.ts:937 (server-side
  // companion) + dataset-mutations.ts (data_ref extension).
  // Capture once and reuse for both the JS pre-check below and
  // the SQL-level atomic guard further down. Without this, the
  // pre-check would SELECT and the UPDATE would not know which
  // fields were "value-actually-changing" vs same-value
  // submissions (the form re-serializes every field on save,
  // including format/data_ref, so a save that doesn't touch
  // those fields still has them in the body).
  if (currentMetadata.transcoding === 1) {
    if (formatChanges) {
      return {
        ok: false,
        status: 409,
        errors: [
          {
            field: 'format',
            code: 'transcoding_in_progress',
            message:
              'Cannot change format while a video transcode is in flight — ' +
              'the workflow will write a video data_ref into this row when it ' +
              'finishes, which would contradict the new format. Wait for the ' +
              '"Transcoding…" badge to clear, then update format.',
          },
        ],
      }
    }
    if (dataRefChanges) {
      return {
        ok: false,
        status: 409,
        errors: [
          {
            field: 'data_ref',
            code: 'transcoding_in_progress',
            message:
              'Cannot change data_ref while a video transcode is in flight — ' +
              'the workflow will overwrite it with the new HLS bundle path ' +
              'when it finishes, and a /publish or /preview hit before that ' +
              'callback would transiently surface the manual value. Wait for ' +
              'the "Transcoding…" badge to clear, then update data_ref.',
          },
        ],
      }
    }
  }

  const sets: string[] = []
  const binds: unknown[] = []
  // What each SET writes, so the volume check can judge the row as the
  // write leaves it.
  const written: Record<string, unknown> = {}
  function set(col: string, v: unknown): void {
    sets.push(`${col} = ?`)
    binds.push(v)
    written[col] = v
  }

  if (bboxTouched) {
    set('bbox_provenance', mergedMetadata.bbox_provenance)
    set('bbox_evidence', mergedMetadata.bbox_evidence)
  }
  if (timeTouched) {
    set('temporal_semantics', mergedMetadata.temporal_semantics)
    set('temporal_evidence', mergedMetadata.temporal_evidence)
  }
  if (sourceChanged || body.resource_kind !== undefined) set('resource_kind', mergedMetadata.resource_kind)
  if (sourceChanged) {
    // Verified byte identities belong to the old source too. Upload writers
    // must not use a leftover digest to preserve claims for a different asset.
    set('source_digest', null)
    set('content_digest', null)
  }

  if (body.title !== undefined) set('title', body.title)
  if (body.abstract !== undefined) set('abstract', body.abstract)
  if (body.organization !== undefined) set('organization', body.organization)
  if (body.format !== undefined) set('format', body.format)
  if (body.data_ref !== undefined) set('data_ref', body.data_ref)
  if (body.thumbnail_ref !== undefined) set('thumbnail_ref', body.thumbnail_ref)
  if (body.legend_ref !== undefined) set('legend_ref', body.legend_ref)
  // The description goes with the picture it was written for, so a new
  // picture without one clears it (0066). Words sent ahead of the first
  // picture stay. Judged on the row as it is when written, not as it was
  // read: a legend upload may land in between.
  if (hasLegendDescription) {
    if (body.legend_description !== undefined) {
      set('legend_description', normalizeOptionalString(body.legend_description ?? undefined))
    } else if (body.legend_ref !== undefined) {
      sets.push("legend_description = CASE WHEN COALESCE(legend_ref, '') IN ('', ?) THEN legend_description END")
      binds.push(normalizeOptionalString(body.legend_ref ?? undefined) ?? '')
    }
  }
  if (body.caption_ref !== undefined) set('caption_ref', body.caption_ref)
  if (body.color_table_ref !== undefined) set('color_table_ref', body.color_table_ref)
  if (body.probing_info !== undefined) set('probing_info', body.probing_info)
  // Phase 3d bbox + non-Earth fields. An explicit `null` body
  // value clears the column; omission leaves it untouched.
  if (body.bounding_box !== undefined) {
    set('bbox_n', body.bounding_box?.n ?? null)
    set('bbox_s', body.bounding_box?.s ?? null)
    set('bbox_w', body.bounding_box?.w ?? null)
    set('bbox_e', body.bounding_box?.e ?? null)
  }
  if (body.celestial_body !== undefined) {
    set('celestial_body', normalizeOptionalString(body.celestial_body))
  }
  if (body.radius_mi !== undefined) set('radius_mi', body.radius_mi)
  if (body.lon_origin !== undefined) set('lon_origin', body.lon_origin)
  if (body.is_flipped_in_y !== undefined) {
    set('is_flipped_in_y', body.is_flipped_in_y === null ? null : body.is_flipped_in_y ? 1 : 0)
  }
  // Explicit null clears (reverting a dataset to a picture);
  // omission leaves the pair untouched. The validator refuses a
  // half-set pair, so the two can't drift apart here.
  if (body.render_encoding !== undefined) {
    set('render_encoding', normalizeOptionalString(body.render_encoding ?? undefined))
  }
  if (body.color_scale !== undefined) {
    set('color_scale', normalizeOptionalString(body.color_scale ?? undefined))
  }
  // Independent of the pair above: a *picture* dataset published as a
  // frame sequence wants a readable speed too.
  if (body.playback_fps !== undefined) set('playback_fps', sanePlaybackFps(body.playback_fps))
  // The volume's four columns, each on its own: explicit null (or an
  // empty string) clears, omission leaves untouched. Whether the four
  // agree with each other and the row is checked below. On a database
  // without 0063 a clear asks nothing of it (a form that sends the four
  // back empty keeps working) and a value is a 503, as a notice is
  // without 0062.
  for (const column of VOLUME_COLUMNS) {
    if (body[column] === undefined) continue
    const value = normalizeOptionalString(body[column] ?? undefined)
    if (volumeColumns) set(column, value)
    else if (value != null) return { ok: false, status: 503, errors: [volumeMigrationMissing(column)] }
  }
  if (body.website_link !== undefined) set('website_link', body.website_link)
  if (body.start_time !== undefined) set('start_time', body.start_time)
  if (body.end_time !== undefined) set('end_time', body.end_time)
  if (body.period !== undefined) set('period', body.period)
  if (body.weight !== undefined) set('weight', body.weight)
  if (body.visibility !== undefined) set('visibility', body.visibility)
  if (body.is_hidden !== undefined) set('is_hidden', body.is_hidden ? 1 : 0)
  if (body.run_tour_on_load !== undefined) set('run_tour_on_load', body.run_tour_on_load)
  if (body.license_spdx !== undefined) set('license_spdx', body.license_spdx)
  if (body.license_url !== undefined) set('license_url', body.license_url)
  if (body.license_statement !== undefined) set('license_statement', body.license_statement)
  if (body.attribution_text !== undefined) set('attribution_text', body.attribution_text)
  if (body.rights_holder !== undefined) set('rights_holder', body.rights_holder)
  if (body.doi !== undefined) set('doi', body.doi)
  if (body.citation_text !== undefined) set('citation_text', body.citation_text)
  const now = new Date().toISOString()
  const noticeWrite = noticeChoice.write
  if (noticeWrite) {
    // The decision is stamped (when and by whom) only when it changes,
    // so the form's every-field save leaves the original decider. Each
    // SET expression reads the row as it was before the UPDATE.
    const changed = 'data_notice_decided_at IS NULL OR data_notice_id IS NOT ?'
    sets.push(`data_notice_decided_at = CASE WHEN ${changed} THEN ? ELSE data_notice_decided_at END`)
    binds.push(noticeWrite.id, now)
    sets.push(`data_notice_decided_by = CASE WHEN ${changed} THEN ? ELSE data_notice_decided_by END`)
    binds.push(noticeWrite.id, publisher.id)
    set('data_notice_id', noticeWrite.id)
  }

  // Pre-check the legacy_id partial unique index, mirroring the
  // createDataset path. Without this pre-check a duplicate value
  // would surface as a SQLite UNIQUE-constraint failure inside the
  // UPDATE, which the route layer would currently wrap as an
  // unstructured 500. Privilege-gated upstream by
  // checkLegacyIdAllowed.
  if (body.legacy_id !== undefined) {
    const conflict = await db
      .prepare('SELECT id FROM datasets WHERE legacy_id = ? AND id != ? LIMIT 1')
      .bind(body.legacy_id, id)
      .first<{ id: string }>()
    if (conflict) {
      return {
        ok: false,
        status: 409,
        errors: [
          {
            field: 'legacy_id',
            code: 'conflict',
            message: `legacy_id "${body.legacy_id}" is already imported as ${conflict.id}.`,
          },
        ],
      }
    }
    set('legacy_id', body.legacy_id)
  }

  if (body.slug !== undefined) {
    // A published dataset's slug IS its public URL — `/dataset/<slug>`
    // is what share links, blog posts, and anything already pasted
    // into a chat resolve through. Renaming it would 404 every one of
    // those, and nothing behind this table redirects the old name, so
    // the slug freezes at publish time. Drafts stay freely editable:
    // nothing outside the portal can be pointing at them yet.
    //
    // Compared against the stored value rather than refused outright,
    // for the same reason the format/data_ref guard above compares:
    // the dataset form re-serializes every field on save (edit mode
    // sets `slugLocked` unconditionally), so an *unchanged* slug
    // rides along in the body of every ordinary edit. Refusing on
    // presence would break saving a published dataset at all.
    const current = await db
      .prepare('SELECT slug, published_at FROM datasets WHERE id = ?')
      .bind(id)
      .first<{ slug: string; published_at: string | null }>()
    if (current !== null && current.published_at !== null && body.slug !== current.slug) {
      return {
        ok: false,
        status: 409,
        errors: [
          {
            field: 'slug',
            code: 'slug_locked',
            message:
              `Slug is locked once a dataset is published. "${current.slug}" is this ` +
              'dataset\'s public URL and existing links to it would stop resolving. ' +
              'Slugs stay editable while a dataset is a draft.',
          },
        ],
      }
    }
    const unique = await ensureUniqueSlug(db, body.slug!, id)
    if (unique !== body.slug) {
      return {
        ok: false,
        status: 409,
        errors: [{ field: 'slug', code: 'conflict', message: `Slug "${body.slug}" is in use.` }],
      }
    }
    set('slug', unique)
  }

  // A volume, and every field its rules read, is held to the publish
  // check whenever the write changes one of them on a live row: a
  // published dataset's edit reaches readers at once, and the
  // serializer would otherwise drop a volume the edit broke without a
  // word (`volume-publish.ts`). A draft's is checked at publish. A save
  // that sends the fields back unchanged is not checked, so a stored
  // volume that no longer passes cannot block an edit to the title.
  //
  // Whether checked or not, a write naming any of those fields is
  // guarded on what it was judged against, so another edit or a
  // publish landing in between answers 409 rather than riding it: on
  // every column the rules read, and the row's publication, when the
  // row or the write has a volume; and on the row still having none
  // when neither does, so a volume written in between, checked against
  // the row before this write, is not left beside a box or rate it was
  // never checked against.
  const volumeAfter = { ...currentMetadata, ...written } as DatasetRow
  const volumeGuarded = volumeColumns && bodyTouchesVolume(body)
  const volumeRuled = volumeGuarded && (hasVolume(currentMetadata) || hasVolume(volumeAfter))
  if (volumeRuled && isLive(currentMetadata) && volumeRuleChanged(currentMetadata, written)) {
    const volumeErrors = volumePublishErrors(volumeAfter, catalogResolver(env))
    if (volumeErrors.length) return { ok: false, status: 400, errors: volumeErrors }
  }
  // The full guard, for telling afterwards whether it is what held the
  // write back; the one the UPDATE carries leaves out what the metadata
  // guard below already holds (the box and the format), for D1's limit
  // of 100 binds a statement.
  const volumeGuardFull: VolumeGuard | null = !volumeGuarded
    ? null
    : volumeRuled
      ? volumeRulesGuard(currentMetadata, { publication: true })
      : VOLUME_EMPTY_GUARD

  set('updated_at', now)

  // SQL-level atomic guard for the format/data_ref check above.
  // The JS pre-check fails fast with a clear error message in
  // the common case, but is TOCTOU-vulnerable: between its
  // SELECT and this UPDATE, a concurrent /asset/{upload}/complete
  // could stamp `transcoding=1`, and the UPDATE would still
  // apply the format/data_ref change. Scoping the UPDATE itself
  // to `(transcoding IS NULL OR transcoding = 0)` when those
  // fields are in the body closes the window — the SQL engine
  // evaluates the WHERE clause atomically with the SET. PR #112
  // followup — dataset-mutations.ts (TOCTOU on format/data_ref
  // guard). On 0 rows affected, return the same 409 envelope
  // the JS check produces so the client treats the two paths
  // uniformly.
  // The atomic guard only fires when format/data_ref are
  // ACTUALLY changing (different from the row's current value).
  // Submitting the same value as a no-op shouldn't trip the
  // guard — the form re-serializes every field on save, so a
  // save that doesn't touch format/data_ref still has them in
  // the body.
  const needsTranscodingGuard = formatChanges || dataRefChanges
  // The conditions beside the row's id, over `datasets`. The audit row
  // is selected under the same ones, so it is written exactly when the
  // UPDATE matches.
  const guards: string[] = []
  if (needsTranscodingGuard) {
    guards.push('(transcoding IS NULL OR transcoding = 0)')
  }
  // The notice as read must still be the notice when the row is
  // written: the change the audit row records, and the change gate,
  // were both judged against it. A notice assigned or taken off, or a
  // default set or moved, since the read leaves the row untouched, and
  // the caller is refused below (403 when the gate no longer passes,
  // else 409), rather than overwriting it unaudited.
  const noticeBinds: unknown[] = []
  const expected = noticeWrite?.expect
  if (expected) {
    guards.push(
      'data_notice_id IS ? AND (data_notice_decided_at IS NOT NULL) = ?' +
        ` AND (${RESOLVED_DATA_NOTICE_ID_SQL}) IS ?`,
    )
    noticeBinds.push(expected.id, expected.decided ? 1 : 0, expected.shown)
  }
  // A workflow/publisher can change metadata between the SELECT and UPDATE.
  // Compare the inputs to merged validation atomically (IS is null-safe),
  // rather than applying a previously validated claim to a different row.
  const metadataBinds: unknown[] = []
  if (metadataTouched) {
    for (const field of [
      'format', 'data_ref', 'source_digest', 'content_digest',
      'transcoding', 'active_transcode_upload_id',
      'frame_count', 'frame_extension', 'frame_source_filenames_ref',
      'bbox_n', 'bbox_s', 'bbox_w', 'bbox_e', 'bbox_provenance', 'bbox_evidence',
      'start_time', 'end_time', 'period', 'temporal_semantics', 'temporal_evidence', 'resource_kind',
    ] as const) {
      guards.push(`${field} IS ?`)
      metadataBinds.push(currentMetadata[field])
    }
  }
  const volumeBinds: unknown[] = []
  if (volumeGuardFull) {
    const volumeGuard = volumeRuled
      ? volumeRulesGuard(currentMetadata, {
        publication: true,
        skip: metadataTouched ? new Set(['bbox_n', 'bbox_s', 'bbox_w', 'bbox_e', 'format']) : undefined,
      })
      : volumeGuardFull
    guards.push(volumeGuard.sql)
    volumeBinds.push(...volumeGuard.binds)
  }
  const guard = guards.length
    ? { sql: guards.join(' AND '), binds: [...noticeBinds, ...metadataBinds, ...volumeBinds] }
    : undefined
  const whereSql = `WHERE id = ?${guard ? ` AND ${guard.sql}` : ''}`

  // Each identity column the write sets, and what it sets it to: the
  // audit row records the ones that move, before and after (question
  // 19). `from` is read from the row in the batch, as the write finds
  // it, so another writer's change is never put down to this one.
  const identityTo: Partial<Record<IdentityColumn, unknown>> = {}
  if (body.slug !== undefined) identityTo.slug = body.slug
  if (body.title !== undefined) identityTo.title = body.title
  if (body.data_ref !== undefined) identityTo.data_ref = body.data_ref
  if (body.legacy_id !== undefined) identityTo.legacy_id = body.legacy_id
  if (body.visibility !== undefined) identityTo.visibility = body.visibility
  if (body.is_hidden !== undefined) identityTo.is_hidden = body.is_hidden ? 1 : 0
  // What the audit row records of the body: the draft fields it named,
  // with any other key only counted, so the row stays small enough to
  // write; and the old and new notice when the choice changes.
  const auditMetadata = {
    ...auditedDraftFields(body as Record<string, unknown>),
    ...(noticeChoice.change ? { dataNotice: noticeChoice.change } : {}),
  }
  // An edit that moves `volume_ref`, or changes the layout an atlas's
  // frames were packed for, is newer than any atlas encode still
  // running or still to report, which would otherwise land over it.
  const volumeRefMoves = 'volume_ref' in written && (written.volume_ref ?? null) !== (currentMetadata.volume_ref ?? null)
  const volumeLayoutMoves =
    'volume_layout' in written && (written.volume_layout ?? null) !== (currentMetadata.volume_layout ?? null)
  const atlasKept = (('volume_ref' in written ? written.volume_ref : currentMetadata.volume_ref) ?? null) as
    | string
    | null

  if (sets.length) {
    let result: D1Result
    try {
      result = await withDataNotices(async withNotices => {
        // The audit row is selected before the UPDATE, under its guard,
        // so it reads the row as the write found it and exists exactly
        // when the write lands; the notice the write left is set after
        // it. The decorations then land only with both.
        const audit = datasetAuditStatement(db, {
          actorId: publisher.id,
          action: 'dataset.update',
          datasetId: id,
          now,
          metadata: auditMetadata,
          fromRow: IDENTITY_COLUMNS.filter(column => column in identityTo).map(column =>
            changedValue(column, identityTo[column]),
          ),
          notice: false,
          guard,
        })
        const [, updated] = await db.batch([
          audit.statement,
          db
            .prepare(`UPDATE datasets SET ${sets.join(', ')} ${whereSql}`)
            .bind(...binds, id, ...(guard?.binds ?? [])),
          ...(withNotices ? [datasetAuditNoticeStatement(db, audit.id, id)] : []),
          ...decorationStatements(db, id, body, auditRowWritten(audit.id)),
          ...(volumeRefMoves || volumeLayoutMoves
            ? [atlasUploadsSupersededByEdit(db, id, atlasKept, now, auditRowWritten(audit.id))]
            : []),
        ])
        return updated
      })
    } catch (err) {
      if (noticeWrite?.id && isNoticeForeignKeyFailure(err)) return noticeGone(noticeWrite.id)
      throw err
    }
    if (expected && (result.meta?.changes ?? 0) === 0) {
      // The notice guard alone can hold a row the other guards pass, so
      // ask what the dataset holds now before blaming them.
      const held = await db
        .prepare(
          `SELECT data_notice_id AS id, data_notice_decided_at IS NOT NULL AS decided,
                  (${RESOLVED_DATA_NOTICE_ID_SQL}) AS shown
           FROM datasets WHERE id = ?`,
        )
        .bind(id)
        .first<{ id: string | null; decided: number; shown: string | null }>()
      // Gone since the read: nothing was written, its audit row
      // included, so a 200 may not claim otherwise.
      if (!held) {
        return { ok: false, status: 404, errors: [{ field: 'id', code: 'not_found', message: 'Dataset not found.' }] }
      }
      if (changeNowForbidden(noticeWrite, held.shown)) return noticeChangeForbidden()
      if (held.id !== expected.id || Boolean(held.decided) !== expected.decided || held.shown !== expected.shown) {
        return {
          ok: false,
          status: 409,
          errors: [
            {
              field: 'data_notice_id',
              code: 'concurrent_update',
              message: "The dataset's data notice changed while saving. Nothing was saved; send the request again.",
            },
          ],
        }
      }
    }
    if (!expected && (result.meta?.changes ?? 0) === 0) {
      // Whichever guard held the write back, a row deleted since the
      // read is a 404: nothing was written, its audit row included, so
      // neither a 200 nor a 409 asking for a retry may claim otherwise
      // (found in review). The notice path above asks this itself. A
      // row that is still there is one a guard held back.
      const present = await db.prepare('SELECT 1 AS present FROM datasets WHERE id = ?').bind(id).first()
      if (!present) {
        return { ok: false, status: 404, errors: [{ field: 'id', code: 'not_found', message: 'Dataset not found.' }] }
      }
    }
    if (metadataTouched && (result.meta?.changes ?? 0) === 0) {
      // Preserve the existing transcode conflict envelope when that guard
      // failed; a stale source/metadata snapshot is a separate retry reason.
      const transcodeConflict = needsTranscodingGuard &&
        (await db.prepare('SELECT transcoding FROM datasets WHERE id = ?')
          .bind(id).first<{ transcoding: number | null }>())?.transcoding
      if (!transcodeConflict) {
        // The volume's guard shares the box and the format with this
        // one, and a form save names both, so ask it first: its answer
        // is the more specific.
        if (volumeGuardFull && !(await volumeGuardHolds(db, id, volumeGuardFull))) {
          return { ok: false, status: 409, errors: [volumeChanged()] }
        }
        return {
          ok: false, status: 409,
          errors: [{ field: 'metadata', code: 'concurrent_update', message: 'Dataset changed during metadata validation. Reload and retry.' }],
        }
      }
    }
    if (needsTranscodingGuard && (result.meta?.changes ?? 0) === 0) {
      // The JS pre-check passed but the UPDATE filtered the row
      // out — a concurrent stamp landed between SELECT and
      // UPDATE. Surface the same field-level 409 as the pre-
      // check so the client renders the same per-field message.
      // We don't know which of format / data_ref the publisher
      // tried to change, so attribute to whichever was in the
      // body (format wins if both).
      const field = body.format !== undefined ? 'format' : 'data_ref'
      return {
        ok: false,
        status: 409,
        errors: [
          {
            field,
            code: 'transcoding_in_progress',
            message:
              `Cannot change ${field} while a video transcode is in flight — ` +
              `a concurrent upload stamped the row between the freshness check ` +
              `and the apply step. Wait for the "Transcoding…" badge to clear, ` +
              `then retry.`,
          },
        ],
      }
    }
    if (volumeGuardFull && (result.meta?.changes ?? 0) === 0 && !(await volumeGuardHolds(db, id, volumeGuardFull))) {
      return { ok: false, status: 409, errors: [volumeChanged()] }
    }
    if (expected && (result.meta?.changes ?? 0) === 0) {
      // Nothing was written, and no other guard accounts for it: the
      // notice had moved when the write ran and moved back before the
      // re-read above (a default turned on, then off), so the dataset
      // reads as it did. Not a success: the edit was not applied. Sending
      // the same request again is safe, since the row is as judged.
      return {
        ok: false,
        status: 409,
        errors: [
          {
            field: 'data_notice_id',
            code: 'concurrent_update',
            message: "The dataset's data notice changed while saving. Nothing was saved; send the request again.",
          },
        ],
      }
    }
    if ((result.meta?.changes ?? 0) === 0) {
      // Every guard above answers for a write it held back. One added to
      // the WHERE clause without its own answer lands here, refused,
      // rather than in a 200 for a write that never happened (found in
      // review). Logged, since reaching it means a guard lost its
      // answer, which only the code can fix.
      console.error(`[dataset-mutations] update of ${id} changed no row and no guard explains it`)
      return {
        ok: false,
        status: 409,
        errors: [{ field: 'id', code: 'concurrent_update', message: 'The dataset changed while saving. Nothing was saved; reload and retry.' }],
      }
    }
  }
  // If the row is currently published, mutating it changes what
  // public consumers see — invalidate the snapshot so the next
  // `/api/v1/catalog` read sees the change, and re-embed so the
  // docent's vector index reflects the new title / abstract /
  // categories / keywords / organization. Drafts are not embedded;
  // they're not searchable until publish.
  const after = await db
    .prepare('SELECT * FROM datasets WHERE id = ?')
    .bind(id)
    .first<DatasetRow>()
  if (after?.published_at && !after.retracted_at) {
    await invalidateSnapshot(env)
    await enqueueEmbed(deps, env, id)
  }
  return {
    ok: true,
    // Null only when a delete landed after the write's batch committed:
    // the write and its audit row stand, and the route answers 404.
    dataset: after,
    ...(noticeChoice.change ? { dataNotice: noticeChoice.change } : {}),
  }
}

/**
 * Stamp `published_at` on a draft, after running the
 * publish-readiness validator over the row's current shape.
 * Invalidates the catalog snapshot so the next read pulls the new
 * state.
 */
export async function publishDataset(
  env: CatalogEnv,
  id: string,
  deps: PublishDeps,
): Promise<DraftCreateOutcome> {
  const db = env.CATALOG_DB!
  const row = await db
    .prepare('SELECT * FROM datasets WHERE id = ?')
    .bind(id)
    .first<DatasetRow>()
  if (!row) {
    return {
      ok: false,
      status: 404,
      errors: [{ field: 'id', code: 'not_found', message: `Dataset ${id} not found.` }],
    }
  }

  // Refuse to publish a row whose video source is still being
  // transcoded. The detail page's UI gate already disables the
  // Publish button while `transcoding=1`, but a direct API
  // POST or a CLI call could bypass that — this server-side
  // check is the authoritative gate. For a row whose
  // `data_ref` is already pointing at a playable bundle (the
  // re-upload case on a published / retracted row), publishing
  // mid-transcode would also point public clients at the OLD
  // bundle even though the row's metadata is mid-flip; cleaner
  // to require the transcode to finish first.
  if (row.transcoding) {
    return {
      ok: false,
      status: 409,
      errors: [
        {
          field: 'transcoding',
          code: 'transcoding_in_progress',
          message:
            'Cannot publish while a video transcode is in flight. ' +
            'Wait for the workflow to finish and the "Transcoding…" ' +
            'badge to clear, then publish.',
        },
      ],
    }
  }

  // The data-notice rule's inputs (no library before 0062, so no rule):
  // what a reader would draw for the row, and a guard holding it.
  const notice = await readPublishNoticeState(db, id)
  const errors = validateForPublish({
    title: row.title,
    slug: row.slug,
    format: row.format,
    data_ref: row.data_ref ?? undefined,
    visibility: row.visibility,
    license_spdx: row.license_spdx ?? undefined,
    license_statement: row.license_statement ?? undefined,
    abstract: row.abstract ?? undefined,
    thumbnail_ref: row.thumbnail_ref ?? undefined,
    legend_ref: row.legend_ref ?? undefined,
    caption_ref: row.caption_ref ?? undefined,
    color_table_ref: row.color_table_ref ?? undefined,
  }, notice.context)
  // The volume, whole and against the row, exactly as the catalog will
  // read it (`volume-publish.ts`). The write is guarded on what was
  // judged: every column the rules read when the row has a volume, and
  // that it still has none when it has not, since a draft's edit is not
  // checked and could otherwise add one between this read and the write.
  // Not on the publication, which the publish sets itself.
  const volume = hasVolume(row)
  if (volume) errors.push(...volumePublishErrors(row, catalogResolver(env)))
  const volumeGuard: VolumeGuard | null = volume
    ? volumeRulesGuard(row, { publication: false })
    : hasVolumeColumns(row) ? VOLUME_EMPTY_GUARD : null
  if (errors.length) return { ok: false, status: 400, errors }

  const now = new Date().toISOString()
  const { prepareHistory, historyInsertStatements, writeWithHistory } = await import('./stac-history')
  const history = await prepareHistory(env, row, now)
  // The transcoding check above is repeated in the UPDATE: a transcode
  // stamped after the read would otherwise be published mid-flight, and
  // a failed dispatch's revert would then find a published row whose
  // data the stamp had blanked (found in security review). So is the
  // notice the rule judged: the row's choice, what it resolves to and
  // whether the library is empty, or a change landing in between could
  // publish a row the rule would now refuse (found in review).
  const published = await withDataNotices(async withNotices => {
    const noticeGuard = withNotices ? notice.guard : null
    const publishGuard = {
      sql: [
        'COALESCE(transcoding, 0) = 0',
        ...(noticeGuard ? [noticeGuard.sql] : []),
        ...(volumeGuard ? [volumeGuard.sql] : []),
      ].join(' AND '),
      binds: [...(noticeGuard?.binds ?? []), ...(volumeGuard?.binds ?? [])],
    }
    // In the publish's batch, under its guard: written exactly when the
    // row goes public, with the slug and the notice it goes public with.
    const audit = deps.actor
      ? datasetAuditStatement(db, {
          actorId: deps.actor.id,
          action: 'dataset.publish',
          datasetId: id,
          now,
          fromRow: [{ key: 'slug', sql: auditRowText('datasets.slug') }],
          notice: withNotices,
          guard: publishGuard,
        })
      : undefined
    const publish = db
      .prepare(
        `UPDATE datasets SET published_at = ?, retracted_at = NULL, updated_at = ?
          WHERE id = ? AND ${publishGuard.sql}`,
      )
      .bind(now, now, id, ...publishGuard.binds)
    return writeWithHistory(
      db,
      publish,
      history ? historyInsertStatements(db, history) : [],
      audit ? [audit.statement] : [],
    )
  })
  if (published === 0) {
    const held = await db
      .prepare('SELECT COALESCE(transcoding, 0) AS transcoding FROM datasets WHERE id = ?')
      .bind(id)
      .first<{ transcoding: number }>()
    if (!held) return datasetNotFound(id)
    if (held.transcoding) {
      return {
        ok: false,
        status: 409,
        errors: [
          {
            field: 'transcoding',
            code: 'transcoding_in_progress',
            message:
              'A transcode started while publishing. Wait for the workflow to finish ' +
              'and the "Transcoding…" badge to clear, then publish.',
          },
        ],
      }
    }
    if (volumeGuard && !(await volumeGuardHolds(db, id, volumeGuard))) {
      return { ok: false, status: 409, errors: [volumeChanged()] }
    }
    // Only the notice guard is left to have held it back.
    return {
      ok: false,
      status: 409,
      errors: [
        {
          field: 'data_notice',
          code: 'concurrent_update',
          message:
            "This dataset's data notice, or the node's, changed while publishing. " +
            'Check what it shows now, then publish again.',
        },
      ],
    }
  }
  await invalidateSnapshot(env)
  // Publication makes the row searchable — embed it so the docent's
  // vector index covers it on the next search.
  await enqueueEmbed(deps, env, id)

  const after = await db
    .prepare('SELECT * FROM datasets WHERE id = ?')
    .bind(id)
    .first<DatasetRow>()
  // Deleted after the publish committed: it and its audit row stand,
  // and the caller is told the row is gone, as an update's is.
  if (!after) return datasetNotFound(id)
  return { ok: true, dataset: after }
}

/**
 * Re-enqueue the embed job for an already-published dataset. Used
 * by the Phase 1d/D `--reindex` operator path: an operator that
 * wires up Vectorize after publishing some rows can backfill the
 * vector index without an unnecessary update / republish of the
 * row itself. Also handles the future model-version-bump case —
 * a one-off cron that walks every row and calls reindex.
 *
 * Returns:
 *   - 404 if the dataset isn't visible to the caller.
 *   - 409 conflict if the row is unpublished or retracted (vectors
 *     are only built for published, non-retracted rows; reindex
 *     of a draft would be a no-op).
 *   - 503 embed_unconfigured if neither Vectorize binding nor the
 *     MOCK_VECTORIZE flag is present — surfaces the operator's
 *     missing-binding configuration before they wonder why the
 *     index isn't filling.
 *   - 200 + { dataset: row } when the enqueue succeeds.
 */
export async function reindexDataset(
  env: CatalogEnv,
  publisher: PublisherRow,
  id: string,
  deps: MutationDeps = {},
): Promise<DraftCreateOutcome> {
  const row = await getDatasetForPublisher(env.CATALOG_DB!, publisher, id)
  if (!row) {
    return {
      ok: false,
      status: 404,
      errors: [{ field: 'id', code: 'not_found', message: `Dataset ${id} not found.` }],
    }
  }
  if (!row.published_at || row.retracted_at) {
    return {
      ok: false,
      status: 409,
      errors: [
        {
          field: 'status',
          code: 'not_published',
          message: 'Reindex requires a published, non-retracted dataset.',
        },
      ],
    }
  }
  if (!isEmbedConfigured(env)) {
    return {
      ok: false,
      status: 503,
      errors: [
        {
          field: 'embed',
          code: 'embed_unconfigured',
          message:
            'Embed bindings are not configured. Bind Workers AI + Vectorize ' +
            '(or set MOCK_AI=true / MOCK_VECTORIZE=true for local dev) and re-run.',
        },
      ],
    }
  }
  await enqueueEmbed(deps, env, id)
  return { ok: true, dataset: row }
}

export async function retractDataset(
  env: CatalogEnv,
  id: string,
  deps: PublishDeps,
): Promise<DraftCreateOutcome> {
  const db = env.CATALOG_DB!
  const row = await db
    .prepare('SELECT * FROM datasets WHERE id = ?')
    .bind(id)
    .first<DatasetRow>()
  if (!row) {
    return {
      ok: false,
      status: 404,
      errors: [{ field: 'id', code: 'not_found', message: `Dataset ${id} not found.` }],
    }
  }
  const now = new Date().toISOString()
  const retracted = await withDataNotices(async withNotices => {
    const retract = db
      .prepare('UPDATE datasets SET retracted_at = ?, updated_at = ? WHERE id = ?')
      .bind(now, now, id)
    if (!deps.actor) return (await retract.run()).meta?.changes ?? 0
    // In the retract's batch: written exactly when the row is retracted.
    const audit = datasetAuditStatement(db, {
      actorId: deps.actor.id,
      action: 'dataset.retract',
      datasetId: id,
      now,
      fromRow: [{ key: 'slug', sql: auditRowText('datasets.slug') }],
      notice: withNotices,
    })
    const [, result] = await db.batch([audit.statement, retract])
    return result.meta?.changes ?? 0
  })
  if (retracted === 0) {
    // Deleted since the read: nothing was retracted and nothing audited.
    return {
      ok: false,
      status: 404,
      errors: [{ field: 'id', code: 'not_found', message: `Dataset ${id} not found.` }],
    }
  }
  await invalidateSnapshot(env)
  // Drop the row from the docent's vector index so retracted
  // datasets don't surface in search results. Idempotent at the
  // helper level — re-retracting an already-deleted vector is a
  // no-op.
  await enqueueDeleteEmbedding(deps, env, id)
  const after = await db
    .prepare('SELECT * FROM datasets WHERE id = ?')
    .bind(id)
    .first<DatasetRow>()
  // Deleted after the retract committed: it and its audit row stand.
  if (!after) return datasetNotFound(id)
  return { ok: true, dataset: after }
}

/**
 * Hard-delete a dataset — the cleanup path the Z0 spike drafts
 * surfaced the need for (tours have had one since 3pt/G).
 * Restricted to rows that are not currently published (retract
 * first) and not mid-transcode. Removes the D1 row (decoration
 * tables cascade via their FKs), drops the docent embedding,
 * invalidates the snapshot, and best-effort deletes the row's R2
 * prefixes (`uploads/`, `videos/`, `datasets/`) so storage doesn't
 * leak with the row. Visibility gating goes through
 * `getDatasetForPublisher`, so a community publisher can only
 * delete their own rows; staff / admin / service can delete any.
 * Writes its own `dataset.delete` audit row in the delete's batch, so
 * the route writes none.
 */
export async function deleteDataset(
  env: CatalogEnv,
  publisher: PublisherRow,
  id: string,
  deps: MutationDeps = {},
): Promise<
  | { ok: true; deleted_id: string }
  | { ok: false; status: number; error: string; message: string }
> {
  const db = env.CATALOG_DB!
  const row = await getDatasetForPublisher(db, publisher, id)
  if (!row) {
    return { ok: false, status: 404, error: 'not_found', message: `Dataset ${id} not found.` }
  }
  // Ownership alone isn't enough — the caller must hold a delete/edit
  // capability (a demoted read-only reviewer still owns its old rows).
  if (!canMutateDataset(publisher, row)) {
    return { ok: false, status: 403, error: 'forbidden_role', message: 'Deleting this dataset requires an authoring role.' }
  }
  if (row.published_at && !row.retracted_at) {
    return {
      ok: false,
      status: 409,
      error: 'published',
      message: 'Retract the dataset before deleting it.',
    }
  }
  if ((row as { transcoding?: number | null }).transcoding) {
    return {
      ok: false,
      status: 409,
      error: 'transcode_in_progress',
      message: 'A transcode is in flight; wait for it to finish before deleting.',
    }
  }
  // Conditional delete re-asserts the guards atomically — a row
  // that became published or started transcoding between the
  // pre-read and this statement survives, and meta.changes tells
  // us to re-diagnose (PR #177 Copilot review, TOCTOU).
  const guard = '(published_at IS NULL OR retracted_at IS NOT NULL) AND (transcoding IS NULL OR transcoding = 0)'
  const now = new Date().toISOString()
  // The audit row is written from the row itself, in the delete's own
  // batch and under the same guard, so it exists exactly when the row
  // is deleted, as every audited dataset write's does
  // (`datasetAuditStatement`).
  // Once the row is gone its slug, legacy_id, title, data_ref and
  // digests are what tie this delete to a row created in its place (a
  // video's data_ref names its row, so a re-upload is matched by its
  // digest), and its notice is what the step took away
  // (`docs/DATA_DISCLAIMER_PLAN.md`, question 19). Without 0062 the
  // batch is run again with no notice to record. Each value is cut, since
  // a row too large to write would hold the delete back.
  const changes = await withDataNotices(async withNotices => {
    const audit = datasetAuditStatement(db, {
      actorId: publisher.id,
      action: 'dataset.delete',
      datasetId: id,
      now,
      fromRow: ['slug', 'legacy_id', 'title', 'data_ref', 'content_digest', 'source_digest'].map(column => ({
        key: column,
        sql: auditRowText(`datasets.${column}`),
      })),
      notice: withNotices,
      guard: { sql: guard, binds: [] },
    })
    const [, deleted] = await db.batch([
      audit.statement,
      db.prepare(`DELETE FROM datasets WHERE id = ? AND ${guard}`).bind(id),
    ])
    return deleted.meta?.changes ?? 0
  })
  if (changes === 0) {
    // A row another call deleted first is gone, not in conflict: 404,
    // as an update whose row vanished answers (found in review).
    const present = await db.prepare('SELECT 1 AS present FROM datasets WHERE id = ?').bind(id).first()
    if (!present) {
      return { ok: false, status: 404, error: 'not_found', message: `Dataset ${id} not found.` }
    }
    return {
      ok: false,
      status: 409,
      error: 'conflict',
      message: 'The dataset changed state (published or transcoding) before the delete landed; refresh and retry.',
    }
  }
  await invalidateSnapshot(env)
  // Idempotent at the helper level — deleting a vector that was
  // never written (drafts are unembedded) is a no-op.
  await enqueueDeleteEmbedding(deps, env, id)
  if (env.CATALOG_R2) {
    for (const prefix of [`uploads/${id}/`, `videos/${id}/`, `datasets/${id}/`]) {
      try {
        // Bounded best-effort: a few pages per prefix. Anything
        // beyond that waits for the storage-GC job scoped in
        // docs/ZYRA_INTEGRATION_PLAN.md §Open questions — D1 is
        // the canonical "dataset exists" state and is already
        // cleared.
        for (let page = 0; page < 5; page++) {
          const listing = await env.CATALOG_R2.list({ prefix, limit: 500 })
          if (listing.objects.length === 0) break
          await Promise.all(listing.objects.map(o => env.CATALOG_R2!.delete(o.key)))
          if (!listing.truncated) break
        }
      } catch {
        // R2 hiccup must not fail the delete.
      }
    }
  }
  return { ok: true, deleted_id: id }
}

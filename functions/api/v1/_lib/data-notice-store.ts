// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The node's data-notice library (0062, `docs/DATA_DISCLAIMER_PLAN.md`):
 * reads with usage counts, the admin writes, and the bulk assignment.
 * The rules for a notice's fields are `src/types/data-notice.ts`; how a
 * row resolves to a notice is `catalog-store.ts`
 * (`RESOLVED_DATA_NOTICE_ID_SQL`). The assignment reuses that expression
 * to decide which rows it touches. The library writes restate the rule
 * for the one case each can change (rows assigned the entry, or
 * undecided rows while the node shows the default), and tests hold each
 * restatement to the read path.
 *
 * Three properties carry the correctness, each one a way an old
 * wording could otherwise stay in front of someone:
 *
 * - **Every write touches the rows whose resolved notice it changes**,
 *   so the federation feed and `?since=` syncers carry them again
 *   (§Propagating a change). The rows are chosen **in SQL, in the same
 *   batch** as the write, so a dataset assigned between a read and the
 *   write cannot be missed, and the comparison with the stored wording
 *   is made inside the batch too, so two admins saving at once cannot
 *   leave a change untouched. A save that changes none of `label`,
 *   `text`, `lang` and `icon` touches nothing.
 * - **The time is `new Date().toISOString()`**, the form every writer
 *   of `datasets.updated_at` uses. The feed compares strings, and
 *   SQLite's `datetime('now')` form sorts behind same-day ISO strings,
 *   which would put a touched row behind every cursor already past it.
 * - **The audit row is written in the same batch as the change**, and
 *   reads the previous wording in SQL before the change applies, so
 *   the node's record of which wording visitors were shown, and when,
 *   cannot lose an entry. (Every audited dataset write does the same:
 *   create, update, publish, retract, delete, a data upload and a
 *   transcode's outcome. Most of the rest of the publisher API audits
 *   best-effort after the write. This record is the one a federal lab
 *   is most likely to be asked for.)
 *
 * The node's undecided option is read inside the same statements
 * (`node_settings.data_notice_undecided`); the routes that change it
 * are in `publish/node-settings.ts`.
 *
 * Every function throws {@link DataNoticeMigrationMissingError} on a
 * database without 0062, which the routes answer with 503
 * `migration_missing`.
 */

import {
  DATA_NOTICE_ASSIGN_MAX,
  isDataNoticeIcon,
  parseDataNotice,
  validateDataNoticeFields,
  type DataNoticeEntryProblem,
  type DataNoticeFieldError,
  type DataNoticeFields,
} from '../../../../src/types/data-notice'
import { isMissingDataNoticeSchema, RESOLVED_DATA_NOTICE_ID_SQL, UNDECIDED_DATA_NOTICE_ID_SQL } from './catalog-store'
import { newUlid } from './ulid'
import type { PublishNoticeContext } from './validators'

/** The most datasets one assignment may name; it lives with the
 *  shared notice types, so the portal's picker stops at the same cap. */
export { DATA_NOTICE_ASSIGN_MAX }

export type DataNoticeUndecided = 'none' | 'default'

export interface DataNoticeRow {
  id: string
  label: string
  text: string
  lang: string
  icon: string
  is_default: number
  created_by: string
  created_at: string
  updated_by: string
  updated_at: string
}

/** A library entry as the publish API returns it. */
export interface DataNoticeEntry {
  id: string
  label: string
  text: string
  lang: string
  icon: string
  isDefault: boolean
  /** Datasets assigned this notice, drafts included: the count that
   *  blocks a delete. */
  usage: number
  createdBy: string
  createdAt: string
  updatedBy: string
  updatedAt: string
  /** Present when the stored entry no longer passes the shared rules,
   *  which only a hand edit of the row (or a later build's icon after a
   *  downgrade) can cause; the portal says so and offers a save.
   *  `unreadable`: no usable text, label or language, so visitors are
   *  shown nothing for it and no write may assign it. `unknown-icon`:
   *  an icon this build does not draw, so it is shown with the default
   *  icon and may still be assigned. */
  problem?: DataNoticeEntryProblem
}

export class DataNoticeMigrationMissingError extends Error {
  constructor() {
    super('Apply catalog migration 0062 before using data notices.')
    this.name = 'DataNoticeMigrationMissingError'
  }
}

async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (isMissingDataNoticeSchema(err)) throw new DataNoticeMigrationMissingError()
    throw err
  }
}

/** The node's undecided option as stored, with NULL (never set) and
 *  anything unrecognised read as `none`. */
const UNDECIDED_OPTION_SQL = "(SELECT data_notice_undecided FROM node_settings WHERE id = 1)"

/** True in SQL for an undecided row: no notice and no decision. */
const UNDECIDED_ROW_SQL = 'datasets.data_notice_id IS NULL AND datasets.data_notice_decided_at IS NULL'

function toEntry(row: DataNoticeRow & { usage: number }): DataNoticeEntry {
  const entry: DataNoticeEntry = {
    id: row.id,
    label: row.label,
    text: row.text,
    lang: row.lang,
    icon: row.icon,
    isDefault: row.is_default === 1,
    usage: row.usage,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  }
  const problem = entryProblem(row)
  if (problem) entry.problem = problem
  return entry
}

/** What, if anything, is wrong with a stored entry: the library's
 *  marker. Only `unreadable` stops a write assigning it, since the
 *  public read drops such a notice (`parseDataNotice`), while an icon
 *  it does not know it shows with the default. */
function entryProblem(row: Pick<DataNoticeRow, 'label' | 'text' | 'lang' | 'icon'>): DataNoticeEntryProblem | null {
  if (parseDataNotice({ label: row.label, text: row.text, lang: row.lang, icon: row.icon }) === null) {
    return 'unreadable'
  }
  return isDataNoticeIcon(row.icon) ? null : 'unknown-icon'
}

/** A library entry as a write sees it: absent, present but showing
 *  visitors nothing (marked `unreadable`), or one it may assign. */
export type NoticeEntryState = 'missing' | 'unreadable' | 'ok'

const ENTRY_STATE_COLUMNS = 'n.id IS NOT NULL AS found, n.label, n.text, n.lang, n.icon'
const ENTRY_STATE_SQL = `SELECT ${ENTRY_STATE_COLUMNS}`
type EntryStateRow = { found: number | null; label: string | null; text: string | null; lang: string | null; icon: string | null }

function noticeEntryState(row: EntryStateRow | null): NoticeEntryState {
  if (!row?.found) return 'missing'
  const fields = { label: row.label ?? '', text: row.text ?? '', lang: row.lang ?? '', icon: row.icon ?? '' }
  return entryProblem(fields) === 'unreadable' ? 'unreadable' : 'ok'
}

const ENTRY_SQL = `SELECT n.*, (SELECT COUNT(*) FROM datasets WHERE data_notice_id = n.id) AS usage
  FROM data_notices AS n`

export async function readUndecidedOption(db: D1Database): Promise<DataNoticeUndecided> {
  return guard(async () => {
    const row = await db
      .prepare('SELECT data_notice_undecided AS value FROM node_settings WHERE id = 1')
      .first<{ value: string | null }>()
    return row?.value === 'default' ? 'default' : 'none'
  })
}

/** The library, default first then by label, and how many datasets
 *  nobody has decided for (what the undecided option affects). */
export async function listDataNotices(
  db: D1Database,
): Promise<{ notices: DataNoticeEntry[]; undecidedDatasets: number }> {
  return guard(async () => {
    const [rows, undecided] = await db.batch([
      db.prepare(`${ENTRY_SQL} ORDER BY n.is_default DESC, lower(n.label) ASC, n.id ASC`),
      db.prepare(`SELECT COUNT(*) AS n FROM datasets WHERE ${UNDECIDED_ROW_SQL}`),
    ])
    return {
      notices: ((rows.results ?? []) as Array<DataNoticeRow & { usage: number }>).map(toEntry),
      undecidedDatasets: Number((undecided.results?.[0] as { n: number } | undefined)?.n ?? 0),
    }
  })
}

export async function getDataNotice(db: D1Database, id: string): Promise<DataNoticeEntry | null> {
  return guard(async () => {
    const row = await db
      .prepare(`${ENTRY_SQL} WHERE n.id = ?`)
      .bind(id)
      .first<DataNoticeRow & { usage: number }>()
    return row ? toEntry(row) : null
  })
}

/**
 * What the publish rule needs (`validateForPublish`): how many notices
 * the library holds, and what a reader would draw for dataset `id`,
 * asked the way the write asks of an entry it is sent
 * ({@link noticeEntryState}, the producer's strict parse, so it errs
 * toward refusing a publish a lenient reader could have drawn, never
 * the reverse). The notice the row resolves to, through the read
 * path's own rule, counts only if a reader can draw it: an undecided
 * row whose default entry is marked `unreadable` shows nothing (and
 * `noticeId` names that default), and so does a row assigned an entry
 * a hand edit broke since (found reviewing 1a's decisions). A row that
 * is gone reads as having nothing to check; its publish then finds no
 * row.
 *
 * `guard` holds what was read for the publish's own condition: the
 * row's choice, the notice it resolves to and whether the library is
 * empty, so a change landing between this read and the publish (the
 * node option turned off, the default moved) holds the publish back
 * rather than letting it go public on a rule it no longer meets (found
 * in review). An entry's wording is not held: no API write makes one
 * unreadable. `null` without 0062, or for a row that is gone.
 */
export async function readPublishNoticeState(
  db: D1Database,
  id: string,
): Promise<{ context: PublishNoticeContext; guard: { sql: string; binds: unknown[] } | null }> {
  try {
    const row = await db
      .prepare(
        `SELECT ${ENTRY_STATE_COLUMNS}, n.id AS id, datasets.data_notice_id AS assigned,
                datasets.data_notice_decided_at IS NOT NULL AS decided,
                (SELECT COUNT(*) FROM data_notices) AS library_count
           FROM datasets LEFT JOIN data_notices AS n ON n.id = ${RESOLVED_DATA_NOTICE_ID_SQL}
          WHERE datasets.id = ?`,
      )
      .bind(id)
      .first<EntryStateRow & { id: string | null; assigned: string | null; decided: number; library_count: number }>()
    if (!row) return { context: { libraryCount: 0, shows: 'none' }, guard: null }
    const libraryCount = Number(row.library_count ?? 0)
    const guard = {
      sql: `datasets.data_notice_id IS ? AND (datasets.data_notice_decided_at IS NOT NULL) = ?
        AND ${RESOLVED_DATA_NOTICE_ID_SQL} IS ? AND (EXISTS (SELECT 1 FROM data_notices)) = ?`,
      binds: [row.assigned, row.decided ? 1 : 0, row.id ?? null, libraryCount > 0 ? 1 : 0],
    }
    const context = (): PublishNoticeContext => {
      if (noticeEntryState(row) === 'ok') return { libraryCount, shows: 'notice' }
      if (row.assigned !== null) return { libraryCount, shows: 'unreadable', noticeId: row.assigned }
      if (row.decided) return { libraryCount, shows: 'none' }
      // Undecided and showing nothing; name the default when it is the
      // reason (present, and unreadable).
      return row.id ? { libraryCount, shows: 'nothing', noticeId: row.id } : { libraryCount, shows: 'nothing' }
    }
    return { context: context(), guard }
  } catch (err) {
    // No 0062: no library, so the rule has nothing to enforce.
    if (isMissingDataNoticeSchema(err)) return { context: { libraryCount: 0, shows: 'none' }, guard: null }
    throw err
  }
}

/** Whether `id` names an entry a write may assign. An entry marked
 *  `unreadable` shows visitors nothing, so assigning it would take a
 *  notice off where the removal gate cannot see it (found in review;
 *  the maintainer chose to refuse it, 2026-12-09). One marked
 *  `unknown-icon` is shown, and may be assigned. */
export async function readNoticeEntryState(db: D1Database, id: string): Promise<NoticeEntryState> {
  return guard(async () => {
    const row = await db
      .prepare(`${ENTRY_STATE_SQL} FROM (SELECT 1) LEFT JOIN data_notices AS n ON n.id = ?`)
      .bind(id)
      .first<EntryStateRow>()
    return noticeEntryState(row)
  })
}

/**
 * What a dataset write needs to judge a `data_notice_id` it was sent,
 * in one read: the state of the entry it names (always `ok` for
 * `null`, "No notice"; see {@link readNoticeEntryState}), and which
 * notice an undecided dataset shows (the default's id while the option
 * is on and a default exists, else null). Throws
 * {@link DataNoticeMigrationMissingError} without 0062, so a write
 * naming a notice is refused rather than failing on a missing column.
 */
export async function readNoticeChoiceState(
  db: D1Database,
  noticeId: string | null,
): Promise<{ entry: NoticeEntryState; undecidedShows: string | null }> {
  return guard(async () => {
    const row = await db
      .prepare(
        `${ENTRY_STATE_SQL}, ${UNDECIDED_DATA_NOTICE_ID_SQL} AS undecided_shows
           FROM (SELECT 1) LEFT JOIN data_notices AS n ON n.id = ?`,
      )
      .bind(noticeId)
      .first<EntryStateRow & { undecided_shows: string | null }>()
    return { entry: noticeId === null ? 'ok' : noticeEntryState(row), undecidedShows: row?.undecided_shows ?? null }
  })
}

// --- writes --------------------------------------------------------------

export interface DataNoticeFieldErrorOut {
  field: string
  code: string
  message: string
}

export type DataNoticeWriteResult =
  | { ok: true; notice: DataNoticeEntry }
  | { ok: false; status: 400 | 409; errors: DataNoticeFieldErrorOut[] }
  | { ok: false; status: 404 | 409; error: string; message: string; count?: number }

export interface DataNoticeInput extends DataNoticeFields {
  /** Undefined on an update leaves the flag as it is, in the write as
   *  well as the check, so a default moved by another admin since the
   *  read is not moved back. */
  isDefault: boolean | undefined
  /** Whether the body named `lang` and `icon`. An update that leaves
   *  one out keeps the stored value; a create takes the default. */
  given: { lang: boolean; icon: boolean }
}

/** A create or update body checked: the shared field rules plus
 *  `isDefault`, which must be a boolean when present. */
export function validateDataNoticeInput(
  raw: unknown,
): { ok: true; value: DataNoticeInput } | { ok: false; errors: Array<DataNoticeFieldError | DataNoticeFieldErrorOut> } {
  const body = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const fields = validateDataNoticeFields(body)
  const errors: Array<DataNoticeFieldError | DataNoticeFieldErrorOut> = fields.ok ? [] : [...fields.errors]
  if (body.isDefault !== undefined && typeof body.isDefault !== 'boolean') {
    errors.push({ field: 'isDefault', code: 'invalid', message: '`isDefault` must be true or false.' })
  }
  if (!fields.ok || errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: {
      ...fields.value,
      isDefault: body.isDefault as boolean | undefined,
      given: { lang: body.lang !== undefined, icon: body.icon !== undefined },
    },
  }
}

function labelTaken(): DataNoticeWriteResult {
  return {
    ok: false,
    status: 409,
    errors: [{ field: 'label', code: 'label_taken', message: 'Another notice already has this label.' }],
  }
}

function isLabelConflict(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed[^\n]*(idx_data_notices_label|data_notices\.label)/i.test(err.message)
}

/** The one-default index: another write made a notice the default
 *  between this write's read and its batch. */
function isDefaultConflict(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed[^\n]*(idx_data_notices_default|data_notices\.is_default)/i.test(err.message)
}

function defaultConflict(): DataNoticeWriteResult {
  return {
    ok: false,
    status: 409,
    error: 'default_conflict',
    message: 'Another notice became the default while this was being saved. Reload and try again.',
  }
}

function notFound(id: string): DataNoticeWriteResult {
  return { ok: false, status: 404, error: 'not_found', message: `Notice ${id} not found.` }
}

/** A label already used by another entry, compared the way the unique
 *  index compares (SQLite's lower(), which folds ASCII only). */
async function labelInUse(db: D1Database, label: string, exceptId: string | null): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS one FROM data_notices WHERE lower(label) = lower(?) AND id IS NOT ?')
    .bind(label, exceptId)
    .first()
  return row != null
}

/** The four wire fields of an entry, as an SQL JSON object read from
 *  the stored row (`n`), for an audit row's `previous`. */
const STORED_WORDING_JSON = `json_object('label', n.label, 'text', n.text, 'lang', n.lang, 'icon', n.icon,
  'isDefault', json(CASE WHEN n.is_default = 1 THEN 'true' ELSE 'false' END))`

function wordingJson(v: StoredWording, isDefault: boolean): string {
  return JSON.stringify({ label: v.label, text: v.text, lang: v.lang, icon: v.icon, isDefault })
}

/** The four wire fields as stored, which an update keeps for a field
 *  the body left out, whether or not it still passes the rules. */
interface StoredWording {
  label: string
  text: string
  lang: string
  icon: string
}

/** True in SQL when the stored entry `?id` differs from the bound
 *  wording in any of the four fields that reach the wire. Binds, in
 *  order: id, label, text, lang, icon; a NULL `lang` or `icon` is one
 *  the body left out, which keeps the stored value and so is no change.
 */
const WORDING_CHANGED_SQL = `EXISTS (SELECT 1 FROM data_notices AS w WHERE w.id = ?
  AND (w.label IS NOT ? OR w.text IS NOT ?
       OR w.lang IS NOT COALESCE(?, w.lang) OR w.icon IS NOT COALESCE(?, w.icon)))`

export async function createDataNotice(
  db: D1Database,
  publisherId: string,
  input: DataNoticeInput,
): Promise<DataNoticeWriteResult> {
  return guard(async () => {
    if (await labelInUse(db, input.label, null)) return labelTaken()
    const id = newUlid()
    const now = new Date().toISOString()
    const isDefault = input.isDefault === true
    const statements: D1PreparedStatement[] = []
    if (isDefault) {
      // Moving the default changes what every undecided row resolves
      // to while the node shows it: touch them, before the move.
      statements.push(
        db
          .prepare(
            `UPDATE datasets SET updated_at = ?
             WHERE ${UNDECIDED_ROW_SQL} AND ${UNDECIDED_OPTION_SQL} = 'default'`,
          )
          .bind(now),
        db
          .prepare('UPDATE data_notices SET is_default = 0, updated_by = ?, updated_at = ? WHERE is_default = 1')
          .bind(publisherId, now),
      )
    }
    statements.push(
      db
        .prepare(
          `INSERT INTO data_notices (id, label, text, lang, icon, is_default, created_by, created_at, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, input.label, input.text, input.lang, input.icon, isDefault ? 1 : 0, publisherId, now, publisherId, now),
      db
        .prepare(
          `INSERT INTO audit_events (id, actor_kind, actor_id, action, subject_kind, subject_id, metadata_json, created_at)
           VALUES (?, 'publisher', ?, 'data_notice.create', 'data_notice', ?, json_object('next', json(?)), ?)`,
        )
        .bind(newUlid(), publisherId, id, wordingJson(input, isDefault), now),
    )
    try {
      await db.batch(statements)
    } catch (err) {
      if (isLabelConflict(err)) return labelTaken()
      if (isDefaultConflict(err)) return defaultConflict()
      throw err
    }
    return { ok: true, notice: (await getDataNotice(db, id))! }
  })
}

export async function updateDataNotice(
  db: D1Database,
  publisherId: string,
  id: string,
  input: DataNoticeInput,
): Promise<DataNoticeWriteResult> {
  return guard(async () => {
    const current = await getDataNotice(db, id)
    if (!current) return notFound(id)
    // A body that leaves `lang` out keeps the stored one, so a save of an
    // entry whose language a hand edit broke would answer 200 and still
    // show visitors nothing. Label and text are always sent; an icon
    // kept this way is only drawn as the default.
    if (
      !input.given.lang &&
      parseDataNotice({ label: input.label, text: input.text, lang: current.lang, icon: current.icon }) === null
    ) {
      return {
        ok: false,
        status: 400,
        errors: [
          {
            field: 'lang',
            code: 'required',
            message: 'The stored `lang` is not a BCP 47 language tag, so this notice shows visitors nothing. Send `lang` with the save.',
          },
        ],
      }
    }
    if (await labelInUse(db, input.label, id)) return labelTaken()
    if (current.isDefault && input.isDefault === false && (await readUndecidedOption(db)) === 'default') {
      return defaultInUse()
    }
    // A field the body left out is bound as NULL and kept as stored when
    // the batch runs (`COALESCE(?, column)`), not as read above, so a
    // concurrent admin's change to it is not reverted. The same holds
    // for the flag: null leaves `is_default` as stored, every statement
    // below reads "is the default after this write" as
    // `COALESCE(flag, is_default)`, and only an explicit false can be
    // refused for unmarking the default the node shows.
    const lang = input.given.lang ? input.lang : null
    const icon = input.given.icon ? input.icon : null
    const flag = input.isDefault === undefined ? null : input.isDefault ? 1 : 0
    const now = new Date().toISOString()
    const wording = [id, input.label, input.text, lang, icon]
    const statements: D1PreparedStatement[] = [
      // The audit row first, so `previous` is the stored wording. It is
      // written only if the guarded UPDATE below can apply, so a refused
      // write leaves no audit row.
      db
        .prepare(
          `INSERT INTO audit_events (id, actor_kind, actor_id, action, subject_kind, subject_id, metadata_json, created_at)
           SELECT ?, 'publisher', ?, 'data_notice.update', 'data_notice', n.id,
                  json_object('previous', ${STORED_WORDING_JSON},
                              'next', json_object('label', ?, 'text', ?, 'lang', COALESCE(?, n.lang), 'icon', COALESCE(?, n.icon),
                                'isDefault', json(CASE WHEN COALESCE(?, n.is_default) = 1 THEN 'true' ELSE 'false' END))), ?
           FROM data_notices AS n
           WHERE n.id = ? AND NOT (n.is_default = 1 AND ? IS 0 AND ${UNDECIDED_OPTION_SQL} = 'default')`,
        )
        .bind(newUlid(), publisherId, input.label, input.text, lang, icon, flag, now, id, flag),
      // Touches, before the change, so they compare against what is
      // stored. Rows assigned this notice, when its wording changes:
      db
        .prepare(`UPDATE datasets SET updated_at = ? WHERE data_notice_id = ? AND ${WORDING_CHANGED_SQL}`)
        .bind(now, id, ...wording),
      // Undecided rows, when this entry is the default after the write
      // and the node shows it, and either the wording changes or the
      // entry was not the default before (the default moves here):
      db
        .prepare(
          `UPDATE datasets SET updated_at = ?
           WHERE ${UNDECIDED_ROW_SQL} AND ${UNDECIDED_OPTION_SQL} = 'default'
             AND COALESCE(?, (SELECT is_default FROM data_notices WHERE id = ?)) = 1
             AND (${WORDING_CHANGED_SQL}
                  OR EXISTS (SELECT 1 FROM data_notices WHERE id = ? AND is_default = 0))`,
        )
        .bind(now, flag, id, ...wording, id),
    ]
    if (flag === 1) {
      // Made the default: whichever entry holds the flag now gives it
      // up, read in the batch rather than from the check above, and only
      // if this entry still exists to take it. Deleted since the read,
      // the final UPDATE below changes nothing, and demoting the default
      // anyway would leave a node showing its default on undecided
      // datasets with no default to show, unaudited and untouched.
      statements.push(
        db
          .prepare(
            `UPDATE data_notices SET is_default = 0, updated_by = ?, updated_at = ?
             WHERE is_default = 1 AND id != ? AND EXISTS (SELECT 1 FROM data_notices WHERE id = ?)`,
          )
          .bind(publisherId, now, id, id),
      )
    }
    // Guarded in SQL as well as above: unmarking the default while the
    // node shows it on undecided datasets is refused even if the option
    // was switched on between the check and this batch.
    statements.push(
      db
        .prepare(
          `UPDATE data_notices SET label = ?, text = ?, lang = COALESCE(?, lang), icon = COALESCE(?, icon),
                  is_default = COALESCE(?, is_default), updated_by = ?, updated_at = ?
           WHERE id = ? AND NOT (is_default = 1 AND ? IS 0 AND ${UNDECIDED_OPTION_SQL} = 'default')`,
        )
        .bind(input.label, input.text, lang, icon, flag, publisherId, now, id, flag),
    )
    let results: D1Result[]
    try {
      results = await db.batch(statements)
    } catch (err) {
      if (isLabelConflict(err)) return labelTaken()
      if (isDefaultConflict(err)) return defaultConflict()
      throw err
    }
    if ((results[results.length - 1].meta?.changes ?? 0) === 0) {
      // Deleted since the read, or the guard refused it after the checks
      // passed: the option came on in between. No audit row was written,
      // and the default stayed where it was (the demotion above needs
      // this entry to exist, and a refused write never demotes, since
      // only an explicit false is refused); at most the touch re-sent
      // rows assigned this notice, which costs peers a redelivery and
      // nothing else.
      if (!(await getDataNotice(db, id))) return notFound(id)
      return defaultInUse()
    }
    return { ok: true, notice: (await getDataNotice(db, id))! }
  })
}

function defaultInUse(): DataNoticeWriteResult {
  return {
    ok: false,
    status: 409,
    error: 'default_in_use',
    message:
      'This notice is shown on every dataset nobody has decided for. Mark another notice as the default, ' +
      'or set undecided datasets to show nothing, first.',
  }
}

export async function deleteDataNotice(
  db: D1Database,
  publisherId: string,
  id: string,
): Promise<DataNoticeWriteResult | { ok: true; deleted: true }> {
  return guard(async () => {
    const current = await getDataNotice(db, id)
    if (!current) return notFound(id)
    if (current.usage > 0) return noticeInUse(current.usage)
    if (current.isDefault && (await readUndecidedOption(db)) === 'default') return defaultInUse()
    const now = new Date().toISOString()
    const guardSql = (t: string) => `NOT (${t}.is_default = 1 AND ${UNDECIDED_OPTION_SQL} = 'default')`
    let results: D1Result[]
    try {
      results = await db.batch([
        db
          .prepare(
            `INSERT INTO audit_events (id, actor_kind, actor_id, action, subject_kind, subject_id, metadata_json, created_at)
             SELECT ?, 'publisher', ?, 'data_notice.delete', 'data_notice', n.id,
                    json_object('previous', ${STORED_WORDING_JSON}), ?
             FROM data_notices AS n
             WHERE n.id = ? AND ${guardSql('n')}
               AND NOT EXISTS (SELECT 1 FROM datasets WHERE data_notice_id = n.id)`,
          )
          .bind(newUlid(), publisherId, now, id),
        db.prepare(`DELETE FROM data_notices WHERE id = ? AND ${guardSql('data_notices')}`).bind(id),
      ])
    } catch (err) {
      // The foreign key: a dataset was assigned it after the count.
      if (err instanceof Error && /FOREIGN KEY constraint failed/i.test(err.message)) {
        return noticeInUse((await getDataNotice(db, id))?.usage ?? 1)
      }
      throw err
    }
    if ((results[1].meta?.changes ?? 0) === 0) {
      // Deleted by someone else since the read, or the guard refused it.
      if (!(await getDataNotice(db, id))) return notFound(id)
      return defaultInUse()
    }
    return { ok: true, deleted: true }
  })
}

function noticeInUse(count: number): DataNoticeWriteResult {
  return {
    ok: false,
    status: 409,
    error: 'notice_in_use',
    message: `${count} dataset${count === 1 ? ' uses' : 's use'} this notice. Give them another notice, or No notice, before deleting it.`,
    count,
  }
}

// --- assignment ----------------------------------------------------------

export type AssignResult =
  | { ok: true; assigned: number }
  | { ok: false; status: 400; errors: DataNoticeFieldErrorOut[] }

/** The longest id an assignment accepts, the cap a dataset write puts
 *  on `data_notice_id`. Real ids are 26-character ULIDs. */
const ASSIGN_ID_MAX_LEN = 64

/** An id-shaped string: 1 to {@link ASSIGN_ID_MAX_LEN} characters with
 *  no control character. Anything else cannot name a row, so it is
 *  refused before the database is asked. */
function isIdShaped(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= ASSIGN_ID_MAX_LEN && !/\p{Cc}/u.test(v)
}

/** The body of an assignment: `{ datasetIds, noticeId }`, `noticeId`
 *  null for "No notice". `datasetIds` comes back as sent, so an error
 *  can name its index, and the assignment itself names each id once.
 *  The cap is on the array as sent, checked before any entry is, so an
 *  oversized body costs one error rather than one per entry. */
export function validateAssignInput(
  raw: unknown,
): { ok: true; datasetIds: string[]; noticeId: string | null } | { ok: false; errors: DataNoticeFieldErrorOut[] } {
  const body = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const errors: DataNoticeFieldErrorOut[] = []
  let datasetIds: string[] = []
  if (!Array.isArray(body.datasetIds)) {
    errors.push({ field: 'datasetIds', code: 'invalid', message: '`datasetIds` must be an array of dataset ids.' })
  } else if (body.datasetIds.length === 0) {
    errors.push({ field: 'datasetIds', code: 'required', message: 'Name at least one dataset.' })
  } else if (body.datasetIds.length > DATA_NOTICE_ASSIGN_MAX) {
    errors.push({
      field: 'datasetIds',
      code: 'too_many',
      message: `Assign at most ${DATA_NOTICE_ASSIGN_MAX} datasets at a time.`,
    })
  } else {
    body.datasetIds.forEach((v, i) => {
      if (!isIdShaped(v)) {
        errors.push({ field: `datasetIds[${i}]`, code: 'invalid', message: 'Not a dataset id.' })
      }
    })
    datasetIds = body.datasetIds as string[]
  }
  if (!('noticeId' in body) || (body.noticeId !== null && !isIdShaped(body.noticeId))) {
    errors.push({
      field: 'noticeId',
      code: 'invalid',
      message: '`noticeId` must be a notice id, or null for No notice.',
    })
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, datasetIds, noticeId: body.noticeId as string | null }
}

/**
 * Give many datasets one notice, or "No notice", at once: the triage
 * path for a node's existing datasets. Stamps the decision (when and
 * who) on every row named, touches `updated_at` only on rows whose
 * resolved notice changes, and writes one audit row naming every
 * dataset with its previous choice and the notice it showed. All in
 * one batch; the ids travel as one JSON array, so the cap is not
 * limited by D1's bound parameters.
 *
 * Whole or nothing: an unknown dataset or notice refuses the lot with
 * an error naming it, and a dataset or notice deleted between the check
 * and the batch is refused the same way, with nothing written: both
 * statements hold the count of rows found to the count named. Sending
 * the same body again repeats the decision stamp and changes nothing
 * else, so a retry after a lost response is safe. `assigned` counts
 * the rows written.
 */
export async function assignDataNotice(
  db: D1Database,
  publisherId: string,
  datasetIds: string[],
  noticeId: string | null,
): Promise<AssignResult> {
  return guard(async () => {
    const distinct = [...new Set(datasetIds)]
    const ids = JSON.stringify(distinct)
    const known = await db
      .prepare('SELECT id FROM datasets WHERE id IN (SELECT value FROM json_each(?))')
      .bind(ids)
      .all<{ id: string }>()
    const found = new Set((known.results ?? []).map(r => r.id))
    const errors: DataNoticeFieldErrorOut[] = []
    datasetIds.forEach((id, i) => {
      if (!found.has(id)) {
        errors.push({ field: `datasetIds[${i}]`, code: 'unknown', message: `No dataset with id ${id}.` })
      }
    })
    if (noticeId !== null) {
      const entry = await readNoticeEntryState(db, noticeId)
      if (entry === 'missing') errors.push(unknownNotice(noticeId))
      if (entry === 'unreadable') errors.push(unreadableNotice('noticeId', noticeId))
    }
    if (errors.length > 0) return { ok: false, status: 400, errors }

    const now = new Date().toISOString()
    // Every id named must still name a row when the batch runs, so a
    // dataset deleted since the check above cannot leave the others
    // assigned under an audit row that claims it.
    const allPresent = `(SELECT COUNT(*) FROM datasets WHERE id IN (SELECT value FROM json_each(?))) = ?`
    let written: number
    try {
      const results = await db.batch([
        // Before the change: what each row had chosen, and the notice it
        // showed (the default, for an undecided row while the option is
        // on), so the record says what visitors saw until now.
        db
          .prepare(
            `INSERT INTO audit_events (id, actor_kind, actor_id, action, subject_kind, subject_id, metadata_json, created_at)
             SELECT ?, 'publisher', ?, 'data_notice.assign', 'data_notice', ?,
                    json_object('noticeId', ?, 'previous', json_group_object(id, json_object(
                      'choice', CASE WHEN data_notice_id IS NOT NULL THEN data_notice_id
                                     WHEN data_notice_decided_at IS NOT NULL THEN 'none'
                                     ELSE 'undecided' END,
                      'shown', ${RESOLVED_DATA_NOTICE_ID_SQL}))), ?
             FROM datasets WHERE id IN (SELECT value FROM json_each(?))
             HAVING COUNT(*) = ?`,
          )
          .bind(newUlid(), publisherId, noticeId, noticeId, now, ids, distinct.length),
        // Every SET expression reads the row as it was, so the touch
        // compares the old resolved notice with the new assignment.
        db
          .prepare(
            `UPDATE datasets SET
               updated_at = CASE WHEN ${RESOLVED_DATA_NOTICE_ID_SQL} IS NOT ? THEN ? ELSE updated_at END,
               data_notice_id = ?,
               data_notice_decided_at = ?,
               data_notice_decided_by = ?
             WHERE id IN (SELECT value FROM json_each(?)) AND ${allPresent}`,
          )
          .bind(noticeId, now, noticeId, now, publisherId, ids, ids, distinct.length),
      ])
      written = results[1]?.meta?.changes ?? 0
    } catch (err) {
      // The foreign key: the notice was deleted after the check.
      if (noticeId !== null && err instanceof Error && /FOREIGN KEY constraint failed/i.test(err.message)) {
        return { ok: false, status: 400, errors: [unknownNotice(noticeId)] }
      }
      throw err
    }
    if (written === 0) {
      // A dataset went between the check and the batch: neither
      // statement wrote. Name what is missing now.
      const still = await db
        .prepare('SELECT id FROM datasets WHERE id IN (SELECT value FROM json_each(?))')
        .bind(ids)
        .all<{ id: string }>()
      const present = new Set((still.results ?? []).map(r => r.id))
      const gone: DataNoticeFieldErrorOut[] = []
      datasetIds.forEach((id, i) => {
        if (!present.has(id)) {
          gone.push({ field: `datasetIds[${i}]`, code: 'unknown', message: `No dataset with id ${id}.` })
        }
      })
      return { ok: false, status: 400, errors: gone.length > 0 ? gone : [{ field: 'datasetIds', code: 'conflict', message: 'The datasets changed while assigning; try again.' }] }
    }
    return { ok: true, assigned: written }
  })
}

function unknownNotice(id: string): DataNoticeFieldErrorOut {
  return { field: 'noticeId', code: 'unknown', message: `No notice with id ${id}.` }
}

/** The field error for naming an entry marked `unreadable`, shared by
 *  the bulk assign and the dataset write so both say the same thing.
 *  The publish rule's (`validateForPublish`) is worded for a dataset
 *  that already holds the entry. */
export function unreadableNotice(field: string, id: string): DataNoticeFieldErrorOut {
  return {
    field,
    code: 'unreadable',
    message: `The data notice ${id} can't be read, so it would show visitors nothing. An admin must save it again in the library, with every field, first.`,
  }
}

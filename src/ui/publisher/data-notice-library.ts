// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The portal's read of the node's data-notice library
 * (`docs/DATA_DISCLAIMER_PLAN.md`, Phase 1c): the entries with their
 * usage, the count of undecided datasets, and the node's two options,
 * which every notice surface in the portal needs together. The dataset
 * form, the dataset list and detail, and the library card on the node
 * profile all read through here.
 *
 * **Null means "no notices here".** A node without migration 0062, a
 * deploy from before data notices, or a read that failed all return
 * null, and every surface then renders exactly what it did before 1c:
 * no field, no column, no filter. An empty library is not null (the
 * card shows it, so an admin can create the first entry), but the form
 * and the list treat it the same way, since the plan has the field
 * appear only once the library holds an entry. A failed read degrading
 * to nothing is safe: the server enforces the publish rule and the
 * change gate whatever the portal shows.
 *
 * **Tests.** Every surface reads the library with no injected fetch in
 * the common case, the way pages read the feature toggles. A test
 * answers it with {@link overrideDataNoticeLibraryFetch}, which
 * `primeFeatures` in `test-helpers.ts` sets to an empty library, so a
 * page test that primes the toggles sends no request for notices
 * either.
 */

import { t } from '../../i18n'
import { publisherGet } from './api'
import type { DataNoticeEntry, DataNoticeOptions, DataNoticesResponse, NodeSettingsResponse } from './types'
import type { DataNotice } from '../../types/data-notice'
import { dataNoticeIconOrDefault } from '../../types/data-notice'
import { normalizeRole, roleCan } from '../../types/publisher-roles'

export const DATA_NOTICES_ENDPOINT = '/api/v1/publish/data-notices'
const NODE_SETTINGS_ENDPOINT = '/api/v1/publish/node-settings'

/** What a node shows when its options were never set. */
export const DEFAULT_DATA_NOTICE_OPTIONS: DataNoticeOptions = { undecided: 'none', output: 'allow' }

export interface DataNoticeLibrary {
  /** The default entry first, as the server orders them. */
  notices: DataNoticeEntry[]
  /** Datasets nobody has decided a notice for. */
  undecidedDatasets: number
  options: DataNoticeOptions
  /** False when the node's settings could not be read, so `options`
   *  are the defaults rather than what is stored. A save of the
   *  options sends `output` back as read, so it must not run on a
   *  guess: it would overwrite a stored setting with the default. */
  optionsRead?: boolean
  /** The caller's role, when asked for (`withRole`), so a surface can
   *  explain a choice the server would refuse. Null when unknown. */
  role?: string | null
}

const ME_ENDPOINT = '/api/v1/publish/me'

let fetchOverride: typeof fetch | null = null

/** Tests only: answer library reads that pass no `fetchFn` with `fn`
 *  (null restores the real fetch). See the module comment. */
export function overrideDataNoticeLibraryFetch(fn: typeof fetch | null): void {
  fetchOverride = fn
}

/**
 * Read the library and the node's options. Null when the node has no
 * notice support (no 0062, an older deploy) or the read failed. The
 * options default when the settings read fails or carries none, since
 * the library itself is what decides whether notices exist here.
 */
export async function fetchDataNoticeLibrary(
  options: { fetchFn?: typeof fetch; withRole?: boolean } = {},
): Promise<DataNoticeLibrary | null> {
  const fetchFn = options.fetchFn ?? fetchOverride ?? undefined
  const [library, settings, me] = await Promise.all([
    publisherGet<DataNoticesResponse>(DATA_NOTICES_ENDPOINT, { fetchFn }),
    publisherGet<NodeSettingsResponse>(NODE_SETTINGS_ENDPOINT, { fetchFn }),
    options.withRole ? publisherGet<{ role?: string }>(ME_ENDPOINT, { fetchFn }) : Promise.resolve(null),
  ])
  if (!library.ok || !Array.isArray(library.data.notices)) return null
  const stored = settings.ok ? settings.data.dataNotices : undefined
  return {
    ...(options.withRole ? { role: me?.ok && typeof me.data.role === 'string' ? me.data.role : null } : {}),
    notices: library.data.notices,
    undecidedDatasets: Number(library.data.undecidedDatasets) || 0,
    optionsRead: stored !== undefined,
    options: {
      undecided: stored?.undecided === 'default' ? 'default' : 'none',
      output: stored?.output === 'refuse' ? 'refuse' : 'allow',
    },
  }
}

/** The entry an undecided dataset shows: the default while the node's
 *  option is on, else none. */
export function undecidedShows(library: DataNoticeLibrary): DataNoticeEntry | null {
  if (library.options.undecided !== 'default') return null
  return library.notices.find(n => n.isDefault) ?? null
}

/** The entry a dataset with this choice shows visitors, or null. The
 *  read path's rule (`RESOLVED_DATA_NOTICE_ID_SQL`), on the client. An
 *  entry marked `unreadable` shows nothing, but is still returned: the
 *  caller says so rather than pretend no notice is assigned. */
export function noticeShownFor(choice: string | null, library: DataNoticeLibrary): DataNoticeEntry | null {
  if (choice === null || choice === 'none') return null
  if (choice === 'undecided') return undecidedShows(library)
  return library.notices.find(n => n.id === choice) ?? null
}

/**
 * A dataset's choice in words, as the datasets list, its filter and
 * the detail page say it: the entry's label, *No notice*, or *Not
 * decided*, which reads *Not decided (showing the default)* while the
 * node shows its default on undecided datasets (the plan's §Publisher
 * portal). An id the library no longer holds is shown as the id, so a
 * row is never mislabelled.
 */
export function noticeChoiceText(choice: string, library: DataNoticeLibrary): string {
  if (choice === 'none') return t('publisher.datasetForm.dataNotice.none')
  if (choice === 'undecided') {
    return undecidedShows(library)
      ? t('publisher.datasetForm.dataNotice.undecidedDefault')
      : t('publisher.datasetForm.dataNotice.undecided')
  }
  return library.notices.find(n => n.id === choice)?.label ?? choice
}

/** An entry as the public app's strip draws it: the label and text
 *  verbatim, the language, and an icon the build can draw. */
export function entryAsNotice(entry: Pick<DataNoticeEntry, 'label' | 'text' | 'lang' | 'icon'>): DataNotice {
  return {
    label: entry.label.trim() === '' ? null : entry.label,
    text: entry.text,
    lang: entry.lang.trim() === '' ? null : entry.lang,
    icon: dataNoticeIconOrDefault(entry.icon),
  }
}

/** Whether a role may change the notice a dataset shows, by taking it
 *  off or choosing another entry: one holding `content.publish.any` (an
 *  editor or admin), never a service token. The server's rule
 *  (`mayChangeShownNotice` in `dataset-mutations.ts`); the portal only
 *  uses it to explain, never to decide. */
export function roleMayChangeNotice(role: string | null | undefined): boolean {
  return roleCan(role ?? '', 'content.publish.any') && normalizeRole(role) !== 'service'
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Operator data notices (`docs/DATA_DISCLAIMER_PLAN.md`): the rules for
 * what a notice may contain, shared by the publish API that stores
 * them (`functions/api/v1/_lib/data-notice-store.ts`), the serializer
 * that puts the resolved notice on a dataset record
 * (`functions/api/v1/_lib/dataset-serializer.ts`), and, from Phase 1b
 * and 1c, the portal form and the public app's inbound copy. One module
 * so the form never sends what the API refuses. The app reads more
 * leniently than the API writes: `parseDataNotice` is the store's and
 * the serializer's read-back of stored columns, and every reader of a
 * served record, this node's own included (added with 1b), enforces no
 * bound, since the bounds may widen and a desktop build or a cached
 * page may read a node built later (`docs/protocol/CHANGELOG.md`).
 *
 * A node keeps a small library of named notices, and each dataset
 * refers to one of them or to none. The wording is the operator's and
 * is shown verbatim, as plain text: no markup, no links.
 *
 * **Characters.** Label and text reuse the display lines' rule
 * (`DISPLAY_LINE_FORBIDDEN_CHARS` in `node-profile-lines.ts`): no
 * control or format characters (bidi controls included) except ZWNJ,
 * ZWJ and the marks LRM, RLM and ALM, which Persian, Indic scripts,
 * emoji and right-to-left text need; no letters that draw as blanks;
 * no lone surrogates. The text is one paragraph, since line breaks are
 * control characters; the portal turns a pasted break into a space
 * before it sends.
 *
 * **Widen only.** A stored notice is re-checked on every read, and the
 * portal sends the whole notice on every save. Tightening a bound or
 * the characters later would hide a stored notice from visitors and
 * let the next save clear a legally required one. To tighten them,
 * migrate the stored values in the same change. The bounds are the
 * producer's: they live here and in `docs/CATALOG_DATA_MODEL.md`,
 * never in `/schema/v1`, where a reader validating against a later,
 * wider bound would refuse records this node sends.
 */

import { cleanDisplayLineInput, hasOnlyDisplayLineChars } from './node-profile-lines'

/** The collapsed strip's label: GSL's `RESEARCH PURPOSES ONLY` is 22.
 *  Every bound here is in UTF-16 code units (`String.length`), so a
 *  character outside the Basic Multilingual Plane counts as two. */
export const DATA_NOTICE_LABEL_MAX_LEN = 40

/** The full notice. GSL's dataset-scoped wording is 244 characters;
 *  600 leaves room for a longer statement without inviting an essay. */
export const DATA_NOTICE_TEXT_MAX_LEN = 600

/** A BCP 47 tag. 35 covers every tag the registry's own guidance
 *  expects implementations to handle. */
export const DATA_NOTICE_LANG_MAX_LEN = 35

/** The most datasets one assignment may name (the plan's cap). Shared
 *  so the portal's picker stops where the server would refuse. */
export const DATA_NOTICE_ASSIGN_MAX = 500

/** The icons a notice may draw: a flask, a circled exclamation, a
 *  circled i. The set can grow: a reader ignores a value it does not
 *  know as if absent, and draws the default. */
export const DATA_NOTICE_ICONS = ['research', 'notice', 'info'] as const
export type DataNoticeIcon = (typeof DATA_NOTICE_ICONS)[number]

/** What the publish API's library read marks on an entry whose stored
 *  values no longer pass these rules (never sent to visitors):
 *  `unreadable` shows visitors nothing and may not be assigned;
 *  `unknown-icon` is drawn with the default icon and may be. The set
 *  can grow, so a client shows a value it does not know as a warning
 *  and leaves whether the entry may be assigned to the server. */
export const DATA_NOTICE_ENTRY_PROBLEMS = ['unreadable', 'unknown-icon'] as const
export type DataNoticeEntryProblem = (typeof DATA_NOTICE_ENTRY_PROBLEMS)[number]

export const DEFAULT_DATA_NOTICE_ICON: DataNoticeIcon = 'notice'
export const DEFAULT_DATA_NOTICE_LANG = 'en'

/** A notice as the app holds it once parsed. */
export interface DataNotice {
  /** Short label for the collapsed strip, shown verbatim. Required in
   *  this node's library and unique there ignoring case. `null` when a
   *  record sent none, or one a reader could not use, which shows the
   *  app's translated default ("Data notice"). */
  label: string | null
  /** The full notice, shown verbatim as one paragraph. */
  text: string
  /** BCP 47 tag for the text, so a screen reader reads the operator's
   *  wording in its own language's voice. `null` when a record sent
   *  none, or one a reader could not use, which writes `lang=""`. */
  lang: string | null
  /** Which icon the strip draws. */
  icon: DataNoticeIcon
}

/** A notice as this node's library stores and edits it: every field
 *  present, and `icon` one this build knows. */
export interface DataNoticeFields {
  label: string
  text: string
  lang: string
  icon: DataNoticeIcon
}

export function isDataNoticeIcon(value: unknown): value is DataNoticeIcon {
  return typeof value === 'string' && (DATA_NOTICE_ICONS as readonly string[]).includes(value)
}

/** An icon a reader can draw: the value if this build knows it, else
 *  the default. A notice is never dropped over its icon. */
export function dataNoticeIconOrDefault(value: unknown): DataNoticeIcon {
  return isDataNoticeIcon(value) ? value : DEFAULT_DATA_NOTICE_ICON
}

/** A BCP 47 tag's shape: a 2–8 letter primary subtag, then subtags of
 *  1–8 letters or digits. The shape only, which is what a `lang`
 *  attribute needs; the registry is not consulted. */
const LANG_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/

export function isDataNoticeLang(value: string): boolean {
  return value.length <= DATA_NOTICE_LANG_MAX_LEN && LANG_TAG.test(value)
}

/** Whether a line draws something: at least one character outside the
 *  combining marks, spaces, joiners and directional marks the character
 *  rules allow, none of which draws anything alone. A line of only those
 *  passes {@link hasOnlyDisplayLineChars} and shows a blank, so an
 *  entry worded that way would pass every check and show visitors
 *  nothing (found in review, before any notice was stored). */
function drawsSomething(line: string): boolean {
  return /[^\p{M}\p{Z}\u061C\u200C-\u200F]/u.test(line)
}

/** A label as it may be shown: trimmed, drawing something, within its
 *  bound and free of forbidden characters, else null. */
function usableLabel(raw: string): string | null {
  const trimmed = raw.trim()
  if (!drawsSomething(trimmed) || trimmed.length > DATA_NOTICE_LABEL_MAX_LEN || !hasOnlyDisplayLineChars(trimmed)) {
    return null
  }
  return trimmed
}

/** The text as it may be shown, by the same test, else null. */
function usableText(raw: string): string | null {
  const trimmed = raw.trim()
  if (!drawsSomething(trimmed) || trimmed.length > DATA_NOTICE_TEXT_MAX_LEN || !hasOnlyDisplayLineChars(trimmed)) {
    return null
  }
  return trimmed
}

/**
 * This node's own notice, read back from storage by the store and the
 * serializer: the producer's parse, held to the producer's bounds,
 * which is safe because they only widen (a rollback past a widening is
 * the exception: the older serializer would serve none for a notice
 * saved under the wider rule). Not for any reader of a served record,
 * this node's own included, which parses leniently (1b): refusing a
 * notice longer than today's bounds would drop one a later producer is
 * required to show. Fail-closed:
 * a value with no usable text, or with a label or language that is
 * present and unusable, is no notice, never a partial one. The one
 * exception is `icon`, which a reader ignores when it does not know it
 * (so the set can grow without a schema version); the notice is still
 * shown, with the default icon.
 *
 * An empty or absent label or language reads as absent.
 */
export function parseDataNotice(value: unknown): DataNotice | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>

  if (typeof v.text !== 'string') return null
  const text = usableText(v.text)
  if (text === null) return null

  let label: string | null = null
  if (v.label != null) {
    if (typeof v.label !== 'string') return null
    if (v.label.trim()) {
      label = usableLabel(v.label)
      if (label === null) return null
    }
  }

  let lang: string | null = null
  if (v.lang != null) {
    if (typeof v.lang !== 'string') return null
    const trimmed = v.lang.trim()
    if (trimmed) {
      if (!isDataNoticeLang(trimmed)) return null
      lang = trimmed
    }
  }

  return { label, text, lang, icon: dataNoticeIconOrDefault(v.icon) }
}

/**
 * A notice as a reader of a served record takes it: the public app's
 * inbound copy (`dataService.wireToDataset`), from 1d the output page,
 * and from Phase 2 the mirror. Lenient where {@link parseDataNotice} is
 * strict, because a record may come from a later build or a peer held
 * to wider bounds, and a reader that refused a notice longer than
 * today's limit would drop one its producer is required to show
 * (`docs/protocol/CHANGELOG.md`):
 *
 * - **No length bound** on any field.
 * - **Forbidden characters are removed**, not refused, the way the
 *   portal cleans what was typed: a line break becomes a space, every
 *   other control, format or blank-drawing character goes. Still a
 *   parse, since a static snapshot or a peer may send anything.
 * - **An unusable label or language reads as absent**: the strip then
 *   shows the app's translated "Data notice", and the text carries
 *   `lang=""`. Neither drops the notice.
 * - **An unknown icon draws the default**, as everywhere.
 * - **Dropped only when no text remains**, after cleaning and
 *   trimming: the rule the protocol publishes for every reader
 *   (`docs/protocol/README.md`). A text of marks or joiners alone is
 *   kept, as a reader built to that rule keeps it, though the producer
 *   refuses to write one; erring toward showing costs an empty-looking
 *   paragraph under the label, and dropping it would cost the label.
 */
export function parseDataNoticeForReader(value: unknown): DataNotice | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (typeof v.text !== 'string') return null
  // `cleanDisplayLineInput` trims, so empty means nothing remains.
  const text = cleanDisplayLineInput(v.text)
  if (text === '') return null

  let label: string | null = null
  if (typeof v.label === 'string') {
    const cleaned = cleanDisplayLineInput(v.label)
    if (drawsSomething(cleaned)) label = cleaned
  }

  let lang: string | null = null
  if (typeof v.lang === 'string') {
    const trimmed = v.lang.trim()
    if (LANG_TAG.test(trimmed)) lang = trimmed
  }

  return { label, text, lang, icon: dataNoticeIconOrDefault(v.icon) }
}

export interface DataNoticeFieldError {
  field: 'label' | 'text' | 'lang' | 'icon'
  code: 'required' | 'invalid' | 'too_long' | 'invalid_characters'
  message: string
}

/**
 * A library entry as an admin submitted it, checked for a write. Stricter
 * than {@link parseDataNotice}: the label is required, and an icon this
 * build does not know is refused rather than defaulted, since a writer
 * should say what it means. `lang` defaults to `en` and `icon` to
 * `notice` when absent. Values are trimmed; nothing else is changed
 * (the portal cleans what was typed before it sends).
 */
export function validateDataNoticeFields(
  body: Record<string, unknown>,
): { ok: true; value: DataNoticeFields } | { ok: false; errors: DataNoticeFieldError[] } {
  const errors: DataNoticeFieldError[] = []

  const label = requiredLine(body, 'label', DATA_NOTICE_LABEL_MAX_LEN, errors)
  const text = requiredLine(body, 'text', DATA_NOTICE_TEXT_MAX_LEN, errors)

  let lang = DEFAULT_DATA_NOTICE_LANG
  if (body.lang != null) {
    if (typeof body.lang !== 'string') {
      errors.push({ field: 'lang', code: 'invalid', message: '`lang` must be a string.' })
    } else if (body.lang.trim()) {
      const trimmed = body.lang.trim()
      if (!isDataNoticeLang(trimmed)) {
        errors.push({
          field: 'lang',
          code: 'invalid',
          message: '`lang` must be a BCP 47 language tag, such as `en` or `es-MX`.',
        })
      } else {
        lang = trimmed
      }
    }
  }

  let icon: DataNoticeIcon = DEFAULT_DATA_NOTICE_ICON
  if (body.icon != null) {
    if (!isDataNoticeIcon(body.icon)) {
      errors.push({
        field: 'icon',
        code: 'invalid',
        message: `\`icon\` must be one of ${DATA_NOTICE_ICONS.map(i => `\`${i}\``).join(', ')}.`,
      })
    } else {
      icon = body.icon
    }
  }

  if (errors.length > 0 || label === null || text === null) return { ok: false, errors }
  return { ok: true, value: { label, text, lang, icon } }
}

function requiredLine(
  body: Record<string, unknown>,
  field: 'label' | 'text',
  maxLen: number,
  errors: DataNoticeFieldError[],
): string | null {
  const raw = body[field]
  if (raw == null || (typeof raw === 'string' && !raw.trim())) {
    errors.push({ field, code: 'required', message: `\`${field}\` is required.` })
    return null
  }
  if (typeof raw !== 'string') {
    errors.push({ field, code: 'invalid', message: `\`${field}\` must be a string.` })
    return null
  }
  const trimmed = raw.trim()
  if (trimmed.length > maxLen) {
    errors.push({ field, code: 'too_long', message: `\`${field}\` must be at most ${maxLen} characters.` })
    return null
  }
  if (!hasOnlyDisplayLineChars(trimmed)) {
    errors.push({
      field,
      code: 'invalid_characters',
      message:
        field === 'text'
          ? '`text` must be one paragraph of visible text, with no tabs, line breaks or invisible characters.'
          : '`label` must be a single line of visible text, with no tabs, line breaks or invisible characters.',
    })
    return null
  }
  if (!drawsSomething(trimmed)) {
    errors.push({ field, code: 'required', message: `\`${field}\` is required: it holds nothing visible.` })
    return null
  }
  return trimmed
}

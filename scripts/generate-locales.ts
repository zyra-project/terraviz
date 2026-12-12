// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Generate `src/i18n/messages.ts` (+ one `messages.<locale>.ts` per
 * non-source locale) from `locales/*.json`, AND rewrite each
 * `locales/*.json` in canonical form on every run.
 *
 * Mirrors `scripts/build-privacy-page.ts`:
 *   - Validates each locale against the project's flat-string schema
 *     (key regex `^[a-z][a-zA-Z0-9.]*$`, value must be a string,
 *     forbidden-pattern gate for script-class HTML). This codegen
 *     is the canonical validator — there is no separate
 *     JSON-Schema file to keep in sync.
 *   - Diffs every non-source locale against `en.json`. Missing-in-
 *     target = warn. Extra-in-target = fail. Missing-in-source = fail.
 *   - Checks that each translation keeps its English string's `{name}`
 *     placeholders (see "Placeholder parity" below). `--check` fails on a
 *     mismatch; the write run only warns.
 *   - Canonicalizes each `locales/*.json` to the exact format
 *     Weblate's GitHub bridge writes (2-space indent, LF, trailing
 *     newline, no interior blank lines, keys sorted alphabetically,
 *     literal Unicode). This makes the codegen the canonical
 *     formatter: predev/prebuild normalize whatever a developer
 *     typed, so Weblate's PR against main never has whitespace-only
 *     drift, and `--check` mode in CI catches anyone who edits a
 *     locale without running the codegen.
 *   - Emits deterministic TypeScript so `--check` mode (CI) can byte-
 *     compare on-disk generated files against a fresh render.
 *   - Leaves empty values out of each `messages.<locale>.ts`, so an
 *     untranslated string falls back to English instead of
 *     rendering blank (`isTranslated`, `renderLocaleModule`). The
 *     JSON keeps them, because Weblate writes them that way.
 *
 * Runs in `postinstall`, `predev`, `prebuild`, and `type-check`. The
 * generated TS files are gitignored next to `src/styles/tokens.css`;
 * the canonicalized JSON files ARE checked in.
 *
 * Placeholder parity
 * ------------------
 * `t(key, params)` fills `{name}` from `params`. A translation that
 * leaves out `{title}` loses that value on screen and in screen-reader
 * text, and nothing fails. A translation that renames `{button}` to
 * `{boton}` also loses the value, and shows `{boton}` as typed. So
 * every non-empty translation must use the same set of placeholders as
 * its `en.json` string. The check compares sets, not sequences:
 * translators reorder for grammar, and may repeat a placeholder.
 *
 *   - **What counts as a placeholder.** The check uses `interpolate()`'s
 *     pattern from `src/i18n/index.ts`: ASCII word characters between
 *     single braces. `{título}` is not a placeholder to either side. A
 *     test runs both patterns over the same strings so they cannot
 *     drift apart.
 *   - **Double-brace tokens.** `{{run_id}}` is template syntax that
 *     publishers type, shown as written. `interpolate()` sees the
 *     `{run_id}` inside it, so the placeholder check alone would pass a
 *     translation that turned `{{run_id}}` into `{run_id}`. So the
 *     check also compares `{{name}}` tokens as sets. A token reported
 *     as missing is not also reported as a missing placeholder.
 *   - **Empty values are skipped.** Weblate writes `""` for an
 *     untranslated key (most of `kab.json`). The coverage count
 *     already treats `""` as missing, not as a translation that drops
 *     everything.
 *   - **Plural families.** A plural family is a set of keys that share
 *     a stem and end in different CLDR categories (`browse.count.one`
 *     and `browse.count.other`). A key that ends in `.other` or
 *     `.zero` with no sibling form (`browse.filter.format.other`, the
 *     word "Other") is an ordinary key. Every family in `src/` is
 *     read through `plural()`, which passes every form the same
 *     `params` plus `count`. Each form is checked against the family's
 *     placeholders, the set that any of its English forms uses:
 *       - a form may use any placeholder in the family's set, and no
 *         other. That allows `{count}` in a `one` form where the
 *         English writes "1", because the English `other` uses it.
 *         It does not allow `{count}` in a family whose English never
 *         uses it. The volume families pass a raw slider value as
 *         `count` and show it formatted through `{factor}`;
 *       - if the family uses `{count}`, every form must have it,
 *         even one whose English writes "1". The exception is a form
 *         whose category covers exactly one number in the
 *         translation's own plural rules, which may write the number
 *         in words. Arabic `zero`, `one` and `two`, and Spanish,
 *         Hebrew or Danish `one`, each cover one number. Russian `one`
 *         (1, 21, 31…), Kabyle or French `one` (0 and 1) and Slovenian
 *         `one` (1, 101…) do not. A language with no `one` category
 *         (Japanese) never shows that form, and gets the strict rule.
 *         `other` always keeps `{count}`, because `plural()` uses it
 *         for every category the family has no form for. Rules come
 *         from `Intl.PluralRules`, the same source `plural()` uses at
 *         runtime, sampled over the integers 0–200. Every family that
 *         uses `{count}` counts things; only the volume families pass
 *         fractions, and they have no `{count}`. A locale tag `Intl`
 *         does not know gets the strict rule, because `Intl` would
 *         answer with another language's rules;
 *       - every other placeholder in a form's own English string is
 *         required in that form. `volume.chip.description.one` has no
 *         `{factor}`, so its translation need not have one either.
 *   - **No per-key exemption.** Outside plural forms, every placeholder
 *     in this catalog carries a value (a title, a count, a size).
 *     Leaving one out is a defect, not a style choice. If a language
 *     cannot use a sentence's placeholders, fix the source: split the
 *     key, or make it a plural family. Do not add a way to skip the
 *     check.
 *   - **Where it fails.** `--check` (`npm run check:locales`) lists
 *     each mismatch and exits non-zero. The write run
 *     (`npm run locales`) prints a one-line count, or the full list
 *     with `--verbose`, and exits 0. That run is also `postinstall`,
 *     `predev` and `prebuild`, and failing there would stop every
 *     developer's `npm install` and dev server over a string they did
 *     not write. The `type-check` chain, and so CI, runs `--check`
 *     right after the write run. In that position only the
 *     placeholder half of `--check` can fail: the write run has just
 *     regenerated every file the staleness half compares.
 *
 *     A failure normally shows on the pull request that introduced
 *     the mismatch. For a Weblate PR, fix the string in Weblate;
 *     Weblate pushes the fix to the same PR. For a change to `en.json`
 *     that renames or removes a placeholder, every existing
 *     translation of that key fails. Rename the key so Weblate offers
 *     the string again, or edit or delete the stale translations in
 *     the same PR. Two PRs can still turn `main` red without either
 *     failing on its own: an `en.json` PR that renames a placeholder,
 *     and a Weblate PR opened before it that still uses the old name.
 *     The plural half also reads the plural rules in Node's ICU data,
 *     so a Node upgrade that changes a language's CLDR rules could
 *     change a result. Both are rare. Neither is a date that ages
 *     out on its own, which is what keeps `check:doc-freshness` out
 *     of the chain.
 *
 *     Rejected alternative: drop a mismatched translation from the
 *     generated module, so the runtime falls back to English. A string
 *     with a lost value could then never ship, but the translator's
 *     work would disappear without notice, and the generated module
 *     would no longer match the JSON that Weblate and reviewers read.
 *
 * See `docs/I18N_PLAN.md` and `CONTRIBUTING-TRANSLATIONS.md`
 * §Placeholders.
 */

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve, basename, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(import.meta.url), '..')
const REPO_ROOT = resolve(HERE, '..')
const LOCALES_DIR = resolve(REPO_ROOT, 'locales')
const OUTPUT_DIR = resolve(REPO_ROOT, 'src/i18n')
const SOURCE_LOCALE = 'en'
const KEY_RE = /^[a-z][a-zA-Z0-9.]*$/

/** Native names for the language picker. Edit when adding a locale. */
const NATIVE_NAMES: Readonly<Record<string, string>> = {
  en: 'English',
  es: 'Español',
  kab: 'Taqbaylit',
  ar: 'العربية',
  et: 'Eesti',
}

/** Coverage threshold for picker visibility. Locales below this
 *  fraction translated stay reachable via `?lang=<code>` for
 *  testing but are hidden from the public language picker so
 *  visitors don't land on a half-empty UI by browser auto-detect.
 *  Matches the ≥80% gate documented in `docs/I18N_PLAN.md`. */
const PICKER_COVERAGE_THRESHOLD = 0.8

interface LocaleFile {
  readonly locale: string
  readonly path: string
  readonly messages: Readonly<Record<string, string>>
}

interface RenderResult {
  readonly path: string
  readonly contents: string
}

interface BuildOutput {
  readonly files: readonly RenderResult[]
  readonly warnings: readonly string[]
  /** Placeholder mismatches. `--check` fails on them; the write run only
   *  reports them (see `placeholderReport`). */
  readonly placeholderProblems: readonly string[]
}

class LocaleBuildError extends Error {}

// ---- Pure functions (exported for testing) ─────────────────────────

/** Patterns that must not appear in any locale value. Translator
 *  input arrives via Weblate (untrusted) and gets injected into
 *  innerHTML in a few places (notably the help-guide section
 *  blobs). The runtime sanitizer in `src/ui/sanitizeHtml.ts` is
 *  the primary defense; this is a build-time tripwire that fails
 *  CI on the obvious script-class hostile substrings before they
 *  ever ship. Pairs with `validateLocale` so any drift in the
 *  threat model gets caught here, with a clear error message
 *  pointing at the offending key. */
const FORBIDDEN_VALUE_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: '<script>', re: /<\s*script\b/i },
  { name: '<iframe>', re: /<\s*iframe\b/i },
  { name: '<object>', re: /<\s*object\b/i },
  { name: '<embed>', re: /<\s*embed\b/i },
  { name: '<form>', re: /<\s*form\b/i },
  { name: '<style>', re: /<\s*style\b/i },
  { name: 'inline event handler (onfoo=)', re: /\son[a-z]+\s*=/i },
  { name: 'javascript: URL', re: /javascript\s*:/i },
  { name: 'vbscript: URL', re: /vbscript\s*:/i },
  // data: URLs can carry text/html — block in locale strings (the
  // app uses base64 image data URIs at the dataset layer, not in
  // copy). If a future locale needs to embed an image, it should
  // use a normal http(s) URL through the runtime sanitizer.
  { name: 'data: URL', re: /\bdata\s*:[a-z/+]*[;,]/i },
]

/**
 * Validate one parsed locale object against the schema rules. Throws
 * `LocaleBuildError` on the first violation; the message names the
 * locale and the offending key.
 */
export function validateLocale(
  locale: string,
  parsed: unknown,
): asserts parsed is Record<string, string> {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    // Spell out `null` separately because `typeof null === 'object'`,
    // which would otherwise produce a misleading `got object` message.
    const got = parsed === null
      ? 'null'
      : Array.isArray(parsed)
        ? 'array'
        : typeof parsed
    throw new LocaleBuildError(
      `[locales] ${locale}.json must be a JSON object, got ${got}`,
    )
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!KEY_RE.test(key)) {
      throw new LocaleBuildError(
        `[locales] ${locale}.json: key "${key}" violates ${KEY_RE.source}`,
      )
    }
    if (typeof value !== 'string') {
      throw new LocaleBuildError(
        `[locales] ${locale}.json: value for "${key}" must be a string, got ${typeof value}`,
      )
    }
    for (const { name, re } of FORBIDDEN_VALUE_PATTERNS) {
      if (re.test(value)) {
        throw new LocaleBuildError(
          `[locales] ${locale}.json: value for "${key}" contains forbidden pattern (${name}). ` +
          `Translator input flows into innerHTML in a few places; script-class HTML is rejected at build time.`,
        )
      }
    }
  }
}

/**
 * Diff a non-source locale against the source. Missing or empty in
 * target = warning (translation pending; `isTranslated` is the same
 * test coverage and the runtime bundle use, so the warning count
 * matches them). Extra in target = error (orphan
 * key). Missing in source via this locale = error (handled separately
 * by re-checking each locale against the union of all keys).
 */
export function diffAgainstSource(
  locale: string,
  source: Readonly<Record<string, string>>,
  target: Readonly<Record<string, string>>,
): { warnings: string[]; errors: string[] } {
  const warnings: string[] = []
  const errors: string[] = []
  const sourceKeys = new Set(Object.keys(source))
  const targetKeys = new Set(Object.keys(target))
  for (const key of sourceKeys) {
    if (!isTranslated(target[key])) {
      warnings.push(`[locales] ${locale}.json: missing translation for "${key}"`)
    }
  }
  for (const key of targetKeys) {
    if (!sourceKeys.has(key)) {
      errors.push(
        `[locales] ${locale}.json: orphan key "${key}" not in en.json — add it to en.json first`,
      )
    }
  }
  return { warnings, errors }
}

// ---- Placeholder parity (see the header comment) ──────────────────

/** The `{name}` placeholder pattern from `interpolate()` in `src/i18n/index.ts`.
 *  It is copied, not imported: that module imports the generated
 *  `messages.ts`, which this script writes. A test runs both patterns
 *  over the same strings to keep them in step. */
const PLACEHOLDER_RE = /\{(\w+)\}/g

/** A `{{name}}` template token: text publishers type, shown as written. */
const TEMPLATE_TOKEN_RE = /\{\{(\w+)\}\}/g

const PLURAL_CATEGORIES: ReadonlySet<string> = new Set([
  'zero', 'one', 'two', 'few', 'many', 'other',
])

/** The placeholder names in one message, as `interpolate()` would fill them. */
export function placeholdersIn(message: string): Set<string> {
  return new Set(Array.from(message.matchAll(PLACEHOLDER_RE), (m) => m[1]!))
}

/** The names of the `{{name}}` template tokens in one message. */
export function templateTokensIn(message: string): Set<string> {
  return new Set(Array.from(message.matchAll(TEMPLATE_TOKEN_RE), (m) => m[1]!))
}

export interface PluralForm {
  /** The CLDR category this key's last segment names. */
  readonly category: string
  /** Every placeholder any form of the family uses in the source.
   *  `plural()` passes the same `params` to whichever form it picks, so
   *  each of these reaches every form. */
  readonly familyPlaceholders: ReadonlySet<string>
}

/**
 * Find the plural families in the source: keys that end in a CLDR
 * category and share their stem with at least one key that ends in a
 * different category. Returns a map from each form's key to its
 * category and to the placeholders its family uses. A key that ends in
 * `.other` or `.zero` with no sibling form (`browse.filter.format.other`,
 * `publisher.import.submit.zero`) is not in the map.
 */
export function pluralForms(
  source: Readonly<Record<string, string>>,
): Map<string, PluralForm> {
  const byStem = new Map<string, string[]>()
  for (const key of Object.keys(source)) {
    const dot = key.lastIndexOf('.')
    if (dot < 0 || !PLURAL_CATEGORIES.has(key.slice(dot + 1))) continue
    const stem = key.slice(0, dot)
    const keys = byStem.get(stem) ?? []
    keys.push(key)
    byStem.set(stem, keys)
  }
  const forms = new Map<string, PluralForm>()
  for (const keys of byStem.values()) {
    if (keys.length < 2) continue
    const familyPlaceholders = new Set<string>()
    for (const key of keys) {
      for (const name of placeholdersIn(source[key]!)) familyPlaceholders.add(name)
    }
    for (const key of keys) {
      forms.set(key, {
        category: key.slice(key.lastIndexOf('.') + 1),
        familyPlaceholders,
      })
    }
  }
  return forms
}

/**
 * The plural categories that select exactly one integer in `locale`.
 * For example, `one` in English, Spanish or Hebrew (1), and `zero`,
 * `one` and `two` in Arabic. A form for one of these may write the
 * number in words instead of `{count}`.
 *
 * The function samples the integers 0–200. That range reaches
 * Slovenian `one`, which covers 1 and 101. Fractions are left out:
 * every family that uses `{count}` counts things, and the volume
 * families, which pass a fraction, have no `{count}`. Returns an
 * empty set when `Intl.PluralRules` does not know the locale. `Intl`
 * would then answer with the host's default locale, which says
 * nothing about the translator's language. Weblate file names use `_`
 * (`pt_BR`), so `_` is read as `-`. Never includes `other`.
 */
export function singleNumberCategories(locale: string): ReadonlySet<string> {
  const tag = locale.replace(/_/g, '-')
  let rules: Intl.PluralRules
  try {
    if (Intl.PluralRules.supportedLocalesOf([tag]).length === 0) return new Set()
    rules = new Intl.PluralRules(tag)
  } catch {
    // A malformed tag throws RangeError. Treat it like an unknown one.
    return new Set()
  }
  const hits = new Map<string, number>()
  for (let n = 0; n <= 200; n++) {
    const category = rules.select(n)
    hits.set(category, (hits.get(category) ?? 0) + 1)
  }
  // `other` never qualifies, whatever it covers: `plural()` also uses it
  // for every category a family has no form for.
  return new Set(
    [...hits]
      .filter(([category, count]) => count === 1 && category !== 'other')
      .map(([category]) => category),
  )
}

function difference(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  return [...a].filter((n) => !b.has(n)).sort()
}

/**
 * Compare each non-empty translation's placeholders and `{{name}}`
 * tokens with its source string's. Returns one report per mismatched
 * key, and an empty array when every key matches. The rules are in the
 * header comment ("Placeholder parity"). Keys missing from the source
 * are skipped; `diffAgainstSource` reports those as orphans.
 */
export function checkPlaceholders(
  locale: string,
  source: Readonly<Record<string, string>>,
  target: Readonly<Record<string, string>>,
  plurals: ReadonlyMap<string, PluralForm> = pluralForms(source),
): string[] {
  const problems: string[] = []
  const singleNumber = singleNumberCategories(locale)
  for (const key of Object.keys(target).sort()) {
    const translation = target[key]!
    const english = source[key]
    if (translation === '' || english === undefined) continue
    const found = placeholdersIn(translation)
    const form = plurals.get(key)
    const allowed = form ? form.familyPlaceholders : placeholdersIn(english)
    const required = new Set(placeholdersIn(english))
    if (form && allowed.has('count')) {
      if (singleNumber.has(form.category)) required.delete('count')
      else required.add('count')
    }
    const tokensMissing = difference(templateTokensIn(english), templateTokensIn(translation))
    const tokensUnknown = difference(templateTokensIn(translation), templateTokensIn(english))
    // A dropped `{{run_id}}` also drops `{run_id}`: name it once.
    const missing = [
      ...difference(required, found).filter((n) => !tokensMissing.includes(n)).map((n) => `{${n}}`),
      ...tokensMissing.map((n) => `{{${n}}}`),
    ]
    const unknown = [
      ...difference(found, allowed).filter((n) => !tokensUnknown.includes(n)).map((n) => `{${n}}`),
      ...tokensUnknown.map((n) => `{{${n}}}`),
    ]
    if (missing.length === 0 && unknown.length === 0) continue
    const faults: string[] = []
    if (missing.length > 0) faults.push(`leaves out ${missing.join(', ')}`)
    if (unknown.length > 0) {
      faults.push(`has ${unknown.join(', ')}, which the English string does not`)
    }
    problems.push(
      `[locales] ${locale}.json: "${key}" ${faults.join(' and ')}\n` +
        `    en: ${JSON.stringify(english)}\n` +
        `    ${locale}: ${JSON.stringify(translation)}`,
    )
  }
  return problems
}

/** Printed once after the list of placeholder mismatches. */
const PLACEHOLDER_HINT =
  '[locales] A translation must keep its English string\'s {placeholders}: a missing one ' +
  'loses its value on screen and in screen-reader text, and an unknown one shows as typed. ' +
  'See CONTRIBUTING-TRANSLATIONS.md §Placeholders. Fix a translation in Weblate (or in its ' +
  'locale file). If en.json changed a placeholder, rename the key or update the stale ' +
  'translations in the same PR.'

/**
 * How a run reports placeholder mismatches. `--check` lists every one
 * as an error and fails. The write run never fails, because it is also
 * `postinstall`, `predev` and `prebuild`. It prints a one-line count,
 * or the full list with `--verbose`. In the `type-check` chain,
 * `--check` runs next and lists them, so the count keeps them from
 * being printed twice.
 */
export function placeholderReport(
  problems: readonly string[],
  mode: { readonly check: boolean; readonly verbose: boolean },
): { readonly fail: boolean; readonly lines: readonly string[] } {
  if (problems.length === 0) return { fail: false, lines: [] }
  if (mode.check) {
    return { fail: true, lines: [...problems.map((p) => `✗ ${p}`), PLACEHOLDER_HINT] }
  }
  const count =
    `[locales] ${problems.length} placeholder mismatch(es). ` +
    '`npm run check:locales` lists them and fails on them; it runs in the type-check chain.'
  return { fail: false, lines: mode.verbose ? [...problems, PLACEHOLDER_HINT, count] : [count] }
}

/**
 * Canonicalize a locale JSON file. Exported so tests can lock the
 * exact format. Matches Weblate's GitHub-bridge output verbatim:
 *
 *   - 2-space indent
 *   - LF line endings, trailing newline
 *   - No interior blank lines (Weblate strips them on round-trip,
 *     which is the source of every whitespace-churn diff we've
 *     seen against main)
 *   - Keys sorted alphabetically to match Weblate's "Sort JSON
 *     keys" component setting
 *   - Literal Unicode for BMP characters (`JSON.stringify` only
 *     escapes control chars and unpaired surrogates, which matches
 *     Weblate)
 */
export function renderLocaleJson(
  messages: Readonly<Record<string, unknown>>,
): string {
  const sorted: Record<string, unknown> = {}
  for (const k of Object.keys(messages).sort()) {
    sorted[k] = messages[k]
  }
  return JSON.stringify(sorted, null, 2) + '\n'
}

/**
 * Whether a locale value counts as a translation. Weblate stores an
 * untranslated string as `""` rather than leaving the key out (a new
 * language arrives with every key filled in as `""`), so an empty
 * value means "not translated yet", not "translate this as nothing".
 * The same test sets the coverage figure that gates the picker and
 * decides which entries go into the runtime bundle, so the two always
 * agree.
 *
 * Only the exact empty string counts. A whitespace-only value is
 * something a translator typed, and Weblate's own checks flag it.
 *
 * Returns `boolean`, not `value is string`: `''` is a string that
 * fails the test, so a type guard would narrow a `string` argument to
 * `never` in the false branch.
 */
export function isTranslated(value: unknown): boolean {
  return typeof value === 'string' && value !== ''
}

/**
 * Render the per-locale `messages.<locale>.ts` file.
 *
 * Untranslated (empty) values are left out rather than written as
 * `""`. The runtime resolves `active[key] ?? en[key] ?? key`, and `??`
 * skips only a missing key, so a `""` would win and render a blank
 * label where the English fallback belongs. Leaving them out here
 * keeps `t()` a plain lookup and keeps the locale chunk smaller. The
 * canonical `locales/*.json` (`renderLocaleJson`) keeps its empty
 * values, because that file round-trips through Weblate in that form.
 */
export function renderLocaleModule(
  locale: string,
  messages: Readonly<Record<string, string>>,
): string {
  const sortedEntries = Object.keys(messages)
    .filter((k) => isTranslated(messages[k]))
    .sort()
    .map((k) => [k, messages[k]] as const)
  const lines = [
    '// AUTO-GENERATED by scripts/generate-locales.ts. Do not edit directly.',
    `// Source: locales/${locale}.json`,
    '',
    'const messages = {',
    ...sortedEntries.map(
      ([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`,
    ),
    '} as const',
    '',
    'export default messages',
    '',
  ]
  return lines.join('\n')
}

/**
 * Render the entry `messages.ts` — re-exports English statically,
 * provides lazy loaders for all non-source locales, and emits the
 * `MessageKey` type derived from English.
 *
 * When `en.json` is empty, `MessageKey` widens to `string` so callers
 * (including tests) aren't blocked. Once Wave 1 starts populating
 * keys, the type narrows automatically.
 */
export function renderEntryModule(
  locales: readonly string[],
  source: Readonly<Record<string, string>>,
  coverage: Readonly<Record<string, number>> = {},
): string {
  const sortedLocales = [...locales].sort()
  const sortedEntries = Object.keys(source)
    .sort()
    .map((k) => [k, source[k]] as const)

  const localeUnion = sortedLocales.map((l) => JSON.stringify(l)).join(' | ')
  const localeArrayLiteral = sortedLocales
    .map((l) => `  ${JSON.stringify(l)},`)
    .join('\n')
  const nativeNamesEntries = sortedLocales
    .map((l) => `  ${JSON.stringify(l)}: ${JSON.stringify(NATIVE_NAMES[l] ?? l)},`)
    .join('\n')
  const coverageEntries = sortedLocales
    .map((l) => `  ${JSON.stringify(l)}: ${(coverage[l] ?? (l === SOURCE_LOCALE ? 1 : 0)).toFixed(4)},`)
    .join('\n')
  const pickerLocales = sortedLocales.filter(
    (l) => l === SOURCE_LOCALE || (coverage[l] ?? 0) >= PICKER_COVERAGE_THRESHOLD,
  )
  const pickerArrayLiteral = pickerLocales
    .map((l) => `  ${JSON.stringify(l)},`)
    .join('\n')
  const loaderEntries = sortedLocales
    .map((l) =>
      l === SOURCE_LOCALE
        ? `  ${JSON.stringify(l)}: async () => enMessages,`
        : `  ${JSON.stringify(l)}: () => import('./messages.${l}').then((m) => m.default),`,
    )
    .join('\n')

  const lines = [
    '// AUTO-GENERATED by scripts/generate-locales.ts. Do not edit directly.',
    '',
    `export type Locale = ${localeUnion || "''"}`,
    '',
    `export const SOURCE_LOCALE: Locale = ${JSON.stringify(SOURCE_LOCALE)}`,
    '',
    'export const SUPPORTED_LOCALES: readonly Locale[] = [',
    localeArrayLiteral,
    '] as const',
    '',
    'export const NATIVE_NAMES: Readonly<Record<Locale, string>> = {',
    nativeNamesEntries,
    '}',
    '',
    '/**',
    ' * Per-locale translation coverage (fraction of source keys',
    ' * translated, 0..1). Source locale is always 1.0. Computed at',
    ` * codegen time; gate for the public picker is ${PICKER_COVERAGE_THRESHOLD}.`,
    ' */',
    'export const LOCALE_COVERAGE: Readonly<Record<Locale, number>> = {',
    coverageEntries,
    '}',
    '',
    '/**',
    ' * Subset of SUPPORTED_LOCALES that meets the picker visibility',
    ` * threshold (\`coverage >= ${PICKER_COVERAGE_THRESHOLD}\`). Below-threshold locales stay`,
    ' * reachable via `?lang=<code>` for testing; they only disappear',
    ' * from the public language picker. Source locale is always',
    ' * included regardless of coverage.',
    ' */',
    'export const PICKER_LOCALES: readonly Locale[] = [',
    pickerArrayLiteral,
    '] as const',
    '',
    '/** English source bundle — always available synchronously. */',
    'const enLiteral = {',
    ...sortedEntries.map(
      ([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`,
    ),
    '} as const',
    '',
    'export const enMessages: Readonly<Record<string, string>> = enLiteral',
    '',
    '/**',
    ' * Literal-key union when entries exist; widens to `string` while',
    ' * `en.json` is empty so callers aren\'t blocked.',
    ' */',
    'export type MessageKey = keyof typeof enLiteral extends never',
    '  ? string',
    '  : keyof typeof enLiteral',
    '',
    '/** Lazy loaders, one per locale. English resolves synchronously. */',
    'export const localeLoaders: Readonly<',
    '  Record<Locale, () => Promise<Readonly<Record<string, string>>>>',
    '> = {',
    loaderEntries,
    '}',
    '',
  ]
  return lines.join('\n')
}

/** Read every `locales/<bcp47>.json`. Files prefixed with `_`
 *  (e.g. `_explanations.json`) are sidecar metadata, not locales —
 *  they're skipped here and consumed separately. Weblate's Language
 *  filter regex (`^[a-zA-Z]{2,3}…`) rejects underscore-prefixed
 *  filenames for the same reason: they are not language codes. */
export function readLocales(localesDir: string = LOCALES_DIR): LocaleFile[] {
  const files = readdirSync(localesDir)
    .filter((name) => name.endsWith('.json') && !name.startsWith('_'))
    .sort()
  return files.map((name) => {
    const path = resolve(localesDir, name)
    const locale = basename(name, '.json')
    const fileText = readFileSync(path, 'utf-8')
    let parsed: unknown
    try {
      parsed = JSON.parse(fileText)
    } catch (err) {
      throw new LocaleBuildError(
        `[locales] ${name}: invalid JSON — ${(err as Error).message}`,
      )
    }
    validateLocale(locale, parsed)
    return { locale, path, messages: parsed }
  })
}

/**
 * Read and validate `locales/_explanations.json` (optional sidecar).
 * Returns the parsed map, or `null` if the file doesn't exist. Throws
 * `LocaleBuildError` on shape violations or stale keys.
 *
 * Explanations are per-string developer notes pushed to Weblate via
 * `scripts/sync-weblate-metadata.ts` to populate the per-string
 * "Explanation" field translators see in the editor. Maintained in
 * the repo (so context is reviewable in PRs) and synced one-way out.
 *
 * Validation rules:
 *   - Object of `string → string`.
 *   - Every key must exist in `en.json` (catches stale explanations
 *     when an English key is renamed or removed).
 *   - Empty values fail loudly — an empty explanation is worse than
 *     no explanation because Weblate will overwrite a translator's
 *     prior context with empty text.
 */
export function readExplanations(
  localesDir: string = LOCALES_DIR,
  sourceKeys: ReadonlySet<string>,
): Readonly<Record<string, string>> | null {
  const path = resolve(localesDir, '_explanations.json')
  let fileText: string
  try {
    fileText = readFileSync(path, 'utf-8')
  } catch (err) {
    // Missing file is the documented "no sidecar" path. Anything
    // else (permission denied, IO error, EISDIR, etc.) is a real
    // failure that would otherwise be silently treated as
    // "no explanations" and skip the entire sync — surface it.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new LocaleBuildError(
      `[locales] _explanations.json: failed to read — ${(err as Error).message}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(fileText)
  } catch (err) {
    throw new LocaleBuildError(
      `[locales] _explanations.json: invalid JSON — ${(err as Error).message}`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    const got = parsed === null
      ? 'null'
      : Array.isArray(parsed)
        ? 'array'
        : typeof parsed
    throw new LocaleBuildError(
      `[locales] _explanations.json must be a JSON object, got ${got}`,
    )
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') {
      throw new LocaleBuildError(
        `[locales] _explanations.json: value for "${key}" must be a string, got ${typeof value}`,
      )
    }
    if (value.trim() === '') {
      throw new LocaleBuildError(
        `[locales] _explanations.json: explanation for "${key}" is empty — remove the entry instead of leaving a blank string (an empty value would overwrite any prior context in Weblate).`,
      )
    }
    if (!sourceKeys.has(key)) {
      throw new LocaleBuildError(
        `[locales] _explanations.json: key "${key}" is not in en.json — remove the stale explanation or add the key to en.json first.`,
      )
    }
    out[key] = value
  }
  return out
}

/**
 * Validate + render. Returns the list of files to write and any
 * warnings. Throws `LocaleBuildError` on any hard failure.
 */
export function build(localesDir: string = LOCALES_DIR): BuildOutput {
  const locales = readLocales(localesDir)
  if (locales.length === 0) {
    throw new LocaleBuildError(
      `[locales] no locale files found in ${localesDir}`,
    )
  }
  const source = locales.find((l) => l.locale === SOURCE_LOCALE)
  if (!source) {
    throw new LocaleBuildError(
      `[locales] source locale "${SOURCE_LOCALE}.json" missing`,
    )
  }

  const warnings: string[] = []
  const errors: string[] = []
  for (const loc of locales) {
    if (loc.locale === SOURCE_LOCALE) continue
    const diff = diffAgainstSource(loc.locale, source.messages, loc.messages)
    warnings.push(...diff.warnings)
    errors.push(...diff.errors)
  }
  if (errors.length > 0) {
    throw new LocaleBuildError(errors.join('\n'))
  }

  // Not thrown: a mismatch fails `--check` only. The header comment
  // says why the write run must not fail.
  const plurals = pluralForms(source.messages)
  const placeholderProblems: string[] = []
  for (const loc of locales) {
    if (loc.locale === SOURCE_LOCALE) continue
    placeholderProblems.push(
      ...checkPlaceholders(loc.locale, source.messages, loc.messages, plurals),
    )
  }

  // Validate the optional explanations sidecar against the source key
  // set. Doesn't affect generated output (explanations are pushed to
  // Weblate by `scripts/sync-weblate-metadata.ts`, not bundled into
  // the runtime), but the build is the right place to catch a stale
  // entry referencing a key that no longer exists in en.json.
  readExplanations(localesDir, new Set(Object.keys(source.messages)))

  const files: RenderResult[] = []
  // Canonicalized JSON for every input locale comes first. The
  // codegen is the canonical formatter: predev/prebuild rewrite
  // whatever a developer typed, and `--check` mode in CI fails any
  // PR that drifts. Combined with Weblate's matching format
  // settings, this closes the whitespace-churn loop.
  for (const loc of locales) {
    files.push({
      path: loc.path,
      contents: renderLocaleJson(loc.messages),
    })
  }
  // Coverage: per-locale fraction of source keys translated to a
  // non-empty value. Source locale is 1.0 by construction. Drives
  // the picker-visibility gate emitted as PICKER_LOCALES in the
  // generated entry module — locales below 0.8 hide from the
  // public picker but stay reachable via `?lang=<code>`.
  const sourceKeyList = Object.keys(source.messages)
  const coverage: Record<string, number> = {}
  for (const loc of locales) {
    if (loc.locale === SOURCE_LOCALE) {
      coverage[loc.locale] = 1
      continue
    }
    if (sourceKeyList.length === 0) {
      // Degenerate empty-source case (Wave 0 state): trivially
      // covered, picker shows everything.
      coverage[loc.locale] = 1
      continue
    }
    let translated = 0
    for (const k of sourceKeyList) {
      if (isTranslated(loc.messages[k])) translated++
    }
    coverage[loc.locale] = translated / sourceKeyList.length
  }

  files.push({
    path: resolve(OUTPUT_DIR, 'messages.ts'),
    contents: renderEntryModule(
      locales.map((l) => l.locale),
      source.messages,
      coverage,
    ),
  })
  for (const loc of locales) {
    if (loc.locale === SOURCE_LOCALE) continue
    files.push({
      path: resolve(OUTPUT_DIR, `messages.${loc.locale}.ts`),
      contents: renderLocaleModule(loc.locale, loc.messages),
    })
  }
  return { files, warnings, placeholderProblems }
}

// ---- CLI entry point ────────────────────────────────────────────────

/**
 * Print build warnings. The per-key "missing translation" warnings are
 * collapsed to one count per locale by default — across many
 * partially-translated locales the per-key list floods CI logs and
 * Weblate is the real source of truth for coverage. `--verbose` restores
 * the full per-key list. Any other warning kind is always printed.
 */
function emitWarnings(warnings: readonly string[], verbose: boolean): void {
  /* eslint-disable no-console */
  if (warnings.length === 0) return
  if (verbose) {
    for (const w of warnings) console.warn(w)
    return
  }
  const missingByFile = new Map<string, number>()
  const other: string[] = []
  for (const w of warnings) {
    const m = /^\[locales\] (\S+): missing translation for /.exec(w)
    if (m) missingByFile.set(m[1], (missingByFile.get(m[1]) ?? 0) + 1)
    else other.push(w)
  }
  for (const [file, count] of missingByFile) {
    console.warn(
      `[locales] ${file}: ${count} missing translation(s) ` +
        '(run `npm run locales -- --verbose` to list)',
    )
  }
  for (const w of other) console.warn(w)
  /* eslint-enable no-console */
}

function run(): void {
  const checkMode = process.argv.includes('--check')
  let output: BuildOutput
  try {
    output = build()
  } catch (err) {
    if (err instanceof LocaleBuildError) {
      console.error(err.message)
      process.exit(1)
    }
    throw err
  }

  emitWarnings(output.warnings, process.argv.includes('--verbose'))

  const placeholders = placeholderReport(output.placeholderProblems, {
    check: checkMode,
    verbose: process.argv.includes('--verbose'),
  })
  if (checkMode) {
    let stale = false
    for (const file of output.files) {
      let current = ''
      try {
        current = readFileSync(file.path, 'utf-8')
      } catch {
        // missing file — definitely stale
      }
      if (current !== file.contents) {
        // Two drift classes share this gate:
        //   - JSON locale files (checked in): a developer edited
        //     `locales/<bcp47>.json` without running the codegen,
        //     leaving a non-canonical file. Fix: `npm run locales`,
        //     then commit the normalized file.
        //   - Generated TS modules (gitignored): a developer added
        //     a key to en.json but didn't regenerate, so the
        //     `MessageKey` union is stale. Fix: `npm run locales`;
        //     no commit needed because the output is gitignored.
        const isLocaleSource = file.path.endsWith('.json')
        const fixHint = isLocaleSource
          ? `Run \`npm run locales\` to canonicalize, then commit the change.`
          : `Run \`npm run locales\` to regenerate. (Output is gitignored — no commit needed.)`
        console.error(`✗ ${file.path} is stale.\n  ${fixHint}`)
        stale = true
      }
    }
    for (const line of placeholders.lines) console.error(line)
    if (stale || placeholders.fail) process.exit(1)
    // eslint-disable-next-line no-console
    console.log(`✓ ${output.files.length} locale artifact(s) up to date`)
    return
  }

  // Never fails here: see placeholderReport.
  for (const line of placeholders.lines) console.warn(line)

  for (const file of output.files) {
    let current = ''
    try {
      current = readFileSync(file.path, 'utf-8')
    } catch {
      // missing — write it
    }
    if (current === file.contents) continue
    // Some outputs (TS modules) live under OUTPUT_DIR; others
    // (canonicalized JSON) live in `locales/`. mkdir per file's
    // own parent so adding new output paths later doesn't need
    // a special case here.
    mkdirSync(dirname(file.path), { recursive: true })
    writeFileSync(file.path, file.contents, 'utf-8')
    // eslint-disable-next-line no-console
    console.log(`✓ Wrote ${file.path} (${file.contents.length} bytes)`)
  }
}

// CLI-mode detection — `pathToFileURL` normalizes `process.argv[1]`
// across platforms (Windows backslashes + drive letter, POSIX slashes)
// so the comparison matches `import.meta.url`. The naive
// `file://${process.argv[1]}` template silently misses on Windows
// runners, leaving `run()` un-invoked and the codegen producing no
// output — which then fails the downstream vite build with an
// unresolved-import error pointing at `./messages`.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  run()
}

export { LocaleBuildError, NATIVE_NAMES, SOURCE_LOCALE }

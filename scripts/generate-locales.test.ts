// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, resolve } from 'node:path'
import {
  build,
  checkPlaceholders,
  diffAgainstSource,
  isTranslated,
  LocaleBuildError,
  placeholderReport,
  placeholdersIn,
  pluralForms,
  readExplanations,
  renderEntryModule,
  renderLocaleJson,
  renderLocaleModule,
  singleNumberCategories,
  templateTokensIn,
  validateLocale,
} from './generate-locales'
import { interpolate } from '../src/i18n/index'

function tmpLocalesDir(files: Record<string, unknown>): string {
  const dir = mkdtempSync(resolve(tmpdir(), 'terraviz-locales-'))
  mkdirSync(dir, { recursive: true })
  for (const [name, contents] of Object.entries(files)) {
    const value =
      typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2)
    writeFileSync(resolve(dir, name), value, 'utf-8')
  }
  return dir
}

describe('validateLocale', () => {
  it('accepts a flat object of string keys matching the regex', () => {
    expect(() =>
      validateLocale('en', { 'app.title': 'Terraviz', 'browse.search.placeholder': 'Search…' }),
    ).not.toThrow()
  })

  it('rejects arrays', () => {
    expect(() => validateLocale('en', ['nope'])).toThrow(LocaleBuildError)
  })

  it('rejects non-string values', () => {
    expect(() => validateLocale('en', { 'app.title': 42 })).toThrow(/must be a string/)
  })

  it('rejects keys that fail the regex', () => {
    expect(() => validateLocale('en', { 'App.Title': 'x' })).toThrow(/violates/)
    expect(() => validateLocale('en', { '0bad': 'x' })).toThrow(/violates/)
    expect(() => validateLocale('en', { 'has space': 'x' })).toThrow(/violates/)
  })

  it('accepts an empty object', () => {
    expect(() => validateLocale('en', {})).not.toThrow()
  })

  it('rejects values that contain script-class HTML', () => {
    // Translator input flows into innerHTML in a few places (notably
    // help-guide section blobs). The runtime sanitizer in
    // src/ui/sanitizeHtml.ts is the primary defense; the codegen
    // tripwire below catches the obvious classes at build time so
    // hostile substrings can't ship at all.
    expect(() => validateLocale('en', { 'help.foo': '<script>x</script>' })).toThrow(/forbidden/)
    expect(() => validateLocale('en', { 'help.foo': '<iframe src=x>' })).toThrow(/forbidden/)
    expect(() => validateLocale('en', { 'help.foo': '<a onclick="alert(1)">x</a>' })).toThrow(/forbidden/)
    expect(() => validateLocale('en', { 'help.foo': 'click <a href="javascript:1">here</a>' })).toThrow(/forbidden/)
    expect(() => validateLocale('en', { 'help.foo': '<a href="data:text/html,foo">x</a>' })).toThrow(/forbidden/)
  })

  it('keeps benign HTML intact (the help-guide blobs use it)', () => {
    expect(() => validateLocale('en', {
      'help.guide.section.x': '<h3>Title</h3><ul><li><strong>Bold</strong></li></ul>',
    })).not.toThrow()
    expect(() => validateLocale('en', {
      'help.foo': 'Press <kbd>Esc</kbd> to close',
    })).not.toThrow()
    expect(() => validateLocale('en', {
      'help.foo': 'See <a href="/privacy" target="_blank">policy</a>',
    })).not.toThrow()
  })
})

describe('diffAgainstSource', () => {
  it('reports missing-in-target as warnings', () => {
    const { warnings, errors } = diffAgainstSource(
      'es',
      { 'app.title': 'Terraviz', 'browse.search': 'Search' },
      { 'app.title': 'Terraviz' },
    )
    expect(warnings).toEqual([
      '[locales] es.json: missing translation for "browse.search"',
    ])
    expect(errors).toEqual([])
  })

  it('reports an empty value as a missing translation (how Weblate stores one)', () => {
    const { warnings, errors } = diffAgainstSource(
      'kab',
      { 'app.title': 'Terraviz', 'browse.search': 'Search' },
      { 'app.title': '', 'browse.search': 'Nadi' },
    )
    expect(warnings).toEqual([
      '[locales] kab.json: missing translation for "app.title"',
    ])
    expect(errors).toEqual([])
  })

  it('reports orphan keys as errors', () => {
    const { warnings, errors } = diffAgainstSource(
      'es',
      { 'app.title': 'Terraviz' },
      { 'app.title': 'Terraviz', 'orphan.key': 'oops' },
    )
    expect(warnings).toEqual([])
    expect(errors[0]).toMatch(/orphan key "orphan\.key"/)
  })

  it('returns clean output when keys match', () => {
    const { warnings, errors } = diffAgainstSource(
      'es',
      { 'app.title': 'Terraviz' },
      { 'app.title': 'Terraviz' },
    )
    expect(warnings).toEqual([])
    expect(errors).toEqual([])
  })
})

describe('placeholdersIn', () => {
  it('collects each {name} once, in any order', () => {
    expect(placeholdersIn('{b} then {a} then {b}')).toEqual(new Set(['a', 'b']))
  })

  it('ignores braces that interpolate() would not fill', () => {
    expect(placeholdersIn('{} { spaced } {título} {a-b}')).toEqual(new Set())
  })

  it('reads the {run_id} inside {{run_id}}, as interpolate() does', () => {
    expect(placeholdersIn('Use {{run_id}} here')).toEqual(new Set(['run_id']))
  })

  it('finds exactly the names interpolate() asks params for', () => {
    // The script copies interpolate()'s pattern rather than importing it.
    // This pins the copy: a Proxy records every name the runtime looks up.
    const samples = [
      'for {title}',
      'Orbit is ready. Its button, {button}, comes after the data notice.',
      '{a}{b} {a} {} { c } {título} {{run_id}} {x_1} {1}',
      'No placeholders here.',
    ]
    for (const sample of samples) {
      const asked = new Set<string>()
      const params = new Proxy({} as Record<string, string>, {
        get(_target, name) {
          if (typeof name === 'string') asked.add(name)
          return undefined
        },
      })
      interpolate(sample, params)
      expect(placeholdersIn(sample), sample).toEqual(asked)
    }
  })
})

describe('templateTokensIn', () => {
  it('collects {{name}} tokens and nothing single-braced', () => {
    expect(templateTokensIn('{{run_date}} and {{run_id}}, not {title}')).toEqual(
      new Set(['run_date', 'run_id']),
    )
  })
})

describe('pluralForms', () => {
  it('groups keys that share a stem and end in different CLDR categories', () => {
    const forms = pluralForms({
      'browse.count.one': '1 dataset',
      'browse.count.other': '{count} datasets',
      'volume.desc.one': 'True scale, {bottom} to {top}',
      'volume.desc.other': '{factor} times, {bottom} to {top}',
    })
    expect(forms.get('browse.count.one')).toEqual({
      category: 'one',
      familyPlaceholders: new Set(['count']),
    })
    expect(forms.get('volume.desc.one')?.familyPlaceholders).toEqual(
      new Set(['bottom', 'top', 'factor']),
    )
  })

  it('leaves a lone .other or .zero out: it is an ordinary key', () => {
    const forms = pluralForms({
      'browse.filter.format.other': 'Other',
      'publisher.import.submit': 'Import {count} as drafts',
      'publisher.import.submit.zero': 'Import as drafts',
    })
    expect(forms.size).toBe(0)
  })
})

describe('singleNumberCategories', () => {
  it('names the categories that cover one integer in the locale', () => {
    expect(singleNumberCategories('en')).toEqual(new Set(['one']))
    expect(singleNumberCategories('es')).toEqual(new Set(['one']))
    expect(singleNumberCategories('ar')).toEqual(new Set(['zero', 'one', 'two']))
  })

  it('samples integers only', () => {
    // Hebrew `one` also covers 0.5 and Danish `one` 0.5 and 1.5, but no
    // family that uses {count} is handed a fraction.
    expect(singleNumberCategories('he')).toEqual(new Set(['one', 'two']))
    expect(singleNumberCategories('da')).toEqual(new Set(['one']))
  })

  it('leaves out a one that covers several numbers', () => {
    // Kabyle and French `one` are 0 and 1; Russian `one` is 1, 21, 31…
    expect(singleNumberCategories('kab').has('one')).toBe(false)
    expect(singleNumberCategories('fr').has('one')).toBe(false)
    expect(singleNumberCategories('ru').has('one')).toBe(false)
    // Slovenian `one` is 1 and 101: exactly two hits, and only past 100.
    expect(singleNumberCategories('sl').has('one')).toBe(false)
  })

  it('never names other', () => {
    for (const locale of ['en', 'ar', 'ja', 'ru']) {
      expect(singleNumberCategories(locale).has('other')).toBe(false)
    }
  })

  it('reads a Weblate underscore tag as BCP 47', () => {
    expect(singleNumberCategories('es_MX')).toEqual(new Set(['one']))
  })

  it('is empty for a tag Intl does not know, or cannot parse', () => {
    // Intl would fall back to the host's default locale, whose rules say
    // nothing about the translator's language, so the strict rule applies.
    expect(singleNumberCategories('qqq')).toEqual(new Set())
    expect(singleNumberCategories('not a tag')).toEqual(new Set())
  })
})

describe('checkPlaceholders', () => {
  const source = {
    'dataNotice.forDataset': 'for {title}',
    'chat.announce.offered': 'Orbit is ready. Its button, {button}, comes after the data notice.',
    'playback.range': 'From {start} to {end}',
    'browse.filter.format.other': 'Other',
    'browse.count.one': '1 dataset',
    'browse.count.other': '{count} datasets',
    'publisher.datasets.count.one': '{count} dataset',
    'publisher.datasets.count.other': '{count} datasets',
    'outputs.warp.arrived.one': 'Read 1 mesh: {ids}.',
    'outputs.warp.arrived.other': 'Read {count} meshes: {ids}.',
    'volume.desc.one': 'True scale, {bottom} to {top}',
    'volume.desc.other': '{factor} times, {bottom} to {top}',
    'publisher.workflows.hint': 'Strings may use {{run_date}} and {{run_id}}.',
  }

  it('passes a translation with the same placeholders', () => {
    expect(checkPlaceholders('es', source, {
      'dataNotice.forDataset': 'para {title}',
    })).toEqual([])
  })

  it('passes reordered and repeated placeholders: it compares sets', () => {
    expect(checkPlaceholders('es', source, {
      'playback.range': 'Hasta {end}, desde {start} ({start})',
    })).toEqual([])
  })

  it('reports a dropped placeholder, naming the key and both strings', () => {
    const problems = checkPlaceholders('es', source, {
      'dataNotice.forDataset': 'para el conjunto',
    })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('es.json: "dataNotice.forDataset" leaves out {title}')
    expect(problems[0]).toContain('en: "for {title}"')
    expect(problems[0]).toContain('es: "para el conjunto"')
  })

  it('reports a renamed placeholder as both missing and unknown', () => {
    const [problem] = checkPlaceholders('es', source, {
      'chat.announce.offered': 'Orbit está listo. Su botón, {boton}, va después del aviso.',
    })
    expect(problem).toContain('leaves out {button}')
    expect(problem).toContain('has {boton}, which the English string does not')
  })

  it('reports a translated placeholder name as missing', () => {
    // `{botón}` is not a placeholder to interpolate() either: it would be
    // shown as typed, and {button}'s value lost.
    const [problem] = checkPlaceholders('es', source, {
      'chat.announce.offered': 'Su botón, {botón}, va después del aviso.',
    })
    expect(problem).toContain('leaves out {button}')
  })

  it('skips an empty translation: that is how Weblate writes untranslated', () => {
    expect(checkPlaceholders('kab', source, { 'dataNotice.forDataset': '' })).toEqual([])
  })

  it('skips a key missing from the source: the orphan check owns that', () => {
    expect(checkPlaceholders('es', source, { 'gone.key': 'x {y}' })).toEqual([])
  })

  it('holds {{name}} tokens to the exact set', () => {
    expect(checkPlaceholders('es', source, {
      'publisher.workflows.hint': 'Usa {{run_id}} y {{run_date}}.',
    })).toEqual([])
  })

  it('reports a {{token}} that lost a brace, which the placeholder set alone misses', () => {
    const [problem] = checkPlaceholders('es', source, {
      'publisher.workflows.hint': 'Usa {run_date} y {{run_id}}.',
    })
    expect(problem).toContain('leaves out {{run_date}}')
    expect(problem).not.toContain('has ')
  })

  it('names a dropped {{token}} once, not also as a placeholder', () => {
    const [problem] = checkPlaceholders('es', source, {
      'publisher.workflows.hint': 'Usa {{run_id}}.',
    })
    expect(problem).toContain('leaves out {{run_date}}')
    expect(problem).not.toMatch(/[^{]\{run_date\}/)
  })

  it('reports a {{token}} the English string does not have', () => {
    const [problem] = checkPlaceholders('es', source, {
      'publisher.workflows.hint': 'Usa {{run_date}}, {{run_id}} y {{extra}}.',
    })
    expect(problem).toContain('has {{extra}}')
  })

  it('holds an ordinary key ending in .other to the exact rule', () => {
    const [problem] = checkPlaceholders('es', source, {
      'browse.filter.format.other': 'Otro ({count})',
    })
    expect(problem).toContain('has {count}')
  })

  describe('plural families', () => {
    it('lets a form use {count} where its English writes "1"', () => {
      expect(checkPlaceholders('ru', source, {
        'browse.count.one': '{count} набор данных',
      })).toEqual([])
    })

    it('requires {count} where its English writes "1", if the category covers several numbers', () => {
      // Kabyle `one` is also used for 0, so "1 n isefka" would show "1" for none.
      expect(checkPlaceholders('kab', source, {
        'browse.count.one': '1 n isefka',
      })[0]).toContain('leaves out {count}')
      expect(checkPlaceholders('ru', source, {
        'browse.count.one': '1 набор данных',
      })[0]).toContain('leaves out {count}')
      // Spanish `one` is only 1, so the number can stay in words.
      expect(checkPlaceholders('es', source, {
        'browse.count.one': 'Un conjunto de datos',
      })).toEqual([])
    })

    it('rejects {count} in a family whose English never uses it', () => {
      // The volume families pass a raw slider value as count; {factor} is
      // the formatted one.
      const [problem] = checkPlaceholders('es', source, {
        'volume.desc.other': '{count} veces, de {bottom} a {top}',
      })
      expect(problem).toContain('has {count}')
      expect(problem).toContain('leaves out {factor}')
    })

    it('does not ask for {count} in a family whose English never uses it', () => {
      expect(checkPlaceholders('ar', source, {
        'volume.desc.other': '{factor} مرات، من {bottom} إلى {top}',
      })).toEqual([])
    })

    it('lets a form use a placeholder from another form of its family', () => {
      expect(checkPlaceholders('es', source, {
        'volume.desc.one': 'Escala real ({factor}), de {bottom} a {top}',
      })).toEqual([])
    })

    it('rejects a placeholder no form of the family has', () => {
      const [problem] = checkPlaceholders('es', source, {
        'volume.desc.one': 'Escala real, de {bottom} a {top} {km}',
      })
      expect(problem).toContain('has {km}')
    })

    it('lets a single-number form write the number in words', () => {
      expect(checkPlaceholders('es', source, {
        'publisher.datasets.count.one': 'Un conjunto de datos',
      })).toEqual([])
      expect(checkPlaceholders('ar', source, {
        'publisher.datasets.count.one': 'مجموعة بيانات واحدة',
      })).toEqual([])
      expect(checkPlaceholders('he', source, {
        'publisher.datasets.count.one': 'מערך נתונים אחד',
      })).toEqual([])
    })

    it('keeps {count} in a one that covers several numbers', () => {
      const words = { 'publisher.datasets.count.one': 'One dataset' }
      expect(checkPlaceholders('kab', source, words)[0]).toContain('leaves out {count}')
      expect(checkPlaceholders('ru', source, words)[0]).toContain('leaves out {count}')
      // An unknown tag gets the strict rule.
      expect(checkPlaceholders('qqq', source, words)[0]).toContain('leaves out {count}')
    })

    it('keeps {count} in other, which plural() uses for every missing category', () => {
      const [problem] = checkPlaceholders('ar', source, {
        'publisher.datasets.count.other': 'مجموعات بيانات',
      })
      expect(problem).toContain('leaves out {count}')
    })

    it('requires every placeholder other than {count} in every form', () => {
      const [problem] = checkPlaceholders('es', source, {
        'outputs.warp.arrived.one': 'Se leyó una malla.',
      })
      expect(problem).toContain('leaves out {ids}')
      expect(problem).not.toContain('{count}')
    })
  })
})

describe('placeholderReport', () => {
  const problems = ['[locales] es.json: "a" leaves out {x}', '[locales] es.json: "b" leaves out {y}']

  it('--check lists every mismatch, then the hint, and fails', () => {
    const report = placeholderReport(problems, { check: true, verbose: false })
    expect(report.fail).toBe(true)
    expect(report.lines.slice(0, 2)).toEqual(problems.map((p) => `✗ ${p}`))
    expect(report.lines[2]).toContain('CONTRIBUTING-TRANSLATIONS.md §Placeholders')
  })

  it('the write run never fails, and prints one count line', () => {
    // It is also postinstall / predev / prebuild; in the type-check chain
    // --check lists the mismatches next.
    const report = placeholderReport(problems, { check: false, verbose: false })
    expect(report.fail).toBe(false)
    expect(report.lines).toHaveLength(1)
    expect(report.lines[0]).toContain('2 placeholder mismatch(es)')
  })

  it('the write run lists them with --verbose, still without failing', () => {
    const report = placeholderReport(problems, { check: false, verbose: true })
    expect(report.fail).toBe(false)
    expect(report.lines.slice(0, 2)).toEqual(problems)
  })

  it('says nothing and passes when there is nothing to report', () => {
    expect(placeholderReport([], { check: true, verbose: true })).toEqual({ fail: false, lines: [] })
  })
})

describe('renderEntryModule', () => {
  it('emits deterministic output with sorted locales and sorted entries', () => {
    const a = renderEntryModule(['es', 'en'], { 'b.key': 'B', 'a.key': 'A' })
    const b = renderEntryModule(['en', 'es'], { 'a.key': 'A', 'b.key': 'B' })
    expect(a).toEqual(b)
    expect(a).toContain('"a.key": "A"')
    expect(a.indexOf('"a.key"')).toBeLessThan(a.indexOf('"b.key"'))
  })

  it('includes the lazy import line for non-source locales', () => {
    const out = renderEntryModule(['en', 'es'], {})
    expect(out).toMatch(/import\(['"]\.\/messages\.es['"]\)/)
    expect(out).toMatch(/async \(\) => enMessages/) // English is sync
  })

  it('emits MessageKey conditional that widens to string when source is empty', () => {
    const out = renderEntryModule(['en'], {})
    expect(out).toMatch(/keyof typeof enLiteral extends never/)
    expect(out).toMatch(/\? string/)
  })

  it('produces compilable TS shape (smoke check via simple regex)', () => {
    const out = renderEntryModule(['en', 'es'], { 'app.title': 'Terraviz' })
    expect(out).toContain('export type Locale = "en" | "es"')
    expect(out).toContain('export const SOURCE_LOCALE: Locale = "en"')
    expect(out).toContain('export const enMessages')
  })

  it('emits LOCALE_COVERAGE with the supplied per-locale fractions', () => {
    const out = renderEntryModule(
      ['en', 'es', 'ar'],
      { 'app.title': 'Terraviz' },
      { en: 1, es: 1, ar: 0 },
    )
    expect(out).toMatch(/"ar":\s*0\.0000/)
    expect(out).toMatch(/"en":\s*1\.0000/)
    expect(out).toMatch(/"es":\s*1\.0000/)
  })

  it('PICKER_LOCALES drops below-threshold locales but always keeps the source', () => {
    const out = renderEntryModule(
      ['en', 'es', 'ar', 'kab'],
      { 'app.title': 'Terraviz' },
      { en: 1, es: 1, ar: 0, kab: 0.027 },
    )
    // Extract the literal between `PICKER_LOCALES: readonly Locale[] = [` and `] as const`
    const m = out.match(/PICKER_LOCALES:\s*readonly Locale\[\] = \[([\s\S]*?)\] as const/)
    expect(m).not.toBeNull()
    const body = m![1]!
    expect(body).toContain('"en"')
    expect(body).toContain('"es"')
    expect(body).not.toContain('"ar"')
    expect(body).not.toContain('"kab"')
  })

  it('PICKER_LOCALES includes locales exactly at the 0.8 threshold', () => {
    const out = renderEntryModule(
      ['en', 'fr'],
      { 'app.title': 'Terraviz' },
      { en: 1, fr: 0.8 },
    )
    expect(out).toMatch(/PICKER_LOCALES[\s\S]*"fr"/)
  })

  it('PICKER_LOCALES keeps the source locale even when its coverage is missing', () => {
    // Defensive: a degenerate coverage map without the source key
    // should still include the source in the picker (`en` is the
    // app's universal fallback, never gated).
    const out = renderEntryModule(['en', 'es'], { 'app.title': 'Terraviz' }, {})
    const m = out.match(/PICKER_LOCALES:\s*readonly Locale\[\] = \[([\s\S]*?)\] as const/)
    expect(m![1]).toContain('"en"')
  })
})

describe('renderLocaleJson', () => {
  it('emits 2-space indent, trailing newline, no interior blank lines', () => {
    const out = renderLocaleJson({ 'app.title': 'Terraviz', 'browse.search': 'Search' })
    expect(out).toBe(
      '{\n  "app.title": "Terraviz",\n  "browse.search": "Search"\n}\n',
    )
  })

  it('sorts keys alphabetically (matches Weblate "Sort JSON keys")', () => {
    const out = renderLocaleJson({ 'z.last': 'Z', 'a.first': 'A' })
    expect(out.indexOf('"a.first"')).toBeLessThan(out.indexOf('"z.last"'))
  })

  it('uses literal Unicode for BMP characters (no \\uXXXX escapes)', () => {
    const out = renderLocaleJson({ greeting: '¡Hola, Mundo! — “quotes”' })
    expect(out).toContain('¡Hola, Mundo! — “quotes”')
    expect(out).not.toMatch(/\\u[0-9a-f]{4}/)
  })

  it('is idempotent — re-running on canonical output yields identical bytes', () => {
    const obj = {
      'app.title': 'Terraviz',
      'browse.search': 'Search',
    }
    const a = renderLocaleJson(obj)
    const b = renderLocaleJson(JSON.parse(a))
    expect(a).toBe(b)
  })
})

describe('build → JSON canonicalization', () => {
  it('emits canonicalized JSON for every input locale, written back to its source path', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz' },
      'es.json': { 'app.title': 'Terraviz' },
    })
    const out = build(dir)
    const enFile = out.files.find((f) => f.path.endsWith('en.json'))
    const esFile = out.files.find((f) => f.path.endsWith('es.json'))
    expect(enFile).toBeTruthy()
    expect(esFile).toBeTruthy()
    expect(enFile!.path).toBe(resolve(dir, 'en.json'))
    expect(enFile!.contents).toBe('{\n  "app.title": "Terraviz"\n}\n')
  })

  it('strips blank-line drift from a developer-typed locale (closes the Weblate churn loop)', () => {
    // Simulate the en.json shape that landed before this PR: section
    // breaks between thematic groups. The canonicalizer must strip
    // them so Weblate (which strips them too) never produces a
    // whitespace-only diff against main.
    const dir = mkdtempSync(resolve(tmpdir(), 'terraviz-locales-'))
    writeFileSync(
      resolve(dir, 'en.json'),
      '{\n  "app.title": "Terraviz",\n\n  "browse.search": "Search"\n}\n',
      'utf-8',
    )
    const out = build(dir)
    const enFile = out.files.find((f) => f.path.endsWith('en.json'))!
    expect(enFile.contents).not.toMatch(/\n\n/)
    expect(enFile.contents).toBe(
      '{\n  "app.title": "Terraviz",\n  "browse.search": "Search"\n}\n',
    )
  })

  it('canonicalizes a target locale even when keys arrive in non-source order', () => {
    // Weblate's per-translator queue presents keys in priority order
    // (see PR #81's kab.json — keys appear roughly random). The
    // canonicalizer sorts so on every round-trip the file matches
    // the same order regardless of who saved last.
    const dir = tmpLocalesDir({
      'en.json': { 'a.one': 'A', 'b.two': 'B', 'c.three': 'C' },
      'es.json': { 'c.three': 'C-es', 'a.one': 'A-es', 'b.two': 'B-es' },
    })
    const out = build(dir)
    const esFile = out.files.find((f) => f.path.endsWith('es.json'))!
    expect(esFile.contents.indexOf('"a.one"')).toBeLessThan(
      esFile.contents.indexOf('"b.two"'),
    )
    expect(esFile.contents.indexOf('"b.two"')).toBeLessThan(
      esFile.contents.indexOf('"c.three"'),
    )
  })
})

describe('renderLocaleModule', () => {
  it('emits a default-export const object frozen via `as const`', () => {
    const out = renderLocaleModule('es', { 'app.title': 'Terraviz' })
    expect(out).toContain('export default messages')
    expect(out).toContain('as const')
    expect(out).toContain('"app.title": "Terraviz"')
  })

  it('is deterministic across input ordering', () => {
    const a = renderLocaleModule('es', { 'b.key': 'B', 'a.key': 'A' })
    const b = renderLocaleModule('es', { 'a.key': 'A', 'b.key': 'B' })
    expect(a).toEqual(b)
  })

  it('leaves out empty values so the runtime falls back to English', () => {
    // Weblate writes an untranslated string as "". Emitted as-is, it
    // would win `active[key] ?? en[key]` and render blank.
    const out = renderLocaleModule('kab', {
      'app.title': '',
      'tools.section.view': 'Askan',
    })
    expect(out).not.toContain('"app.title"')
    expect(out).not.toContain('""')
    expect(out).toContain('"tools.section.view": "Askan"')
  })

  it('keeps a whitespace-only value (a translator typed it)', () => {
    const out = renderLocaleModule('es', { 'app.title': ' ' })
    expect(out).toContain('"app.title": " "')
  })
})

describe('isTranslated', () => {
  it('treats only a non-empty string as a translation', () => {
    expect(isTranslated('Askan')).toBe(true)
    expect(isTranslated(' ')).toBe(true)
    expect(isTranslated('')).toBe(false)
    expect(isTranslated(undefined)).toBe(false)
  })
})

describe('build', () => {
  it('renders canonicalized JSON + entry + non-source locale files', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz' },
      'es.json': { 'app.title': 'Terraviz' },
    })
    const out = build(dir)
    expect(out.files.map((f) => basename(f.path))).toEqual([
      'en.json',
      'es.json',
      'messages.ts',
      'messages.es.ts',
    ])
    expect(out.warnings).toEqual([])
  })

  it('warns on missing-in-target keys but still renders', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz', 'browse.search': 'Search' },
      'es.json': { 'app.title': 'Terraviz' },
    })
    const out = build(dir)
    expect(out.warnings.length).toBeGreaterThan(0)
    // 2 canonicalized JSON inputs + 1 entry module + 1 non-source locale
    expect(out.files.length).toBe(4)
  })

  it('keeps an empty value in the JSON but not in the module, and counts it as untranslated', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz', 'browse.search': 'Search' },
      'kab.json': { 'app.title': '', 'browse.search': 'Nadi' },
    })
    const byName = new Map(build(dir).files.map((f) => [basename(f.path), f.contents]))
    // The JSON round-trips through Weblate, which writes "" for an
    // untranslated string. Dropping it there would churn every sync.
    expect(byName.get('kab.json')).toContain('"app.title": ""')
    // The runtime bundle omits it, so `t()` falls through to English.
    const mod = byName.get('messages.kab.ts') ?? ''
    expect(mod).not.toContain('"app.title"')
    expect(mod).toContain('"browse.search": "Nadi"')
    // Coverage and the bundle use the same test: 1 of 2 translated.
    expect(byName.get('messages.ts')).toContain('"kab": 0.5000,')
  })

  it('throws on orphan key in non-source locale', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz' },
      'es.json': { 'orphan': 'oops' },
    })
    expect(() => build(dir)).toThrow(LocaleBuildError)
  })

  it('reports a placeholder mismatch without throwing, and still renders', () => {
    // The write run (postinstall / predev / prebuild) must not fail on a
    // translation. Only --check turns these into an exit code.
    const dir = tmpLocalesDir({
      'en.json': { 'dataNotice.forDataset': 'for {title}', 'app.title': 'Terraviz' },
      'es.json': { 'dataNotice.forDataset': 'para el conjunto', 'app.title': 'Terraviz' },
    })
    const out = build(dir)
    expect(out.placeholderProblems).toHaveLength(1)
    expect(out.placeholderProblems[0]).toContain('"dataNotice.forDataset" leaves out {title}')
    expect(out.files.map((f) => basename(f.path))).toContain('messages.es.ts')
  })

  it('reports no placeholder problems when every translation matches', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'dataNotice.forDataset': 'for {title}' },
      'es.json': { 'dataNotice.forDataset': 'para {title}' },
    })
    expect(build(dir).placeholderProblems).toEqual([])
  })

  it('throws when en.json is missing', () => {
    const dir = tmpLocalesDir({
      'es.json': { 'app.title': 'Terraviz' },
    })
    expect(() => build(dir)).toThrow(/source locale/)
  })

  it('throws on invalid JSON', () => {
    const dir = tmpLocalesDir({
      'en.json': '{not json',
    })
    expect(() => build(dir)).toThrow(/invalid JSON/)
  })

  it('produces byte-identical output across runs (drift detection)', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz', 'browse.search': 'Search' },
      'es.json': { 'app.title': 'Terraviz' },
    })
    const a = build(dir).files.map((f) => f.contents).join('\n---\n')
    const b = build(dir).files.map((f) => f.contents).join('\n---\n')
    expect(a).toEqual(b)
  })

  it('rejects any $-prefixed key (including would-be meta keys) via KEY_RE', () => {
    // The codegen used to allowlist `$schema` / `$comment` for editor
    // JSON-Schema integration. After dropping that affordance (Weblate
    // is the canonical translator UI; editor autocomplete on en.json
    // matters less than a clean translator surface), every `$`-prefixed
    // key now fails KEY_RE — including typos like `$app.title`.
    // Value is irrelevant here — KEY_RE rejects on the key shape, not
    // the value. Empty string keeps the test self-contained instead of
    // hinting at a schema file path that no longer exists.
    const dir = tmpLocalesDir({
      'en.json': { '$schema': '' },
    })
    expect(() => build(dir)).toThrow(/violates/)
  })

  it('skips files prefixed with `_` so sidecar metadata never gets treated as a locale', () => {
    // `_explanations.json` carries per-string developer notes pushed
    // to Weblate's "Explanation" field. It must not be ingested as a
    // translation. Mirrors Weblate's own Language filter regex which
    // rejects underscore-prefixed filenames.
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz' },
      'es.json': { 'app.title': 'Terraviz' },
      '_explanations.json': { 'app.title': 'Brand name; do not translate.' },
    })
    const out = build(dir)
    // 2 locale JSONs (en, es) + entry module + es module — no entry
    // for _explanations.
    expect(out.files.map((f) => basename(f.path))).toEqual([
      'en.json',
      'es.json',
      'messages.ts',
      'messages.es.ts',
    ])
    expect(out.warnings).toEqual([])
  })
})

describe('readExplanations', () => {
  it('returns null when the sidecar file does not exist', () => {
    const dir = tmpLocalesDir({ 'en.json': { 'app.title': 'Terraviz' } })
    const result = readExplanations(dir, new Set(['app.title']))
    expect(result).toBeNull()
  })

  it('returns the parsed map when valid and every key exists in source', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz', 'browse.search': 'Search' },
      '_explanations.json': {
        'app.title': 'Brand name; do not translate.',
        'browse.search': 'Search bar placeholder.',
      },
    })
    const result = readExplanations(
      dir,
      new Set(['app.title', 'browse.search']),
    )
    expect(result).toEqual({
      'app.title': 'Brand name; do not translate.',
      'browse.search': 'Search bar placeholder.',
    })
  })

  it('throws on a stale key that no longer exists in en.json', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz' },
      '_explanations.json': {
        'app.title': 'Brand name.',
        'browse.removed': 'This key was renamed and never cleaned up here.',
      },
    })
    expect(() =>
      readExplanations(dir, new Set(['app.title'])),
    ).toThrow(/not in en\.json/)
  })

  it('throws on an empty explanation (would overwrite Weblate context)', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz' },
      '_explanations.json': { 'app.title': '' },
    })
    expect(() =>
      readExplanations(dir, new Set(['app.title'])),
    ).toThrow(/empty/)
  })

  it('throws when the value is not a string', () => {
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz' },
      '_explanations.json': { 'app.title': 42 },
    })
    expect(() =>
      readExplanations(dir, new Set(['app.title'])),
    ).toThrow(/must be a string/)
  })

  it('throws on a stale explanation when invoked through build()', () => {
    // Smoke-check the wiring — build() should fail loudly if the
    // sidecar references a key the source no longer has.
    const dir = tmpLocalesDir({
      'en.json': { 'app.title': 'Terraviz' },
      'es.json': { 'app.title': 'Terraviz' },
      '_explanations.json': { 'gone.key': 'Explanation for a key that does not exist.' },
    })
    expect(() => build(dir)).toThrow(/not in en\.json/)
  })
})

// Every degradation code the server can report has wording in every shipped locale of the web app.
// beats parsing the source for an array literal. The locale bundles are read from disk: the web app
// is a separate package, and a JSON file is a JSON file.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DEGRADATION_CODES } from '../import/index.js'

const LOCALES = ['en', 'ja'] as const
const bundle = (l: string) => JSON.parse(readFileSync(
  resolve(import.meta.dirname, '../../../../apps/web/src/i18n/locales', `${l}.json`), 'utf8')) as
  { import: { degraded?: Record<string, string>; degradedDetail?: Record<string, string> } }

// A counted detail has one entry per plural form in some languages. Each form is judged as its code.
const PLURAL = /_(?:zero|one|two|few|many|other)$/
const detailCodes = (l: string) => [...new Set(Object.keys(bundle(l).import.degradedDetail ?? {}).map((k) => k.replace(PLURAL, '')))].sort()
const detailForms = (l: string, code: string) =>
  Object.entries(bundle(l).import.degradedDetail ?? {}).filter(([k]) => k.replace(PLURAL, '') === code).map(([, v]) => v)

describe('degradation wording covers every locale', () => {
  it('the code list is not empty', () => {
    // Guard against the list being moved or renamed.
    expect(DEGRADATION_CODES.length).toBeGreaterThan(15)
  })

  it('each code has a heading in en and in ja', () => {
    for (const l of LOCALES) {
      const words = bundle(l).import.degraded ?? {}
      const missing = DEGRADATION_CODES.filter((c) => !words[c]?.trim())
      expect(missing, `${l}: no wording for ${missing.join(', ')}`).toHaveLength(0)
    }
  })

  it('en and ja cover the same codes', () => {
    // Details are optional, but must exist in both locales or neither.
    // a detail written in one language and not the other is the same defect in miniature.
    const heads = LOCALES.map((l) => Object.keys(bundle(l).import.degraded ?? {}).sort())
    expect(heads[1], 'ja headings match en headings').toEqual(heads[0])
    const details = LOCALES.map(detailCodes)
    expect(details[1], 'ja details match en details').toEqual(details[0])
  })

  it('ja wording is not copied English', () => {
    // Catch a copied English string.
    const en = bundle('en').import.degraded ?? {}
    const ja = bundle('ja').import.degraded ?? {}
    const copied = DEGRADATION_CODES.filter((c) => ja[c] && ja[c] === en[c])
    expect(copied, `ja is still English for: ${copied.join(', ')}`).toHaveLength(0)
    // And it contains Japanese.
    const noJapanese = DEGRADATION_CODES.filter((c) => !/[ぁ-んァ-ヶ一-龠]/.test(ja[c] ?? ''))
    expect(noJapanese, `no Japanese in: ${noJapanese.join(', ')}`).toHaveLength(0)
  })

  it('en and ja interpolate the same variables', () => {
    // A variable the code never sends would render as literal braces.
    for (const code of DEGRADATION_CODES) {
      const vars = LOCALES.map((l) => [...new Set(detailForms(l, code).flatMap((v) => [...v.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1])))].sort())
      expect(vars[1], `${code}: ja interpolates different variables from en`).toEqual(vars[0])
    }
  })
})

// All user-facing text in outgoing mail comes from the mail catalogue.
import { describe, it, expect } from 'vitest'
import * as catalog from '../email/catalog.js'
import { buildRecoveryMintedEmail, buildRecoveryUsedEmail } from '../email/security-builder.js'
import { LANGS } from '../locale.js'

describe('no catalogue entry carries markup', () => {
  // Builders write the tags and the catalogue only holds words, so escaping stays in one place.
  for (const [name, fn] of Object.entries(catalog)) {
    if (typeof fn !== 'function') continue
    it(`${name} returns text, not HTML`, () => {
      // Every shipped language is checked.
      for (const lang of LANGS) {
        const out = (fn as (...a: unknown[]) => string)(lang, 'x', 1, 'y', 'z')
        expect(out, `${name} must hold words only; the builder writes the markup around them`)
          .not.toMatch(/<\/?[a-z][^>]*>/i)
      }
    })
  }
})

describe('a rendered mail contains no untranslated text', () => {
  // The checks above cannot see text written in a builder's own markup. This renders the one builder
  // that needs no database.
  const branding = { productName: 'Wikistead', displayName: 'テスト社', logoUrl: null, whitelabel: false }
  const rows = [{}] as unknown as Parameters<typeof buildRecoveryMintedEmail>[0]

  // Visible words, without markup, links, the footer attribution and the product name.
  const foreignWords = (s: string): string[] =>
    (s.replace(/<style>.*?<\/style>/g, ' ').replace(/<[^>]*>/g, ' ').replace(/https?:\/\/\S+/g, ' ').split('Powered by Wikistead').join(' ').split('Wikistead').join(' ')
      .match(/[A-Za-z]{3,}/g) ?? [])

  it("the recovery notice is entirely Japanese for a 'ja' recipient (subject, both parts)", async () => {
    const built = await buildRecoveryMintedEmail(rows, { tenantId: 't', baseUrl: null, branding, locale: 'ja' })
    expect(built.kind).toBe('send')
    const msg = (built as { message: { subject: string; text: string; html: string } }).message
    expect(msg.subject).toContain('リカバリーコード')
    expect(foreignWords(msg.subject), 'the subject').toEqual([])
    expect(foreignWords(msg.text), 'the text part').toEqual([])
    expect(foreignWords(msg.html), 'the html part').toEqual([])
    expect(msg.html, 'the text body is still rendered as paragraphs').toMatch(/<p style="[^"]*">/)
  })

  it('the same builder renders English for en', async () => {
    const built = await buildRecoveryUsedEmail(rows, { tenantId: 't', baseUrl: null, branding, locale: 'en' })
    const msg = (built as { message: { text: string } }).message
    expect(foreignWords(msg.text).length, 'an English mail is full of English words').toBeGreaterThan(5)
  })
})

// The footer attribution matches the public-page badge and is not translated.
const SAME_IN_EVERY_LANGUAGE: Record<string, string> = {
  poweredBy: 'the attribution matches the public-page badge',
}

describe('each entry is genuinely translated', () => {
  // Types only guarantee every language is present. They cannot tell whether it was translated.
  const DUMMY = ['x', 1, 'y', 'z']
  const NON_ENGLISH = LANGS.filter((l) => l !== 'en')
  for (const [name, fn] of Object.entries(catalog)) {
    if (typeof fn !== 'function') continue
    if (name in SAME_IN_EVERY_LANGUAGE) continue
    it(`${name} is non-empty in every non-English language and differs from 'en'`, () => {
      const en = (fn as (...a: unknown[]) => string)('en', ...DUMMY)
      expect(typeof en).toBe('string')
      for (const lang of NON_ENGLISH) {
        const out = (fn as (...a: unknown[]) => string)(lang, ...DUMMY)
        expect(out.length, `${name}(${lang}) must not be empty`).toBeGreaterThan(0)
        expect(out, `${name} must not fall back to English prose for '${lang}'`).not.toBe(en)
      }
    })
  }

  // Exempt entries must still exist and be identical in every language.
  for (const [name, why] of Object.entries(SAME_IN_EVERY_LANGUAGE)) {
    it(`${name} is identical in every language (${why})`, () => {
      const fn = (catalog as Record<string, unknown>)[name] as ((...a: unknown[]) => string) | undefined
      expect(typeof fn, `${name} is still exported`).toBe('function')
      const en = fn!('en', 'Wikistead')
      expect(en).toBe('Powered by Wikistead')
      for (const lang of NON_ENGLISH) expect(fn!(lang, 'Wikistead'), `${name}(${lang})`).toBe(en)
    })
  }

  it('the catalogue exports a non-trivial number of entries', () => {
    const count = Object.values(catalog).filter((v) => typeof v === 'function').length
    expect(count).toBeGreaterThan(20)
  })
})

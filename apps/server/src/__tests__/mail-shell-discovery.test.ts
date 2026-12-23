// Every HTML mail uses the shared shell (email/layout.ts). Checks the rendered
// output. Set MAIL_PREVIEW_DIR to write en and ja samples to disk.
import { describe, it, expect, afterEach } from 'vitest'
import { join } from 'node:path'
import { LANGS } from '../locale.js'
import { registeredEmailBuilders } from '../email/outbox.js'
import { buttonColour, contrastWithWhite, esc, MAIL_ACCENTS, PRODUCT_BLUE, renderMail, type MailContext } from '../email/layout.js'
import { buttonFallback } from '../email/catalog.js'
import { ACCENT_PRESETS } from '@wikistead/types'
import { mailGallery, writeMailPreview } from './helpers/mail-gallery.js'
const ctx = (over: Partial<MailContext> = {}): MailContext => ({
  tenantId: 't', baseUrl: 'https://acme.example.com', locale: 'en',
  branding: { productName: 'Wikistead', displayName: 'Acme Design', logoUrl: null, whitelabel: false }, ...over,
})

/** The visible words of an html part. */
const words = (html: string) => html.replace(/<(style|title)>[\s\S]*?<\/\1>|<!--[\s\S]*?-->/g, '').replace(/<br>|<\/p>/g, '\n').replace(/<[^>]*>/g, '')
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

describe('every mail, rendered', () => {
  it('has a sample for every class in the registry', async () => {
    const have = (await mailGallery(ctx())).flatMap((s) => (s.cls ? [s.cls] : []))
    expect(have.sort()).toEqual([...registeredEmailBuilders().keys()].sort())
    expect(have.length).toBeGreaterThanOrEqual(25)
  })

  it('uses the shell in all twelve languages, with matching parts', async () => {
    let judged = 0
    for (const locale of LANGS) {
      const samples = await mailGallery(ctx({ locale }))
      if (process.env.MAIL_PREVIEW_DIR && ['en', 'ja'].includes(locale)) writeMailPreview(join(process.env.MAIL_PREVIEW_DIR, locale), 'server', samples)
      for (const { name, mail } of samples) {
        const at = `${name}/${locale}`
        expect(mail.html.startsWith(`<!doctype html><html lang="${locale}">`), at).toBe(true)
        expect(mail.html.match(/class="wm-card"/g), at).toHaveLength(1)
        expect(mail.subject, at).not.toMatch(/[\r\n]/)
        // At most one main action, always with its address written out.
        const buttons = [...mail.html.matchAll(/<a href="([^"]+)" style="display:inline-block/g)].map((m) => m[1]!)
        expect(buttons.length, at).toBeLessThanOrEqual(1)
        const said = words(mail.html)
        if (buttons[0]) {
          expect(said, `${at}: the address as text`).toContain(buttons[0].replace(/&amp;/g, '&'))
          expect(said, at).toContain(buttonFallback(locale))
        }
        for (const line of mail.text.split('\n').filter(Boolean)) {
          // Button labels, digest rows and the unsubscribe link are shaped differently.
          const bare = line.replace(/:$/, '')
          if (/^https?:/.test(line)) expect(mail.html, `${at}: ${line}`).toContain(esc(line))
          else if (!/: ?https?:|：https?:/.test(line) && name !== 'digest') expect(said, `${at}: ${line}`).toContain(bare)
        }
        judged++
      }
    }
    console.log(`mail shell discovery: ${judged} rendered mails judged`)
    expect(judged).toBeGreaterThanOrEqual(30 * LANGS.length)
  })

  it('without a deployment address, a mail has no link or logo', async () => {
    const built = await registeredEmailBuilders().get('password_changed')!([{ created_at: new Date() } as never], ctx({ baseUrl: null }))
    expect(built.kind === 'send' && built.message.html).toContain('class="wm-card"')
    expect(built.kind === 'send' && built.message.html).not.toMatch(/<img|<a /)
  })
})

describe('the button', () => {
  const at = (accentKey: string | null) => buttonColour({ ...ctx().branding, accentKey })

  it('takes the workspace accent only when white text on it is readable, else the product blue', () => {
    for (const key of ACCENT_PRESETS) {
      expect(contrastWithWhite(at(key)), key).toBeGreaterThanOrEqual(4.5)
      expect(at(key), key).toBe(contrastWithWhite(MAIL_ACCENTS[key]) >= 4.5 ? MAIL_ACCENTS[key] : PRODUCT_BLUE)
    }
    expect(at('violet')).toBe('#7c3aed')
    expect(at('amber'), 'white on amber is 3.2:1').toBe(PRODUCT_BLUE)
    expect(at(null)).toBe(PRODUCT_BLUE)
    expect(at('toString'), 'a key that is no preset').toBe(PRODUCT_BLUE)
  })
})

describe('values stay values', () => {
  it('a sentence escapes its values, and its own words, once', () => {
    const m = renderMail({ ...ctx().branding, branding: ctx().branding, baseUrl: null, lang: 'en', subject: 'a\r\nBcc: x@y.test', blocks: [{ p: (v) => `R&D: ${v('<b>1</b>')}` }] })
    expect(m.html).toContain('R&amp;D: <strong>&lt;b&gt;1&lt;/b&gt;</strong>')
    expect(m.text).toContain('R&D: <b>1</b>')
    expect(m.subject).toBe('a Bcc: x@y.test')
  })
})

// What an invitation says, and in which language. It goes to an address that is no member's, with two names its sender controls.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { registerEmailDriver, type EmailMessage } from '@wikistead/hooks'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { inviteCodeSubject, inviteSentenceBy, inviteSubject } from '../email/catalog.js'
import { drainEmailOutbox, enqueueEmailOutbox } from '../email/outbox.js'
import { inviteMessage } from '../email/invite-message.js'
import '../email/security-builder.js'
import { MAX_NAME_IN_MAIL, strangerName, unlinkable } from '../email/stranger-names.js'
import { resolveInviteLocale, resolveMailLocale } from '../locale.js'
import { productName } from '../product-name.js'

const message = (over: Partial<Parameters<typeof inviteMessage>[0]> & { displayName?: string | null } = {}) => inviteMessage({
  lang: 'en', branding: { productName: 'Wikistead', displayName: over.displayName ?? null, logoUrl: null, whitelabel: false }, baseUrl: 'https://acme.test',
  slug: 'acme', inviterName: 'Hannah', url: 'https://acme.test/invite?token=t', expiresAt: new Date('2026-12-29T03:04:00Z'), ...over,
})

describe('the names in an invitation', () => {
  it('names the workspace by its display name, says who invited, and until when the link works', () => {
    const m = message({ displayName: 'Acme Design' })
    expect(m.subject).toBe(inviteSubject('en', 'Acme Design', 'Wikistead'))
    expect(m.text).toContain('Hannah invited you to join Acme Design on Wikistead.')
    expect(m.html).toContain('<strong>Hannah</strong> invited you to join <strong>Acme Design</strong>')
    expect(m.text).toMatch(/until December 29, 2026/)
  })

  it('falls back to the slug, and to the sentence without a person', () => {
    const m = message({ inviterName: null })
    expect(m.text).toContain("You've been invited to join acme on Wikistead.")
  })

  for (const bad of ['Win at https://evil.test/x', 'www.evil.test', 'ceo@evil.test', 'evil.test/prize', 'ｗｗｗ．evil.test', '\u202e', '']) {
    it(`refuses ${JSON.stringify(bad)} as a name for both the workspace and the person`, () => {
      expect(strangerName(bad)).toBeNull()
      const m = message({ displayName: bad, inviterName: bad })
      if (bad.trim()) expect(m.subject + m.text + m.html).not.toContain(bad)
      expect(m.text).toContain("You've been invited to join acme on Wikistead.")
    })
  }

  it('one line, no invisible characters, and short: a name cannot be a header or a paragraph', () => {
    expect(strangerName('Eve\r\nBcc: all\u200b\u202e')).toBe('Eve Bcc: all')
    expect(message({ displayName: 'Eve\r\nBcc: all' }).subject).not.toMatch(/[\r\n]/)
    const long = strangerName('🙂'.repeat(200))!
    expect([...long]).toHaveLength(MAX_NAME_IN_MAIL)
    expect(long.endsWith('…')).toBe(true)
  })

  it('markup in a name is text, and a dotted name is not something a mail client links', () => {
    const m = message({ displayName: '<img src=x>', inviterName: 'Acme.com' })
    expect(m.html).toContain('<strong>&lt;img src=x&gt;</strong>')
    expect(m.html).not.toContain('<img src=x>')
    expect(m.text).toContain('Acme.\u200ccom invited you')
    expect(unlinkable('St. Mary v1.2'), 'only a dot inside a word').toBe('St. Mary v1.\u200c2')
  })
})

describe('the language rule', () => {
  // Inviter order is chosen locale, current screen, then last seen locale.
  it('resolves the invitation language from workspace, then the inviter, then English', () => {
    const inviter = { locale: 'fr', ui_locale: 'de' }
    expect(resolveInviteLocale({ workspaceLang: 'ko', inviter, shown: 'ja' })).toBe('ko')
    expect(resolveInviteLocale({ workspaceLang: null, inviter, shown: 'ja' })).toBe('fr')
    expect(resolveInviteLocale({ workspaceLang: null, inviter: { locale: null, ui_locale: 'de' }, shown: 'ja' })).toBe('ja')
    expect(resolveInviteLocale({ workspaceLang: null, inviter: { locale: null, ui_locale: 'de' }, shown: 'xx' })).toBe('de')
    for (const shown of [undefined, null, 7, ['ja'], { a: 1 }, 'JA<script>']) expect(resolveInviteLocale({ workspaceLang: null, inviter: undefined, shown })).toBe('en')
  })

  it('resolves the member language from choice, workspace, last seen, then English', () => {
    expect(resolveMailLocale('fr', 'ko', 'ja')).toBe('fr')
    expect(resolveMailLocale(null, 'ko', 'ja')).toBe('ko')
    expect(resolveMailLocale(null, null, 'ja')).toBe('ja')
    expect(resolveMailLocale(null, null, 'xx')).toBe('en')
  })
})

describe('on the wire', () => {
  const admin = postgres(process.env.DATABASE_ADMIN_URL!)
  const sent: EmailMessage[] = []
  let app: FastifyInstance
  let pt: PrivateTenant
  let n = 0
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: pt.H, payload })
  const invite = async (language?: string) => {
    const email = `invmail-${++n}-${Date.now().toString(36)}@e2e.test`
    const res = await post('/members/invites', { email, role: 'member', ...(language ? { language } : {}) })
    expect(res.statusCode, res.body).toBe(201)
    const [row] = await admin<{ id: string }[]>`SELECT id FROM invites WHERE tenant_id = ${pt.id} AND email = ${email}`
    return { id: row!.id, mail: sent.at(-1)!, token: new URL((res.json() as { inviteUrl: string }).inviteUrl).searchParams.get('token')! }
  }
  const settings = (display: string | null, lang: string | null) => admin`
    INSERT INTO tenant_settings (tenant_id, display_name, default_lang) VALUES (${pt.id}, ${display}, ${lang})
    ON CONFLICT (tenant_id) DO UPDATE SET display_name = ${display}, default_lang = ${lang}`
  const me = (over: { name?: string | null; locale?: string | null; ui?: string | null }) => admin`
    UPDATE members SET display_name = ${over.name ?? null}, locale = ${over.locale ?? null}, ui_locale = ${over.ui ?? null} WHERE tenant_id = ${pt.id} AND sub = 'dev-user'`

  beforeAll(async () => {
    registerEmailDriver({ send: async (m) => { sent.push(m) } })
    pt = await privateTenant(admin, 'tinvmail')
    app = await buildApp()
    await app.ready()
    for (const key of await app.valkey.keys(`*${pt.id}*`)) await app.valkey.del(key)
  }, 60_000)
  afterAll(async () => { await pt.dispose(); await app.close(); await admin.end(); await pool.end() }, 60_000)

  it('a Japanese screen gets a Japanese invitation and re-issue, with both names', async () => {
    await settings('Acme デザイン', null)
    await me({ name: '佐藤 花子' })
    const { id, mail } = await invite('ja')
    expect(mail.subject).toBe(inviteSubject('ja', 'Acme デザイン', productName()))
    expect(mail.text).toContain(inviteSentenceBy('ja', '佐藤 花子', 'Acme デザイン', productName()))
    expect((await post(`/members/invites/${id}/reissue`, { email: true, language: 'ja' })).statusCode).toBe(200)
    expect(sent.at(-1)).not.toBe(mail)
    expect(sent.at(-1)!.subject).toBe(mail.subject)
  })

  it('ranks the workspace default above the screen and uses English for unknown languages', async () => {
    await settings(null, 'fr')
    await me({})
    expect((await invite('ja')).mail.subject).toBe(inviteSubject('fr', pt.slug, productName()))
    await settings(null, null)
    expect((await invite('klingon')).mail.subject).toBe(inviteSubject('en', pt.slug, productName()))
  })

  it('the code mail is in the language of the page that asks for it', async () => {
    await settings('Acme', 'fr')
    await me({})
    const { token } = await invite()
    const ask = (body: object) => app.inject({ method: 'POST', url: '/auth/local/accept/code', headers: { host: pt.H.host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, payload: { token, ...body } })
    expect((await ask({ language: 'ja' })).statusCode).toBe(204)
    expect(sent.at(-1)!.subject).toBe(inviteCodeSubject('ja', 'Acme'))
    expect((await ask({})).statusCode).toBe(204)
    expect(sent.at(-1)!.subject).toBe(inviteCodeSubject('fr', 'Acme'))
  })

  it('a member and workspace with no choice get mail in the app\'s shown language', async () => {
    const notice = async () => {
      await enqueueEmailOutbox([{ tenantId: pt.id, memberSub: 'dev-user', class: 'password_changed' }])
      const from = sent.length
      await drainEmailOutbox({ fallback: { send: async (m) => { sent.push(m) } }, batch: 100 })
      return sent.slice(from).find((m) => m.to === `dev-user@${pt.slug}.test`)!.html
    }
    await settings(null, null)
    await me({ ui: 'ja' })
    expect(await notice()).toContain('<html lang="ja">')
    await me({ ui: 'ja', locale: 'en' })
    expect(await notice(), 'a choice, English included, outranks it').toContain('<html lang="en">')
    await me({ ui: 'ja' })
    await settings(null, 'fr')
    expect(await notice(), 'and so does the workspace').toContain('<html lang="fr">')
  })

  it('stores the language the app shows apart from the choice, known values only', async () => {
    await settings(null, null)
    await me({})
    const patch = (body: object) => app.inject({ method: 'PATCH', url: '/me/settings', headers: pt.H, payload: body })
    const r = await patch({ uiLanguage: 'ja' })
    expect(r.json()).toMatchObject({ uiLanguage: 'ja', language: null })
    expect((await patch({ uiLanguage: 'xx' })).statusCode).toBe(400)
    // A caller that sends no language (the API) still gets the inviter's.
    expect((await invite()).mail.subject).toBe(inviteSubject('ja', pt.slug, productName()))
    await patch({ language: 'de' })
    expect((await patch({ uiLanguage: 'ko' })).json(), 'the report never touches the choice').toMatchObject({ uiLanguage: 'ko', language: 'de' })
  })
})

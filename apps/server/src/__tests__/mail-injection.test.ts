// Links are built from `tenantBaseUrl()`, never the request's Host header, which a caller can spoof.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { registerEmailDriver, type EmailMessage } from '@wikistead/hooks'
import { enrolUnderSeatCap, createInvite } from '../auth/invites.js'
import { hashPassword } from '../auth/password-hash.js'
import { productName } from '../product-name.js'
import { resetSubject, resetLinkLabel, inviteSubject, inviteAcceptLabel } from '../email/catalog.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)

// Two hostile Host values, defeating different defences. The first hides markup behind the colon.
// The second makes `new URL()` read `dev.localhost:80` as userinfo and `evil.example` as the origin,
// which HTML escaping cannot catch. Both still resolve to tenant_dev.
const HOSTILE_HOST = 'dev.localhost:80"><script>alert(1)</script>'
const RAW_MARKER = '"><script>'
const USERINFO_HOST = 'dev.localhost:80@evil.example'
const HOSTILE_FIXTURES = [
  { name: 'colon-suffix (markup)', host: HOSTILE_HOST },
  { name: 'userinfo-@ (origin rewrite)', host: USERINFO_HOST },
] as const

// From .env.server-test. tenantBaseUrl() prefixes the tenant slug, giving this origin for 'dev'.
const CONFIGURED_ORIGIN = 'http://dev.localhost:5173'

/** Neither hostile value may appear anywhere the link could have carried it. */
function assertNeitherFixtureLeaked(haystack: string, where: string): void {
  expect(haystack, `${where}: colon-suffix fixture did not leak`).not.toContain(RAW_MARKER)
  expect(haystack, `${where}: userinfo fixture did not leak`).not.toContain('evil.example')
}

let app: FastifyInstance
let db: TenantDb
// The invite mail uses `req.tenant.slug` ('dev'). The tenant id is 'tenant_dev'.
let tenantSlug: string

// `resolveTenantEmailDriver` checks this override first, so every send in this worker lands here.
const sent: EmailMessage[] = []
registerEmailDriver({ send: async (m) => { sent.push(m) } })

// The reset send is fire-and-forget, so poll for it.
async function nextMessage(from: number): Promise<EmailMessage> {
  for (let i = 0; i < 100; i++) {
    if (sent.length > from) return sent[from]!
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('no email was captured within 5s')
}

// Asserting absence needs a fixed window, long enough for a slow send.
async function noMessageArrives(from: number): Promise<void> {
  await new Promise((r) => setTimeout(r, 300))
  expect(sent.length, 'no message was sent while unaddressed').toBe(from)
}

const AUTH = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

const setLocalLogin = (on: boolean) =>
  db.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, ${on})
         ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = ${on}`
const setDefaultLang = (lang: string | null) =>
  db.sql`INSERT INTO tenant_settings (tenant_id, default_lang) VALUES (${TENANT}, ${lang})
         ON CONFLICT (tenant_id) DO UPDATE SET default_lang = ${lang}`

const localSub = `wlocal_mail-host-${STAMP}`
const localAddr = `mail-host-${STAMP}@e2e.test`
const inviteAddr = (n: string) => `mail-host-inv-${n}-${STAMP}@e2e.test`

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  tenantSlug = (await adminPool<{ slug: string }[]>`SELECT slug FROM tenants WHERE id = ${TENANT}`)[0]!.slug
  await setLocalLogin(true)
  await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub: localSub, email: localAddr }, 'member', 'invite', 'local'))
  await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
               VALUES (${TENANT}, ${localSub}, ${localAddr}, ${await hashPassword('the-original-passphrase')})`
  // The reset mail uses the member's locale.
  await db.sql`UPDATE members SET locale = 'ja' WHERE sub = ${localSub}`
}, 120_000)

afterAll(async () => {
  await setLocalLogin(false).catch(() => {})
  await adminPool`DELETE FROM password_resets WHERE member_sub = ${localSub}`.catch(() => {})
  await adminPool`DELETE FROM local_credentials WHERE member_sub = ${localSub}`.catch(() => {})
  await adminPool`DELETE FROM members WHERE sub = ${localSub}`.catch(() => {})
  await adminPool`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email LIKE ${`mail-host-inv-%-${STAMP}@e2e.test`}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('mail links ignore a hostile Host and land on the configured address', () => {
  for (const { name, host } of HOSTILE_FIXTURES) {
    it(`the reset mail lands on the configured origin, never the hostile Host (${name})`, async () => {
      const from = sent.length
      const res = await app.inject({
        method: 'POST', url: '/auth/local/reset-request',
        headers: { host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        payload: JSON.stringify({ identifier: localAddr }),
      })
      expect(res.statusCode, 'the uniform answer').toBe(204)
      const msg = await nextMessage(from)
      expect(msg.to).toBe(localAddr)
      // The hostile value is a valid Host header but must not reach the link.
      assertNeitherFixtureLeaked(msg.html, 'reset html')
      assertNeitherFixtureLeaked(msg.text, 'reset text')
      expect(msg.html, 'the link lands on the configured origin').toContain(`href="${CONFIGURED_ORIGIN}/reset-password?token=`)
      expect(msg.text, 'and so does the text-part copy of it').toContain(`${CONFIGURED_ORIGIN}/reset-password?token=`)
    })
  }

  it('renders the reset mail in Japanese', async () => {
    const from = sent.length
    const res = await app.inject({
      method: 'POST', url: '/auth/local/reset-request',
      headers: { host: 'dev.localhost', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      payload: JSON.stringify({ identifier: localAddr }),
    })
    expect(res.statusCode).toBe(204)
    const msg = await nextMessage(from)
    // The builder must use the catalogue's Japanese subject and link text.
    expect(msg.subject).toBe(resetSubject('ja', productName()))
    expect(msg.html).toContain(resetLinkLabel('ja'))
    expect(msg.html, 'no English anchor label on a ja mail').not.toContain(resetLinkLabel('en'))
  })

  for (const { name, host } of HOSTILE_FIXTURES) {
    it(`the invite-create mail and response both land on the configured origin (${name})`, async () => {
      const from = sent.length
      const res = await app.inject({
        method: 'POST', url: '/members/invites',
        headers: { ...AUTH, host },
        payload: JSON.stringify({ email: inviteAddr(`create-${name.slice(0, 6)}`), role: 'member' }),
      })
      expect(res.statusCode).toBe(201)
      const body = res.json() as { inviteUrl: string | null; emailed: boolean }
      expect(body.emailed, 'the route reports the send').toBe(true)
      expect(body.inviteUrl, 'the response carries the configured origin too').toMatch(new RegExp(`^${CONFIGURED_ORIGIN}/invite\\?token=`))
      const msg = await nextMessage(from)
      assertNeitherFixtureLeaked(msg.html, 'invite-create html')
      expect(msg.html).toContain(`href="${CONFIGURED_ORIGIN}/invite?token=`)
    })
  }

  it('escapes the tenant slug and product name in the invite mail', async () => {
    const from = sent.length
    const res = await app.inject({
      method: 'POST', url: '/members/invites',
      headers: AUTH, payload: JSON.stringify({ email: inviteAddr('create-plain'), role: 'member' }),
    })
    expect(res.statusCode).toBe(201)
    const msg = await nextMessage(from)
    // The builder writes the tags around the escaped values.
    expect(msg.html).toContain(`<strong>${tenantSlug}</strong>`)
    expect(msg.subject).toBe(inviteSubject('en', tenantSlug, productName()))
    expect(msg.html).toContain(`>${inviteAcceptLabel('en')}</a>`)
  })

  for (const { name, host } of HOSTILE_FIXTURES) {
    it(`the re-issue mail lands on the configured origin (${name})`, async () => {
      const addr = inviteAddr(`reissue-${name.slice(0, 6)}`)
      const { token } = await createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: addr, role: 'member', seatQuantity: null })
      expect(token).toBeTruthy()
      const [row] = await adminPool<{ id: string }[]>`
        SELECT id FROM invites WHERE tenant_id = ${TENANT} AND email = ${addr}`
      const from = sent.length
      const res = await app.inject({
        method: 'POST', url: `/members/invites/${row!.id}/reissue`,
        headers: { ...AUTH, host }, payload: JSON.stringify({ email: true }),
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { inviteUrl: string | null }
      expect(body.inviteUrl).toMatch(new RegExp(`^${CONFIGURED_ORIGIN}/invite\\?token=`))
      const msg = await nextMessage(from)
      assertNeitherFixtureLeaked(msg.html, 're-issue html')
      expect(msg.html).toContain(`href="${CONFIGURED_ORIGIN}/invite?token=`)
    })
  }

  it('renders the re-issue mail in the tenant default language', async () => {
    const addr = inviteAddr('reissue-ja')
    const { token } = await createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: addr, role: 'member', seatQuantity: null })
    expect(token).toBeTruthy()
    const [row] = await adminPool<{ id: string }[]>`
      SELECT id FROM invites WHERE tenant_id = ${TENANT} AND email = ${addr}`
    // tenant_dev is shared, so change it for this one request and restore it.
    const [prior] = await adminPool<{ default_lang: string | null }[]>`
      SELECT default_lang FROM tenant_settings WHERE tenant_id = ${TENANT}`
    await setDefaultLang('ja')
    try {
      const from = sent.length
      const res = await app.inject({
        method: 'POST', url: `/members/invites/${row!.id}/reissue`,
        headers: AUTH, payload: JSON.stringify({ email: true }),
      })
      expect(res.statusCode).toBe(200)
      const msg = await nextMessage(from)
      expect(msg.to).toBe(addr)
      expect(msg.subject, 'the second step of the chain answers: tenant default').toBe(inviteSubject('ja', tenantSlug, productName()))
      expect(msg.html).toContain(`>${inviteAcceptLabel('ja')}</a>`)
      expect(msg.html, 'no English anchor label on a ja mail').not.toContain(inviteAcceptLabel('en'))
    } finally {
      await setDefaultLang(prior ? prior.default_lang : null)
    }
  })

  // password-setup sends no mail. The link is only in the response body.
  for (const { name, host } of HOSTILE_FIXTURES) {
    it(`password-setup returns a link on the configured origin, not the Host (${name})`, async () => {
      // No content-type: the route takes no body, and an empty JSON body is a 400.
      const res = await app.inject({
        method: 'POST', url: `/members/${localSub}/password-setup`,
        headers: { host, authorization: AUTH.authorization },
      })
      expect(res.statusCode).toBe(201)
      const body = res.json() as { setupUrl: string }
      assertNeitherFixtureLeaked(body.setupUrl, 'password-setup response body')
      expect(body.setupUrl).toMatch(new RegExp(`^${CONFIGURED_ORIGIN}/reset-password\\?token=`))
    })
  }
})

describe('a deployment without a configured address', () => {
  // tenant_dev has no custom domain in tests, so clearing the env var leaves no address.
  let prior: string | undefined
  beforeAll(() => { prior = process.env.WKS_PUBLIC_BASE_URL; delete process.env.WKS_PUBLIC_BASE_URL })
  afterAll(() => { if (prior !== undefined) process.env.WKS_PUBLIC_BASE_URL = prior })

  it('reset-request still returns 204 and sends nothing', async () => {
    const from = sent.length
    const res = await app.inject({
      method: 'POST', url: '/auth/local/reset-request',
      headers: { host: 'dev.localhost', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      payload: JSON.stringify({ identifier: localAddr }),
    })
    expect(res.statusCode, 'still uniform').toBe(204)
    await noMessageArrives(from)
  })

  it('invite create still creates the invite, but reports no link and sends nothing', async () => {
    const from = sent.length
    const res = await app.inject({
      method: 'POST', url: '/members/invites',
      headers: AUTH, payload: JSON.stringify({ email: inviteAddr('unaddressed'), role: 'member' }),
    })
    expect(res.statusCode, 'invite succeeds, only the link is unavailable').toBe(201)
    const body = res.json() as { inviteUrl: string | null; emailed: boolean }
    expect(body.inviteUrl, 'nothing to build a link from').toBeNull()
    expect(body.emailed, 'nothing to email either').toBe(false)
    await noMessageArrives(from)
  })

  it('password-setup is refused with its own error code', async () => {
    const res = await app.inject({
      method: 'POST', url: `/members/${localSub}/password-setup`,
      headers: { host: 'dev.localhost', authorization: AUTH.authorization },
    })
    expect(res.statusCode, 'a real 400, not a silent partial success').toBe(400)
    const body = res.json() as { code: string }
    // The cause is the deployment and unrelated to the member, so it must not be `password_setup_unavailable`.
    expect(body.code).toBe('deployment_has_no_address')
  })
})

describe('WKS_TENANT_URL_TEMPLATE also sets the mail link address', () => {
  // The template takes precedence over WKS_PUBLIC_BASE_URL, which is set to another host here.
  let priorTemplate: string | undefined
  let priorBase: string | undefined
  const TEMPLATE_HOST = 'tmpl-inject.localtest.me'
  beforeAll(() => {
    priorTemplate = process.env.WKS_TENANT_URL_TEMPLATE
    priorBase = process.env.WKS_PUBLIC_BASE_URL
    process.env.WKS_TENANT_URL_TEMPLATE = `http://{slug}.${TEMPLATE_HOST}`
    process.env.WKS_PUBLIC_BASE_URL = 'http://should-not-win.localtest.me'
  })
  afterAll(() => {
    if (priorTemplate === undefined) delete process.env.WKS_TENANT_URL_TEMPLATE; else process.env.WKS_TENANT_URL_TEMPLATE = priorTemplate
    if (priorBase === undefined) delete process.env.WKS_PUBLIC_BASE_URL; else process.env.WKS_PUBLIC_BASE_URL = priorBase
  })

  for (const { name, host } of HOSTILE_FIXTURES) {
    // Uses invite-create because reset-request is rate-limited and already used above.
    it(`the invite mail uses the template origin (${name})`, async () => {
      const from = sent.length
      const res = await app.inject({
        method: 'POST', url: '/members/invites',
        headers: { ...AUTH, host },
        payload: JSON.stringify({ email: inviteAddr(`tmpl-${name.slice(0, 6)}`), role: 'member' }),
      })
      expect(res.statusCode).toBe(201)
      const templateOrigin = `http://${tenantSlug}.${TEMPLATE_HOST}`
      const body = res.json() as { inviteUrl: string | null; emailed: boolean }
      expect(body.emailed).toBe(true)
      expect(body.inviteUrl, 'the response carries the template-composed origin').toMatch(new RegExp(`^${templateOrigin}/invite\\?token=`))
      const msg = await nextMessage(from)
      assertNeitherFixtureLeaked(msg.html, 'invite html (template-configured)')
      expect(msg.html, 'the mail lands on the template-composed origin').toContain(`href="${templateOrigin}/invite?token=`)
      expect(msg.html, 'WKS_PUBLIC_BASE_URL must not have won').not.toContain('should-not-win.localtest.me')
    })
  }
})

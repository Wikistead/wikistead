// The invite link can be copied or forwarded, hence the mailed code. Goes through real SMTP into Mailpit.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createInvite, acceptLocalInvite, reissueInvite, hashInviteToken } from '../auth/invites.js'
import { INVITE_CODE_MAX_FAILURES, INVITE_CODE_MAX_SENDS, INVITE_CODE_LIVE, requireMailForInviteAddressProof, resetInviteAddressProofPolicyForTests } from '../auth/invite-address-proof.js'
import { registerEmailDriverResolver, registerEmailSuppressionCheck, resetEmailSuppressionForTests, resolveTenantEmailDriver, type EmailMessage } from '@wikistead/hooks'
import { NoopEmailDriver, canDeliverMail } from '../email/index.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { addressCodeFor } from './helpers/invite-address-code.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const MAILPIT = process.env.MAILPIT_API_URL ?? 'http://localhost:8025/api/v1'
const STAMP = Date.now().toString(36)
const PASSWORD = 'address-proof-passphrase-1'

let app: FastifyInstance
let pt: PrivateTenant
let db: TenantDb

const asTenant = (t: PrivateTenant): Tenant => ({ id: t.id, slug: t.slug, plan: 'business', isolation: 'logical' }) as Tenant
const seatTenant = () => ({ id: pt.id, plan: 'business', seatQuantity: null })
const addr = (n: string) => `addrproof-${n}-${STAMP}@e2e.test`
const issue = (email: string | null, extra: { operatorOverride?: boolean } = {}) =>
  createInvite(db, { tenantId: pt.id, plan: 'business', invitedBy: 'dev-user', email, role: 'member', seatQuantity: null, ...extra })
const anon = () => ({ host: pt.H.host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' })
const acceptHttp = (payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/auth/local/accept', headers: anon(), payload: { password: PASSWORD, displayName: 'Invitee', ...payload } })
const requestCode = (token: string, headers: Record<string, string> = anon()) =>
  app.inject({ method: 'POST', url: '/auth/local/accept/code', headers, payload: { token } })
const inviteStatus = async (id: string) => (await admin<{ status: string }[]>`SELECT status FROM invites WHERE id = ${id}`)[0]?.status
const credentialsFor = async (email: string) => (await admin`SELECT 1 FROM local_credentials WHERE tenant_id = ${pt.id} AND identifier = ${email}`).length
const membersWith = async (email: string) => (await admin`SELECT 1 FROM members WHERE tenant_id = ${pt.id} AND lower(email) = ${email}`).length

// Reads the newest message to the address from Mailpit.
async function codeFromMailbox(to: string): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const list = (await (await fetch(`${MAILPIT}/messages?limit=200`)).json()) as { messages: { ID: string; To: { Address: string }[] }[] }
    const hit = list.messages.find((m) => m.To.some((t) => t.Address.toLowerCase() === to))
    if (hit) {
      const msg = (await (await fetch(`${MAILPIT}/message/${hit.ID}`)).json()) as { Text: string; Subject: string }
      const m = /^(\d{6})$/m.exec(msg.Text)
      if (m) return m[1]!
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`no code mail reached ${to}`)
}


beforeAll(async () => {
  delete process.env.LOGIN_METHODS
  pt = await privateTenant(admin, 'taddrproof')
  await admin`UPDATE tenant_login_prefs SET local_login_enabled = true, sso_required = false WHERE tenant_id = ${pt.id}`
  db = await acquireTenantDb(asTenant(pt))
  app = await buildApp()
  await app.ready()
  // Clear this tenant's per-source acceptance limiter, so a second run within 15 minutes is not 404'd.
  for (const key of await app.valkey.keys(`rl:local:accept*:${pt.id}:*`)) await app.valkey.del(key)
}, 60_000)

afterAll(async () => {
  await db.release()
  await pt.dispose()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('password sign-up from an emailed invite needs a mailed code', () => {
  it('a link without the code is refused and writes nothing', async () => {
    const email = addr('forwarded')
    const { id, token } = await issue(email)
    const res = await acceptHttp({ token })
    expect(res.statusCode, res.body).toBe(403)
    expect((res.json() as { code: string }).code).toBe('address_verification_required')
    expect(res.cookies.some((c) => c.name === SESSION_COOKIE), 'no session').toBe(false)
    expect(await inviteStatus(id), 'the invite is still there for its owner').toBe('pending')
    expect(await credentialsFor(email), 'no password account was created under the invited address').toBe(0)
    expect(await membersWith(email), 'nobody was seated').toBe(0)

    // Someone who can read the mailbox gets in with the same link.
    expect((await requestCode(token)).statusCode).toBe(204)
    const ok = await acceptHttp({ token, code: await codeFromMailbox(email) })
    expect(ok.statusCode, ok.body).toBe(201)
    expect(ok.cookies.some((c) => c.name === SESSION_COOKIE)).toBe(true)
    expect(await credentialsFor(email)).toBe(1)
    expect(await inviteStatus(id)).toBe('accepted')
  }, 60_000)

  it('the code goes only to the invited address, and the mail names the workspace', async () => {
    const email = addr('mail')
    const { token } = await issue(email)
    expect((await requestCode(token)).statusCode).toBe(204)
    const list = (await (await fetch(`${MAILPIT}/messages?limit=200`)).json()) as { messages: { To: { Address: string }[]; Subject: string }[] }
    const mine = list.messages.filter((m) => m.To.some((t) => t.Address.toLowerCase() === email))
    expect(mine.length).toBeGreaterThan(0)
    expect(mine[0]!.Subject).toContain(pt.slug)
  }, 60_000)

  it('a wrong code is refused without writing anything', async () => {
    const email = addr('wrong')
    const { id, token } = await issue(email)
    const code = await addressCodeFor(db, seatTenant(), token, app.valkey)
    const res = await acceptHttp({ token, code: code === '000000' ? '111111' : '000000' })
    expect(res.statusCode, res.body).toBe(400)
    expect((res.json() as { code: string }).code).toBe('invalid_code')
    expect(await credentialsFor(email)).toBe(0)
    expect(await inviteStatus(id)).toBe('pending')
    expect((await acceptHttp({ token, code })).statusCode, 'the right code still works after a wrong one').toBe(201)
  }, 60_000)

  // NIST SP 800-63B §5.2.2
  it(`locks a link after ${INVITE_CODE_MAX_FAILURES} wrong codes until it is reissued`, async () => {
    const email = addr('locked')
    const { id, token } = await issue(email)
    const wrongs = async (n: number) => {
      for (let i = 0; i < n; i++) {
        const r = await acceptLocalInvite({ db, fga: fgaClient, valkey: app.valkey }, seatTenant(), token, PASSWORD, 'N', { code: 'zzzzzz' })
        expect(r.ok).toBe(false)
      }
    }
    // The failure budget is per link, so a new code does not refill it.
    await addressCodeFor(db, seatTenant(), token, app.valkey)
    await wrongs(INVITE_CODE_MAX_FAILURES / 2)
    await addressCodeFor(db, seatTenant(), token, app.valkey)
    await wrongs(INVITE_CODE_MAX_FAILURES / 2 - 1)
    const last = await addressCodeFor(db, seatTenant(), token, app.valkey)
    const nth = await acceptLocalInvite({ db, fga: fgaClient, valkey: app.valkey }, seatTenant(), token, PASSWORD, 'N', { code: 'zzzzzz' })
    expect(nth, `the ${INVITE_CODE_MAX_FAILURES}th failure locks the link`).toEqual({ ok: false, reason: 'code_locked' })
    // The correct code no longer works, through the route either,
    const res = await acceptHttp({ token, code: last })
    expect(res.statusCode, res.body).toBe(403)
    expect((res.json() as { code: string }).code).toBe('code_locked')
    // and no further code is mailed.
    const ask = await requestCode(token)
    expect(ask.statusCode).toBe(403)
    expect((ask.json() as { code: string }).code).toBe('code_locked')
    expect(await credentialsFor(email)).toBe(0)
    // The admin's pending list shows why the invitee is stuck.
    const lockedRow = async () => ((await app.inject({ method: 'GET', url: '/members/invites?limit=500', headers: pt.H })).json() as { invites: { id: string; codeLocked?: boolean }[] }).invites.find((r) => r.id === id)
    expect((await lockedRow())?.codeLocked, 'the admin list shows the lock').toBe(true)
    // Reissuing creates a new link with a fresh budget.
    const re = await reissueInvite(db, id)
    expect((await lockedRow())?.codeLocked, 'and the reissue clears it').toBe(false)
    const reopened = await acceptHttp({ token: re!.token, code: await addressCodeFor(db, seatTenant(), re!.token, app.valkey) })
    expect(reopened.statusCode, reopened.body).toBe(201)
  }, 120_000)

  it('a code is bound to the link it was sent for: reissuing the invite kills it', async () => {
    const email = addr('reissue')
    const { id, token } = await issue(email)
    const code = await addressCodeFor(db, seatTenant(), token, app.valkey)
    const re = await reissueInvite(db, id)
    const res = await acceptHttp({ token: re!.token, code })
    expect(res.statusCode, res.body).toBe(400)
    expect(await credentialsFor(email)).toBe(0)
  }, 60_000)

  it(`a new send keeps the ${INVITE_CODE_LIVE} newest codes valid`, async () => {
    const email = addr('live')
    const { token } = await issue(email)
    const codes: string[] = []
    // Four sends push out only the first. A literal, so changing the constant must change this test.
    expect(INVITE_CODE_LIVE).toBe(3)
    for (let i = 0; i < 4; i++) codes.push(await addressCodeFor(db, seatTenant(), token, app.valkey))
    // The oldest was pushed out, and the next oldest still works.
    const pushedOut = await acceptHttp({ token, code: codes[0] })
    expect(pushedOut.statusCode, 'the code before the newest live ones is no longer valid').toBe(400)
    const ok = await acceptHttp({ token, code: codes[1] })
    expect(ok.statusCode, ok.body).toBe(201)
  }, 60_000)

  it(`429s the ${INVITE_CODE_MAX_SENDS + 1}th send in an hour until a reissue resets the budget`, async () => {
    const email = addr('sends')
    const { id, token } = await issue(email)
    for (let i = 0; i < INVITE_CODE_MAX_SENDS; i++) expect((await requestCode(token)).statusCode, `send ${i + 1}`).toBe(204)
    const over = await requestCode(token)
    expect(over.statusCode).toBe(429)
    expect((over.json() as { code: string }).code).toBe('code_rate_limited')
    const re = await reissueInvite(db, id)
    expect((await requestCode(re!.token)).statusCode, 'the reissued link has its own budget').toBe(204)
  }, 60_000)

  it('an address that already belongs to a member and a free one get the same 403 without a code', async () => {
    const taken = addr('taken')
    const free = addr('free')
    const a = await issue(taken)
    const b = await issue(free)
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${pt.id}, ${`addrproof-taken-${STAMP}`}, ${taken}, 'member')`
    const ra = await acceptHttp({ token: a.token })
    const rb = await acceptHttp({ token: b.token })
    expect(ra.statusCode).toBe(403)
    expect(ra.statusCode).toBe(rb.statusCode)
    expect(ra.body, 'nothing about the address leaks before it is proven').toBe(rb.body)
  }, 60_000)

  it('gives dead tokens a uniform 404 from both routes and refuses a cross-site send', async () => {
    expect((await acceptHttp({ token: 'inv_dead', code: '123456' })).statusCode).toBe(404)
    expect((await requestCode('inv_dead')).statusCode).toBe(404)
    const { token } = await issue(addr('csrf'))
    expect((await requestCode(token, { ...anon(), 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403)
  }, 60_000)

  it('announces the code step on the landing page, except for break-glass invites', async () => {
    const ordinary = await issue(addr('doors'))
    const op = await issue(addr('doors-op'), { operatorOverride: true })
    const doors = async (token: string) =>
      (await app.inject({ method: 'GET', url: `/auth/invite-doors?token=${encodeURIComponent(token)}`, headers: { host: pt.H.host } })).json() as { password: boolean; passwordNeedsCode: boolean }
    expect(await doors(ordinary.token)).toMatchObject({ password: true, passwordNeedsCode: true })
    expect(await doors(op.token)).toMatchObject({ password: true, passwordNeedsCode: false })
  }, 60_000)

  it('the operator\'s break-glass invite needs no code (the way in when mail is broken too)', async () => {
    const email = addr('operator')
    const { token } = await issue(email, { operatorOverride: true })
    const asked = await requestCode(token)
    expect(asked.statusCode).toBe(200)
    expect(asked.json()).toEqual({ required: false })
    const ok = await acceptHttp({ token })
    expect(ok.statusCode, ok.body).toBe(201)
  }, 60_000)

  it('accepts without a code when the deployment cannot send mail at all', async () => {
    const email = addr('no-mail')
    const { token } = await issue(email)
    const out = await acceptLocalInvite({ db, fga: fgaClient, valkey: app.valkey }, seatTenant(), token, PASSWORD, 'N', { mailDeliverable: false })
    expect(out.ok).toBe(true)
    // Omitting the flag still requires the proof.
    const other = await issue(addr('no-mail-default'))
    const held = await acceptLocalInvite({ db, fga: fgaClient, valkey: app.valkey }, seatTenant(), other.token, PASSWORD)
    expect(held).toEqual({ ok: false, reason: 'verification_required' })
  }, 60_000)

  it('a code is spent on acceptance and cannot create a second account', async () => {
    const email = addr('spent')
    const { token } = await issue(email)
    const code = await addressCodeFor(db, seatTenant(), token, app.valkey)
    expect((await acceptHttp({ token, code })).statusCode).toBe(201)
    expect(await app.valkey.keys(`invite:addrcode:${pt.id}:${hashInviteToken(token)}:code:*`), 'no live code is left for the link').toEqual([])
  }, 60_000)

  it('with no mail transport, asks for no code and accepts (copy-link fallback)', async () => {
    const saved = process.env.SMTP_HOST
    delete process.env.SMTP_HOST
    const noMail = await buildApp()
    await noMail.ready()
    try {
      const email = addr('no-smtp-route')
      const { token } = await issue(email)
      const doors = (await noMail.inject({ method: 'GET', url: `/auth/invite-doors?token=${encodeURIComponent(token)}`, headers: { host: pt.H.host } })).json() as { passwordNeedsCode: boolean }
      expect(doors.passwordNeedsCode).toBe(false)
      const asked = await noMail.inject({ method: 'POST', url: '/auth/local/accept/code', headers: anon(), payload: { token } })
      expect(asked.statusCode).toBe(200)
      expect(asked.json()).toEqual({ required: false })
      const ok = await noMail.inject({ method: 'POST', url: '/auth/local/accept', headers: anon(), payload: { token, password: PASSWORD, displayName: 'N' } })
      expect(ok.statusCode, ok.body).toBe(201)
    } finally {
      if (saved === undefined) delete process.env.SMTP_HOST
      else process.env.SMTP_HOST = saved
      await noMail.close()
    }
  }, 60_000)
})

// Managed email is an entitlement, so an unentitled tenant without SMTP gets a no-op transport. It
// must be refused, never accepted without a code.
describe('never waives the code for a managed email with no transport', () => {
  let noMail: FastifyInstance
  let savedSmtp: string | undefined
  const sent: EmailMessage[] = []
  const managed = { send: async (m: EmailMessage) => { sent.push(m) } }
  let managedTenants = new Set<string>()
  beforeAll(async () => {
    savedSmtp = process.env.SMTP_HOST
    delete process.env.SMTP_HOST
    noMail = await buildApp()
    await noMail.ready()
    // The managed sender, plan-gated as registerManagedEmail does it.
    registerEmailDriverResolver((ctx) => (managedTenants.has(ctx.tenantId) ? managed : null))
    requireMailForInviteAddressProof()
  }, 60_000)
  afterAll(async () => {
    resetInviteAddressProofPolicyForTests()
    registerEmailDriverResolver(() => null)
    resetEmailSuppressionForTests()
    if (savedSmtp === undefined) delete process.env.SMTP_HOST
    else process.env.SMTP_HOST = savedSmtp
    await noMail.close()
  }, 60_000)
  const doorsOn = async (token: string) =>
    (await noMail.inject({ method: 'GET', url: `/auth/invite-doors?token=${encodeURIComponent(token)}`, headers: { host: pt.H.host } })).json() as { password: boolean; passwordNeedsCode: boolean }
  const acceptOn = (token: string) =>
    noMail.inject({ method: 'POST', url: '/auth/local/accept', headers: anon(), payload: { token, password: PASSWORD, displayName: 'N' } })

  it('managed email configured, tenant not entitled, no SMTP: password sign-up is refused', async () => {
    managedTenants = new Set()
    const email = addr('cloud-unentitled')
    const { id, token } = await issue(email)
    expect(await doorsOn(token), 'the invite page offers no password sign-up').toMatchObject({ password: false })
    const res = await acceptOn(token)
    expect(res.statusCode, res.body).toBe(403)
    expect((res.json() as { code: string }).code).toBe('address_proof_unavailable')
    const ask = await noMail.inject({ method: 'POST', url: '/auth/local/accept/code', headers: anon(), payload: { token } })
    expect(ask.statusCode).toBe(403)
    expect((ask.json() as { code: string }).code).toBe('address_proof_unavailable')
    expect(await credentialsFor(email)).toBe(0)
    expect(await inviteStatus(id)).toBe('pending')
  }, 60_000)

  it('once entitled to managed email, requires the code and sends it through it', async () => {
    managedTenants = new Set([pt.id])
    try {
      const email = addr('cloud-entitled')
      const { token } = await issue(email)
      expect(await doorsOn(token)).toMatchObject({ password: true, passwordNeedsCode: true })
      const res = await acceptOn(token)
      expect(res.statusCode).toBe(403)
      expect((res.json() as { code: string }).code).toBe('address_verification_required')
      sent.length = 0
      expect((await noMail.inject({ method: 'POST', url: '/auth/local/accept/code', headers: anon(), payload: { token } })).statusCode).toBe(204)
      expect(sent.map((m) => m.to)).toEqual([email])
    } finally {
      managedTenants = new Set()
    }
  }, 60_000)

  it('treats a suppression-wrapped no-op as undeliverable and refuses sign-up', async () => {
    registerEmailSuppressionCheck(async () => false)
    try {
      const wrapped = resolveTenantEmailDriver({ tenantId: pt.id, plan: 'business', kind: 'invite' }, new NoopEmailDriver())
      expect(wrapped instanceof NoopEmailDriver, 'the wrapper hides the no-op from a plain instanceof').toBe(false)
      expect(canDeliverMail(wrapped)).toBe(false)
      const { token } = await issue(addr('cloud-wrapped'))
      const res = await acceptOn(token)
      expect((res.json() as { code: string }).code).toBe('address_proof_unavailable')
    } finally {
      resetEmailSuppressionForTests()
    }
  }, 60_000)
})

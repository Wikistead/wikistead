// Marking addresses as undeliverable from the send path: invitations and password resets to a
// suppressed address mark the member or invite, within the tenant's daily budget.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { registerEmailDriver, registerEmailSuppressionCheck, resetEmailSuppressionForTests, type EmailMessage } from '@wikistead/hooks'
import { enrolUnderSeatCap, createInvite } from '../auth/invites.js'
import { establishMemberSession } from '../auth/session.js'
import { writeTuples, deleteTuples } from '@wikistead/authz'
import { hashPassword } from '../auth/password-hash.js'
import { MARKS_PER_TENANT_PER_DAY } from '../email/undeliverable.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import type { Tenant } from '@wikistead/types'
import { ensurePlatformDoor } from './helpers/invite-door.js'

// Issuing an invite requires a sign-in method the invitee can use.
afterAll(ensurePlatformDoor())

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const AUTH = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb
// A private tenant, because other files toggle local sign-in on tenant_dev.
let pt: PrivateTenant
let ptDb: TenantDb
const sent: EmailMessage[] = []
const smtpDown = new Set<string>() // addresses whose send fails for a reason other than suppression
registerEmailDriver({ send: async (m) => { if (smtpDown.has(m.to)) throw new Error('smtp down'); sent.push(m) } })
const bad = new Set<string>()
const addr = (n: string, isBad: boolean) => { const a = `undeliverable-${n}-${STAMP}@e2e.test`; if (isBad) bad.add(a); return a }
const localSub = `wlocal_undeliverable-${STAMP}`
const localAddr = addr('local', true)
const okLocalSub = `wlocal_undeliverableok-${STAMP}`
const okLocalAddr = addr('localok', false)
const markKey = (tenant = TENANT) => `mail-mark:${tenant}:${new Date().toISOString().slice(0, 10)}`

const invitesList = async () => (await app.inject({ method: 'GET', url: '/members/invites?limit=500', headers: AUTH })).json() as { invites: { id: string; email: string | null; mailUndeliverable: boolean }[] }
const membersList = async () => (await app.inject({ method: 'GET', url: '/members?limit=200', headers: pt.AUTH })).json() as { members: { sub: string; mailUndeliverable: boolean }[] }
const inviteRow = async (email: string) => (await adminPool<{ id: string; mail_undeliverable_at: Date | null }[]>`SELECT id, mail_undeliverable_at FROM invites WHERE tenant_id = ${TENANT} AND email = ${email}`)[0]!
const post = (url: string, body: unknown) => app.inject({ method: 'POST', url, headers: AUTH, payload: JSON.stringify(body) })

beforeAll(async () => {
  process.env.INVITE_MAIL_TENANT_MAX = '100000'; process.env.INVITE_MAIL_ACTOR_MAX = '100000'
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  pt = await privateTenant(adminPool, 'tundeliverable')
  ptDb = await acquireTenantDb(asTenant(pt.id))
  await ptDb.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${pt.id}, true) ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = true`
  for (const [sub, a] of [[localSub, localAddr], [okLocalSub, okLocalAddr]] as const) {
    await ptDb.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: pt.id, plan: 'business', seatQuantity: null }, { sub, email: a }, 'member', 'invite', 'local'))
    await ptDb.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash) VALUES (${pt.id}, ${sub}, ${a}, ${await hashPassword('the-original-passphrase')})`
  }
  registerEmailSuppressionCheck(async (a) => bad.has(a))
}, 120_000)
afterAll(async () => {
  resetEmailSuppressionForTests()
  await ptDb.release().catch(() => {})
  await pt.dispose().catch(() => {})
  await adminPool`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email LIKE ${`undeliverable-%-${STAMP}@e2e.test`}`.catch(() => {})
  await app.valkey.del(markKey()).catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)
beforeEach(async () => { sent.length = 0; await app.valkey.del(markKey(), markKey(pt.id)) })

describe('the daily budget of new marks', () => {
  it('is 50 per tenant per day, and is the value the SES-events path spends from too', () => {
    expect(MARKS_PER_TENANT_PER_DAY).toBe(50)
  })
})

describe('an invitation to an address the platform knows is bad', () => {
  it('is created and marked, not emailed, and shown in the admin list', async () => {
    const a = addr('inv-bad', true)
    const res = await post('/members/invites', { email: a, role: 'member' })
    expect(res.statusCode).toBe(201)
    const body = res.json() as { inviteUrl: string | null; emailed: boolean }
    expect(body.emailed).toBe(false)
    expect(body.inviteUrl, 'link still valid and returned to the admin').toMatch(/\/invite\?token=/)
    expect(sent.filter((m) => m.to === a)).toEqual([])
    expect((await inviteRow(a)).mail_undeliverable_at).not.toBeNull()
    expect((await invitesList()).invites.find((i) => i.email === a)!.mailUndeliverable).toBe(true)
  }, 60_000)

  it('emails a fine address, leaves no mark and lists it as false', async () => {
    const a = addr('inv-ok', false)
    expect(((await post('/members/invites', { email: a, role: 'member' })).json() as { emailed: boolean }).emailed).toBe(true)
    expect((await inviteRow(a)).mail_undeliverable_at).toBeNull()
    expect((await invitesList()).invites.find((i) => i.email === a)!.mailUndeliverable).toBe(false)
  }, 60_000)

  it('a resend to a bad address marks it too', async () => {
    const a = addr('inv-resend', true)
    const { id } = await createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: a, role: 'member', seatQuantity: null })
    expect((await inviteRow(a)).mail_undeliverable_at).toBeNull()
    const res = await post(`/members/invites/${id}/reissue`, { email: true })
    expect((res.json() as { emailed: boolean }).emailed).toBe(false)
    expect((await inviteRow(a)).mail_undeliverable_at).not.toBeNull()
  }, 60_000)

  it('other send failures do not mark the address', async () => {
    const a = addr('inv-smtpdown', false); smtpDown.add(a)
    const res = await post('/members/invites', { email: a, role: 'member' })
    expect(res.statusCode).toBe(201)
    expect((res.json() as { emailed: boolean }).emailed).toBe(false)
    expect((await inviteRow(a)).mail_undeliverable_at).toBeNull()
    const { id } = await inviteRow(a)
    expect(((await post(`/members/invites/${id}/reissue`, { email: true })).json() as { emailed: boolean }).emailed).toBe(false)
    expect((await inviteRow(a)).mail_undeliverable_at).toBeNull()
  }, 60_000)

  it('over the daily budget the mark is dropped but the invite is made', async () => {
    await app.valkey.set(markKey(), String(MARKS_PER_TENANT_PER_DAY))
    const a = addr('inv-cap', true)
    const res = await post('/members/invites', { email: a, role: 'member' })
    expect(res.statusCode).toBe(201)
    expect((res.json() as { emailed: boolean }).emailed).toBe(false)
    expect(sent.filter((m) => m.to === a)).toEqual([])
    expect((await inviteRow(a)).mail_undeliverable_at, 'over the cap').toBeNull()
  }, 60_000)
})

describe('a password reset for an address the platform knows is bad', () => {
  const reset = (identifier: string) => app.inject({ method: 'POST', url: '/auth/local/reset-request', headers: { host: pt.AUTH.host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, payload: JSON.stringify({ identifier }) })
  const memberMark = async (sub: string) => (await adminPool<{ mail_undeliverable_at: Date | null }[]>`SELECT mail_undeliverable_at FROM members WHERE tenant_id = ${pt.id} AND sub = ${sub}`)[0]!.mail_undeliverable_at
  const eventually = async (f: () => Promise<boolean>) => { for (let i = 0; i < 40; i++) { if (await f()) return true; await new Promise((r) => setTimeout(r, 100)) } return false }

  it('the response is identical, while the member is marked', async () => {
    const good = await reset(okLocalAddr)
    const badRes = await reset(localAddr)
    expect(badRes.statusCode).toBe(good.statusCode)
    expect(badRes.statusCode).toBe(204)
    expect(badRes.body).toBe(good.body)
    expect(await eventually(async () => (await memberMark(localSub)) !== null), 'the member is marked').toBe(true)
    expect(await memberMark(okLocalSub), 'a good address is never marked').toBeNull()
    const list = (await membersList()).members
    expect(list.find((m) => m.sub === localSub)!.mailUndeliverable).toBe(true)
    expect(list.find((m) => m.sub === okLocalSub)!.mailUndeliverable).toBe(false)
    expect(sent.filter((m) => m.to === localAddr), 'nothing was sent to the bad address').toEqual([])
  }, 60_000)
})

describe('an address change clears the mark', () => {
  const sub = `undeliverable-oidc-${STAMP}`
  const tuple = { user: `user:${sub}`, relation: 'member', object: `tenant:${TENANT}` }
  const signIn = (email: string) => establishMemberSession({ db, fga: fgaClient, valkey: app.valkey }, { id: TENANT, plan: 'business', seatQuantity: null }, { sub, email })
  const mark = async () => (await adminPool<{ mail_undeliverable_at: Date | null; email: string | null }[]>`SELECT mail_undeliverable_at, email FROM members WHERE tenant_id = ${TENANT} AND sub = ${sub}`)[0]!
  afterAll(async () => { await deleteTuples(fgaClient, [tuple]).catch(() => {}); await adminPool`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ${sub}`.catch(() => {}) })

  it('clears the mark when a sign-in brings a new address and keeps it for the same one', async () => {
    await writeTuples(fgaClient, [tuple])
    await signIn(`old-${sub}@x.test`)
    await adminPool`UPDATE members SET mail_undeliverable_at = now() WHERE tenant_id = ${TENANT} AND sub = ${sub}`
    await signIn(`old-${sub}@x.test`)
    expect((await mark()).mail_undeliverable_at, 'the same address: the mark stays').not.toBeNull()
    await signIn(`new-${sub}@x.test`)
    const after = await mark()
    expect(after.email).toBe(`new-${sub}@x.test`)
    expect(after.mail_undeliverable_at, 'a new address: the mark is cleared').toBeNull()
  }, 60_000)
})

// The limit is checked before anything is written, since a resend revokes the old link.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { createInvite, hashInviteToken } from '../auth/invites.js'
import { buildApp } from '../app.js'
import { inviteMailLimits } from '../auth/invite-mail-rate.js'
import type { Tenant } from '@wikistead/types'
import { ensurePlatformDoor } from './helpers/invite-door.js'

// Issuing needs a usable sign-in method (else no_way_in).
afterAll(ensurePlatformDoor())

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const ACTOR = 'dev-user'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb
const addrs: string[] = []
const linkTokens: string[] = [] // address-less invites can only be deleted by token
const addr = (n: string) => { const a = `ratemail-${n}-${STAMP}@e2e.test`; addrs.push(a); return a }
const post = (path: string, body: unknown) => app.inject({ method: 'POST', url: path, headers: H, payload: JSON.stringify(body) })
const invite = (email: string) => post('/members/invites', { email, role: 'member' })
const rows = (email: string) => adminPool<{ id: string }[]>`SELECT id FROM invites WHERE tenant_id = ${TENANT} AND email = ${email}`

const before = { t: process.env.INVITE_MAIL_TENANT_MAX, a: process.env.INVITE_MAIL_ACTOR_MAX }
const limits = (tenant: number, actor: number) => { process.env.INVITE_MAIL_TENANT_MAX = String(tenant); process.env.INVITE_MAIL_ACTOR_MAX = String(actor) }

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
}, 120_000)
afterAll(async () => {
  if (before.t === undefined) delete process.env.INVITE_MAIL_TENANT_MAX; else process.env.INVITE_MAIL_TENANT_MAX = before.t
  if (before.a === undefined) delete process.env.INVITE_MAIL_ACTOR_MAX; else process.env.INVITE_MAIL_ACTOR_MAX = before.a
  for (const a of addrs) await adminPool`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email = ${a}`.catch(() => {})
  // A NULL email left in tenant_dev breaks tests that read every pending invite.
  for (const t of linkTokens) await adminPool`DELETE FROM invites WHERE token_hash = ${hashInviteToken(t)}`.catch(() => {})
  await app.valkey.del(`invite-mail-rl:tenant:${TENANT}`, `invite-mail-rl:actor:${TENANT}:${ACTOR}`).catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)
beforeEach(async () => {
  await app.valkey.del(`invite-mail-rl:tenant:${TENANT}`, `invite-mail-rl:actor:${TENANT}:${ACTOR}`)
})

describe('the limits', () => {
  it('defaults to 100 per tenant and 30 per admin, and throws on invalid values', () => {
    expect(inviteMailLimits({})).toEqual({ tenant: 100, actor: 30 })
    expect(inviteMailLimits({ INVITE_MAIL_TENANT_MAX: '7', INVITE_MAIL_ACTOR_MAX: '2' })).toEqual({ tenant: 7, actor: 2 })
    expect(() => inviteMailLimits({ INVITE_MAIL_ACTOR_MAX: 'thirty' })).toThrow(/INVITE_MAIL_ACTOR_MAX/)
    expect(() => inviteMailLimits({ INVITE_MAIL_TENANT_MAX: '0' })).toThrow(/INVITE_MAIL_TENANT_MAX/)
  })
})

describe('invitation create', () => {
  it('the invite past the limit gets 429 with Retry-After and writes nothing', async () => {
    limits(1000, 3)
    for (let i = 0; i < 3; i++) expect((await invite(addr(`c${i}`))).statusCode).toBe(201)
    const over = addr('over')
    const res = await invite(over)
    expect(res.statusCode).toBe(429)
    expect((res.json() as { code: string }).code).toBe('invite_rate_limited')
    expect(res.headers['retry-after']).toBe('3600')
    expect(await rows(over), 'nothing written').toEqual([])
  }, 60_000)

  it('the per-tenant limit also applies', async () => {
    limits(2, 1000)
    expect((await invite(addr('t0'))).statusCode).toBe(201)
    expect((await invite(addr('t1'))).statusCode).toBe(201)
    expect((await invite(addr('t2'))).statusCode).toBe(429)
  }, 60_000)

  it('an invite without an address is not counted', async () => {
    limits(1000, 1)
    expect((await invite(addr('spend'))).statusCode).toBe(201)
    expect((await invite(addr('spent'))).statusCode).toBe(429)
    const linkOnly = await post('/members/invites', { role: 'member' })
    expect(linkOnly.statusCode, 'link-only invite still works').toBe(201)
    const url = (linkOnly.json() as { inviteUrl: string | null }).inviteUrl
    expect(url).toMatch(/\/invite\?token=/)
    linkTokens.push(new URL(url!).searchParams.get('token')!)
  }, 60_000)
})

describe('invitation resend', () => {
  it('a refused resend keeps the old link', async () => {
    limits(1000, 1)
    const target = addr('resend')
    const { id, token } = await createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: ACTOR, email: target, role: 'member', seatQuantity: null })
    const [{ token_hash: hashBefore }] = await adminPool<{ token_hash: string }[]>`SELECT token_hash FROM invites WHERE id = ${id}`
    expect((await invite(addr('spend-resend'))).statusCode).toBe(201)
    const res = await post(`/members/invites/${id}/reissue`, { email: true })
    expect(res.statusCode).toBe(429)
    const [{ token_hash: hashAfter }] = await adminPool<{ token_hash: string }[]>`SELECT token_hash FROM invites WHERE id = ${id}`
    expect(hashAfter, 'old link not revoked').toBe(hashBefore)
    expect(token.length).toBeGreaterThan(10)
  }, 60_000)

  it('a resend without email is not counted', async () => {
    limits(1000, 1)
    const { id } = await createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: ACTOR, email: addr('linkonly'), role: 'member', seatQuantity: null })
    expect((await invite(addr('spend-linkonly'))).statusCode).toBe(201)
    const res = await post(`/members/invites/${id}/reissue`, {})
    expect(res.statusCode).toBe(200)
  }, 60_000)
})

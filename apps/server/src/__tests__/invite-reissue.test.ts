// Re-issuing a pending invite replaces its link on the same row, so the old link stops working and no
// second seat is created.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { createInvite, acceptInvite, hashInviteToken } from '../auth/invites.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)

let app: FastifyInstance
let db: TenantDb
const emails: string[] = []
const email = (n: string) => { const e = `invreissue-${n}-${STAMP}@e2e.test`; emails.push(e); return e }

const invite = (addr: string | null) =>
  createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: addr, role: 'member', seatQuantity: null })

const AUTH = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
// a JSON content-type with no body is a 400 from Fastify, so the bodyless calls do not declare one
const H = { ...AUTH, 'content-type': 'application/json' }
const post = (path: string, body?: unknown) =>
  app.inject({ method: 'POST', url: path, headers: H, payload: JSON.stringify(body ?? {}) })

const invitesFor = async (addr: string) =>
  adminPool<{ id: string; status: string; token_hash: string; last_emailed_at: Date | null }[]>`
    SELECT id, status, token_hash, last_emailed_at FROM invites WHERE tenant_id = ${TENANT} AND email = ${addr}`

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
}, 120_000)

afterAll(async () => {
  for (const e of emails) await adminPool`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email = ${e}`.catch(() => {})
  // Accepted invites leave members behind, which would push tenant_dev over its seat cap.
  await adminPool`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub LIKE ${`invreissue-%-${STAMP}`}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('re-issuing a pending invite', () => {
  it('replaces the link on the same invitation', async () => {
    const addr = email('same-row')
    const { id, token: first } = await invite(addr)

    const res = await post(`/members/invites/${id}/reissue`)
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { inviteUrl: string; previousLinkRevoked: boolean; emailed: boolean }
    expect(body.inviteUrl, 'returns a usable link').toMatch(/\/invite\?token=/)
    expect(body.previousLinkRevoked, 'reports the old link revoked').toBe(true)

    // Still one row, so role, seat and inviter are kept.
    const rows = await invitesFor(addr)
    expect(rows.length, `one invitation, not two (${rows.map((r) => r.status).join(',')})`).toBe(1)
    expect(rows[0]!.status).toBe('pending')
    expect(rows[0]!.id, 'same row').toBe(id)

    const fresh = new URL(body.inviteUrl).searchParams.get('token')!
    expect(rows[0]!.token_hash).toBe(hashInviteToken(fresh))
    expect(rows[0]!.token_hash, 'previous token replaced').not.toBe(hashInviteToken(first))
  }, 120_000)

  it('the old link stops working', async () => {
    // Use both tokens, in case a lookup ever falls back to something besides the hash.
    const addr = email('old-dead')
    const { id, token: first } = await invite(addr)
    const res = await post(`/members/invites/${id}/reissue`)
    const fresh = new URL((res.json() as { inviteUrl: string }).inviteUrl).searchParams.get('token')!

    expect(await acceptInvite({ db, fga: app.fga }, asTenant(TENANT), first, { sub: `invreissue-old-${STAMP}` }),
      'previous link').toBe(false)
    // An emailed invite seats only its own address.
    expect(await acceptInvite({ db, fga: app.fga }, asTenant(TENANT), fresh, { sub: `invreissue-new-${STAMP}`, email: addr, emailVerified: true }),
      'new link').toBe(true)
  }, 120_000)

  it('re-issuing an unknown invite is 404', async () => {
    // Minting on a miss would let ids create invites or revive revoked ones.
    const res = await post('/members/invites/00000000-0000-0000-0000-000000000000/reissue')
    expect(res.statusCode).toBe(404)
  }, 120_000)

  it('a revoked invitation is not brought back', async () => {
    const addr = email('revoked')
    const { id } = await invite(addr)
    const revoked = await app.inject({ method: 'DELETE', url: `/members/invites/${id}`, headers: AUTH })
    expect(revoked.statusCode, `revoke succeeded (${revoked.body})`).toBe(204)
    const res = await post(`/members/invites/${id}/reissue`)
    expect(res.statusCode, 're-issue does not undo a revoke').toBe(404)
  }, 120_000)

  it('the list shows when each invite was mailed', async () => {
    const addr = email('mailed')
    const { id } = await invite(addr)
    expect((await invitesFor(addr))[0]!.last_emailed_at, 'not sent yet').toBeNull()

    await post(`/members/invites/${id}/reissue`, { email: true })
    const after = (await invitesFor(addr))[0]!
    // Delivery depends on the mail driver, so compare the list against the row.
    const res = await app.inject({ method: 'GET', url: '/members/invites', headers: AUTH })
    const listed = (res.json() as { invites: { id: string; lastEmailedAt: string | null }[] }).invites.find((i) => i.id === id)
    expect(listed, 'invite is listed').toBeTruthy()
    expect(listed!.lastEmailedAt ?? null, 'list matches the row')
      .toEqual(after.last_emailed_at ? after.last_emailed_at.toISOString() : null)
  }, 120_000)
})

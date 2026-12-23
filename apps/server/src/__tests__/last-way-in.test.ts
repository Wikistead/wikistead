// Removing a member's password depends on whether another sign-in remains (an effective connection prefix or a
// link). `identity_source` plays no part. GET /members must report the same in `has_another_way_in`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { subjectPrefixFor } from '../routes/admin-connections.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)

let app: FastifyInstance
let tenant: PrivateTenant

const giveCredential = (sub: string) =>
  admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
        VALUES (${tenant.id}, ${sub}, ${`${sub}@tlastway.test`}, 'x')
        ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = 'x'`
const credentialCount = async (sub: string) =>
  Number((await admin<{ n: string }[]>`
    SELECT count(*)::text AS n FROM local_credentials WHERE tenant_id = ${tenant.id} AND member_sub = ${sub}`)[0]!.n)
const remove = (sub: string) =>
  app.inject({ method: 'DELETE', url: `/members/${sub}/password-setup`, headers: tenant.AUTH })
const hasAnotherWayIn = async (sub: string): Promise<boolean | undefined> => {
  const res = await app.inject({ method: 'GET', url: `/members?q=${sub}`, headers: tenant.AUTH })
  const body = res.json() as { members: { sub: string; hasAnotherWayIn?: boolean }[] }
  return body.members.find((m) => m.sub === sub)?.hasAnotherWayIn
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = await privateTenant(admin, `tlastway-${STAMP}`)
}, 60_000)

afterAll(async () => {
  await tenant?.dispose()
  await app.close(); await admin.end(); await pool.end()
}, 60_000)

describe("a connection prefix on the member's sub", () => {
  it("allows removal while the member's connection is effective", async () => {
    const connId = `11111111-1111-1111-1111-${STAMP.padStart(12, '0')}`
    const prefix = subjectPrefixFor(connId)
    const sub = `${prefix}holder1`
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled, subject_prefix)
                VALUES (${connId}, ${tenant.id}, 'https://idp.tlastway.test', 'c', 'https://tlastway.test/auth/callback', TRUE, ${prefix})`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@tlastway.test`}, 'member')`
    await giveCredential(sub)
    try {
      expect(await hasAnotherWayIn(sub), 'GET /members must agree with what DELETE is about to allow').toBe(true)
      const res = await remove(sub)
      expect(res.statusCode, res.body).toBe(200)
      expect(await credentialCount(sub)).toBe(0)
    } finally {
      await admin`DELETE FROM local_credentials WHERE tenant_id = ${tenant.id} AND member_sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM tenant_oidc WHERE id = ${connId}`.catch(() => {})
    }
  })

  it('refuses removal once that connection is deleted', async () => {
    // The sub carries a prefix whose connection is gone, which `identity_source` does not record.
    const connId = `22222222-2222-2222-2222-${STAMP.padStart(12, '0')}`
    const prefix = subjectPrefixFor(connId)
    const sub = `${prefix}holder2`
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled, subject_prefix)
                VALUES (${connId}, ${tenant.id}, 'https://idp.tlastway.test', 'c', 'https://tlastway.test/auth/callback', TRUE, ${prefix})`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@tlastway.test`}, 'member')`
    await giveCredential(sub)
    // Same delete as admin-connections.ts.
    await admin`DELETE FROM tenant_oidc WHERE id = ${connId}`
    try {
      expect(await hasAnotherWayIn(sub), 'GET /members must agree with the 409 DELETE is about to return').toBe(false)
      const res = await remove(sub)
      expect(res.statusCode, res.body).toBe(409)
      expect(res.json()).toMatchObject({ code: 'last_way_in' })
      expect(await credentialCount(sub), 'nothing was removed').toBe(1)
    } finally {
      await admin`DELETE FROM local_credentials WHERE tenant_id = ${tenant.id} AND member_sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${sub}`.catch(() => {})
    }
  })
})

describe('a linked identity', () => {
  it('allows removal for a linked member with no connection prefix', async () => {
    const sub = `tlastway-linked-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@tlastway.test`}, 'member')`
    await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
                VALUES (${tenant.id}, ${`tlastway-conn-${STAMP}`}, ${`tlastway-ext-${STAMP}`}, ${sub})`
    await giveCredential(sub)
    try {
      expect(await hasAnotherWayIn(sub), 'a link alone must already read as another way in').toBe(true)
      const res = await remove(sub)
      expect(res.statusCode, res.body).toBe(200)
    } finally {
      await admin`DELETE FROM local_credentials WHERE tenant_id = ${tenant.id} AND member_sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${sub}`.catch(() => {})
    }
  })
})

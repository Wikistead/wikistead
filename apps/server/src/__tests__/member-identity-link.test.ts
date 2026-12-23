// The member_identities link table and login precedence: a stored link wins over the sub the
// connection would mint, even when that sub belongs to another live member.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { SESSION_COOKIE, readSession } from '../auth/session.js'
import { subjectPrefixFor } from '../routes/admin-connections.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `idlink-${STAMP}`
const HOST = `${SLUG}.localhost`
const ADMIN_SUB = `idlink-admin-${STAMP}`
const CLIENT_ID = 'wikistead-idlink'
const EXT = `idlink-ext-${STAMP}` // the external subject the minting connection asserts

let app: FastifyInstance
let issuer: TestIssuer
let tenantId = ''
let valkey: IORedis
let minting = ''
let prefix = ''

beforeAll(async () => {
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  const t = await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: ADMIN_SUB } })
  tenantId = t.tenantId
  minting = randomUUID()
  prefix = subjectPrefixFor(minting)
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, subject_prefix)
    VALUES (${minting}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${HOST}/auth/callback`}, true, 0, true, ${prefix})`
  app = await buildApp()
  await app.ready()
  valkey = new IORedis(TEST_VALKEY_URL)
}, 60_000)

afterAll(async () => {
  await valkey.quit()
  await app.close()
  await issuer.close()
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await pool.end()
}, 60_000)

// Drives one full OIDC round trip through the minting connection and returns the sid the callback set.
const signIn = async (): Promise<string> => {
  const res = await app.inject({ method: 'GET', url: `/auth/login?connection=${minting}`, headers: { host: HOST } })
  expect(res.statusCode).toBe(302)
  const authRes = await fetch(res.headers.location as string, { redirect: 'manual' })
  const u = new URL(authRes.headers.get('location')!)
  const cb = await app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: HOST } })
  expect(cb.statusCode).toBe(302)
  const sid = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(String(cb.headers['set-cookie'] ?? ''))?.[1]
  expect(sid, 'session established').toBeTruthy()
  return sid!
}

describe('the member_identities schema', () => {
  it('maps one identity to one member, and deletion takes its links while freezing keeps them', async () => {
    const oneSub = `idlink-one-${STAMP}`
    const twoSub = `idlink-two-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenantId}, ${oneSub}, ${'one@idlink.test'}, 'member')`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenantId}, ${twoSub}, ${'two@idlink.test'}, 'member')`
    try {
      await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
        VALUES (${tenantId}, ${minting}, ${'schema-ext'}, ${oneSub})`

      // One external identity cannot be claimed by a second member.
      await expect(
        admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
          VALUES (${tenantId}, ${minting}, ${'schema-ext'}, ${twoSub})`,
      ).rejects.toThrow()

      // Removing a member removes their links.
      await admin`DELETE FROM members WHERE tenant_id = ${tenantId} AND sub = ${oneSub}`
      const [afterDelete] = await admin<{ member_sub: string }[]>`
        SELECT member_sub FROM member_identities WHERE tenant_id = ${tenantId} AND connection_id = ${minting} AND external_subject = ${'schema-ext'}`
      expect(afterDelete, 'link cascades with the member').toBeUndefined()

      // A member deactivated for seat overage keeps their links.
      await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
        VALUES (${tenantId}, ${minting}, ${'schema-ext-2'}, ${twoSub})`
      await admin`UPDATE members SET deactivated_at = now() WHERE tenant_id = ${tenantId} AND sub = ${twoSub}`
      const [stillThere] = await admin<{ member_sub: string }[]>`
        SELECT member_sub FROM member_identities WHERE tenant_id = ${tenantId} AND connection_id = ${minting} AND external_subject = ${'schema-ext-2'}`
      expect(stillThere?.member_sub, 'a freeze keeps the link').toBe(twoSub)
    } finally {
      await admin`DELETE FROM members WHERE tenant_id = ${tenantId} AND sub IN (${oneSub}, ${twoSub})`.catch(() => {})
    }
  }, 30_000)
})

describe('prefers a stored link over the deterministic mint at login', () => {
  it('a stored link wins over another member\'s minted sub', async () => {
    const oneSub = `idlink-linked-one-${STAMP}`
    const tuplesForOne = [{ user: `user:${oneSub}`, relation: 'member', object: `tenant:${tenantId}` }]
    const tuplesForTwo = [{ user: `user:${prefix}${EXT}`, relation: 'member', object: `tenant:${tenantId}` }]
    await writeTuples(fgaClient, [...tuplesForOne, ...tuplesForTwo])
    issuer.setSubject(EXT, { email: 'ext@idlink.test' })
    try {
      // Member two signs in first, so its sub is exactly what the connection mints.
      await signIn()
      const [two] = await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${tenantId} AND sub = ${prefix + EXT}`
      expect(two, 'the second member exists').toBeDefined()

      // Member one was not created through this connection.
      await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenantId}, ${oneSub}, ${'one@idlink.test'}, 'member')`

      // Link member one to the identity the connection mints for member two.
      await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
        VALUES (${tenantId}, ${minting}, ${EXT}, ${oneSub})`

      // The next sign-in must resolve to member one.
      const sid = await signIn()
      const session = await readSession(valkey, sid)
      expect(session?.sub, 'stored link wins over the minted sub').toBe(oneSub)

      // Member two is left as is, for an administrator to resolve.
      const [twoAfter] = await admin<{ sub: string; email: string | null }[]>`
        SELECT sub, email FROM members WHERE tenant_id = ${tenantId} AND sub = ${prefix + EXT}`
      expect(twoAfter, 'the second member still exists').toBeDefined()
    } finally {
      await deleteTuples(fgaClient, [...tuplesForOne, ...tuplesForTwo]).catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${tenantId} AND sub IN (${oneSub}, ${prefix + EXT})`.catch(() => {})
    }
  }, 60_000)
})

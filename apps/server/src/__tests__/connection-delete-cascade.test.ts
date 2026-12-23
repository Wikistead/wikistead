// `connection_id` has no FK, so atomicity is checked with a deferred constraint trigger that fails at COMMIT.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { subjectPrefixFor } from '../routes/admin-connections.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)

let app: FastifyInstance
let tenant: PrivateTenant

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = await privateTenant(admin, `tconndel-${STAMP}`)
  // Give the admin a password so the workspace-level guard does not treat each connection as the
  // only sign-in method and refuse before the per-member check runs.
  await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
              VALUES (${tenant.id}, 'dev-user', ${`dev-user@conndel.test`}, 'x')`
}, 60_000)

afterAll(async () => {
  await tenant?.dispose()
  await app.close(); await admin.end(); await pool.end()
}, 60_000)

const makeConnection = async (): Promise<{ id: string; prefix: string }> => {
  const id = randomUUID()
  const prefix = subjectPrefixFor(id)
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled, subject_prefix)
              VALUES (${id}, ${tenant.id}, 'https://idp.conndel.test', 'c', 'https://conndel.test/auth/callback', TRUE, ${prefix})`
  return { id, prefix }
}
const linkCount = async (connId: string) =>
  Number((await admin<{ n: string }[]>`SELECT count(*)::text AS n FROM member_identities WHERE connection_id = ${connId}`)[0]!.n)
const connectionExists = async (connId: string) =>
  (await admin<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE id = ${connId}`).length > 0
const del = (connId: string, confirm?: boolean) =>
  app.inject({ method: 'DELETE', url: `/admin/connections/${connId}${confirm ? '?confirm=1' : ''}`, headers: tenant.AUTH })

describe('deleting a connection takes its links with it, atomically', () => {
  it('removes the link with the connection when the member has another credential', async () => {
    const conn = await makeConnection()
    const sub = `conndel-cascade-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@conndel.test`}, 'member')`
    await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                VALUES (${tenant.id}, ${sub}, ${`${sub}@conndel.test`}, 'x')`
    await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
                VALUES (${tenant.id}, ${conn.id}, 'conndel-ext', ${sub})`
    try {
      const res = await del(conn.id)
      expect(res.statusCode, res.body).toBe(204)
      expect(await linkCount(conn.id), 'the link is removed').toBe(0)
      expect(await connectionExists(conn.id)).toBe(false)
    } finally {
      await admin`DELETE FROM local_credentials WHERE tenant_id = ${tenant.id} AND member_sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM tenant_oidc WHERE id = ${conn.id}`.catch(() => {})
    }
  })

  it('refuses an unconfirmed delete that would strand a member', async () => {
    const conn = await makeConnection()
    const sub = `conndel-strand-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@conndel.test`}, 'member')`
    // No credential, no other connection: this link is the member's only way in.
    await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
                VALUES (${tenant.id}, ${conn.id}, 'conndel-ext-strand', ${sub})`
    try {
      const refused = await del(conn.id)
      expect(refused.statusCode, refused.body).toBe(409)
      expect(refused.json()).toMatchObject({ code: 'members_stranded', strandedSubs: [sub] })
      // `confirm_required` belongs to the workspace-level guard, which the console handles differently.
      expect(refused.json().code, 'distinct from the workspace-level guard code').not.toBe('confirm_required')
      expect(await linkCount(conn.id), 'nothing was deleted').toBe(1)
      expect(await connectionExists(conn.id)).toBe(true)

      const confirmed = await del(conn.id, true)
      expect(confirmed.statusCode, confirmed.body).toBe(204)
      expect(await linkCount(conn.id)).toBe(0)
      expect(await connectionExists(conn.id)).toBe(false)
    } finally {
      await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM tenant_oidc WHERE id = ${conn.id}`.catch(() => {})
    }
  })

  it('also names a member reachable only through the connection\'s subject prefix', async () => {
    const conn = await makeConnection()
    const sub = `${conn.prefix}mint-only`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@conndel.test`}, 'member')`
    try {
      const refused = await del(conn.id)
      expect(refused.statusCode, refused.body).toBe(409)
      expect(refused.json()).toMatchObject({ code: 'members_stranded', strandedSubs: [sub] })

      const confirmed = await del(conn.id, true)
      expect(confirmed.statusCode, confirmed.body).toBe(204)
    } finally {
      await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM tenant_oidc WHERE id = ${conn.id}`.catch(() => {})
    }
  })

  it('rolls back both deletes when the commit fails', async () => {
    const conn = await makeConnection()
    const sub = `conndel-atomic-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${sub}, ${`${sub}@conndel.test`}, 'member')`
    await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                VALUES (${tenant.id}, ${sub}, ${`${sub}@conndel.test`}, 'x')`
    await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
                VALUES (${tenant.id}, ${conn.id}, 'conndel-ext-atomic', ${sub})`
    const fnName = `conndel_boom_${STAMP}`
    const trgName = `conndel_trg_${STAMP}`
    await admin.unsafe(`
      CREATE FUNCTION ${fnName}() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'injected failure after both deletes'; END;
      $$ LANGUAGE plpgsql`)
    await admin.unsafe(`
      CREATE CONSTRAINT TRIGGER ${trgName} AFTER DELETE ON tenant_oidc
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fnName}()`)
    try {
      const res = await del(conn.id)
      // The exact error status does not matter.
      expect(res.statusCode, res.body).not.toBe(204)
      expect(await linkCount(conn.id), 'the link was rolled back').toBe(1)
      expect(await connectionExists(conn.id), 'the connection was rolled back').toBe(true)
    } finally {
      await admin.unsafe(`DROP TRIGGER IF EXISTS ${trgName} ON tenant_oidc`).catch(() => {})
      await admin.unsafe(`DROP FUNCTION IF EXISTS ${fnName}()`).catch(() => {})
      await admin`DELETE FROM member_identities WHERE tenant_id = ${tenant.id} AND member_sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM local_credentials WHERE tenant_id = ${tenant.id} AND member_sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${sub}`.catch(() => {})
      await admin`DELETE FROM tenant_oidc WHERE id = ${conn.id}`.catch(() => {})
    }
  })
})

// Unlinking deletes the link row, writes the audit row and revokes the connection's group slice in one
// transaction. A failed revoke must roll all of it back.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { generateTotpSecret, totpCode } from '../auth/totp.js'
import { startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { storedSession, whileDeletes } from './helpers/stored-sessions.js'
import { adminUnlinkMemberIdentity } from '../auth/member-identities.js'
import { recordConnectionGroups, unionForMember, syncMemberGroups, groupFgaId } from '../auth/group-sync.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `unlink-${STAMP}`
let pt: PrivateTenant
let TENANT: string
let HOST: string
let app: FastifyInstance
let db: TenantDb
const SUB = `unlink-sub-${STAMP}`
const CONN = `unlink-connA-${STAMP}`
const GROUP = `unlink-group-${STAMP}`

beforeAll(async () => {
  pt = await privateTenant(adminPool, SLUG)
  TENANT = pt.id
  HOST = `${pt.slug}.localhost`
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb({ id: TENANT, slug: pt.slug, plan: 'business', isolation: 'logical' } as unknown as Tenant)

  await adminPool`INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${SUB}, ${`${SUB}@e2e.test`}, 'member')`
  await writeTuples(fgaClient, [{ user: `user:${SUB}`, relation: 'member', object: `tenant:${TENANT}` }])
  await adminPool`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
    VALUES (${TENANT}, ${CONN}, ${'unlink-ext'}, ${SUB})`
  // A second link, so the unlink under test is not refused as the member's last way in.
  await adminPool`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
    VALUES (${TENANT}, ${`unlink-connB-${STAMP}`}, ${'unlink-ext-b'}, ${SUB})`
  // Seed a live group slice on CONN, the same way a real login through it would (the unlink tests' own helper shape).
  await recordConnectionGroups(db.sql, TENANT, CONN, SUB, [GROUP])
  const next = await unionForMember(db.sql, TENANT, SUB)
  await db.sql`UPDATE members SET groups = ${db.sql.array(next)} WHERE tenant_id = ${TENANT} AND sub = ${SUB}`
  await syncMemberGroups(fgaClient, TENANT, SUB, [], next)
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: `user:${SUB}`, relation: 'member', object: `tenant:${TENANT}` },
    { user: `user:${SUB}`, relation: 'member', object: `group:${groupFgaId(TENANT, GROUP)}` },
  ]).catch(() => {})
  await db.release(); await app.close(); await pt.dispose(); await adminPool.end(); await pool.end()
}, 60_000)

const sliceExists = async () => {
  const [row] = await adminPool`SELECT 1 FROM member_connection_groups WHERE tenant_id = ${TENANT} AND connection_id = ${CONN} AND member_sub = ${SUB}`
  return !!row
}
const linkExists = async () => {
  const [row] = await adminPool`SELECT 1 FROM member_identities WHERE tenant_id = ${TENANT} AND connection_id = ${CONN} AND member_sub = ${SUB}`
  return !!row
}
const groupsOf = async (): Promise<string[]> => {
  const [row] = await adminPool<{ groups: string[] }[]>`SELECT groups FROM members WHERE tenant_id = ${TENANT} AND sub = ${SUB}`
  return [...(row?.groups ?? [])].sort()
}
const inFgaGroup = async () =>
  (await fgaClient.check({ user: `user:${SUB}`, relation: 'member', object: `group:${groupFgaId(TENANT, GROUP)}` })).allowed === true
const auditCount = async () =>
  adminPool<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log
    WHERE tenant_id = ${TENANT} AND action = 'member.identity_unlinked' AND target = ${`member:${SUB}`}`.then((r) => r[0]!.n)

describe('a failed slice revoke rolls back the whole unlink', () => {
  it('app.fga.write throwing mid-tx leaves everything as it was', async () => {
    // Check the preconditions first.
    expect(await linkExists(), 'setup: the link exists before the call').toBe(true)
    expect(await sliceExists(), 'setup: the slice exists before the call').toBe(true)
    expect(await groupsOf(), 'setup: members.groups holds the group before the call').toEqual([GROUP])
    expect(await inFgaGroup(), 'setup: FGA carries the tuple before the call').toBe(true)
    const auditBefore = await auditCount()

    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: SUB, secret })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    const sid = await createSession({ tenantId: TENANT, sub: SUB, door: 'local+factor' })

    const realWrite = app.fga.write.bind(app.fga)
    ;(app.fga as unknown as { write: unknown }).write = async () => { throw new Error('FGA unreachable (injected failure)') }
    let res
    try {
      res = await app.inject({
        method: 'DELETE', url: `/me/connections/${CONN}/link`,
        headers: { host: HOST, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json' },
        payload: JSON.stringify({ code: totpCode(secret, Date.now()) }),
      })
    } finally {
      ;(app.fga as unknown as { write: unknown }).write = realWrite
    }

    expect(res.statusCode, 'a broken slice revoke surfaces as a 500, not a silent partial success').toBe(500)
    expect(await linkExists(), 'link row survives the rollback').toBe(true)
    expect(await sliceExists(), 'slice row survives the rollback').toBe(true)
    expect(await groupsOf(), 'mirror is untouched').toEqual([GROUP])
    expect(await inFgaGroup(), 'FGA membership must be untouched (the real write never went through)').toBe(true)
    expect(await auditCount(), 'no audit row written').toBe(auditBefore)
  }, 60_000)
})

describe('an unlink by an admin', () => {
  const unlink = async () => {
    const [link] = await adminPool<{ id: string }[]>`
      SELECT id FROM member_identities WHERE tenant_id = ${TENANT} AND connection_id = ${CONN} AND member_sub = ${SUB}`
    return adminUnlinkMemberIdentity(db, fgaClient, { id: TENANT, plan: 'business' }, 'dev-user', SUB, link!.id)
  }

  it('is not saved when the sessions cannot be ended, and ends them when it is', async () => {
    const sid = await createSession({ tenantId: TENANT, sub: SUB })
    await expect(whileDeletes(adminPool, 'fails', SUB, unlink)).rejects.toThrow('session delete refused')
    expect(await linkExists()).toBe(true)
    expect(await sliceExists()).toBe(true)
    expect(await inFgaGroup()).toBe(true)
    expect(await storedSession(sid)).not.toBeNull()

    expect(await unlink()).toEqual({ ok: true })
    expect(await linkExists()).toBe(false)
    expect(await storedSession(sid)).toBeNull()
  }, 60_000)
})

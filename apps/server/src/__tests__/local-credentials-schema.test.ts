import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { hashPassword } from '../auth/password-hash.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const OTHER = 'tenant_acme'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)

let app: FastifyInstance
let db: TenantDb
let other: TenantDb
const subs: string[] = []

// A local member sub with the reserved prefix.
const localSub = (n: string) => { const s = `wlocal_lcred-${n}-${STAMP}`; subs.push(s); return s }

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  other = await acquireTenantDb(asTenant(OTHER))
}, 120_000)

afterAll(async () => {
  for (const s of subs) {
    await adminPool`DELETE FROM local_credentials WHERE member_sub = ${s}`.catch(() => {})
    await adminPool`DELETE FROM members WHERE sub = ${s}`.catch(() => {})
  }
  await db.release(); await other.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

async function seatLocalMember(sub: string, email: string): Promise<void> {
  await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub, email }, 'member', 'invite', 'local'))
}
const putCredential = (sub: string, identifier: string, hash: string) =>
  db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
         VALUES (${TENANT}, ${sub}, ${identifier}, ${hash})`

describe('a password cannot outlive, escape or be spoofed into its member', () => {
  it('a credential belongs to a member and is deleted with it', async () => {
    const sub = localSub('cascade')
    await seatLocalMember(sub, `${sub}@e2e.test`)
    await putCredential(sub, `${sub}@e2e.test`, await hashPassword('pw'))
    expect((await db.sql`SELECT 1 FROM local_credentials WHERE member_sub = ${sub}`).length).toBe(1)

    await db.sql`DELETE FROM members WHERE sub = ${sub}`
    expect((await db.sql`SELECT 1 FROM local_credentials WHERE member_sub = ${sub}`).length,
      'the FK cascade removes it').toBe(0)
  }, 120_000)

  it('a credential cannot be written for a member who does not exist', async () => {
    // Otherwise a password could be planted before a membership decision.
    const sub = localSub('orphan')
    await expect(putCredential(sub, `${sub}@e2e.test`, await hashPassword('pw'))).rejects.toThrow()
  }, 120_000)

  // IdP-derived members may also hold a password (emergency access when the IdP is down). Spoofing is
  // blocked separately: an external IdP may not assert a reserved subject.
  it('an IdP-derived member may hold a password, and IdPs cannot assert a reserved sub', async () => {
    const foreign = `oidc-sub-lcred-${STAMP}`
    subs.push(foreign)
    await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub: foreign, email: `${foreign}@e2e.test` }, 'member', 'invite'))
    await putCredential(foreign, `${foreign}@e2e.test`, await hashPassword('pw'))
    expect((await db.sql`SELECT 1 FROM local_credentials WHERE member_sub = ${foreign}`).length,
      'attaches to the existing sub').toBe(1)

    const { externalSubViolation } = await import('../auth/reserved-subs.js')
    expect(externalSubViolation(`wlocal_${STAMP}`),
      'a reserved subject is refused').toBeTruthy()
    expect(externalSubViolation(foreign), 'an ordinary external subject is untouched').toBeFalsy()
  }, 120_000)

  it('one identifier per tenant, freed when the member is removed', async () => {
    const first = localSub('ident-a')
    const second = localSub('ident-b')
    const shared = `reused-${STAMP}@e2e.test`
    await seatLocalMember(first, shared)
    await putCredential(first, shared, await hashPassword('pw'))

    // `second` has its own email because this checks only the `identifier` UNIQUE constraint.
    await seatLocalMember(second, `${second}@e2e.test`)
    await expect(putCredential(second, shared, await hashPassword('pw')), 'two live members cannot share a login name')
      .rejects.toThrow()

    // A leftover row would block inviting this address again.
    await db.sql`DELETE FROM local_credentials WHERE member_sub = ${first}`
    await db.sql`DELETE FROM members WHERE sub = ${first}`
    await putCredential(second, shared, await hashPassword('pw'))
    expect((await db.sql`SELECT 1 FROM local_credentials WHERE member_sub = ${second}`).length).toBe(1)
  }, 120_000)

  it("a tenant cannot read or delete another tenant's hashes", async () => {
    const sub = localSub('rls')
    await seatLocalMember(sub, `${sub}@e2e.test`)
    await putCredential(sub, `${sub}@e2e.test`, await hashPassword('pw'))
    // FORCE RLS: the other tenant's handle sees nothing, and its delete touches nothing.
    expect((await other.sql`SELECT 1 FROM local_credentials WHERE member_sub = ${sub}`).length).toBe(0)
    await other.sql`DELETE FROM local_credentials WHERE member_sub = ${sub}`
    expect((await db.sql`SELECT 1 FROM local_credentials WHERE member_sub = ${sub}`).length,
      'the cross-tenant delete did nothing').toBe(1)
  }, 120_000)

  it('enrolment records the identity source, defaulting to oidc', async () => {
    const local = localSub('src-local')
    const oidc = `oidc-src-lcred-${STAMP}`
    subs.push(oidc)
    await seatLocalMember(local, `${local}@e2e.test`)
    await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub: oidc, email: `${oidc}@e2e.test` }, 'member', 'auto'))
    const [l] = await db.sql<[{ identity_source: string }]>`SELECT identity_source FROM members WHERE sub = ${local}`
    const [o] = await db.sql<[{ identity_source: string }]>`SELECT identity_source FROM members WHERE sub = ${oidc}`
    expect(l.identity_source).toBe('local')
    expect(o.identity_source, 'the default keeps every existing caller unchanged').toBe('oidc')
  }, 120_000)
})

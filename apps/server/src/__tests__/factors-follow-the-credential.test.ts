// `sub`s are reused, so leftover factor rows would attach to the next holder. SCIM suspension keeps them:
// it is reversible and keeps the password.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { suspendMember, reactivateMember } from '../auth/member-suspension.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { deleteTuples } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb

/** A member with a password and a TOTP factor. */
async function member(name: string): Promise<string> {
  const sub = `wlocal_factcred-${name}-${STAMP}`
  await seatMembers(admin, T, [sub])
  // Removal and suspension both delete the membership tuple, so it has to exist.
  await ensureMembers(T, [sub])
  await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
              VALUES (${T}, ${sub}, ${`${sub}@e2e.test`}, 'x') ON CONFLICT DO NOTHING`
  await admin`INSERT INTO member_factors (tenant_id, member_sub, kind, label)
              VALUES (${T}, ${sub}, 'totp', 'phone')`
  return sub
}

const factorCount = async (sub: string): Promise<number> =>
  Number((await admin<{ n: string }[]>`SELECT count(*) AS n FROM member_factors WHERE member_sub = ${sub}`)[0]!.n)

const call = (method: 'POST' | 'DELETE', url: string) =>
  app.inject({ method, url, headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM member_factors WHERE member_sub LIKE ${`wlocal_factcred-%-${STAMP}`}`.catch(() => {})
  await admin`DELETE FROM local_credentials WHERE member_sub LIKE ${`wlocal_factcred-%-${STAMP}`}`.catch(() => {})
  const subs = (await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${T} AND sub LIKE ${`wlocal_factcred-%-${STAMP}`}`).map((r) => r.sub)
  if (subs.length) {
    await deleteTuples(fgaClient, memberTuples(T, subs)).catch(() => {})
    await unseatMembers(admin, T, subs).catch(() => {})
  }
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('credential removal deletes factors', () => {
  it('removing the password removes them', async () => {
    const sub = await member('pw')
    // Give the member another sign-in method, or the route refuses to remove their last one.
    await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
                VALUES (${T}, ${`factcred-conn-${STAMP}`}, ${`factcred-ext-${STAMP}`}, ${sub})`
    expect(await factorCount(sub), 'fixture has a factor').toBe(1)
    const res = await call('DELETE', `/members/${encodeURIComponent(sub)}/password-setup`)
    expect(res.statusCode, `removal failed :: ${res.body}`).toBeLessThan(400)
    expect(await factorCount(sub), 'a factor outlived the credential it guarded').toBe(0)
  }, 180_000)

  it('removing the member removes them', async () => {
    const sub = await member('del')
    expect(await factorCount(sub)).toBe(1)
    const res = await call('DELETE', `/members/${encodeURIComponent(sub)}`)
    expect(res.statusCode, `removal failed :: ${res.body}`).toBeLessThan(400)
    expect(await factorCount(sub), 'a factor outlived its member').toBe(0)
  }, 180_000)
})

describe("SCIM suspension keeps factors", () => {
  it('keeps factors while suspended and after reactivation', async () => {
    const sub = await member('scim')
    await suspendMember({ db, fga: fgaClient }, { id: T, plan: 'business' }, sub, { reason: 'scim', actor: 'system' })
    expect(await factorCount(sub), 'suspension removed the factor').toBe(1)

    await reactivateMember({ db, fga: fgaClient }, { id: T, plan: 'business', seatQuantity: null }, sub, { allow: ['scim'], actor: 'system' })
    expect(await factorCount(sub), 'factor missing after reactivation').toBe(1)
  }, 180_000)
})

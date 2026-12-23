// An invite (password or OIDC) for an address a member already holds is refused at issue or
// acceptance, so no second member, seat or FGA tuple is created. Member counts are asserted.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createInvite, acceptInvite } from '../auth/invites.js'
import { acceptLocalWithCode, closeTestValkey } from './helpers/invite-address-code.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const PASSWORD = 'duplicate-member-passphrase-1'

let app: FastifyInstance
let db: TenantDb
const emails: string[] = []
const subs: string[] = []

const email = (n: string) => { const e = `dupinvite-${n}-${STAMP}@e2e.test`; emails.push(e); return e }
const setLocalLogin = (on: boolean) =>
  db.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, ${on})
         ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = ${on}`
const makeInvite = (addr: string) =>
  createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: addr, role: 'member', kind: 'local', seatQuantity: null })
const membersWith = async (addr: string): Promise<number> =>
  Number((await adminPool<{ n: string }[]>`
    SELECT count(*) AS n FROM members WHERE tenant_id = ${TENANT} AND lower(email) = ${addr.toLowerCase()}`)[0]!.n)

/** An existing member who did not arrive by password invite (as via SCIM or OIDC). */
let seated = 0
const seatMember = async (addr: string): Promise<string> => {
  // A counter, because deriving the sub from the address could collide for same-length addresses.
  const sub = `dup-existing-${STAMP}-${++seated}`
  subs.push(sub)
  await adminPool`INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${sub}, ${addr}, 'member')
                  ON CONFLICT (tenant_id, sub) DO NOTHING`
  return sub
}

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  await setLocalLogin(true)
}, 120_000)

afterAll(async () => {
  await setLocalLogin(false).catch(() => {})
  for (const e of emails) {
    const creds = await adminPool<{ member_sub: string }[]>`SELECT member_sub FROM local_credentials WHERE identifier = ${e}`
    for (const { member_sub } of creds) {
      await adminPool`DELETE FROM local_credentials WHERE member_sub = ${member_sub}`.catch(() => {})
      await adminPool`DELETE FROM members WHERE sub = ${member_sub}`.catch(() => {})
    }
    await adminPool`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email = ${e}`.catch(() => {})
    await adminPool`DELETE FROM members WHERE tenant_id = ${TENANT} AND lower(email) = ${e.toLowerCase()}`.catch(() => {})
  }
  await closeTestValkey()
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('an invite to an existing member is refused and never seats them twice', () => {
  it('refused at issue with a reason an admin can read', async () => {
    const addr = email('issue')
    await seatMember(addr)
    await expect(makeInvite(addr)).rejects.toMatchObject({ statusCode: 400, code: 'already_member' })
    const err = await makeInvite(addr).catch((e: Error) => e)
    expect((err as Error).message, 'the error says why').toMatch(/already belongs to a member/i)
    expect(await membersWith(addr), 'and nobody was added').toBe(1)
  }, 120_000)

  it('the same address in a different case is the same person', async () => {
    // Acceptance lower-cases the identifier, so the comparison must too.
    const addr = email('case')
    await seatMember(addr.toUpperCase())
    await expect(makeInvite(addr.toLowerCase())).rejects.toMatchObject({ statusCode: 400, code: 'already_member' })
  }, 120_000)

  it('an invite issued before they joined does not seat them again when accepted', async () => {
    // The link is valid when issued and the person joins by another route before accepting.
    const addr = email('race')
    const { token } = await makeInvite(addr) // free at this point
    await seatMember(addr) // joins via SCIM or a first OIDC sign-in
    const before = await membersWith(addr)
    expect(before, 'one of them so far').toBe(1)

    const result = await acceptLocalWithCode({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, token, PASSWORD)
    expect(result.ok, 'same answer as an expired or consumed link').toBe(false)
    expect(await membersWith(addr), 'and no second member was created').toBe(1)
    const creds = await adminPool`SELECT 1 FROM local_credentials WHERE identifier = ${addr.toLowerCase()}`
    expect(creds.length, 'no credential was left behind for a member that does not exist').toBe(0)
  }, 120_000)

  it('an address nobody holds still works', async () => {
    const addr = email('fresh')
    const { token } = await makeInvite(addr)
    const result = await acceptLocalWithCode({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, token, PASSWORD)
    expect(result.ok, 'a genuine invite is unaffected').toBe(true)
    expect(await membersWith(addr)).toBe(1)
  }, 120_000)
})

// Accepting an OIDC invite must not seat a second person either. That path relies on
// `enrolUnderSeatCap`. The password-invite checks above do not cover it.
describe('an OIDC invite acceptance never seats a second person for a held address', () => {
  const makeOidcInvite = (addr: string) =>
    createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: addr, role: 'member', seatQuantity: null }) // kind defaults to 'oidc'

  it('accepting an OIDC invite for a held address returns false, like a bad token', async () => {
    const addr = email('oidc-race')
    const { token } = await makeOidcInvite(addr) // free at this point: issuing an OIDC invite asks nothing
    await seatMember(addr) // joins via SCIM or another sign-in first
    expect(await membersWith(addr), 'one of them so far').toBe(1)

    const oidcSub = `dupinvite-oidc-${STAMP}`
    subs.push(oidcSub)
    const ok = await acceptInvite({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, token, { sub: oidcSub, email: addr, emailVerified: true })
    expect(ok, 'same answer as an expired or consumed token').toBe(false)
    expect(await membersWith(addr), 'and no second member was created').toBe(1)
    expect((await adminPool`SELECT 1 FROM members WHERE tenant_id = ${TENANT} AND sub = ${oidcSub}`).length,
      'nothing was seated for the accepting identity').toBe(0)
  }, 120_000)

  it('an OIDC invite for an unheld address still works', async () => {
    const addr = email('oidc-fresh')
    const { token } = await makeOidcInvite(addr)
    const oidcSub = `dupinvite-oidc-fresh-${STAMP}`
    subs.push(oidcSub)
    const ok = await acceptInvite({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, token, { sub: oidcSub, email: addr, emailVerified: true })
    expect(ok, 'a genuine invite is unaffected').toBe(true)
    expect(await membersWith(addr)).toBe(1)
  }, 120_000)
})

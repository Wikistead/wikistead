// members.groups is the union of each connection's group slice (member_connection_groups), and revoking a
// connection's trust_groups removes its slice immediately.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import IORedis from 'ioredis'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { buildApp } from '../app.js'
import type { FastifyInstance } from 'fastify'
import { establishMemberSession } from '../auth/session.js'
import { groupFgaId, revokeConnectionGroups } from '../auth/group-sync.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const valkey = new IORedis(TEST_VALKEY_URL)
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)

let tenant: PrivateTenant
let db: TenantDb
let app: FastifyInstance

const asTenant = (t: PrivateTenant): Tenant => ({ id: t.id, slug: t.slug, plan: 'business', isolation: 'logical' }) as Tenant
const deps = () => ({ db, fga: fgaClient, valkey })
const MEMBER = `gunion-member-${STAMP}`
const CONN_A = `conn-a-${STAMP}`
const CONN_B = `conn-b-${STAMP}`
const ENG = `gunion-eng-${STAMP}`
const SALES = `gunion-sales-${STAMP}`

const inGroup = async (sub: string, g: string) =>
  (await fgaClient.check({ user: `user:${sub}`, relation: 'member', object: `group:${groupFgaId(tenant.id, g)}` })).allowed === true
const groupsOf = async (sub: string): Promise<string[]> => {
  const [row] = await admin<{ groups: string[] }[]>`SELECT groups FROM members WHERE tenant_id = ${tenant.id} AND sub = ${sub}`
  return [...(row?.groups ?? [])].sort()
}
const loginVia = (connectionId: string, groups: string[]) =>
  establishMemberSession(deps(), asTenant(tenant), { sub: MEMBER, groups }, { subMintedInternally: true, door: 'federated', connectionId })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = await privateTenant(admin, `gunion-${STAMP}`)
  db = await acquireTenantDb(asTenant(tenant))
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenant.id}, ${MEMBER}, ${`${MEMBER}@gunion.test`}, 'member')`
  const { writeTuples } = await import('@wikistead/authz')
  await writeTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${tenant.id}` }])
}, 60_000)

afterAll(async () => {
  await tenant?.dispose()
  await db?.release(); await app.close(); await admin.end(); await pool.end()
}, 60_000)

describe('members.groups is the union across connections', () => {
  it("a second connection's groups do not erase the first's", async () => {
    await loginVia(CONN_A, [ENG])
    expect(await groupsOf(MEMBER)).toEqual([ENG])
    expect(await inGroup(MEMBER, ENG)).toBe(true)

    // B asserts a different group, and the union keeps both.
    await loginVia(CONN_B, [SALES])
    expect(await groupsOf(MEMBER)).toEqual([ENG, SALES].sort())
    expect(await inGroup(MEMBER, ENG), 'A\'s grant must survive B\'s login').toBe(true)
    expect(await inGroup(MEMBER, SALES)).toBe(true)
  });

  it("a group dropped from one connection's claim leaves the others", async () => {
    // A no longer asserts ENG; SALES from B remains.
    await loginVia(CONN_A, []);
    expect(await groupsOf(MEMBER)).toEqual([SALES]);
    expect(await inGroup(MEMBER, ENG), 'ENG must leave the union once nobody asserts it').toBe(false);
    expect(await inGroup(MEMBER, SALES), 'SALES is unrelated to A\'s claim and must survive').toBe(true);
  });

  it('revoking trust_groups removes its groups without a login', async () => {
    // Re-assert ENG via A so there is something B's revoke must leave alone.
    await loginVia(CONN_A, [ENG]);
    expect(await groupsOf(MEMBER)).toEqual([ENG, SALES].sort());

    // The function PATCH /admin/connections/:id calls when trust_groups turns off, with no further login.
    await revokeConnectionGroups(db.sql, fgaClient, tenant.id, CONN_B);
    expect(await groupsOf(MEMBER)).toEqual([ENG]);
    expect(await inGroup(MEMBER, SALES), 'B\'s revoke must clear SALES without a login').toBe(false);
    expect(await inGroup(MEMBER, ENG), 'A was not revoked, so its grant remains').toBe(true);
  });
});

describe('PATCH /admin/connections/:id with trustGroups off', () => {
  const SUB = `gunion-patch-member-${STAMP}`
  const GROUP = `gunion-patch-grp-${STAMP}`
  let ptenant: PrivateTenant
  let pdb: TenantDb
  let connId: string

  beforeAll(async () => {
    ptenant = await privateTenant(admin, `gunionpatch-${STAMP}`)
    pdb = await acquireTenantDb({ id: ptenant.id, slug: ptenant.slug, plan: 'business', isolation: 'logical' } as Tenant)
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${ptenant.id}, ${SUB}, ${`${SUB}@gunionp.test`}, 'member')`
    const { writeTuples } = await import('@wikistead/authz')
    await writeTuples(fgaClient, [{ user: `user:${SUB}`, relation: 'member', object: `tenant:${ptenant.id}` }])
    const id = randomUUID()
    // A preset-less connection needs a label, or the PATCH route refuses it.
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled, trust_groups, label)
                VALUES (${id}, ${ptenant.id}, 'https://idp.gunionpatch.test', 'c', 'https://gunionpatch.test/auth/callback', TRUE, TRUE, 'gunion test IdP')`
    connId = id
    await establishMemberSession(
      { db: pdb, fga: fgaClient, valkey },
      { id: ptenant.id, plan: 'business', seatQuantity: null },
      { sub: SUB, groups: [GROUP] },
      { subMintedInternally: true, door: 'federated', connectionId: connId },
    )
  }, 60_000)

  afterAll(async () => { await ptenant?.dispose(); await pdb?.release() }, 60_000)

  it('clears the group immediately', async () => {
    expect((await admin<{ groups: string[] }[]>`SELECT groups FROM members WHERE tenant_id = ${ptenant.id} AND sub = ${SUB}`)[0]?.groups)
      .toEqual([GROUP])
    expect((await fgaClient.check({ user: `user:${SUB}`, relation: 'member', object: `group:${groupFgaId(ptenant.id, GROUP)}` })).allowed).toBe(true)

    const res = await app.inject({
      method: 'PATCH', url: `/admin/connections/${connId}`, headers: ptenant.H,
      payload: { trustGroups: false },
    })
    expect(res.statusCode, res.body).toBe(204)

    expect((await admin<{ groups: string[] }[]>`SELECT groups FROM members WHERE tenant_id = ${ptenant.id} AND sub = ${SUB}`)[0]?.groups)
      .toEqual([])
    expect((await fgaClient.check({ user: `user:${SUB}`, relation: 'member', object: `group:${groupFgaId(ptenant.id, GROUP)}` })).allowed, 'the PATCH alone clears it').toBe(false)
  });
});

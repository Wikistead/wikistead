// Who may mint API keys (the `issueApiKeys` capability / `api_key_issue` FGA relation) and whose keys
// a caller can see, over HTTP against real Postgres and OpenFGA.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, deleteTuples, writeTuples } from '@wikistead/authz'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const MEMBER = 'akissue-member'
const OTHER = 'akissue-other'

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
const sids: Record<string, string> = {}

const H = (who: 'admin' | 'member' | 'other') =>
  who === 'admin'
    ? { host: 'dev.localhost', authorization: 'Bearer dev-token' }
    : { host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${sids[who]}` }

const mint = (who: 'admin' | 'member' | 'other', name: string) =>
  app.inject({ method: 'POST', url: '/api-keys', headers: H(who), payload: { name } })

// The two tuples that let a member issue keys, as the server writes them.
const memberUserset = () => ({ user: `tenant:${tenant.id}#member`, relation: 'api_key_issue', object: `tenant:${tenant.id}` })
// What a custom tenant role with `issueApiKeys` expands to for one person (roles.ts expansionTuples).
const userLeaf = (sub: string) => ({ user: `user:${sub}`, relation: 'api_key_issue', object: `tenant:${tenant.id}` })

// The member toggle through its real endpoint (the Roles tab's built-in `member` capability).
const setMemberToggle = (on: boolean, who: 'admin' | 'member' = 'admin') =>
  app.inject({ method: 'PATCH', url: '/admin/roles/tenant-defaults', headers: H(who), payload: { memberIssueApiKeys: on } })

// Delete one tuple per call: an FGA write is atomic, so one missing tuple would abort the whole batch.
async function clearIssuance() {
  for (const t of [memberUserset(), userLeaf(MEMBER), userLeaf(OTHER)]) {
    await deleteTuples(fgaClient, [t]).catch(() => {})
  }
}
// Writing an existing tuple is an FGA error, so ignore it.
async function grant(tuple: { user: string; relation: string; object: string }) {
  await writeTuples(fgaClient, [tuple]).catch(() => {})
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  await ensureMembers(tenant.id, [MEMBER, OTHER])
  await admin`INSERT INTO members (tenant_id, sub, role) VALUES (${tenant.id}, ${MEMBER}, 'member'), (${tenant.id}, ${OTHER}, 'member')
              ON CONFLICT (tenant_id, sub) DO NOTHING`
  for (const who of ['member', 'other'] as const) {
    sids[who] = await createSession(valkey, { tenantId: tenant.id, sub: who === 'member' ? MEMBER : OTHER, role: 'member' })
  }
}, 40_000)

afterAll(async () => {
  await clearIssuance()
  await admin`DELETE FROM api_keys WHERE tenant_id = ${tenant.id} AND owner_user_id IN (${MEMBER}, ${OTHER})`
  await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub IN (${MEMBER}, ${OTHER})`
  await deleteTuples(fgaClient, memberTuples(tenant.id, [MEMBER, OTHER])).catch(() => {})
  await db.release()
  await app.close()
  await valkey.quit()
  await admin.end()
  await pool.end()
})

// Every case starts from the default: admins only.
beforeEach(clearIssuance)

describe('the issue capability is the gate', () => {
  it('refuses members by default and still lets admins issue', async () => {
    const refused = await mint('member', 'akissue-should-not-exist')
    expect(refused.statusCode, 'refused by the server').toBe(403)
    expect((refused.json() as { code?: string }).code, 'error code').toBe('api_key_issue')
    const rows = await admin`SELECT id FROM api_keys WHERE tenant_id = ${tenant.id} AND name = 'akissue-should-not-exist'`
    expect(rows.length, 'no key row written').toBe(0)

    expect((await mint('admin', 'akissue-admin-key')).statusCode, "the model's `or admin` arm").toBe(201)
  })

  it('lets every member issue when the member toggle is on', async () => {
    expect((await setMemberToggle(true)).statusCode).toBe(200)
    expect((await mint('member', 'akissue-toggled-on')).statusCode).toBe(201)
    expect((await mint('other', 'akissue-toggled-on-other')).statusCode, 'applies to all members').toBe(201)

    expect((await setMemberToggle(false)).statusCode).toBe(200)
    expect((await mint('member', 'akissue-toggled-off')).statusCode, 'takes effect immediately').toBe(403)
  })

  it('lets a specifically granted member issue, but not their peer', async () => {
    await grant(userLeaf(MEMBER))
    expect((await mint('member', 'akissue-granted')).statusCode).toBe(201)
    expect((await mint('other', 'akissue-not-granted')).statusCode, 'the grant names one person').toBe(403)

    await deleteTuples(fgaClient, [userLeaf(MEMBER)])
    expect((await mint('member', 'akissue-revoked')).statusCode, 'revocation is live').toBe(403)
  })

  it('lets only admins change the member toggle', async () => {
    expect((await setMemberToggle(true, 'member')).statusCode, 'a member cannot grant themselves issuance').toBe(403)
    expect((await mint('member', 'akissue-self-granted')).statusCode, 'and is still refused').toBe(403)
  })

  // The endpoint carries two capabilities, and a patch naming one must not change the other.
  it('changing one member toggle leaves the other unchanged', async () => {
    const read = async () => (await app.inject({ method: 'GET', url: '/admin/roles/tenant-defaults', headers: H('admin') }))
      .json() as { member: { createSpaces: boolean; issueApiKeys: boolean } }
    const before = await read()

    expect((await setMemberToggle(true)).statusCode).toBe(200)
    expect((await read()).member.createSpaces, "issueApiKeys:true must not touch createSpaces").toBe(before.member.createSpaces)

    const flipCreate = await app.inject({
      method: 'PATCH', url: '/admin/roles/tenant-defaults', headers: H('admin'),
      payload: { memberCreateSpaces: !before.member.createSpaces },
    })
    expect(flipCreate.statusCode).toBe(200)
    expect((await read()).member.issueApiKeys, 'issueApiKeys unchanged').toBe(true)

    // Restore createSpaces for later suites.
    await app.inject({ method: 'PATCH', url: '/admin/roles/tenant-defaults', headers: H('admin'), payload: { memberCreateSpaces: before.member.createSpaces } })
  })

  it('rejects a body that names neither toggle, and a non-boolean', async () => {
    expect((await app.inject({ method: 'PATCH', url: '/admin/roles/tenant-defaults', headers: H('admin'), payload: {} })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PATCH', url: '/admin/roles/tenant-defaults', headers: H('admin'), payload: { memberIssueApiKeys: 'yes' } })).statusCode).toBe(400)
  })

  it('reports to the caller whether they may issue, matching the gate exactly', async () => {
    const canIssue = async (who: 'admin' | 'member') =>
      ((await app.inject({ method: 'GET', url: '/api-keys/policy', headers: H(who) })).json() as { canIssue: boolean }).canIssue
    expect(await canIssue('member'), 'default admin-only').toBe(false)
    expect(await canIssue('admin')).toBe(true)

    await setMemberToggle(true)
    expect(await canIssue('member'), 'follows the toggle').toBe(true)
  })
})

// The retired `api_key_issue_policy` enum: `members` (and NULL) became the member userset tuple;
// `admins_only` became no tuple.
describe('migration equivalence with the retired policy enum', () => {
  it("lets every member issue for a former 'members' tenant", async () => {
    await grant(memberUserset())
    expect((await mint('member', 'akissue-equiv-members')).statusCode).toBe(201)
    expect((await mint('admin', 'akissue-equiv-members-admin')).statusCode).toBe(201)
  })

  it("lets only admins issue for a former 'admins_only' tenant", async () => {
    expect((await mint('member', 'akissue-equiv-admins')).statusCode).toBe(403)
    expect((await mint('admin', 'akissue-equiv-admins-admin')).statusCode).toBe(201)
  })

  it('has dropped the retired enum column', async () => {
    const [col] = await admin<{ n: string }[]>`
      SELECT column_name AS n FROM information_schema.columns
      WHERE table_name = 'tenant_settings' AND column_name = 'api_key_issue_policy'`
    expect(col, 'dropped by migration 084').toBeUndefined()
  })
})

describe('whose keys a caller can see', () => {
  it("shows a member their own keys and nobody else's", async () => {
    await grant(memberUserset())
    await mint('member', 'akissue-mine')
    await mint('other', 'akissue-theirs')

    const mine = (await app.inject({ method: 'GET', url: '/api-keys/mine', headers: H('member') })).json() as { name: string }[]
    const names = mine.map((k) => k.name)
    expect(names).toContain('akissue-mine')
    expect(names, 'another member\'s key is hidden').not.toContain('akissue-theirs')
  })

  it('restricts the tenant-wide key list to admins', async () => {
    await grant(memberUserset())
    await mint('member', 'akissue-mine-b')
    const asMember = await app.inject({ method: 'GET', url: '/api-keys', headers: H('member') })
    expect(asMember.statusCode, 'a member cannot read the tenant-wide list').toBe(403)

    const asAdmin = await app.inject({ method: 'GET', url: '/api-keys', headers: H('admin') })
    expect(asAdmin.statusCode).toBe(200)
    expect((asAdmin.json() as { name: string }[]).map((k) => k.name)).toEqual(expect.arrayContaining(['akissue-mine-b']))
  })

  it('still lets only the owner revoke a key', async () => {
    await grant(memberUserset())
    const created = (await mint('member', 'akissue-revoke')).json() as { id: string }
    const byOther = await app.inject({ method: 'DELETE', url: `/api-keys/${created.id}`, headers: H('other') })
    expect(byOther.statusCode, '404 hides the key from other users').toBe(404)
    const byOwner = await app.inject({ method: 'DELETE', url: `/api-keys/${created.id}`, headers: H('member') })
    expect(byOwner.statusCode).toBe(204)
  })
})

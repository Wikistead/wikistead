import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { groupFgaId } from '../auth/group-sync.js'
import { buildApp } from '../app.js'
import { provisionTenant } from '../auth/provisioning.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { createApiKey } from '../routes/api-keys.js'
import { verifyApiKey } from '../api-key-auth.js'
import { mintRefreshFamily } from '../auth/mcp-oauth-refresh.js'
import { ensurePlatformDoor } from './helpers/invite-door.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)

const hasRel = async (user: string, relation: string, object: string) =>
  Boolean((await fgaClient.check({ user, relation, object })).allowed)

let app: FastifyInstance
let tenantId: string
let slug: string
let host: string
let adminSid: string
let plainSid: string

const cookie = (sid: string) => `${SESSION_COOKIE}=${sid}`

// Insert a member row + its FGA grants directly (test fixture).
async function seedMember(sub: string, role: 'admin' | 'member') {
  await admin`SELECT set_config('app.tenant_id', ${tenantId}, false)`
  await admin`INSERT INTO members (tenant_id, sub, role) VALUES (${tenantId}, ${sub}, ${role})
              ON CONFLICT (tenant_id, sub) DO UPDATE SET role = EXCLUDED.role`
  const tuples = [{ user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` }]
  if (role === 'admin') tuples.push({ user: `user:${sub}`, relation: 'admin', object: `tenant:${tenantId}` })
  await writeTuples(fgaClient, tuples)
}

beforeAll(async () => {
  slug = `p14mem-${Date.now().toString(36)}`
  host = `${slug}.localhost`
  ;({ tenantId } = await provisionTenant(fgaClient, { slug, admin: { sub: 'mem-admin', email: 'a@x.test' } }))
  await seedMember('mem-admin2', 'admin') // second admin so the guard has room
  await seedMember('mem-plain', 'member')

  app = await buildApp()
  await app.ready()
  adminSid = await createSession(valkey, { tenantId, sub: 'mem-admin', role: 'admin' })
  plainSid = await createSession(valkey, { tenantId, sub: 'mem-plain', role: 'member' })
}, 60_000)

afterAll(async () => {
  await app.close()
  for (const sub of ['mem-admin', 'mem-admin2', 'mem-plain', 'mem-victim', 'mem-audit', 'mem-keyed', 'mem-bystander']) {
    await deleteTuples(fgaClient, [
      { user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` },
      { user: `user:${sub}`, relation: 'admin', object: `tenant:${tenantId}` },
    ]).catch(() => {})
  }
  await admin`DELETE FROM invites WHERE tenant_id = ${tenantId}`.catch(() => {})
  // Member operations enqueue audit intents, which reference the tenant.
  await admin`DELETE FROM audit_log WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM audit_outbox WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await valkey.quit()
  await pool.end()
}, 60_000)

// ── a non-admin member cannot reach any management route ──
describe('admin authz matrix', () => {
  const reqs: [string, string][] = [
    ['GET', '/members'],
    ['GET', '/members/invites'],
    ['POST', '/members/invites'],
    ['PATCH', '/members/mem-admin2'],
    ['DELETE', '/members/mem-admin2'],
    ['DELETE', '/members/invites/some-id'],
  ]
  for (const [method, url] of reqs) {
    it(`rejects a non-admin with 403 on ${method} ${url}`, async () => {
      const res = await app.inject({ method: method as 'GET', url, headers: { host, cookie: cookie(plainSid) }, payload: { role: 'member' } })
      expect(res.statusCode).toBe(403)
    })
  }

  it('allows an admin to list members', async () => {
    const res = await app.inject({ method: 'GET', url: '/members', headers: { host, cookie: cookie(adminSid) } })
    expect(res.statusCode).toBe(200)
    const subs = (res.json().members as { sub: string }[]).map((m) => m.sub).sort()
    expect(subs).toEqual(['mem-admin', 'mem-admin2', 'mem-plain'])
  })
})

// ── avatar exposure: /auth/me returns display name and picture, never email.
// The admin-only /members list may include both. ──
describe('avatar identity exposure', () => {
  beforeAll(async () => {
    await admin`SELECT set_config('app.tenant_id', ${tenantId}, false)`
    await admin`UPDATE members SET display_name = 'Ada Lovelace', picture_url = 'https://idp.test/ada.png', email = 'ada@x.test' WHERE tenant_id = ${tenantId} AND sub = 'mem-admin'`
  })

  it('/auth/me returns sub + displayName + picture, but never email', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/me', headers: { host, cookie: cookie(adminSid) } })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.sub).toBe('mem-admin')
    expect(body.displayName).toBe('Ada Lovelace')
    expect(body.picture).toBe('https://idp.test/ada.png')
    expect(body).not.toHaveProperty('email')
    expect(JSON.stringify(body)).not.toContain('ada@x.test')
  })

  it('the admin /members list carries picture_url for avatars', async () => {
    const res = await app.inject({ method: 'GET', url: '/members', headers: { host, cookie: cookie(adminSid) } })
    expect(res.statusCode).toBe(200)
    const me = (res.json().members as { sub: string; pictureUrl: string | null }[]).find((m) => m.sub === 'mem-admin')
    expect(me?.pictureUrl).toBe('https://idp.test/ada.png')
  })
})

// ── invites via the admin API ──
describe('invite admin API', () => {
  // Issuing needs a sign-in method. Scoped here because the role-change tests below count them.
  let restoreDoor = () => {}
  beforeAll(() => { restoreDoor = ensurePlatformDoor() })
  afterAll(() => restoreDoor())
  it('creates an invite (returns the link), lists it, then revokes it', async () => {
    const create = await app.inject({
      method: 'POST', url: '/members/invites',
      headers: { host, cookie: cookie(adminSid) }, payload: { email: 'newbie@x.test', role: 'member' },
    })
    expect(create.statusCode).toBe(201)
    const body = create.json() as { inviteUrl: string; emailed: boolean }
    expect(body.inviteUrl).toMatch(/\/invite\?token=inv_/)
    expect(typeof body.emailed).toBe('boolean')

    const list = await app.inject({ method: 'GET', url: '/members/invites', headers: { host, cookie: cookie(adminSid) } })
    const invites = list.json().invites as { id: string; email: string }[]
    expect(invites.some((i) => i.email === 'newbie@x.test')).toBe(true)

    const id = invites.find((i) => i.email === 'newbie@x.test')!.id
    const del = await app.inject({ method: 'DELETE', url: `/members/invites/${id}`, headers: { host, cookie: cookie(adminSid) } })
    expect(del.statusCode).toBe(204)
    const after = await app.inject({ method: 'GET', url: '/members/invites', headers: { host, cookie: cookie(adminSid) } })
    expect((after.json().invites as unknown[]).length).toBe(0)
  })
})

// ── role changes and FGA tuple sync ──
describe('role change', () => {
  it('promotes a member to admin and demotes back, syncing the FGA admin tuple', async () => {
    const up = await app.inject({ method: 'PATCH', url: '/members/mem-plain', headers: { host, cookie: cookie(adminSid) }, payload: { role: 'admin' } })
    expect(up.statusCode).toBe(200)
    expect(await hasRel('user:mem-plain', 'admin', `tenant:${tenantId}`)).toBe(true)

    const down = await app.inject({ method: 'PATCH', url: '/members/mem-plain', headers: { host, cookie: cookie(adminSid) }, payload: { role: 'member' } })
    expect(down.statusCode).toBe(200)
    expect(await hasRel('user:mem-plain', 'admin', `tenant:${tenantId}`)).toBe(false)
    expect(await hasRel('user:mem-plain', 'member', `tenant:${tenantId}`)).toBe(true) // still a member
  })
})

// ── immediate session revocation on removal ─────────────────────────────────
describe('removal revokes sessions immediately', () => {
  it("deletes a removed member's live session (not at TTL)", async () => {
    await seedMember('mem-victim', 'member')
    const victimSid = await createSession(valkey, { tenantId, sub: 'mem-victim', role: 'member' })
    // Sanity: the victim can use their session.
    const before = await app.inject({ method: 'GET', url: '/auth/me', headers: { host, cookie: cookie(victimSid) } })
    expect(before.statusCode).toBe(200)

    const del = await app.inject({ method: 'DELETE', url: '/members/mem-victim', headers: { host, cookie: cookie(adminSid) } })
    expect(del.statusCode).toBe(204)

    // The session no longer authenticates.
    const after = await app.inject({ method: 'GET', url: '/auth/me', headers: { host, cookie: cookie(victimSid) } })
    expect(after.statusCode).toBe(401)
    expect(await hasRel('user:mem-victim', 'member', `tenant:${tenantId}`)).toBe(false)
  })

  // Leftover group tuples would keep granting access, and would make a later login of the same sub fail
  // on a duplicate FGA write.
  it('deletes the member group#member tuples on removal and rewrites them on re-registration', async () => {
    const sub = 'mem-grp'
    const groups = ['Engineering', 'Ops']
    const gTuple = (g: string) => ({ user: `user:${sub}`, relation: 'member', object: `group:${groupFgaId(tenantId, g)}` })
    await admin`SELECT set_config('app.tenant_id', ${tenantId}, false)`
    await admin`INSERT INTO members (tenant_id, sub, role, groups) VALUES (${tenantId}, ${sub}, 'member', ${groups})
                ON CONFLICT (tenant_id, sub) DO UPDATE SET role='member', groups=EXCLUDED.groups`
    await writeTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` }, ...groups.map(gTuple)])
    expect(await hasRel(`user:${sub}`, 'member', `group:${groupFgaId(tenantId, 'Engineering')}`)).toBe(true) // sanity

    const del = await app.inject({ method: 'DELETE', url: `/members/${sub}`, headers: { host, cookie: cookie(adminSid) } })
    expect(del.statusCode).toBe(204)

    // The group tuples are gone.
    for (const g of groups) expect(await hasRel(`user:${sub}`, 'member', `group:${groupFgaId(tenantId, g)}`)).toBe(false)
    expect(await hasRel(`user:${sub}`, 'member', `tenant:${tenantId}`)).toBe(false)

    // Re-registration can write the same tuples again.
    await expect(writeTuples(fgaClient, groups.map(gTuple))).resolves.toBeUndefined()
    await deleteTuples(fgaClient, groups.map(gTuple)).catch(() => {}) // cleanup
  })

  // Removal also sweeps direct space and page grants, only in this tenant, and keeps `restricted` denies.
  it('sweeps direct space and page grants on removal, in this tenant only, and keeps denies', async () => {
    const sub = 'mem-direct'
    await seedMember(sub, 'member')
    await admin`SELECT set_config('app.tenant_id', ${tenantId}, false)`
    // Fresh rows every run, since each run has a new tenant id.
    await admin`DELETE FROM pages WHERE id = 'membersweep-page'`
    await admin`DELETE FROM spaces WHERE id = 'membersweep-space'`
    await admin`INSERT INTO spaces (id, tenant_id, name) VALUES ('membersweep-space', ${tenantId}, 'membersweep')`
    await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at)
                VALUES ('membersweep-page', ${tenantId}, 'membersweep-space', 'p', 'body', now())`
    const grants = [
      { user: `user:${sub}`, relation: 'editor_member', object: 'space:membersweep-space' },
      { user: `user:${sub}`, relation: 'view_direct', object: 'page:membersweep-page' },
      { user: `user:${sub}`, relation: 'moderate', object: 'page:membersweep-page' }, // moderate grants are swept too
    ]
    const restrictedDeny = { user: `user:${sub}`, relation: 'restricted', object: 'page:membersweep-page' }
    // The same sub on a resource another tenant owns must not be touched.
    const foreignGrant = { user: `user:${sub}`, relation: 'view_direct', object: 'page:grantsweep-foreign' }
    // An aborted earlier run may have left these tuples.
    for (const t of [...grants, restrictedDeny, foreignGrant]) await deleteTuples(fgaClient, [t]).catch(() => {})
    await writeTuples(fgaClient, [...grants, restrictedDeny, foreignGrant])

    const del = await app.inject({ method: 'DELETE', url: `/members/${sub}`, headers: { host, cookie: cookie(adminSid) } })
    expect(del.statusCode).toBe(204)

    for (const g of grants) expect(await hasRel(g.user, g.relation, g.object)).toBe(false) // grants swept
    expect(await hasRel(restrictedDeny.user, 'restricted', restrictedDeny.object)).toBe(true) // deny kept
    expect(await hasRel(foreignGrant.user, 'view_direct', foreignGrant.object)).toBe(true) // other tenant untouched

    await deleteTuples(fgaClient, [restrictedDeny, foreignGrant]).catch(() => {}) // cleanup
    await admin`DELETE FROM pages WHERE id = 'membersweep-page'`.catch(() => {})
    await admin`DELETE FROM spaces WHERE id = 'membersweep-space'`.catch(() => {})
  })
})

// ── last-admin lockout guard (run last: it demotes the spare admin) ──────────
describe('last-admin guard', () => {
  it('refuses to demote or remove the final admin', async () => {
    // Demote the spare admin → mem-admin is now the only admin.
    const demoteSpare = await app.inject({ method: 'PATCH', url: '/members/mem-admin2', headers: { host, cookie: cookie(adminSid) }, payload: { role: 'member' } })
    expect(demoteSpare.statusCode).toBe(200)

    const demoteLast = await app.inject({ method: 'PATCH', url: '/members/mem-admin', headers: { host, cookie: cookie(adminSid) }, payload: { role: 'member' } })
    expect(demoteLast.statusCode).toBe(409)

    const removeLast = await app.inject({ method: 'DELETE', url: '/members/mem-admin', headers: { host, cookie: cookie(adminSid) } })
    expect(removeLast.statusCode).toBe(409)
    // Still an admin (guard held).
    expect(await hasRel('user:mem-admin', 'admin', `tenant:${tenantId}`)).toBe(true)
  })
})

// ── removal sweeps the member's credentials ─────────────────────────────────
describe('member removal sweeps the credentials it must', () => {
  it('revokes the removed member\'s API keys and nobody else\'s', async () => {
    await seedMember('mem-keyed', 'member')
    await seedMember('mem-bystander', 'member')
    // Release the reserved connection, or pool.end() in afterAll hangs.
    const db = await acquireTenantDb({ id: tenantId, slug, plan: 'free', isolation: 'logical' } as never)
    let victim: Awaited<ReturnType<typeof createApiKey>>
    let bystander: Awaited<ReturnType<typeof createApiKey>>
    try {
      victim = await createApiKey(db, { tenantId, plan: 'free', ownerUserId: 'mem-keyed', name: 'victim key' })
      bystander = await createApiKey(db, { tenantId, plan: 'free', ownerUserId: 'mem-bystander', name: 'bystander key' })
    } finally {
      await db.release()
    }

    expect(await verifyApiKey(victim.plaintext, tenantId), 'the key works while the member exists').not.toBeNull()

    const res = await app.inject({ method: 'DELETE', url: '/members/mem-keyed', headers: { host, cookie: cookie(adminSid) } })
    expect(res.statusCode).toBe(204)

    expect(await verifyApiKey(victim.plaintext, tenantId), 'the removed member\'s key no longer authenticates').toBeNull()
    expect(await verifyApiKey(bystander.plaintext, tenantId), "another member's key is untouched").not.toBeNull()

    // revoked rows are kept so they stay auditable
    await admin`SELECT set_config('app.tenant_id', ${tenantId}, false)`
    const [row] = await admin<{ revoked_at: Date | null }[]>`SELECT revoked_at FROM api_keys WHERE id = ${victim.id}`
    expect(row?.revoked_at, 'the key row survives, marked revoked').not.toBeNull()

    // removing a member with no live keys is a no-op (no double-revoke, no error)
    const again = await app.inject({ method: 'DELETE', url: '/members/mem-bystander', headers: { host, cookie: cookie(adminSid) } })
    expect(again.statusCode).toBe(204)
  })

  // The same sub can exist in two tenants, so the sweep must be tenant-scoped.
  it('scopes revocation on removal to the tenant, so the same sub keeps its key elsewhere', async () => {
    const otherSlug = `p14mem2-${Date.now().toString(36)}`
    const { tenantId: otherId } = await provisionTenant(fgaClient, { slug: otherSlug, admin: { sub: 'mem-other-admin' } })
    await admin`SELECT set_config('app.tenant_id', ${otherId}, false)`
    await admin`INSERT INTO members (tenant_id, sub, role) VALUES (${otherId}, 'mem-shared', 'member')
                ON CONFLICT (tenant_id, sub) DO NOTHING`
    await writeTuples(fgaClient, [{ user: 'user:mem-shared', relation: 'member', object: `tenant:${otherId}` }])
    await seedMember('mem-shared', 'member') // and in this tenant

    const here = await acquireTenantDb({ id: tenantId, slug, plan: 'free', isolation: 'logical' } as never)
    const there = await acquireTenantDb({ id: otherId, slug: otherSlug, plan: 'free', isolation: 'logical' } as never)
    let keyHere: Awaited<ReturnType<typeof createApiKey>>
    let keyThere: Awaited<ReturnType<typeof createApiKey>>
    try {
      keyHere = await createApiKey(here, { tenantId, plan: 'free', ownerUserId: 'mem-shared', name: 'here' })
      keyThere = await createApiKey(there, { tenantId: otherId, plan: 'free', ownerUserId: 'mem-shared', name: 'there' })
    } finally {
      await here.release()
      await there.release()
    }

    const res = await app.inject({ method: 'DELETE', url: '/members/mem-shared', headers: { host, cookie: cookie(adminSid) } })
    expect(res.statusCode).toBe(204)
    expect(await verifyApiKey(keyHere.plaintext, tenantId), 'the removing tenant\'s key is revoked').toBeNull()
    expect(await verifyApiKey(keyThere.plaintext, otherId), "the other tenant's key for the same sub survives").not.toBeNull()

    await deleteTuples(fgaClient, [{ user: 'user:mem-shared', relation: 'member', object: `tenant:${otherId}` }]).catch(() => {})
  }, 60_000)

  // The sweep also revokes MCP OAuth refresh tokens.
  it('removal revokes the member\'s MCP OAuth refresh token too', async () => {
    await seedMember('mem-mcp-refresh', 'member')
    const mdb = await acquireTenantDb({ id: tenantId, slug, plan: 'free', isolation: 'logical' } as never)
    let refreshToken: string
    try {
      refreshToken = (await mintRefreshFamily(mdb, tenantId, 2_592_000, {
        sub: 'mem-mcp-refresh', clientId: 'mcp_x', scopes: ['read', 'write'], groups: [],
      })).refreshToken
    } finally {
      await mdb.release()
    }

    const res = await app.inject({ method: 'DELETE', url: '/members/mem-mcp-refresh', headers: { host, cookie: cookie(adminSid) } })
    expect(res.statusCode).toBe(204)

    await admin`SELECT set_config('app.tenant_id', ${tenantId}, false)`
    const [row] = await admin<{ revoked_at: Date | null }[]>`
      SELECT revoked_at FROM mcp_oauth_refresh_tokens WHERE tenant_id = ${tenantId} AND sub = 'mem-mcp-refresh'`
    expect(row?.revoked_at, 'refresh token is revoked, not deleted').not.toBeNull()
    void refreshToken // minted only to prove a real row existed before removal. Redemption is covered in mcp-oauth-token.test.ts
  })
})

// ── the list carries each row's status: password, origin, suspended ──
// Real rows, read back through the route.
describe('member status columns', () => {
  it('reports has_password / identity_source / deactivated_at from real rows', async () => {
    await admin`SELECT set_config('app.tenant_id', ${tenantId}, false)`
    // a local password user (the CHECK demands the reserved wlocal_ prefix) + a suspended member
    await admin`INSERT INTO members (tenant_id, sub, role, identity_source) VALUES
      (${tenantId}, 'wlocal_status', 'member', 'local') ON CONFLICT (tenant_id, sub) DO NOTHING`
    await admin`INSERT INTO members (tenant_id, sub, role, deactivated_at) VALUES
      (${tenantId}, 'mem-suspended-status', 'member', now()) ON CONFLICT (tenant_id, sub) DO NOTHING`
    await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
      VALUES (${tenantId}, 'wlocal_status', 'status@x.test', 'scrypt$unusable-fixture-hash')
      ON CONFLICT (tenant_id, member_sub) DO NOTHING`

    const res = await app.inject({ method: 'GET', url: '/members', headers: { host, cookie: cookie(adminSid) } })
    expect(res.statusCode).toBe(200)
    const members = res.json().members as { sub: string; identitySource: string; hasPassword: boolean; deactivatedAt: string | null }[]

    const local = members.find((m) => m.sub === 'wlocal_status')
    expect(local, 'the local user is listed').toBeTruthy()
    expect(local!.identitySource).toBe('local')
    expect(local!.hasPassword, 'a credential row reads back as hasPassword').toBe(true)
    expect(local!.deactivatedAt).toBeNull()

    const suspended = members.find((m) => m.sub === 'mem-suspended-status')!
    expect(suspended.identitySource, "083's default: every pre-local member is IdP-born").toBe('oidc')
    expect(suspended.hasPassword).toBe(false)
    expect(suspended.deactivatedAt, 'a frozen member says so instead of looking alive').not.toBeNull()

    // the join is a left join: members without a credential still list, with the flag set to false
    const adminRow = members.find((m) => m.sub === 'mem-admin')!
    expect(adminRow.hasPassword).toBe(false)
  })
})

// ── an admin can issue a reset link to a member who already has a password ──
// Email alone would be the only delivery route, and under `sso_required` the password is the way in.
describe('grants and re-issues the password entrance', () => {
  it('mints for a member with no credential, and again for one who has it', async () => {
    const { mintPasswordSetup } = await import('../auth/password-reset.js')
    const db = await acquireTenantDb({ id: tenantId, slug, plan: 'business', isolation: 'logical' } as never)
    try {
      await admin`SELECT set_config('app.tenant_id', ${tenantId}, false)`
      // password sign-in is what the invite uses, and this tenant has no prefs row yet
      await admin`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${tenantId}, true)
                  ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = true`
      const sub = `wlocal_reissue-${Date.now().toString(36)}`
      await admin`INSERT INTO members (tenant_id, sub, role, email, identity_source)
                  VALUES (${tenantId}, ${sub}, 'member', ${`${sub}@x.test`}, 'local')`

      const first = await mintPasswordSetup(db, sub)
      expect(first, 'a member with no credential gets one').toBeTruthy()
      expect(first!.reissue, 'and it is reported as a grant').toBe(false)

      // now they actually hold one
      await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                  VALUES (${tenantId}, ${sub}, ${`${sub}@x.test`}, 'scrypt$unusable-fixture')`

      const second = await mintPasswordSetup(db, sub)
      expect(second, 'break-glass link still issued').toBeTruthy()
      expect(second!.reissue, 'and it says which errand it was').toBe(true)
      expect(second!.token, 'the same pwr_ token family, not a second mechanism').toMatch(/^pwr_/)
      expect(second!.token).not.toBe(first!.token)

      // another member's address is still a collision
      const other = `wlocal_other-${Date.now().toString(36)}`
      await admin`INSERT INTO members (tenant_id, sub, role, email, identity_source)
                  VALUES (${tenantId}, ${other}, 'member', ${`${sub}@x.test`}, 'local')`
      expect(await mintPasswordSetup(db, other), "another member's sign-in name is still refused").toBeNull()

      await admin`DELETE FROM password_resets WHERE member_sub IN (${sub}, ${other})`
      await admin`DELETE FROM local_credentials WHERE member_sub = ${sub}`
      await admin`DELETE FROM members WHERE sub IN (${sub}, ${other})`
      await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${tenantId}`
    } finally {
      await db.release()
    }
  }, 60_000)
})

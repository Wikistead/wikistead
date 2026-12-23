import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples, check } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { normalizeGuestLimit, MAX_GUEST_LIMIT, MAX_GUEST_ATTACH_BYTES } from '../routes/abuse-config.js'
import { guestPublishRateAllowed, guestAttachRateAllowed, guestAttachMaxBytes } from '../abuse-rate.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createPage, publishPage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const tag = Date.now().toString(36)
const UNLIMITED = {
  publishPerLink: null, publishPerSession: null,
  searchPerLink: null, searchPerSession: null,
  createPagePerLink: null, createPagePerSession: null,
  attachPerLink: null, attachPerSession: null,
  connectPerLink: null, connectPerSession: null,
  attachMaxBytes: null,
}

let app: FastifyInstance
let a: PrivateTenant
let b: PrivateTenant
let dbA: TenantDb

beforeAll(async () => {
  a = await privateTenant(admin, 'tgl1')
  b = await privateTenant(admin, 'tgl2')
  dbA = await acquireTenantDb(asTenant(a.id))
  app = await buildApp(); await app.ready()
}, 30_000)
afterAll(async () => {
  await app.close(); await dbA.release(); await valkey.quit()
  await a.dispose().catch(() => {}); await b.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 30_000)

const get = (t: PrivateTenant, auth: Record<string, string>) =>
  app.inject({ method: 'GET', url: '/admin/guest-limits', headers: { host: t.H.host, ...auth } })
const patch = (t: PrivateTenant, body: unknown, auth: Record<string, string>) =>
  app.inject({ method: 'PATCH', url: '/admin/guest-limits', headers: { host: t.H.host, 'content-type': 'application/json', ...auth }, payload: JSON.stringify(body) })
const dev = (t: PrivateTenant) => ({ authorization: t.AUTH.authorization }) // dev-user administers both private tenants

describe('normalizeGuestLimit', () => {
  it('keeps a positive whole number within the cap, else NULL (unlimited)', () => {
    expect(normalizeGuestLimit(1)).toBe(1)
    expect(normalizeGuestLimit(120)).toBe(120)
    expect(normalizeGuestLimit(MAX_GUEST_LIMIT)).toBe(MAX_GUEST_LIMIT)
    expect(normalizeGuestLimit(MAX_GUEST_LIMIT + 1)).toBeNull()
    expect(normalizeGuestLimit(0)).toBeNull() // a 0 cap would refuse every guest request
    expect(normalizeGuestLimit(-5)).toBeNull()
    expect(normalizeGuestLimit(2.5)).toBeNull()
    expect(normalizeGuestLimit('10')).toBeNull()
    expect(normalizeGuestLimit(Number.NaN)).toBeNull()
    expect(normalizeGuestLimit(null)).toBeNull()
    expect(normalizeGuestLimit(5 * 1024 ** 3, MAX_GUEST_ATTACH_BYTES)).toBe(5 * 1024 ** 3)
    expect(normalizeGuestLimit(5 * 1024 ** 3)).toBeNull() // bytes only pass under the size ceiling
  })
})

describe('GET/PATCH /admin/guest-limits', () => {
  it('defaults to unlimited and names the counting window', async () => {
    const r = await get(a, dev(a))
    expect(r.statusCode).toBe(200)
    expect(r.json().limits).toEqual(UNLIMITED)
    expect(typeof r.json().windowSeconds).toBe('number')
    expect(r.json().windowSeconds).toBeGreaterThan(0)
  })

  it('an admin saves caps, a partial PATCH keeps the rest, null clears one', async () => {
    const r = await patch(a, { publishPerLink: 30, createPagePerSession: 5 }, dev(a))
    expect(r.statusCode).toBe(200)
    expect(r.json().limits).toEqual({ ...UNLIMITED, publishPerLink: 30, createPagePerSession: 5 })
    expect((await get(a, dev(a))).json().limits).toEqual({ ...UNLIMITED, publishPerLink: 30, createPagePerSession: 5 })

    // absent keys are untouched and an explicit null clears
    const r2 = await patch(a, { searchPerSession: 7, createPagePerSession: null }, dev(a))
    expect(r2.json().limits).toEqual({ ...UNLIMITED, publishPerLink: 30, searchPerSession: 7 })
    const [row] = await admin<{ abuse_publish_rate_link_max: number | null; abuse_search_rate_session_max: number | null; abuse_create_page_session_max: number | null }[]>`
      SELECT abuse_publish_rate_link_max, abuse_search_rate_session_max, abuse_create_page_session_max FROM tenant_settings WHERE tenant_id = ${a.id}`
    expect(row).toEqual({ abuse_publish_rate_link_max: 30, abuse_search_rate_session_max: 7, abuse_create_page_session_max: null })
  })

  it('an invalid value is refused with 400 invalid_guest_limit, never stored as unlimited', async () => {
    await patch(a, { publishPerLink: 30, attachMaxBytes: 1024 }, dev(a))
    const before = (await get(a, dev(a))).json().limits
    const bad: unknown[] = [
      { publishPerLink: '10' }, { publishPerLink: 0 }, { publishPerLink: -1 }, { publishPerLink: 2.5 },
      { publishPerLink: MAX_GUEST_LIMIT + 1 }, { attachMaxBytes: MAX_GUEST_ATTACH_BYTES + 1 },
      { publishPerLink: true }, { publishPerLink: {} },
      // One bad key refuses the whole PATCH.
      { searchPerLink: 9, connectPerLink: 'lots' },
      [], 'nope',
    ]
    for (const body of bad) {
      const r = await patch(a, body, dev(a))
      expect(r.statusCode, JSON.stringify(body)).toBe(400)
      expect(r.json().code, JSON.stringify(body)).toBe('invalid_guest_limit')
    }
    expect((await get(a, dev(a))).json().limits, 'a refused PATCH wrote something').toEqual(before)
    // An explicit null still clears a cap.
    expect((await patch(a, { publishPerLink: null, attachMaxBytes: null }, dev(a))).json().limits).toMatchObject({ publishPerLink: null, attachMaxBytes: null })
  })

  it('the saved cap is the one the guest publish limiter enforces', async () => {
    await patch(a, { publishPerLink: 2 }, dev(a))
    const id = { tenantId: a.id, shareLinkId: `gl-link-${tag}` }
    await valkey.del(`rl:abuse:pub:link:${a.id}:${id.shareLinkId}`)
    expect(await guestPublishRateAllowed(valkey, dbA, id)).toBe(true)
    expect(await guestPublishRateAllowed(valkey, dbA, id)).toBe(true)
    expect(await guestPublishRateAllowed(valkey, dbA, id)).toBe(false)
    await valkey.del(`rl:abuse:pub:link:${a.id}:${id.shareLinkId}`)
  })

  it('attachment and collab-connect caps round-trip into the columns their enforcers read', async () => {
    const big = 5 * 1024 ** 3 // above 2^31: the BIGINT column must keep it exact and return a number
    const r = await patch(a, { attachPerLink: 4, attachPerSession: 2, connectPerLink: 50, connectPerSession: 10, attachMaxBytes: big }, dev(a))
    expect(r.statusCode).toBe(200)
    expect(r.json().limits).toMatchObject({ attachPerLink: 4, attachPerSession: 2, connectPerLink: 50, connectPerSession: 10, attachMaxBytes: big })
    expect((await get(a, dev(a))).json().limits.attachMaxBytes).toBe(big)
    // apps/collab reads these two columns itself (readConnectCaps)
    const [row] = await admin<{ abuse_connect_rate_link_max: number | null; abuse_connect_rate_session_max: number | null; abuse_attach_guest_max_bytes: string | null }[]>`
      SELECT abuse_connect_rate_link_max, abuse_connect_rate_session_max, abuse_attach_guest_max_bytes FROM tenant_settings WHERE tenant_id = ${a.id}`
    expect(row).toEqual({ abuse_connect_rate_link_max: 50, abuse_connect_rate_session_max: 10, abuse_attach_guest_max_bytes: String(big) })
    // the server-side enforcers read the saved values
    expect(await guestAttachMaxBytes(dbA, a.id)).toBe(big)
    const id = { tenantId: a.id, shareLinkId: `gl-attach-${tag}` }
    const key = `rl:abuse:attach:link:${a.id}:${id.shareLinkId}`
    await valkey.del(key)
    for (let i = 0; i < 4; i++) expect(await guestAttachRateAllowed(valkey, dbA, id)).toBe(true)
    expect(await guestAttachRateAllowed(valkey, dbA, id)).toBe(false)
    await valkey.del(key)
    // the size has its own ceiling (a byte count past the count ceiling is a valid size)
    expect((await patch(a, { attachMaxBytes: MAX_GUEST_ATTACH_BYTES }, dev(a))).statusCode).toBe(200)
    await patch(a, { attachPerLink: null, attachPerSession: null, connectPerLink: null, connectPerSession: null, attachMaxBytes: null }, dev(a))
  })

  it('a NON-admin member is 403 on both read and write, and nothing is written', async () => {
    const sub = `gl-member-${tag}`
    await ensureMembers(a.id, [sub])
    const sid = await createSession(valkey, { tenantId: a.id, sub })
    const cookie = { cookie: `${SESSION_COOKIE}=${sid}` }
    const before = (await get(a, dev(a))).json().limits
    expect((await get(a, cookie)).statusCode).toBe(403)
    expect((await patch(a, { publishPerLink: 1 }, cookie)).statusCode).toBe(403)
    expect((await get(a, dev(a))).json().limits).toEqual(before)
    await deleteTuples(fgaClient, memberTuples(a.id, [sub])).catch(() => {})
  })

  it('refuses a tenant A session on tenant B, and A\'s save never reaches B', async () => {
    const sub = `gl-a-admin-${tag}`
    const tuples = [
      { user: `user:${sub}`, relation: 'member', object: `tenant:${a.id}` },
      { user: `user:${sub}`, relation: 'admin', object: `tenant:${a.id}` },
    ]
    for (const t of tuples) await writeTuples(fgaClient, [t]).catch(() => {})
    const sid = await createSession(valkey, { tenantId: a.id, sub })
    const cookie = { cookie: `${SESSION_COOKIE}=${sid}` }
    try {
      // The A admin is an admin on A
      expect((await get(a, cookie)).statusCode).toBe(200)
      // and is refused on B, read and write.
      const rg = await get(b, cookie)
      const rp = await patch(b, { publishPerLink: 1 }, cookie)
      expect([401, 403, 404]).toContain(rg.statusCode)
      expect([401, 403, 404]).toContain(rp.statusCode)
      // A's own saves leave B unlimited (RLS-scoped upsert)
      await patch(a, { searchPerLink: 9 }, cookie)
      expect((await get(b, dev(b))).json().limits).toEqual(UNLIMITED)
      const [bRow] = await admin<{ n: string }[]>`SELECT count(*)::text AS n FROM tenant_settings WHERE tenant_id = ${b.id} AND abuse_publish_rate_link_max IS NOT NULL`
      expect(bRow!.n).toBe('0')
    } finally {
      for (const t of tuples) await deleteTuples(fgaClient, [t]).catch(() => {})
    }
  })
})

describe('GET /spaces/:spaceId/abuse-filter reports hasEditShareLink', () => {
  const H = () => a.H
  const read = async (spaceId: string) => {
    const r = await app.inject({ method: 'GET', url: `/spaces/${spaceId}/abuse-filter`, headers: a.AUTH })
    expect(r.statusCode).toBe(200)
    return r.json().hasEditShareLink as boolean | null
  }
  const mint = async (resource: { type: 'space' | 'page'; id: string }, capability: string, expiresInSeconds?: number) => {
    const r = await app.inject({ method: 'POST', url: '/share-links', headers: H(), payload: JSON.stringify({ resource, capability, ...(expiresInSeconds ? { expiresInSeconds } : {}) }) })
    expect(r.statusCode, r.body).toBe(201)
    return r.json().id as string
  }
  const revoke = async (id: string) => {
    expect((await app.inject({ method: 'DELETE', url: `/share-links/${id}`, headers: a.AUTH })).statusCode).toBe(204)
  }
  let spaceId: string
  beforeAll(async () => {
    spaceId = (await createSpace(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user', plan: 'business', name: `gl-space-${tag}` })).id
  })
  afterAll(async () => {
    await deleteSpace(dbA, fgaClient, new LogicalSearchDriver(), { tenantId: a.id, userId: 'dev-user', spaceId }).catch(() => {})
    await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
  })

  it('reports a space link true only for edit access and false again after revocation', async () => {
    expect(await read(spaceId)).toBe(false)
    const view = await mint({ type: 'space', id: spaceId }, 'view')
    expect(await read(spaceId), 'a view-only link does not open anonymous editing').toBe(false)
    const edit = await mint({ type: 'space', id: spaceId }, 'edit')
    expect(await read(spaceId)).toBe(true)
    await revoke(edit); await revoke(view)
    expect(await read(spaceId)).toBe(false)
  })

  it('reports a page link true on a reachable page and false once the page is trashed', async () => {
    const page = await createPage(dbA, fgaClient, new LogicalSearchDriver(), { tenantId: a.id, spaceId, userId: 'dev-user', title: `gl-page-${tag}` })
    await publishPage(dbA, fgaClient, new LogicalSearchDriver(), new LogicalStorageDriver(), { pageId: page.id, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    const link = await mint({ type: 'page', id: page.id }, 'edit')
    expect(await read(spaceId), 'an edit link on a page of the space counts').toBe(true)
    await admin`UPDATE pages SET deleted_at = now() WHERE id = ${page.id}`
    expect(await read(spaceId), 'a link on a trashed page reaches nothing').toBe(false)
    await admin`UPDATE pages SET deleted_at = NULL WHERE id = ${page.id}`
    await revoke(link)
    expect(await read(spaceId)).toBe(false)
  })

  it('a link whose row is live but whose grant OpenFGA no longer holds does not count', async () => {
    const link = await mint({ type: 'space', id: spaceId }, 'edit')
    expect(await read(spaceId)).toBe(true)
    // The row stays live while the authoritative grant is gone, as share-links.ts guards against.
    await deleteObjectTuples(fgaClient, `share_link:${link}`).catch(() => {})
    const tuples = await fgaClient.read({ object: `space:${spaceId}` })
    for (const t of tuples.tuples ?? []) if (t.key.user === `share_link:${link}`) await deleteTuples(fgaClient, [t.key])
    expect(await read(spaceId), 'the FGA grant is the authority, not the DB row').toBe(false)
    await revoke(link).catch(() => {})
  })

  it('an expired link does not count (DB expiry and the non_expired condition)', async () => {
    const link = await mint({ type: 'space', id: spaceId }, 'edit', 3600)
    expect(await read(spaceId)).toBe(true)
    // Expire only the row. The FGA condition is covered by the next case.
    await admin`UPDATE share_links SET expires_at = now() - interval '1 minute' WHERE id = ${link}`
    expect(await read(spaceId), 'an expired row is not a candidate').toBe(false)
    await admin`UPDATE share_links SET expires_at = now() + interval '1 hour' WHERE id = ${link}`
    await revoke(link)
  })

  it('an expired time-bounded grant does not count even if the row still looks live', async () => {
    const link = await mint({ type: 'space', id: spaceId }, 'edit', 1)
    await new Promise((r) => setTimeout(r, 2100))
    // Only the FGA non_expired condition now says expired.
    await admin`UPDATE share_links SET expires_at = now() + interval '1 hour' WHERE id = ${link}`
    expect(await read(spaceId), 'the non_expired condition must be evaluated with current_time').toBe(false)
    await revoke(link)
  })

  it('a page link on a draft counts when the guest can reach the draft', async () => {
    // A direct page edit link grants page#edit_direct, which the `published` gate does not cover, and
    // apps/collab admits the guest by the same check. Space links never reach drafts.
    const draft = await createPage(dbA, fgaClient, new LogicalSearchDriver(), { tenantId: a.id, spaceId, userId: 'dev-user', title: `gl-draft-${tag}` })
    const link = await mint({ type: 'page', id: draft.id }, 'edit')
    const reachable = await check(fgaClient, `share_link:${link}`, 'edit', { type: 'page', id: draft.id }, { current_time: new Date().toISOString() })
    expect(reachable, 'the collab join check admits this link').toBe(true)
    expect(await read(spaceId)).toBe(reachable)
    // Once the grant is gone the draft link does not count.
    for (const t of (await fgaClient.read({ object: `page:${draft.id}` })).tuples ?? []) {
      if (t.key.user === `share_link:${link}`) await deleteTuples(fgaClient, [t.key])
    }
    expect(await read(spaceId)).toBe(false)
    await revoke(link).catch(() => {})
  })
})

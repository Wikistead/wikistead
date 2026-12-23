// Per-space moderation policy = tenant baseline plus space additions. A space can never weaken the
// tenant settings (banned words are merged and the stricter shrink ratio wins). Pure tests cover the merge.
// Stack tests cover the moderate gate (moderator or manager) and that publish uses the merged policy.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createPage, publishPage } from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { resolveEffectiveAbusePolicy } from '../routes/abuse-config.js'
import type { Tenant } from '@wikistead/types'

// ── pure resolver ──
describe('resolveEffectiveAbusePolicy', () => {
  it('merges banned words from tenant and space', () => {
    const eff = resolveEffectiveAbusePolicy({ shrinkRatio: null, bannedWords: ['spam', 'scam'] }, { shrinkRatio: null, bannedWords: ['banana'] })
    expect(new Set(eff.bannedWords)).toEqual(new Set(['spam', 'scam', 'banana']))
  })
  it('keeps tenant banned words when the space list is empty', () => {
    const eff = resolveEffectiveAbusePolicy({ shrinkRatio: null, bannedWords: ['spam'] }, { shrinkRatio: null, bannedWords: [] })
    expect(eff.bannedWords).toContain('spam')
  })
  it('uses the stricter shrink ratio', () => {
    // tenant 0.5, space 0.1 (weaker): 0.5 applies
    expect(resolveEffectiveAbusePolicy({ shrinkRatio: 0.5, bannedWords: [] }, { shrinkRatio: 0.1, bannedWords: null }).shrinkRatio).toBe(0.5)
    // a stricter space value (0.8) applies
    expect(resolveEffectiveAbusePolicy({ shrinkRatio: 0.5, bannedWords: [] }, { shrinkRatio: 0.8, bannedWords: null }).shrinkRatio).toBe(0.8)
  })
  it('inherits null fields from the tenant, and is off when both are null', () => {
    expect(resolveEffectiveAbusePolicy({ shrinkRatio: 0.3, bannedWords: ['a'] }, { shrinkRatio: null, bannedWords: null }))
      .toEqual({ shrinkRatio: 0.3, bannedWords: ['a'] })
    expect(resolveEffectiveAbusePolicy({ shrinkRatio: null, bannedWords: [] }, { shrinkRatio: null, bannedWords: null }))
      .toEqual({ shrinkRatio: null, bannedWords: [] })
  })
  it('applies space settings when the tenant has none', () => {
    const eff = resolveEffectiveAbusePolicy({ shrinkRatio: null, bannedWords: [] }, { shrinkRatio: 0.2, bannedWords: ['x'] })
    expect(eff).toEqual({ shrinkRatio: 0.2, bannedWords: ['x'] })
  })
})

// ── real stack ──
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))
const tag = Date.now().toString(36)

let app: FastifyInstance
let db: TenantDb
let spaceId: string
// A private tenant: the second block writes the tenant settings directly, and other files running in
// parallel also change tenant_dev's row.
let pt: PrivateTenant
const pageIds: string[] = []
const MOD = `modabusepol-${tag}`
const MEMBER = `memberabusepol-${tag}`

beforeAll(async () => {
  await driver.ensureIndex(); await storage.ensureBucket()
  pt = await privateTenant(admin, 'tabusepol')
  // updateAbuseFilterConfig only UPDATEs, so the row must exist before the test below writes it.
  await admin`INSERT INTO tenant_settings (tenant_id) VALUES (${pt.id}) ON CONFLICT (tenant_id) DO NOTHING`
  db = await acquireTenantDb(asTenant(pt.id))
  app = await buildApp(); await app.ready()
  spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'free', name: `spaceabusepol-${tag}` })).id
  await ensureMembers(pt.id, [MOD, MEMBER])
  // MOD is a space moderator (not a manager). MEMBER has no space grant.
  await writeTuples(fgaClient, [{ user: `user:${MOD}`, relation: 'moderator', object: `space:${spaceId}` }])
}, 40_000)

afterEach(async () => {
  await admin`UPDATE tenant_settings SET abuse_shrink_ratio = NULL, abuse_banned_words = ${[] as string[]} WHERE tenant_id = ${pt.id}`.catch(() => {})
  await admin`UPDATE space_settings SET abuse_shrink_ratio = NULL, abuse_banned_words = NULL WHERE space_id = ${spaceId}`.catch(() => {})
})

afterAll(async () => {
  for (const id of pageIds) await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
  await deleteTuples(fgaClient, [{ user: `user:${MOD}`, relation: 'moderator', object: `space:${spaceId}` }]).catch(() => {})
  await deleteTuples(fgaClient, memberTuples(pt.id, [MOD, MEMBER])).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await app.close(); await db.release(); await valkey.quit()
  await pt.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 40_000)

const patchSpace = (body: unknown, auth: Record<string, string>) =>
  app.inject({ method: 'PATCH', url: `/spaces/${spaceId}/abuse-filter`, headers: { host: pt.H.host, 'content-type': 'application/json', ...auth }, payload: JSON.stringify(body) })
const getSpace = (auth: Record<string, string>) =>
  app.inject({ method: 'GET', url: `/spaces/${spaceId}/abuse-filter`, headers: { host: pt.H.host, ...auth } })

async function cookieFor(sub: string): Promise<Record<string, string>> {
  const sid = await createSession(valkey, { tenantId: pt.id, sub })
  return { cookie: `${SESSION_COOKIE}=${sid}` }
}
const publishedPage = async (body: string): Promise<string> => {
  const p = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title: 'spabusepol' })
  pageIds.push(p.id)
  await admin`UPDATE pages SET ydoc = ${ydoc(body)} WHERE id = ${p.id}`
  await publishPage(db, fgaClient, driver, storage, { pageId: p.id, subject: 'user:dev-user', createdBy: 'user:dev-user' })
  return p.id
}
const republish = (id: string, body: string) =>
  admin`UPDATE pages SET ydoc = ${ydoc(body)} WHERE id = ${id}`.then(() =>
    publishPage(db, fgaClient, driver, storage, { pageId: id, subject: 'user:dev-user', createdBy: 'user:dev-user' }))

describe('the space abuse-filter is moderate-gated', () => {
  it('lets a space moderator read and write the space settings', async () => {
    const mod = await cookieFor(MOD)
    expect((await getSpace(mod)).statusCode).toBe(200)
    const w = await patchSpace({ bannedWords: ['banana'] }, mod)
    expect(w.statusCode).toBe(200)
    expect(w.json()).toMatchObject({ bannedWords: ['banana'] })
  })
  it('lets a tenant admin write', async () => {
    const w = await patchSpace({ shrinkRatio: 0.3 }, { authorization: 'Bearer dev-token' })
    expect(w.statusCode).toBe(200)
    expect(w.json()).toMatchObject({ shrinkRatio: 0.3 })
  })
  it('returns 403 to a plain member on read and write', async () => {
    const member = await cookieFor(MEMBER)
    expect((await getSpace(member)).statusCode).toBe(403)
    expect((await patchSpace({ bannedWords: ['x'] }, member)).statusCode).toBe(403)
  })
})

describe('publish uses the effective policy', () => {
  it('rejects a publish with a space banned word when the tenant has none', async () => {
    const id = await publishedPage('clean start')
    await patchSpace({ bannedWords: ['banana'] }, { authorization: 'Bearer dev-token' })
    await expect(republish(id, 'clean start with banana added'), 'space word should be rejected')
      .rejects.toMatchObject({ statusCode: 422, reason: 'banned_content' })
  })
  it('keeps the stricter tenant shrink ratio', async () => {
    await admin`UPDATE tenant_settings SET abuse_shrink_ratio = 0.5 WHERE tenant_id = ${pt.id}`
    await patchSpace({ shrinkRatio: 0.1 }, { authorization: 'Bearer dev-token' }) // weaker value
    const eff = (await getSpace({ authorization: 'Bearer dev-token' })).json() as { effective: { shrinkRatio: number } }
    expect(eff.effective.shrinkRatio, 'tenant value should apply').toBe(0.5)
  })
})

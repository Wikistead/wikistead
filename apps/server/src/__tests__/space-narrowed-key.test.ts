import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import postgres from 'postgres'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'
import { pool } from '../db/pool.js'
import { registerNarrowedKeyGate, resetNarrowedKeyGate } from '@wikistead/hooks'
import { registerAuthzRestrictionEvaluator, resetAuthzRestrictionEvaluator, fgaClient } from '@wikistead/authz'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'

// A space-only key treated as unrestricted could mint a collab token, which works in every space. Keys
// are inserted directly, since only an optional module issues them.
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)

let app: FastifyInstance
// Uses its own space: other suites add and delete pages in the shared tenant.
const driver = new LogicalSearchDriver()
let db: TenantDb
let mySpace: string
let myPage: string

async function mintKey(name: string, opts: { capabilities?: string[] | null; spaces?: string[] | null }): Promise<string> {
  const prefix = randomBytes(6).toString('base64url')
  const plaintext = `wks_${prefix}_${randomBytes(24).toString('base64url')}`
  await admin`
    INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope, capabilities, space_ids)
    VALUES (${T}, ${OWNER}, ${`spacekey-${name}-${STAMP}`}, ${`wks_${prefix}`},
            ${createHash('sha256').update(plaintext).digest('hex')}, 'write',
            ${opts.capabilities ?? null}, ${opts.spaces ?? null})`
  return plaintext
}

// Send `content-type: application/json` only with a body, because Fastify rejects a bodyless JSON POST with 400.
const call = (token: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({
    method, url: `/v1${url}`,
    headers: { host: 'dev.localhost', authorization: `Bearer ${token}`, ...(payload ? { 'content-type': 'application/json' } : {}) },
    ...(payload ? { payload } : {}),
  })

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  const tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  mySpace = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: OWNER, plan: tenant.plan, name: `spacekey-${STAMP}` })).id
  myPage = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: mySpace, userId: OWNER, title: 'confined listing' })).id
}, 180_000)
afterEach(() => { resetNarrowedKeyGate(); resetAuthzRestrictionEvaluator() })
afterAll(async () => {
  await admin`DELETE FROM api_keys WHERE tenant_id = ${T} AND name LIKE ${'spacekey-%'}`.catch(() => {})
  await deletePage(db, fgaClient, driver, { pageId: myPage, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: T, spaceId: mySpace, userId: OWNER }).catch(() => {})
  await db.release()
  await app.close(); await admin.end(); await pool.end()
}, 60_000)

describe('credential minting with a space-confined key', () => {
  it('refuses POST /auth/collab-token', async () => {
    // The token carries the owner's sub, and collab checks OpenFGA for that subject in every space.
    registerNarrowedKeyGate(() => true) // the route table allows it, but the minting rule takes precedence
    const key = await mintKey('collab', { spaces: ['demo_space'] })
    const res = await call(key, 'POST', '/auth/collab-token')
    expect(res.statusCode, 'space-confined key should be refused').toBe(403)
    expect(res.json().code).toBe('narrowed_key')
  }, 60_000)

  it('refuses the other credential-minting routes', async () => {
    registerNarrowedKeyGate(() => true)
    const key = await mintKey('mint', { spaces: ['demo_space'] })
    for (const url of ['/api-keys', '/share-links']) {
      const res = await call(key, 'POST', url, {})
      expect(res.statusCode, `${url} refuses a space-confined key`).toBe(403)
      expect(res.json().code).toBe('narrowed_key')
    }
  }, 60_000)

  it('lets an unconfined key mint', async () => {
    const key = await mintKey('plain', {})
    const res = await call(key, 'POST', '/auth/collab-token')
    expect(res.statusCode, 'unconfined key should be allowed').toBe(200)
    expect(res.json().token, 'and it really is a token').toBeTruthy()
  }, 60_000)

  it('passes the space confinement to the route table', async () => {
    // The gate input includes `spaces` so rules can use it.
    const seen: { spaces?: ReadonlySet<string> | null }[] = []
    registerNarrowedKeyGate((req) => { seen.push({ spaces: req.spaces }); return true })
    const key = await mintKey('gate', { spaces: ['demo_space'] })
    await call(key, 'GET', '/spaces')
    expect(seen.length, 'gate not called').toBeGreaterThan(0)
    expect([...(seen[0]!.spaces ?? [])], 'and it was told what the key is confined to').toEqual(['demo_space'])
  }, 60_000)
})

describe('confinement reaches the authorization primitives', () => {
  /**
   * A stand-in rule: this only checks that a restriction set at authentication reaches the
   * primitives. It reads over the admin connection, so it says nothing about a real rule.
   */
  const registerSpaceRule = () => registerAuthzRestrictionEvaluator(async (restriction, resource) => {
    if (resource.type === 'space') return restriction.spaces.has(resource.id) ? 'allow' : 'deny'
    if (resource.type !== 'page') return 'allow'
    const [row] = await admin<{ space_id: string }[]>`SELECT space_id FROM pages WHERE id = ${resource.id}`
    if (!row) return 'unresolvable'
    return restriction.spaces.has(row.space_id) ? 'allow' : 'deny'
  })

  const pageCount = async (key: string) => {
    const res = await call(key, 'GET', `/spaces/${mySpace}/pages`)
    expect(res.statusCode, 'listing request failed').toBeLessThan(400)
    const body = res.json()
    return (Array.isArray(body) ? body : (body.pages ?? body.items ?? [])).length as number
  }

  it('confines the listing, while an unconfined key sees pages', async () => {
    // Check the contents: this route lists what the subject may view, so confinement shows as an empty list.
    registerNarrowedKeyGate(() => true)
    registerSpaceRule()
    expect(await pageCount(await mintKey('plain2', {})), 'the space has pages to lose').toBeGreaterThan(0)
    expect(await pageCount(await mintKey('reach-in', { spaces: [mySpace] })), 'confined to this space')
      .toBeGreaterThan(0)
    expect(await pageCount(await mintKey('reach-out', { spaces: ['some-other-space'] })),
      'space confinement reached filterAuthorized').toBe(0)
  }, 60_000)

  it('with no evaluator registered, a confined key reaches nothing', async () => {
    // As with no evaluator registered: the key must not widen.
    registerNarrowedKeyGate(() => true)
    expect(await pageCount(await mintKey('noeval', { spaces: [mySpace] })),
      'no rule to interpret it means the restriction stands').toBe(0)
  }, 60_000)
})

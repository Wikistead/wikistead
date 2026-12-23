// The password is checked after every dead-link check, so a dead link never asks for one.
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { createShareLink, mintTokenForShareLink } from '../routes/share-links.js'
import { hashSharePassword, needsSharePasswordRehash, parseSharePassword, verifySharePassword } from '../routes/share-link-password.js'
import { randomBytes, scrypt as scryptCb } from 'node:crypto'
import { promisify } from 'node:util'
import { check, writeTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let tenant: Tenant, db: TenantDb, spaceId: string, pageId: string, app: FastifyInstance

const mkLink = (opts: { password?: string | null }) =>
  createShareLink(db, fgaClient, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', resource: { type: 'page', id: pageId }, capability: 'view', expiresInSeconds: null, password: opts.password ?? null })

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'slpw-space' })).id
  pageId = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'Locked' })).id
  app = await buildApp(); await app.ready()
}, 60_000)
afterAll(async () => {
  await app.close()
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release(); await pool.end(); await admin.end()
}, 60_000)

describe('scrypt hash', () => {
  it('verifies the correct password and rejects a wrong / malformed one (constant-time)', async () => {
    const h = await hashSharePassword('hunter2')
    expect(h.startsWith('scrypt$')).toBe(true)
    expect(await verifySharePassword('hunter2', h)).toBe(true)
    expect(await verifySharePassword('wrong', h)).toBe(false)
    expect(await verifySharePassword('hunter2', null)).toBe(false)
    expect(await verifySharePassword('hunter2', 'garbage')).toBe(false)
  })
})

describe('minting with a password', () => {
  it('mints a token for a link without a password', async () => {
    const link = await mkLink({})
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id)).not.toBe('password_required')
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id)).not.toBeNull()
  })
  it('mints with the correct password and returns password_required for a wrong or missing one', async () => {
    const link = await mkLink({ password: 's3cret' })
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id, { password: 's3cret' })).not.toBe('password_required')
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id, { password: 'nope' })).toBe('password_required')
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id)).toBe('password_required') // missing
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id, { password: '' })).toBe('password_required')
  })
  it('returns null (404) for a revoked password link, never password_required', async () => {
    const link = await mkLink({ password: 's3cret' })
    await admin`UPDATE share_links SET revoked_at = now() WHERE id = ${link.id}`
    // even with the correct password, a revoked link returns null
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id, { password: 's3cret' })).toBeNull()
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id, { password: 'nope' })).toBeNull()
  })
  it('returns null (404) for an expired password link', async () => {
    const link = await mkLink({ password: 's3cret' })
    await admin`UPDATE share_links SET expires_at = now() - interval '1 hour' WHERE id = ${link.id}`
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id, { password: 's3cret' })).toBeNull()
  })
})

// Hashes stored with older, weaker parameters still work and are rewritten with the current
// parameters on successful entry. Tested through `mintTokenForShareLink`, which performs the write.
describe('legacy password hashes', () => {
  it('accepts a legacy two-field hash and rewrites it', async () => {
    const link = await mkLink({ password: 's3cret' })
    // The legacy format: node's default parameters, two fields, no N/r/p.
    const salt = randomBytes(16)
    const legacy = `scrypt$${salt.toString('hex')}$${((await promisify(scryptCb)('s3cret', salt, 32)) as Buffer).toString('hex')}`
    await admin`UPDATE share_links SET password_hash = ${legacy} WHERE id = ${link.id}`

    const minted = await mintTokenForShareLink(fgaClient, tenant.id, link.id, { password: 's3cret' })
    expect(minted, 'legacy hash should still work').not.toBe('password_required')
    expect(minted).not.toBeNull()

    // The upgrade runs in the background, so poll for it.
    let stored = legacy
    for (let i = 0; i < 40 && stored === legacy; i++) {
      await new Promise((r) => setTimeout(r, 50))
      const [row] = await admin<{ password_hash: string }[]>`SELECT password_hash FROM share_links WHERE id = ${link.id}`
      stored = row!.password_hash
    }
    expect(stored, 'hash should be rewritten').not.toBe(legacy)
    expect(parseSharePassword(stored)!.N, 'and the new record states them').toBeGreaterThanOrEqual(131072)
    expect(needsSharePasswordRehash(stored), 'so it is not due another upgrade').toBe(false)
    expect(await verifySharePassword('s3cret', stored), 'and the same password still opens it').toBe(true)
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id, { password: 'nope' })).toBe('password_required')
  }, 60_000)
})

describe('space-link password and private pages', () => {
  it('does not let a space-link guest with the password view a private page', async () => {
    // A published, private page in the space (linked via page#space, so it would otherwise inherit).
    const priv = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'Private in space' })).id
    await admin`UPDATE pages SET published_md = 'secret', published_at = now() WHERE id = ${priv}`
    await writeTuples(fgaClient, [
      { user: `space:${spaceId}`, relation: 'space', object: `page:${priv}` },
      { user: 'user:*', relation: 'private', object: `page:${priv}` },
      { user: 'share_link:*', relation: 'private', object: `page:${priv}` },
    ])
    // A space share link with a password.
    const link = await createShareLink(db, fgaClient, { tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user', resource: { type: 'space', id: spaceId }, capability: 'view', expiresInSeconds: null, password: 'openplease' })
    // The correct password mints a token,
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id, { password: 'openplease' })).not.toBe('password_required')
    // but the private marker still blocks the space-link guest: a password does not grant private pages.
    expect(await check(fgaClient, `share_link:${link.id}`, 'view', { type: 'page', id: priv })).toBe(false)
  })
})

describe('wrong-password throttle (HTTP)', () => {
  it('returns 401 for five wrong passwords per link and IP per minute, then 429', async () => {
    const link = await mkLink({ password: 's3cret' })
    const post = (password?: string) => app.inject({
      method: 'POST', url: `/public/share-links/${link.id}/token`,
      headers: { host: 'dev.localhost', 'content-type': 'application/json' },
      payload: password === undefined ? {} : { password },
    })
    // Five wrong attempts return 401 password_required.
    for (let i = 0; i < 5; i++) {
      const r = await post('wrong')
      expect(r.statusCode, `attempt ${i + 1}`).toBe(401)
      expect(r.json()).toMatchObject({ error: 'password_required' })
    }
    // The sixth is throttled.
    const sixth = await post('wrong')
    expect(sixth.statusCode).toBe(429)
    // Even the correct password gets 429 until the window cools down.
    expect((await post('s3cret')).statusCode).toBe(429)
  })

  it('does not count a POST without a password toward the throttle', async () => {
    // ShareRoute first POSTs without a password to learn whether one is needed (twice under StrictMode).
    // A dedicated IP isolates this test's buckets.
    const link = await mkLink({ password: 's3cret' })
    const ip = '10.60.60.1'
    const post = (password?: string) => app.inject({
      method: 'POST', url: `/public/share-links/${link.id}/token`,
      headers: { host: 'dev.localhost', 'content-type': 'application/json', 'x-forwarded-for': ip },
      payload: password === undefined ? {} : { password },
    })
    // Several prompt loads, all 401, none counted.
    for (let i = 0; i < 3; i++) expect((await post()).statusCode, `prompt ${i + 1}`).toBe(401)
    // The full budget remains: five submitted wrong passwords return 401,
    for (let i = 0; i < 5; i++) expect((await post('wrong')).statusCode, `wrong ${i + 1}`).toBe(401)
    // and only the sixth returns 429.
    expect((await post('wrong')).statusCode).toBe(429)
  })
})

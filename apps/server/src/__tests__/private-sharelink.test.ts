// The typed wildcard `user:*` does not match `share_link:` principals, so the private marker is the pair
// [user:*, share_link:*] (model.fga).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const SA = 'privlink-space'
const PRIV = 'privlink-private' // published, in SA, private (pair-marked)
const PUB = 'privlink-public'   // published, in SA, non-private: list contrast + backlink target
const SCR = 'privlink-scratch'  // published, in SA: used to show the single marker leaks and the pair does not
const MEMBER = 'privlink-member' // a user ON the private page's allow list (direct view grant)
const LINK = 'privlink-space-link'
const GUEST = `share_link:${LINK}`
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }

// PRIV references PUB in its published body → a backlink candidate for PUB that must be view-gated away.
const PRIV_BODY = `see [pub](/p/${PUB})`

let app: FastifyInstance
const H = { host: 'dev.localhost', authorization: '' as string }

// Space link to SA (view). SCR, PRIV and PUB are in SA. Space comments are open, so the comment denial
// comes from the cut view_base.
const base = [
  { user: GUEST, relation: 'viewer', object: `space:${SA}` },
  { user: `space:${SA}`, relation: 'space', object: `page:${PRIV}` },
  { user: `space:${SA}`, relation: 'space', object: `page:${PUB}` },
  { user: `space:${SA}`, relation: 'space', object: `page:${SCR}` },
  { user: 'user:*', relation: 'comment_open', object: `space:${SA}` },
  { user: 'share_link:*', relation: 'comment_open', object: `space:${SA}` },
  // Allow-list entry: a specific member keeps view through a direct grant.
  { user: `user:${MEMBER}`, relation: 'view_direct', object: `page:${PRIV}` },
]
// The private marker is a pair.
const privMarkers = [
  { user: 'user:*', relation: 'private', object: `page:${PRIV}` },
  { user: 'share_link:*', relation: 'private', object: `page:${PRIV}` },
]

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SA}, ${TENANT}, 'privlink') ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at) VALUES (${PRIV}, ${TENANT}, ${SA}, 'Private', ${PRIV_BODY}, now()) ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at) VALUES (${PUB}, ${TENANT}, ${SA}, 'Public', 'pub body', now()) ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at) VALUES (${SCR}, ${TENANT}, ${SA}, 'Scratch', 'scr body', now()) ON CONFLICT (id) DO NOTHING`
  await writeTuples(fgaClient, [...base, ...privMarkers])
  const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: LINK, resource: { type: 'space', id: SA }, capability: 'view' })
  H.authorization = `Bearer ${tok}`
})

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, [...base, ...privMarkers]).catch(() => {})
  await deleteTuples(fgaClient, [
    { user: 'user:*', relation: 'private', object: `page:${SCR}` },
    { user: 'share_link:*', relation: 'private', object: `page:${SCR}` },
  ]).catch(() => {})
  await admin`DELETE FROM pages WHERE id IN (${PRIV}, ${PUB}, ${SCR})`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SA}`.catch(() => {})
  await admin.end()
  await pool.end()
})

const check = (user: string, relation: string, page: string) =>
  fgaClient.check({ user, relation, object: `page:${page}` }).then((r) => r.allowed ?? false)

describe('space-link guest ⊥ private page (FGA model)', () => {
  it('denies the guest view, edit and comment on the private page', async () => {
    expect(await check(GUEST, 'view', PRIV)).toBe(false)
    expect(await check(GUEST, 'edit', PRIV)).toBe(false)
    // comment requires view_base, so open space comments do not help.
    expect(await check(GUEST, 'comment', PRIV)).toBe(false)
  })

  it('denies public (user:*) on the private page', async () => {
    expect(await check('user:*', 'view', PRIV)).toBe(false)
  })

  it('keeps the allow-listed member able to view', async () => {
    expect(await check(`user:${MEMBER}`, 'view', PRIV)).toBe(true)
  })

  it('lets the guest comment on a non-private page in the same space (comments are open)', async () => {
    expect(await check(GUEST, 'comment', PUB)).toBe(true)
  })

  it('needs the share_link:* half of the marker to block guests', async () => {
    // With only the user:* marker (before backfill) the guest can still read.
    await writeTuples(fgaClient, [{ user: 'user:*', relation: 'private', object: `page:${SCR}` }])
    expect(await check(GUEST, 'view', SCR)).toBe(true) // private page readable by the guest
    // Adding the share_link:* half closes it.
    await writeTuples(fgaClient, [{ user: 'share_link:*', relation: 'private', object: `page:${SCR}` }])
    expect(await check(GUEST, 'view', SCR)).toBe(false)
    // unsetPagePrivate deletes both markers, so inheritance resumes.
    await deleteTuples(fgaClient, [
      { user: 'user:*', relation: 'private', object: `page:${SCR}` },
      { user: 'share_link:*', relation: 'private', object: `page:${SCR}` },
    ])
    expect(await check(GUEST, 'view', SCR)).toBe(true)
  })
})

describe('space-link guest ⊥ private page (HTTP end to end)', () => {
  it('cannot read the private page published body', async () => {
    const res = await app.inject({ method: 'GET', url: `/pages/${PRIV}/published`, headers: H })
    expect(res.statusCode).not.toBe(200)
    expect([403, 404]).toContain(res.statusCode)
    expect(JSON.stringify(res.json())).not.toContain('see [pub]')
  })

  it('does not see the private page in the space page list (but sees the public one)', async () => {
    const res = await app.inject({ method: 'GET', url: `/spaces/${SA}/pages`, headers: H })
    expect(res.statusCode).toBe(200)
    const ids = (res.json() as { pages: { id: string }[] }).pages.map((p) => p.id)
    expect(ids).toContain(PUB)
    expect(ids).not.toContain(PRIV)
  })

  it('does not leak the private page as a backlink of the public page', async () => {
    const res = await app.inject({ method: 'GET', url: `/pages/${PUB}/backlinks`, headers: H })
    expect(res.statusCode).toBe(200)
    // /backlinks answers a bare array. Only the tree route answers `{ pages, truncated }`.
    const ids = (res.json() as { id: string }[]).map((p) => p.id)
    expect(ids).not.toContain(PRIV)
  })
})

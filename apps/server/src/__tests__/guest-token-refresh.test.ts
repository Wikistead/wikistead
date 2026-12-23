// Tokens are minted directly so each case can set the session's age.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { decodeJwt, SignJWT } from 'jose'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { createSpace } from '../routes/spaces.js'
import { GUEST_SESSION_CEILING_SECONDS } from '../routes/share-links.js'
import { registerFunnelCollector, resetFunnelCollector } from '../funnel/sink.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }

let app: FastifyInstance
let db: TenantDb
let pt: PrivateTenant
let TENANT: string
let HOST: string
let dev: { host: string; authorization: string; 'content-type': string }
let spaceId: string
const createdPages: string[] = []

const resetCaps = () => admin`
  UPDATE tenant_settings SET abuse_create_page_link_max = NULL, abuse_create_page_session_max = NULL
  WHERE tenant_id = ${TENANT}`

async function mkLink(capability: 'view' | 'edit', password?: string): Promise<string> {
  const r = await app.inject({
    method: 'POST', url: '/share-links', headers: dev,
    payload: { resource: { type: 'space', id: spaceId }, capability, expiresInSeconds: null, ...(password ? { password } : {}) },
  })
  expect(r.statusCode, r.body).toBe(201)
  return (r.json() as { id: string }).id
}

/** A token minted as of an earlier moment, to set the session's age. */
const mkTok = (linkId: string, opts: { capability?: 'view' | 'edit'; anonId?: string; ses?: number; ttlSeconds?: number } = {}) =>
  mintGuestToken(
    { secret: guestCfg.secret, ttlSeconds: opts.ttlSeconds ?? 300 },
    { tenantId: TENANT, shareLinkId: linkId, resource: { type: 'space', id: spaceId }, capability: opts.capability ?? 'edit', ...(opts.anonId ? { anonId: opts.anonId } : {}), ...(opts.ses ? { ses: opts.ses } : {}) },
  )

const claimsOf = (token: string) => decodeJwt(token) as unknown as { anonId?: string; ses?: number; capability: string }

const refresh = (linkId: string, token: string, payload: Record<string, unknown> = {}) =>
  app.inject({
    method: 'POST', url: `/public/share-links/${linkId}/token/refresh`,
    headers: { host: HOST, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    payload,
  })

const exchange = (linkId: string, opts: { token?: string; payload?: Record<string, unknown> } = {}) =>
  app.inject({
    method: 'POST', url: `/public/share-links/${linkId}/token`,
    headers: { host: HOST, 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
    payload: opts.payload ?? {},
  })

const createAsGuest = (token: string, title: string) =>
  app.inject({ method: 'POST', url: `/spaces/${spaceId}/pages`, headers: { host: HOST, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: { title } })

const now = () => Math.floor(Date.now() / 1000)
let seq = 0
const anon = () => `anon:${(Date.now() + seq++).toString(16).slice(-12).padStart(12, '0')}`

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  // A private tenant: guest-create-publish.test.ts writes the same tenant_settings cap columns and
  // may run concurrently.
  pt = await privateTenant(admin, 'gtrefresh')
  TENANT = pt.id
  HOST = pt.H.host
  dev = pt.H
  // privateTenant seeds no tenant_settings row, and the cap UPDATEs need one.
  await admin`INSERT INTO tenant_settings (tenant_id) VALUES (${TENANT}) ON CONFLICT (tenant_id) DO NOTHING`
  await resetCaps()
  db = await acquireTenantDb({ id: TENANT, slug: pt.slug, plan: 'free', isolation: 'logical' } as never)
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `gtrefresh-${Date.now().toString(36)}` })).id
}, 120_000)

afterEach(async () => {
  await resetCaps()
  resetFunnelCollector()
})

afterAll(async () => {
  await app.close()
  for (const id of createdPages) {
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await db.release()
  await pt.dispose().catch(() => {})
  await pool.end(); await admin.end()
}, 120_000)

describe('the session continues, and nothing else does', () => {
  it('keeps the pseudonym and session start across a refresh while the expiry moves', async () => {
    const link = await mkLink('edit')
    // An hour back, so a refresh that restarted `ses` would be detectable.
    const startedAt = now() - 3600
    const first = await mkTok(link, { ses: startedAt })
    const before = claimsOf(first)
    expect(before.ses, 'the fixture sets the session start').toBe(startedAt)

    const r = await refresh(link, first)
    expect(r.statusCode, r.body).toBe(200)
    const after = claimsOf((r.json() as { token: string }).token)

    expect(after.anonId, 'the pseudonym is unchanged').toBe(before.anonId)
    expect(after.ses, 'the session start is unchanged').toBe(startedAt)
    expect(after.capability).toBe(before.capability)
  })

  // The pseudonym attributes guest pages. The create response has no `created_by`, so read the row.
  it('pages created before and after a refresh have the same author', async () => {
    const link = await mkLink('edit')
    const tok = await mkTok(link, { anonId: anon(), ses: now() - 3600 })

    const before = await createAsGuest(tok, 'written before the renewal')
    expect(before.statusCode, before.body).toBe(201)
    const beforeId = (before.json() as { id: string }).id
    createdPages.push(beforeId)

    const r = await refresh(link, tok)
    expect(r.statusCode, r.body).toBe(200)
    const renewed = (r.json() as { token: string }).token

    const after = await createAsGuest(renewed, 'written after the renewal')
    expect(after.statusCode, after.body).toBe(201)
    const afterId = (after.json() as { id: string }).id
    createdPages.push(afterId)

    const rows = await admin<{ id: string; created_by: string | null }[]>`
      SELECT id, created_by FROM pages WHERE id IN (${beforeId}, ${afterId})`
    expect(rows, 'both pages exist').toHaveLength(2)
    expect(rows[0]!.created_by, 'both pages have the same author').toBe(rows[1]!.created_by)
    // Stored bare: `anon:<hex>` is already namespaced.
    expect(rows[0]!.created_by, 'the author is the pseudonym from the token')
      .toBe(claimsOf(tok).anonId)
  })

  // `normalizeRateMax` reads an unset cap as Infinity, so set one first.
  it('a refresh does not reset the budget keyed on the pseudonym', async () => {
    const link = await mkLink('edit')
    const tok = await mkTok(link, { anonId: anon() })
    await admin`UPDATE tenant_settings SET abuse_create_page_link_max = 50, abuse_create_page_session_max = 1 WHERE tenant_id = ${TENANT}`

    const first = await createAsGuest(tok, 'within budget')
    expect(first.statusCode, first.body).toBe(201)
    createdPages.push((first.json() as { id: string }).id)
    expect((await createAsGuest(tok, 'over budget')).statusCode, 'the session cap is one').toBe(429)

    const r = await refresh(link, tok)
    expect(r.statusCode, r.body).toBe(200)
    const renewed = (r.json() as { token: string }).token
    expect(claimsOf(renewed).anonId).toBe(claimsOf(tok).anonId)
    expect((await createAsGuest(renewed, 'still over budget')).statusCode,
      'a new token must not reset the abuse ceiling').toBe(429)
  })

  // `anonId` attributes pages and selects them for rollback-by-actor, so accepting it as input would
  // let one guest write under another's name.
  it('neither refresh nor exchange accepts a pseudonym in the body', async () => {
    const link = await mkLink('edit')
    const mine = await mkTok(link, { anonId: anon() })
    const theirs = 'anon:ffffffffffff'

    const r = await refresh(link, mine, { anonId: theirs })
    expect(r.statusCode, r.body).toBe(200)
    expect(claimsOf((r.json() as { token: string }).token).anonId).toBe(claimsOf(mine).anonId)

    const x = await exchange(link, { payload: { anonId: theirs } })
    expect(x.statusCode, x.body).toBe(200)
    expect(claimsOf((x.json() as { token: string }).token).anonId).not.toBe(theirs)
  })

  it('a refresh is not counted as a visit', async () => {
    const link = await mkLink('edit')
    let visits = 0
    registerFunnelCollector({ linkVisit: () => { visits++ } })

    expect((await exchange(link)).statusCode).toBe(200)
    expect(visits, 'the exchange counts as a visit').toBe(1)

    const tok = await mkTok(link)
    for (let i = 0; i < 3; i++) expect((await refresh(link, tok)).statusCode).toBe(200)
    expect(visits, 'the refresh does not count').toBe(1)
  })
})

describe('what a refresh may not get around', () => {
  it('a revoked link stops refreshing at once', async () => {
    const link = await mkLink('edit')
    const tok = await mkTok(link)
    expect((await refresh(link, tok)).statusCode).toBe(200)

    // No `content-type` on a bodyless write: Fastify answers 400 to a declared JSON body that is not there.
    const revoked = await app.inject({ method: 'DELETE', url: `/share-links/${link}`, headers: { host: HOST, authorization: 'Bearer dev-token' } })
    expect(revoked.statusCode, revoked.body).toBe(204)
    expect((await refresh(link, tok)).statusCode, 'a revoked link cannot be refreshed').toBe(404)
  })

  it('an expired token cannot be refreshed, and carries nothing forward', async () => {
    const link = await mkLink('edit')
    const dead = await mkTok(link, { anonId: anon(), ttlSeconds: -60 })
    expect((await refresh(link, dead)).statusCode, 'the session has ended').toBe(401)

    // Nor can it continue the session through the exchange.
    const x = await exchange(link, { token: dead })
    expect(x.statusCode, x.body).toBe(200)
    expect(claimsOf((x.json() as { token: string }).token).anonId).not.toBe(claimsOf(dead).anonId)
  })

  it('a token for another link, or no token at all, gets nothing', async () => {
    const a = await mkLink('edit')
    const b = await mkLink('edit')
    expect((await refresh(b, await mkTok(a))).statusCode, 'the link id must match the claim').toBe(404)
    expect((await refresh(a, '')).statusCode).toBe(401)
    expect((await refresh(a, 'not.a.token')).statusCode).toBe(401)
  })
})

describe('the twelve-hour ceiling', () => {
  it('a session past the ceiling is refused with a distinct error', async () => {
    const link = await mkLink('edit')
    const old = await mkTok(link, { ses: now() - GUEST_SESSION_CEILING_SECONDS - 60 })
    const r = await refresh(link, old)
    expect(r.statusCode).toBe(401)
    expect(r.json(), 'reports that the session ended').toMatchObject({ error: 'session_ended' })
  })

  it('a session just under the ceiling refreshes and keeps its age', async () => {
    const link = await mkLink('edit')
    const startedAt = now() - GUEST_SESSION_CEILING_SECONDS + 60
    const nearly = await mkTok(link, { ses: startedAt })
    const r = await refresh(link, nearly)
    expect(r.statusCode, r.body).toBe(200)

    // The renewed token must be as old as the original, or repeated refreshes could outlast the
    // ceiling.
    const renewed = claimsOf((r.json() as { token: string }).token)
    expect(renewed.ses, 'the renewal keeps the session start').toBe(startedAt)
    expect((await refresh(link, await mkTok(link, { ses: renewed.ses! - 120 }))).statusCode,
      'and two minutes further on, the same session is over').toBe(401)
  })

  // Tokens without `ses` are aged by `iat`, which ends the session sooner. Otherwise it would never end.
  it('a token with no session start is aged by its issue time, not treated as new', async () => {
    const link = await mkLink('edit')
    // Signed by hand because `mintGuestToken` always sets `ses`.
    const issuedAt = now() - GUEST_SESSION_CEILING_SECONDS + 120
    const legacy = await new SignJWT({
      tenantId: TENANT, shareLinkId: link, resource: { type: 'space', id: spaceId }, capability: 'edit',
      anonId: claimsOf(await mkTok(link)).anonId,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'guest+jwt' })
      .setIssuedAt(issuedAt)
      .setExpirationTime(now() + 300)
      .sign(new TextEncoder().encode(guestCfg.secret))
    expect(claimsOf(legacy).ses, 'the legacy token has no ses').toBeUndefined()

    const r = await refresh(link, legacy)
    expect(r.statusCode, r.body).toBe(200)
    // Aged by `iat`, so the renewal carries it as the session start.
    expect(claimsOf((r.json() as { token: string }).token).ses,
      'session start is the issue time').toBe(issuedAt)
  })

  it('and a legacy token already past the ceiling by its issue time is refused', async () => {
    // Guards against falling back to `now`, which would never age the token.
    const link = await mkLink('edit')
    const old = await new SignJWT({
      tenantId: TENANT, shareLinkId: link, resource: { type: 'space', id: spaceId }, capability: 'edit',
      anonId: claimsOf(await mkTok(link)).anonId,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'guest+jwt' })
      .setIssuedAt(now() - GUEST_SESSION_CEILING_SECONDS - 60)
      .setExpirationTime(now() + 300)
      .sign(new TextEncoder().encode(guestCfg.secret))
    const r = await refresh(link, old)
    expect(r.statusCode).toBe(401)
    expect(r.json()).toMatchObject({ error: 'session_ended' })
  })

  it('a password link refreshes within the ceiling and asks again past it', async () => {
    const link = await mkLink('edit', 'hunter2')
    const inside = await mkTok(link, { anonId: anon() })
    expect((await refresh(link, inside)).statusCode, 'no password needed to refresh').toBe(200)

    const past = await mkTok(link, { anonId: claimsOf(inside).anonId, ses: now() - GUEST_SESSION_CEILING_SECONDS - 60 })
    expect((await refresh(link, past)).statusCode).toBe(401)
    // The exchange asks for the password again, and continuing the pseudonym requires it.
    const noPassword = await exchange(link, { token: past })
    expect(noPassword.statusCode).toBe(401)
    expect(noPassword.json()).toMatchObject({ error: 'password_required' })

    const withPassword = await exchange(link, { token: past, payload: { password: 'hunter2' } })
    expect(withPassword.statusCode, withPassword.body).toBe(200)
    const continued = claimsOf((withPassword.json() as { token: string }).token)
    expect(continued.anonId, 'the pseudonym is kept').toBe(claimsOf(past).anonId)
    expect(continued.ses, 'the session start is new').toBeGreaterThan(claimsOf(past).ses!)
  })

  it('a password-less link past the ceiling re-exchanges and keeps its pseudonym', async () => {
    const link = await mkLink('edit')
    const past = await mkTok(link, { anonId: anon(), ses: now() - GUEST_SESSION_CEILING_SECONDS - 60 })
    expect((await refresh(link, past)).statusCode).toBe(401)

    const again = await exchange(link, { token: past })
    expect(again.statusCode, again.body).toBe(200)
    const continued = claimsOf((again.json() as { token: string }).token)
    expect(continued.anonId).toBe(claimsOf(past).anonId)
    expect(continued.ses).toBeGreaterThan(claimsOf(past).ses!)
  })
})

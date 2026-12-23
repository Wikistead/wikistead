import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { subjectPrefixFor, sanitizeConnectionLabel } from '../routes/admin-connections.js'
import { recoverLoginMethods } from '../scripts/login-methods.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `s4ac-${STAMP}`
const HOST = `${SLUG}.localhost`
const ADMIN_SUB = `s4ac-admin-${STAMP}`
const CLIENT_ID = 'wikistead-s4'
const EXT = `s4-ext-${STAMP}` // the external subject both connections authenticate

let app: FastifyInstance
let issuer: TestIssuer
let tenantId = ''
let sid = ''
let valkey: IORedis
const H = () => ({ host: HOST, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json' })
const HG = () => ({ host: HOST, cookie: `${SESSION_COOKIE}=${sid}` })

beforeAll(async () => {
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  const t = await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: ADMIN_SUB } })
  tenantId = t.tenantId
  // The legacy (raw-sub) connection. It is named because a nameless row cannot be edited.
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label)
    VALUES (${randomUUID()}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${HOST}/auth/callback`}, true, 0, true, 'Legacy raw-sub')`
  app = await buildApp()
  await app.ready()
  valkey = new IORedis(TEST_VALKEY_URL)
  sid = await createSession(valkey, { tenantId, sub: ADMIN_SUB, role: 'admin' })
  issuer.setSubject(EXT, { email: 'ext@s4.test' })
}, 60_000)

afterAll(async () => {
  await valkey.quit()
  await app.close()
  await issuer.close()
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await pool.end()
}, 60_000)

const post = (body: object) => app.inject({ method: 'POST', url: '/admin/connections', headers: H(), payload: body })

describe('connection management', () => {
  it('presets prefill and brand, microsoft needs the Entra GUID, presets refuse a label', async () => {
    const g = await post({ preset: 'google', clientId: 'g', redirectUri: `http://${HOST}/auth/callback` })
    expect(g.statusCode).toBe(201)
    const gid = (g.json() as { id: string }).id
    const [grow] = await admin<{ issuer: string; preset: string; subject_prefix: string }[]>`
      SELECT issuer, preset, subject_prefix FROM tenant_oidc WHERE id = ${gid}`
    expect(grow).toMatchObject({ issuer: 'https://accounts.google.com', preset: 'google', subject_prefix: subjectPrefixFor(gid) })
    expect(grow!.subject_prefix).toMatch(/^wc[0-9a-f]{8}_$/)

    expect((await post({ preset: 'microsoft', clientId: 'm', redirectUri: 'https://x/cb' })).statusCode, 'GUID required').toBe(400)
    const ms = await post({ preset: 'microsoft', clientId: 'm', redirectUri: 'https://x/cb', entraTenantId: '11111111-2222-3333-4444-555555555555' })
    expect(ms.statusCode).toBe(201)
    const [mrow] = await admin<{ issuer: string }[]>`SELECT issuer FROM tenant_oidc WHERE id = ${(ms.json() as { id: string }).id}`
    expect(mrow!.issuer).toBe('https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0')

    expect((await post({ preset: 'google', clientId: 'g', redirectUri: 'https://x/cb', label: 'Evil Corp' })).statusCode, 'preset wears its own branding').toBe(400)
  }, 60_000)

  it('labels with bidi or control characters or over 64 chars are refused', async () => {
    expect(sanitizeConnectionLabel('ok label')).toEqual({ ok: true, label: 'ok label' })
    expect(sanitizeConnectionLabel('x'.repeat(65))).toEqual({ ok: false })
    expect(sanitizeConnectionLabel('a‮b')).toEqual({ ok: false })
    expect(sanitizeConnectionLabel('a\nb')).toEqual({ ok: false })
    const res = await post({ issuer: 'https://idp.example', clientId: 'c', redirectUri: 'https://x/cb', label: ' Corp SSO ' })
    expect(res.statusCode).toBe(201)
    const [row] = await admin<{ label: string }[]>`SELECT label FROM tenant_oidc WHERE id = ${(res.json() as { id: string }).id}`
    expect(row!.label, 'trimmed').toBe('Corp SSO')
    expect((await post({ issuer: 'https://idp.example', clientId: 'c', redirectUri: 'https://x/cb', label: 'bad‮label' })).statusCode).toBe(400)
  }, 60_000)

  // The sign-in screen cannot tell two nameless connections apart, so a preset-less connection needs
  // a name. Presets have fixed branding and refuse one.
  it('a preset-less connection needs a name, and it cannot be taken away again', async () => {
    const bare = await post({ issuer: 'https://named.example', clientId: 'c', redirectUri: 'https://x/cb' })
    expect(bare.statusCode, bare.body).toBe(400)
    expect(bare.json().code, 'the error names the missing field').toBe('label_required')
    expect((await post({ issuer: 'https://named.example', clientId: 'c', redirectUri: 'https://x/cb', label: '   ' })).statusCode,
      'whitespace is not a name').toBe(400)

    // With a name, the same body is accepted.
    const ok = await post({ issuer: 'https://named.example', clientId: 'c', redirectUri: 'https://x/cb', label: 'Named SSO' })
    expect(ok.statusCode, ok.body).toBe(201)
    const id = (ok.json() as { id: string }).id

    // The editor sends the field on every save, so clearing it must be refused too.
    const cleared = await app.inject({ method: 'PATCH', url: `/admin/connections/${id}`, headers: H(), payload: { label: '' } })
    expect(cleared.statusCode).toBe(400)
    expect(cleared.json().code).toBe('label_required')
    const [still] = await admin<{ label: string }[]>`SELECT label FROM tenant_oidc WHERE id = ${id}`
    expect(still!.label, 'a refused write left the name alone').toBe('Named SSO')

    // An update that omits the label is not exempt: a nameless preset-less row must be named first.
    const legacyId = randomUUID()
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label)
      VALUES (${legacyId}, ${tenantId}, 'https://legacy.example', 'c', NULL, 'openid email profile', '', false, 90, false, NULL)`
    const toggled = await app.inject({ method: 'PATCH', url: `/admin/connections/${legacyId}`, headers: H(), payload: { mcpEnabled: true } })
    expect(toggled.statusCode, toggled.body).toBe(400)
    expect(toggled.json().code).toBe('label_required')
    // Naming it in the same request unblocks it.
    const named = await app.inject({ method: 'PATCH', url: `/admin/connections/${legacyId}`, headers: H(), payload: { mcpEnabled: true, label: 'Legacy SSO' } })
    expect(named.statusCode, named.body).toBe(204)
    await admin`DELETE FROM tenant_oidc WHERE id = ${legacyId}`

    // A preset still refuses one, and still needs none.
    const g = await post({ preset: 'google', clientId: 'g2', redirectUri: 'https://x/cb' })
    expect(g.statusCode, 'a preset carries its own name').toBe(201)
  }, 60_000)

  it('refuses with 400 to enable a connection whose issuer is unreachable or refused', async () => {
    const res = await post({ issuer: 'http://127.0.0.1:1/', clientId: 'c', redirectUri: 'https://x/cb', label: 'Unreachable', enabled: true })
    expect(res.statusCode).toBe(400)
  }, 60_000)

  it('refuses to remove the last connection and asks to confirm when a sibling exists', async () => {
    const [first] = await admin<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE tenant_id = ${tenantId} AND enabled ORDER BY sort, id LIMIT 1`
    const off = await app.inject({ method: 'PATCH', url: `/admin/connections/${first!.id}`, headers: H(), payload: { enabled: false } })
    expect(off.statusCode, 'the last connection is refused').toBe(409)
    const del = await app.inject({ method: 'DELETE', url: `/admin/connections/${first!.id}`, headers: HG() })
    expect(del.statusCode).toBe(409)

    const sibling = randomUUID()
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, scopes, redirect_uri, enabled, sort, subject_prefix)
      VALUES (${sibling}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, 'openid', ${`http://${HOST}/auth/callback`}, true, 5, ${subjectPrefixFor(sibling)})`
    try {
      // A federated sibling cannot be verified as usable, so leaving only it needs confirmation.
      const asks = await app.inject({ method: 'PATCH', url: `/admin/connections/${first!.id}`, headers: H(), payload: { enabled: false } })
      expect(asks.statusCode, 'leaving one unverifiable connection needs confirmation').toBe(409)
      expect(asks.json().code).toBe('confirm_required')
      const offNow = await app.inject({ method: 'PATCH', url: `/admin/connections/${first!.id}`, headers: H(), payload: { enabled: false, confirm: true } })
      expect(offNow.statusCode, 'a live sibling unlocks the guard once confirmed').toBe(204)
      // Re-enable via SQL: PATCH would run discovery against the local test issuer, which is refused.
      await admin`UPDATE tenant_oidc SET enabled = true WHERE id = ${first!.id}`
    } finally {
      await admin`DELETE FROM tenant_oidc WHERE id = ${sibling}`
    }
  }, 60_000)

  it('break-glass --connection flips one row and records it', async () => {
    const target = randomUUID()
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, scopes, redirect_uri, enabled, sort, subject_prefix)
      VALUES (${target}, ${tenantId}, 'https://idp.example', 'c', 'openid', 'https://x/cb', true, 6, ${subjectPrefixFor(target)})`
    try {
      const r = await recoverLoginMethods(admin, { slug: SLUG, operator: 's4-test', connection: { id: target, on: false } })
      expect(r.changed).toBe(true)
      const [row] = await admin<{ enabled: boolean }[]>`SELECT enabled FROM tenant_oidc WHERE id = ${target}`
      expect(row!.enabled).toBe(false)
      const ledger = await admin<{ action: string }[]>`
        SELECT action FROM operator_audit_log WHERE actor = 'operator:s4-test' AND target = ${`tenant:${tenantId}`}`
      expect(ledger.some((l) => l.action === 'tenant.connection_disabled')).toBe(true)
    } finally {
      await admin`DELETE FROM tenant_oidc WHERE id = ${target}`
    }
  }, 60_000)
})

// Both members are seeded through FGA tuples, so this checks that an already separate pair is not
// merged on login. Whether such a pair could be created is out of scope.
describe('subject namespacing on internal mint', () => {
  it('a minting connection creates wc<conn8>_<ext>, and an existing pair is not merged', async () => {
    const minting = randomUUID()
    const prefix = subjectPrefixFor(minting)
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, scopes, redirect_uri, enabled, sort, subject_prefix)
      VALUES (${minting}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, 'openid email profile', ${`http://${HOST}/auth/callback`}, true, 7, ${prefix})`
    const tuples = [
      { user: `user:${prefix}${EXT}`, relation: 'member', object: `tenant:${tenantId}` },
      { user: `user:${EXT}`, relation: 'member', object: `tenant:${tenantId}` },
    ]
    await writeTuples(fgaClient, tuples)
    try {
      const login = async (connection: string) => {
        const res = await app.inject({ method: 'GET', url: `/auth/login?connection=${connection}`, headers: { host: HOST } })
        expect(res.statusCode).toBe(302)
        const authRes = await fetch(res.headers.location as string, { redirect: 'manual' })
        const u = new URL(authRes.headers.get('location')!)
        const cb = await app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: HOST } })
        expect(cb.statusCode).toBe(302)
        expect(String(cb.headers['set-cookie'] ?? ''), 'session established').toContain(`${SESSION_COOKIE}=`)
      }
      await login(minting)
      const [namespaced] = await admin<{ sub: string }[]>`
        SELECT sub FROM members WHERE tenant_id = ${tenantId} AND sub = ${prefix + EXT}`
      expect(namespaced, 'the namespaced identity exists').toBeDefined()

      const [legacy] = await admin<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE tenant_id = ${tenantId} AND subject_prefix IS NULL ORDER BY sort, id LIMIT 1`
      await login(legacy!.id)
      const rows = await admin<{ sub: string }[]>`
        SELECT sub FROM members WHERE tenant_id = ${tenantId} AND sub IN (${EXT}, ${prefix + EXT}) ORDER BY sub`
      expect(rows.map((r) => r.sub).sort(), 'two members with distinct subjects').toEqual([EXT, prefix + EXT].sort())
    } finally {
      await deleteTuples(fgaClient, tuples).catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${tenantId} AND sub IN (${EXT}, ${prefix + EXT})`.catch(() => {})
      await admin`DELETE FROM tenant_oidc WHERE id = ${minting}`
    }
  }, 60_000)
})

// Spoofed reserved subjects, admin authority and tenant scoping, and issuer validation.
describe('checks spoofing, authority and input shape in connection management', () => {
  it('a reserved raw subject through a minting connection is refused before minting', async () => {
    const minting = randomUUID()
    const prefix = subjectPrefixFor(minting)
    const RESERVED_RAW = `wcdeadbeef_spoof-${STAMP}`
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, scopes, redirect_uri, enabled, sort, subject_prefix)
      VALUES (${minting}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, 'openid email profile', ${`http://${HOST}/auth/callback`}, true, 8, ${prefix})`
    const tuples = [
      { user: `user:${RESERVED_RAW}`, relation: 'member', object: `tenant:${tenantId}` },
      { user: `user:${prefix}${RESERVED_RAW}`, relation: 'member', object: `tenant:${tenantId}` },
    ]
    await writeTuples(fgaClient, tuples)
    issuer.setSubject(RESERVED_RAW, { email: 'spoof@s4.test' })
    try {
      const res = await app.inject({ method: 'GET', url: `/auth/login?connection=${minting}`, headers: { host: HOST } })
      expect(res.statusCode).toBe(302)
      const authRes = await fetch(res.headers.location as string, { redirect: 'manual' })
      const u = new URL(authRes.headers.get('location')!)
      const cb = await app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: HOST } })
      expect(cb.statusCode).toBe(302)
      expect(String(cb.headers.location), 'refused before minting, with a generic error').toContain('/login?error=access')
      expect(String(cb.headers['set-cookie'] ?? '')).not.toContain(`${SESSION_COOKIE}=`)
      expect((await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${tenantId} AND sub LIKE ${'%' + RESERVED_RAW}`).length,
        'no row under either identity').toBe(0)
    } finally {
      await deleteTuples(fgaClient, tuples).catch(() => {})
      await admin`DELETE FROM tenant_oidc WHERE id = ${minting}`
    }
  }, 60_000)

  it("every route needs tenant admin, and another tenant's id is not reachable", async () => {
    const PLAIN = `s4-plain-${STAMP}`
    await writeTuples(fgaClient, [{ user: `user:${PLAIN}`, relation: 'member', object: `tenant:${tenantId}` }])
    const plainSid = await createSession(valkey, { tenantId, sub: PLAIN, role: 'member' })
    const HP = { host: HOST, cookie: `${SESSION_COOKIE}=${plainSid}`, 'content-type': 'application/json' }
    try {
      expect((await app.inject({ method: 'GET', url: '/admin/connections', headers: HP })).statusCode).toBe(403)
      expect((await app.inject({ method: 'POST', url: '/admin/connections', headers: HP, payload: { issuer: 'https://x', clientId: 'c', redirectUri: 'https://x/cb' } })).statusCode).toBe(403)
      expect((await app.inject({ method: 'POST', url: '/admin/connections/reorder', headers: HP, payload: { ids: ['x'] } })).statusCode).toBe(403)

      // a foreign tenant's connection id: invisible through RLS
      const foreign = randomUUID()
      await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${foreign}, ${`s4f-${STAMP}`}, 'business', 'logical')`
      const foreignConn = randomUUID()
      await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, scopes, redirect_uri, enabled, sort, subject_prefix)
        VALUES (${foreignConn}, ${foreign}, 'https://idp.example', 'c', 'openid', 'https://x/cb', true, 0, ${subjectPrefixFor(foreignConn)})`
      try {
        expect((await app.inject({ method: 'PATCH', url: `/admin/connections/${foreignConn}`, headers: H(), payload: { enabled: false } })).statusCode).toBe(404)
        expect((await app.inject({ method: 'DELETE', url: `/admin/connections/${foreignConn}`, headers: HG() })).statusCode).toBe(404)
        const [still] = await admin<{ enabled: boolean }[]>`SELECT enabled FROM tenant_oidc WHERE id = ${foreignConn}`
        expect(still!.enabled, 'untouched across the tenant boundary').toBe(true)
      } finally {
        await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${foreign}`
        await admin`DELETE FROM tenants WHERE id = ${foreign}`
      }
    } finally {
      await deleteTuples(fgaClient, [{ user: `user:${PLAIN}`, relation: 'member', object: `tenant:${tenantId}` }]).catch(() => {})
    }
  }, 60_000)

  it('a non-URL issuer is refused at write time, enabled or not', async () => {
    expect((await post({ issuer: 'not a url', clientId: 'c', redirectUri: 'https://x/cb', label: 'Shapeless' })).statusCode).toBe(400)
    expect((await post({ issuer: 'idp.example.com', clientId: 'c', redirectUri: 'https://x/cb', label: 'Schemeless' })).statusCode, 'scheme-less refuses too').toBe(400)
  }, 60_000)
})

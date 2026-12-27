import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
// `manage_connections` may be held without admin. The fields that decide who a sign-in proves stay
// with workspace admins, and a stored client secret never follows a changed issuer or client.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples, isTenantAdmin } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { createSession, readSession, SESSION_COOKIE } from '../auth/session.js'
import { encryptSecret } from '../auth/secret-crypto.js'
import { subjectPrefixFor } from '../routes/admin-connections.js'
import { connectionReport } from '../scripts/connection-report.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { auditLedgerRegistered } from '../audit/sink.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `connid-${STAMP}`
const HOST = `${SLUG}.localhost`
const ADMIN_SUB = `connid-admin-${STAMP}`
const DELEGATE = `connid-delegate-${STAMP}`
const CLIENT_ID = 'wikistead-connid'
const STORED = { issuer: 'https://idp.example', client_id: 'client-1', groups_claim: 'roles' }

let app: FastifyInstance
let valkey: IORedis
let issuer: TestIssuer
let tenantId = ''
let conn = ''
let secretEnc = ''
const sid = { admin: '', delegate: '' }
type Who = keyof typeof sid
const headers = (who: Who) => ({ host: HOST, cookie: `${SESSION_COOKIE}=${sid[who]}`, 'content-type': 'application/json' })
const patch = (who: Who, body: object, id = conn) => app.inject({ method: 'PATCH', url: `/admin/connections/${id}`, headers: headers(who), payload: body })
const create = (who: Who, body: object) => app.inject({ method: 'POST', url: '/admin/connections', headers: headers(who), payload: body })
const stored = async (id = conn) => (await admin`SELECT * FROM tenant_oidc WHERE id = ${id}`)[0]
const auditRows = () => admin<{ action: string; actor: string; target: string; changes: unknown }[]>`
  SELECT action, actor, target, changes FROM audit_outbox WHERE tenant_id = ${tenantId} AND action LIKE 'connection.%'
  UNION ALL SELECT action, actor, target, changes FROM audit_log WHERE tenant_id = ${tenantId} AND action LIKE 'connection.%'`

beforeAll(async () => {
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  tenantId = (await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: ADMIN_SUB } })).tenantId
  await admin`UPDATE tenants SET plan = 'business' WHERE id = ${tenantId}`
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenantId}, ${DELEGATE}, 'delegate@connid.test', 'member')`
  await writeTuples(fgaClient, [
    { user: `user:${DELEGATE}`, relation: 'member', object: `tenant:${tenantId}` },
    { user: `user:${DELEGATE}`, relation: 'manage_connections', object: `tenant:${tenantId}` },
  ])
  app = await buildApp()
  await app.ready()
  valkey = new IORedis(TEST_VALKEY_URL)
  sid.admin = await createSession(valkey, { tenantId, sub: ADMIN_SUB, role: 'admin' })
  sid.delegate = await createSession(valkey, { tenantId, sub: DELEGATE, role: 'member' })
  secretEnc = encryptSecret('stored-secret')
}, 60_000)

beforeEach(async () => {
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${tenantId}`
  await admin`DELETE FROM audit_outbox WHERE tenant_id = ${tenantId}`
  conn = randomUUID()
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, label, subject_prefix, groups_claim)
    VALUES (${conn}, ${tenantId}, ${STORED.issuer}, ${STORED.client_id}, ${secretEnc}, 'openid', '', false, 0, 'Corp', ${subjectPrefixFor(conn)}, ${STORED.groups_claim})`
})

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: `user:${DELEGATE}`, relation: 'member', object: `tenant:${tenantId}` },
    { user: `user:${DELEGATE}`, relation: 'manage_connections', object: `tenant:${tenantId}` },
  ]).catch(() => {})
  await valkey.quit()
  await app.close()
  await issuer.close()
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await pool.end()
}, 60_000)

describe('a connection manager who is not an admin', () => {
  it('starts from the right fixture', async () => {
    expect(await isTenantAdmin(fgaClient, DELEGATE, tenantId)).toBe(false)
    expect((await app.inject({ method: 'GET', url: '/admin/connections', headers: headers('delegate') })).statusCode).toBe(200)
  })

  it.each([
    ['issuer', { issuer: 'https://evil.example', clientSecret: 's' }],
    ['client id', { clientId: 'other', clientSecret: 's' }],
    ['groups claim', { groupsClaim: 'other' }],
    ['groups claim cleared', { groupsClaim: null }],
    ['trusted groups', { trustGroups: true }],
    ['trusted email', { trustEmail: true }],
  ])('cannot change the %s of an existing connection', async (_n, body) => {
    const before = await stored()
    const res = await patch('delegate', body)
    expect(res.statusCode, res.body).toBe(403)
    expect(res.json().code).toBe('admin_required')
    expect(await stored(), 'the row is unchanged').toEqual(before)
    expect(await auditRows()).toEqual([])
  })

  it.each([['trustGroups'], ['trustEmail']])('cannot create a connection with %s', async (flag) => {
    const res = await create('delegate', { issuer: 'https://new.example', clientId: 'c', label: 'New', [flag]: true })
    expect(res.statusCode, res.body).toBe(403)
    expect((await admin`SELECT id FROM tenant_oidc WHERE tenant_id = ${tenantId}`).length, 'nothing was added').toBe(1)
    // An admin may.
    const byAdmin = await create('admin', { issuer: 'https://new.example', clientId: 'c', label: 'New', [flag]: true })
    expect(byAdmin.statusCode, byAdmin.body).toBe(201)
  })

  it('keeps the rest of the job: add, label, order, secret, toggle and remove', async () => {
    const made = await create('delegate', { issuer: 'https://new.example', clientId: 'c', label: 'New', trustGroups: false, trustEmail: false })
    expect(made.statusCode, made.body).toBe(201)
    const id = (made.json() as { id: string }).id
    expect((await patch('delegate', { label: 'Renamed', scopes: 'openid email', clientSecret: 'rotated', mcpEnabled: false }, id)).statusCode).toBe(204)
    expect(await stored(id)).toMatchObject({ label: 'Renamed', scopes: 'openid email', mcp_enabled: false })
    const order = await app.inject({ method: 'POST', url: '/admin/connections/reorder', headers: headers('delegate'), payload: { ids: [id, conn] } })
    expect(order.statusCode).toBe(204)
    // Discovery refuses a local issuer, so enabling is checked up to that refusal.
    expect((await patch('delegate', { enabled: true }, id)).json().code).toBe('oidc_unreachable')
    await admin`UPDATE tenant_oidc SET enabled = true WHERE tenant_id = ${tenantId}`
    expect((await patch('delegate', { enabled: false, confirm: true }, id)).statusCode).toBe(204)
    const del = await app.inject({ method: 'DELETE', url: `/admin/connections/${id}?confirm=1`, headers: { host: HOST, cookie: `${SESSION_COOKIE}=${sid.delegate}` } })
    expect(del.statusCode, del.body).toBe(204)
  }, 60_000)

  it('can save a form that repeats the stored values, and can turn trust off', async () => {
    await admin`UPDATE tenant_oidc SET trust_groups = true, trust_email = true WHERE id = ${conn}`
    const same = { issuer: STORED.issuer, clientId: STORED.client_id, groupsClaim: STORED.groups_claim, trustGroups: true, trustEmail: true, label: 'Corp 2' }
    const res = await patch('delegate', same)
    expect(res.statusCode, res.body).toBe(204)
    expect((await stored())!.client_secret_enc, 'the secret stays').toBe(secretEnc)
    expect((await patch('delegate', { trustGroups: false, trustEmail: false })).statusCode).toBe(204)
    expect(await stored()).toMatchObject({ trust_groups: false, trust_email: false })
    expect((await patch('delegate', { trustGroups: true })).statusCode, 'but not on again').toBe(403)
  })
})

describe('a stored secret and a changed client', () => {
  it.each([['issuer', { issuer: 'https://moved.example' }], ['client id', { clientId: 'client-2' }]])(
    'an admin changing the %s must state the secret again', async (_n, change) => {
      const before = await stored()
      for (const body of [change, { ...change, clientSecret: '' }]) {
        const res = await patch('admin', body)
        expect(res.statusCode, res.body).toBe(400)
        expect(res.json().code).toBe('client_secret_required')
      }
      expect(await stored()).toEqual(before)
      expect((await patch('admin', { ...change, clientSecret: 'fresh' })).statusCode).toBe(204)
      expect((await stored())!.client_secret_enc).not.toBe(secretEnc)
    })

  it('null states a public client, and drops the old secret', async () => {
    expect((await patch('admin', { issuer: 'https://moved.example', clientSecret: null })).statusCode).toBe(204)
    expect(await stored()).toMatchObject({ issuer: 'https://moved.example', client_secret_enc: null })
  })

  it('the same rule holds on /admin/oidc', async () => {
    const put = (body: object) => app.inject({ method: 'PATCH', url: '/admin/oidc', headers: headers('admin'), payload: { enabled: false, ...body } })
    for (const change of [{ issuer: 'https://moved.example', clientId: STORED.client_id }, { issuer: STORED.issuer, clientId: 'client-2' }]) {
      const res = await put(change)
      expect(res.statusCode, res.body).toBe(400)
      expect(res.json().code).toBe('client_secret_required')
      expect(await stored()).toMatchObject({ issuer: STORED.issuer, client_id: STORED.client_id, client_secret_enc: secretEnc })
    }
    expect((await put({ issuer: STORED.issuer, clientId: STORED.client_id })).statusCode).toBe(204)
    expect((await stored())!.client_secret_enc, 'kept when nothing about the client changed').toBe(secretEnc)
    expect((await put({ issuer: 'https://moved.example', clientId: STORED.client_id, clientSecret: 'fresh' })).statusCode).toBe(204)
    expect((await stored())!.client_secret_enc).not.toBe(secretEnc)
  })
})

describe('what a connection made by a delegate can prove', () => {
  it('neither an existing member nor a group', async () => {
    const made = await create('delegate', { issuer: issuer.url, clientId: CLIENT_ID, label: 'Mine' })
    expect(made.statusCode, made.body).toBe(201)
    const id = (made.json() as { id: string }).id
    // PATCH would run discovery, which refuses a local issuer.
    await admin`UPDATE tenant_oidc SET enabled = true WHERE id = ${id}`
    const signIn = async () => {
      const start = await app.inject({ method: 'GET', url: `/auth/login?connection=${id}`, headers: { host: HOST } })
      expect(start.statusCode).toBe(302)
      const back = new URL((await fetch(start.headers.location as string, { redirect: 'manual' })).headers.get('location')!)
      const cb = await app.inject({ method: 'GET', url: back.pathname + back.search, headers: { host: HOST } })
      const cookie = String(cb.headers['set-cookie'] ?? '')
      return new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(cookie)?.[1] ?? null
    }
    // Asserting the admin's own subject does not become the admin.
    issuer.setSubject(ADMIN_SUB, { email: 'x@connid.test' })
    expect(await signIn(), 'no session for a stranger').toBeNull()
    // Linked to the delegate's own account, it signs them in and brings none of the asserted groups.
    await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub) VALUES (${tenantId}, ${id}, 'ext-me', ${DELEGATE})`
    issuer.setSubject('ext-me', { email: 'delegate@connid.test', groups: ['admins'] })
    const s = await signIn()
    expect(s, 'the linked account signs in').not.toBeNull()
    const session = await readSession(valkey, decodeURIComponent(s!))
    expect(session?.sub).toBe(DELEGATE)
    const [m] = await admin<{ groups: string[] | null }[]>`SELECT groups FROM members WHERE tenant_id = ${tenantId} AND sub = ${DELEGATE}`
    expect(m!.groups ?? []).toEqual([])
  }, 60_000)
})

describe('two edits at once', () => {
  it('refuses the one whose checks ran against fields that have since changed', async () => {
    // An open transaction holds the row, so the request below passes its checks and then waits to write.
    let request: ReturnType<typeof patch>
    await admin.begin(async (tx) => {
      await tx`UPDATE tenant_oidc SET issuer = 'https://moved.example' WHERE id = ${conn}`
      request = patch('delegate', { label: 'Renamed' })
      void request.then(() => {})
      for (let i = 0; ; i++) {
        // On another connection: a transaction keeps seeing its first reading of this view.
        const [w] = await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%UPDATE tenant_oidc SET%'`
        if (w!.n > 0) break
        if (i > 200) throw new Error('the request never reached its write')
        await new Promise((r) => setTimeout(r, 25))
      }
    })
    const res = await request!
    expect([res.statusCode, res.json().code]).toEqual([409, 'connection_changed'])
    expect(await stored()).toMatchObject({ issuer: 'https://moved.example', label: 'Corp' })
    expect(await auditRows()).toEqual([])
  }, 30_000)
})

describe('the audit trail and the report', () => {
  it('names the changed fields and never a value', async () => {
    // Something must stay able to sign people in, or the delete below is refused.
    await admin`UPDATE tenant_oidc SET enabled = true WHERE id = ${conn}`
    const made = (await create('admin', { issuer: 'https://new.example', clientId: 'secret-client', clientSecret: 'top-secret', label: 'New' })).json() as { id: string }
    await patch('admin', { clientId: 'moved-client', clientSecret: 'fresh-secret' })
    await patch('admin', { label: 'Corp' }) // changes nothing
    await app.inject({ method: 'DELETE', url: `/admin/connections/${made.id}?confirm=1`, headers: { host: HOST, cookie: `${SESSION_COOKIE}=${sid.admin}` } })
    const rows = await auditRows()
    // Rows exist only when an audit ledger is registered.
    if (!auditLedgerRegistered()) {
      expect(rows).toEqual([])
      return
    }
    expect(rows.map((r) => [r.action, r.target]).sort()).toEqual([
      ['connection.created', `connection:${made.id}`],
      ['connection.deleted', `connection:${made.id}`],
      ['connection.updated', `connection:${conn}`],
    ])
    expect(rows.every((r) => r.actor === `user:${ADMIN_SUB}`)).toBe(true)
    expect(rows.find((r) => r.action === 'connection.updated')!.changes).toEqual({ connection_fields: { from: null, to: 'client_id,client_secret' } })
    expect(JSON.stringify(rows)).not.toMatch(/moved-client|secret-client|top-secret|fresh-secret/)
  })

  it('reports delegates, edited connections and trusting connections', async () => {
    await admin`UPDATE tenant_oidc SET trust_groups = true, updated_at = created_at + interval '1 hour' WHERE id = ${conn}`
    const report = await connectionReport(admin, fgaClient)
    expect(report.workspaces).toBeGreaterThan(0)
    const mine = report.rows.find((r) => r.slug === SLUG)
    expect(mine).toEqual({ slug: SLUG, delegates: [DELEGATE], editedAfterCreation: [conn], trusting: [conn] })
  }, 120_000)
})

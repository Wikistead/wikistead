// A narrowed key must not mint another credential. Without a registered gate the key is refused.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomBytes, createHash } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { registerNarrowedKeyGate, resetNarrowedKeyGate } from '@wikistead/hooks'
import type { FastifyInstance } from 'fastify'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)

let app: FastifyInstance

/** Insert a key row directly, since no narrowed key can be issued by default. */
async function mintKey(name: string, capabilities: string[] | null): Promise<string> {
  const prefix = randomBytes(6).toString('base64url')
  const plaintext = `wks_${prefix}_${randomBytes(24).toString('base64url')}`
  await admin`
    INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope, capabilities)
    VALUES (${T}, ${OWNER}, ${`narrowkey-${name}-${STAMP}`}, ${`wks_${prefix}`},
            ${createHash('sha256').update(plaintext).digest('hex')}, 'write', ${capabilities})`
  return plaintext
}

const call = (token: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { host: 'dev.localhost', authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(payload ? { payload } : {}) })

beforeAll(async () => { app = await buildApp(); await app.ready() }, 180_000)
afterAll(async () => {
  resetNarrowedKeyGate()
  await admin`DELETE FROM api_keys WHERE tenant_id = ${T} AND name LIKE ${'narrowkey-%'}`.catch(() => {})
  await app.close(); await admin.end(); await pool.end()
}, 60_000)

describe('a narrowed key cannot mint another credential', () => {
  it.each([
    ['POST', '/api-keys', { name: 'x' }],
    ['POST', '/auth/collab-token', { pageId: 'demo' }],
    ['POST', '/share-links', { pageId: 'demo', capability: 'view' }],
  ] as const)('%s %s is refused', async (method, url, payload) => {
    registerNarrowedKeyGate(() => true)
    const token = await mintKey(`mint-${url.replace(/\W+/g, '')}`, ['view', 'comment', 'edit', 'publish', 'delete', 'share', 'settings', 'moderate', 'manageAccess'])
    const res = await call(token, method, url, payload)
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(403)
    expect(res.json().code, 'and says which rule stopped it').toBe('narrowed_key')
  }, 120_000)

  it('does not affect an un-narrowed key', async () => {
    registerNarrowedKeyGate(() => true)
    const token = await mintKey('plain-mint', null)
    const res = await call(token, 'POST', '/api-keys', { name: `narrowkey-child-${STAMP}` })
    expect(res.statusCode, `an ordinary key still issues keys: ${res.body}`).toBe(201)
    await admin`DELETE FROM api_keys WHERE name = ${`narrowkey-child-${STAMP}`}`.catch(() => {})
  }, 120_000)
})

describe('without a registered gate, a narrowed key is refused', () => {
  it('every route answers 403 instead of using the owner\'s rights', async () => {
    resetNarrowedKeyGate()
    const token = await mintKey('no-gate', ['view'])
    const res = await call(token, 'GET', '/spaces')
    expect(res.statusCode, `a narrowed key with no gate is refused: ${res.body}`).toBe(403)
    expect(res.json().code).toBe('narrowed_key')
  }, 120_000)

  it('an un-narrowed key still works', async () => {
    resetNarrowedKeyGate()
    const token = await mintKey('no-gate-plain', null)
    const res = await call(token, 'GET', '/spaces')
    expect(res.statusCode, `an ordinary key works without a gate: ${res.body}`).toBe(200)
  }, 120_000)
})

describe('the gate is asked about the registered route', () => {
  it('reaches a route the gate allows and not one it refuses', async () => {
    const seen: { method: string; routePattern: string | undefined }[] = []
    registerNarrowedKeyGate((r) => { seen.push({ method: r.method, routePattern: r.routePattern }); return !!r.capabilities?.includes('view') && r.method === 'GET' })
    const token = await mintKey('gate', ['view'])
    expect((await call(token, 'GET', '/spaces')).statusCode, 'allowed').toBe(200)
    const refused = await call(token, 'POST', '/spaces', { name: `narrowkey-space-${STAMP}` })
    expect(refused.statusCode, 'refused').toBe(403)
    // Matches on the route pattern so parameterised routes work.
    await call(token, 'GET', '/pages/demo')
    const withParam = seen.find((s) => s.routePattern?.includes(':'))
    expect(withParam, `gate not asked about the registered pattern: ${JSON.stringify(seen.slice(-4))}`).toBeTruthy()
  }, 120_000)

  it('a key narrowed to an empty list reaches nothing', async () => {
    // undefined means "not narrowed" and [] means "narrowed to nothing". Do not default one to the other.
    registerNarrowedKeyGate((r) => !!r.capabilities?.includes('view'))
    const token = await mintKey('empty', [])
    expect((await call(token, 'GET', '/spaces')).statusCode).toBe(403)
  }, 120_000)
})

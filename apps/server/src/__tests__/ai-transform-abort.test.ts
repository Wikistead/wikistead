// As in the assistant route, metering must not depend on `reply.raw.destroyed`. `app.inject()` never
// destroys a socket, so these sever a real HTTP connection.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { AddressInfo } from 'node:net'
import http from 'node:http'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool, reservedCount, waitForReserved } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { registerAIProviderFactory, resetAIProviderFactory } from '@wikistead/hooks'
import type { AIProvider, AIStreamEvent } from '@wikistead/hooks'
import { setTenantAiEnabled } from '../routes/ai.js'
import { getUsage, currentPeriodStart } from '../usage.js'
import { encryptSecret } from '../auth/secret-crypto.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const HOST = 'dev.localhost'
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const PERIOD = currentPeriodStart()
let db: TenantDb, app: FastifyInstance, port: number

const clear = () => admin`DELETE FROM usage_counters WHERE tenant_id = ${TENANT} AND resource LIKE 'ai.tokens%' AND period_start = ${PERIOD}`
const seedByokRow = () => db.sql`
  INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES (${TENANT}, 'anthropic', ${encryptSecret('sk-ai-transform-abort-test-key')}, 'claude-x')
  ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', api_key_enc = ${encryptSecret('sk-ai-transform-abort-test-key')}, model = 'claude-x'`
const deleteByokRow = () => db.sql`DELETE FROM ai_provider_configs WHERE tenant_id = ${TENANT}`.catch(() => {})

// Yields the first event immediately and pauses before each later one, so the client can disconnect
// and `reply.raw.destroyed` can flip before the loop reads the next event.
const fakeGappedProvider = (events: AIStreamEvent[], gapMs: number): AIProvider => ({
  name: 'fake',
  complete: async () => ({ text: '' }),
  async *stream() {
    for (const [i, ev] of events.entries()) {
      if (i > 0) await new Promise((r) => setTimeout(r, gapMs))
      yield ev
    }
  },
})

// Delays every event, including the first. The gap repeats per event because back-to-back yields can
// be processed in one microtask burst, before the socket-close macrotask flips `reply.raw.destroyed`.
const fakeInitialGapProvider = (events: AIStreamEvent[], gapMs: number, onStart: () => void): AIProvider => ({
  name: 'fake',
  complete: async () => ({ text: '' }),
  async *stream() {
    onStart()
    for (const ev of events) {
      await new Promise((r) => setTimeout(r, gapMs))
      yield ev
    }
  },
})

// Fails before producing any event.
const fakeThrowingProvider = (message: string): AIProvider => ({
  name: 'fake',
  complete: async () => ({ text: '' }),
  async *stream(): AsyncGenerator<AIStreamEvent> {
    throw new Error(message)
  },
})

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  app = await buildApp(); await app.ready()
  await setTenantAiEnabled(db, TENANT, true)
  await seedByokRow()
  await clear()
  await app.listen({ port: 0, host: '127.0.0.1' })
  port = (app.server.address() as AddressInfo).port
}, 30_000)
afterAll(async () => {
  resetAIProviderFactory()
  await deleteByokRow()
  await setTenantAiEnabled(db, TENANT, false).catch(() => {})
  await clear().catch(() => {})
  await app.close(); await db.release(); await valkey.quit(); await admin.end(); await pool.end()
}, 30_000)

describe('a client that destroys the connection mid-stream is still metered', () => {
  it('usage increases without recording the undelivered token split', async () => {
    // A distinctive total: if 80,000 is recorded, the 'done' event was processed after the disconnect.
    registerAIProviderFactory(() => fakeGappedProvider([
      { type: 'delta', text: 'Hello there' },
      { type: 'delta', text: ' — more than the client will ever read' },
      { type: 'done', inputTokens: 40_000, outputTokens: 40_000 },
    ], 200))
    await clear()
    const before = await getUsage(db, 'ai.tokens', PERIOD)
    const reservedBefore = reservedCount() // includes this test's own `db` handle

    const req = http.request({
      host: '127.0.0.1', port, path: '/ai/transform', method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
    })
    await new Promise<void>((resolve, reject) => {
      req.on('error', () => resolve()) // expected after destroying the request
      req.on('response', (res) => {
        res.on('data', () => { req.destroy(); resolve() }) // sever on the first chunk, inside the 200ms gap
        res.on('error', () => resolve())
      })
      req.write(JSON.stringify({ action: 'improve', text: 'hello' }))
      req.end()
    })

    // The server notices the disconnect and writes its metering in its own time.
    await expect.poll(async () => (await getUsage(db, 'ai.tokens', PERIOD)) - before, { message: 'an aborted request is still metered', timeout: 8_000 }).toBeGreaterThan(0)
    const after = await getUsage(db, 'ai.tokens', PERIOD)
    expect(after - before, 'the undelivered done event is not recorded').not.toBe(80_000)

    // With `reply.hijack()` and a destroyed socket, `finish` never fires, so `onResponse` never
    // releases `req.db`, and the route must release it itself. pool.end() would hide a leak as a delay.
    const left = await waitForReserved(reservedCount, 3000)
    expect(left, 'the tenant db handle the aborted request acquired must be returned to the pool').toBe(reservedBefore)
  }, 15_000)
})

// With no delta yet, `full` is empty. The route still meters an input-only estimate unless the call failed.
describe('destroyed before the first delta still counts', () => {
  it('usage increases even though the client never received a delta', async () => {
    // No header is sent before the first delta, so there is no response to wait for. The provider says when
    // the request has reached it, and the client leaves inside the gap before the first event.
    let reached = () => {}
    const started = new Promise<void>((resolve) => { reached = resolve })
    registerAIProviderFactory(() => fakeInitialGapProvider([
      { type: 'delta', text: 'unreachable — the client is already gone by the time this exists' },
      { type: 'done', inputTokens: 40_000, outputTokens: 40_000 },
    ], 1000, () => reached()))
    await clear()
    const before = await getUsage(db, 'ai.tokens', PERIOD)

    const req = http.request({
      host: '127.0.0.1', port, path: '/ai/transform', method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
    })
    req.on('error', () => {}) // expected after destroying the request
    req.write(JSON.stringify({ action: 'improve', text: 'hello' }))
    req.end()
    await started
    req.destroy()

    await expect.poll(async () => (await getUsage(db, 'ai.tokens', PERIOD)) - before, { message: 'a connection closed before any delta is still metered', timeout: 8_000 }).toBeGreaterThan(0)
    const after = await getUsage(db, 'ai.tokens', PERIOD)
    expect(after - before, 'the undelivered done event is not recorded').not.toBe(80_000)
  }, 15_000)
})

// A provider call that throws before producing anything may never have consumed tokens, so it is not metered.
describe('a provider failure with no prior delta is not metered', () => {
  it('usage does not change when the provider throws before any event', async () => {
    registerAIProviderFactory(() => fakeThrowingProvider('immediate upstream failure, test fixture'))
    await clear()
    const before = await getUsage(db, 'ai.tokens', PERIOD)

    // No disconnect here, so app.inject() is enough.
    await app.inject({
      method: 'POST', url: '/ai/transform',
      headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
      payload: JSON.stringify({ action: 'improve', text: 'hello' }),
    })

    const after = await getUsage(db, 'ai.tokens', PERIOD)
    expect(after, 'a provider failure with no output is not metered').toBe(before)
  }, 15_000)
})

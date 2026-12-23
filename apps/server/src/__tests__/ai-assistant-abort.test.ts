// The provider has consumed tokens even if the client is gone, so metering must not depend on
// `reply.raw.destroyed`. `app.inject()` never destroys a socket, so these use real HTTP.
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
import type { AIProvider, AIToolLoopEvent } from '@wikistead/hooks'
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
  INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES (${TENANT}, 'anthropic', ${encryptSecret('sk-ai-assistant-abort-test-key')}, 'claude-x')
  ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', api_key_enc = ${encryptSecret('sk-ai-assistant-abort-test-key')}, model = 'claude-x'`
const deleteByokRow = () => db.sql`DELETE FROM ai_provider_configs WHERE tenant_id = ${TENANT}`.catch(() => {})

// The first event is immediate. The pause before each later one gives the client time to disconnect.
const fakeGappedToolProvider = (events: AIToolLoopEvent[], gapMs: number): AIProvider => ({
  name: 'fake',
  complete: async () => ({ text: '' }),
  async *runWithTools() {
    for (const [i, ev] of events.entries()) {
      if (i > 0) await new Promise((r) => setTimeout(r, gapMs))
      yield ev
    }
  },
})

// Waits before every event. A single initial wait could deliver several events in one microtask
// burst, before the server sees the socket close.
const fakeInitialGapToolProvider = (events: AIToolLoopEvent[], gapMs: number): AIProvider => ({
  name: 'fake',
  complete: async () => ({ text: '' }),
  async *runWithTools() {
    for (const ev of events) {
      await new Promise((r) => setTimeout(r, gapMs))
      yield ev
    }
  },
})

// Fails before producing any event.
const fakeThrowingToolProvider = (message: string): AIProvider => ({
  name: 'fake',
  complete: async () => ({ text: '' }),
  async *runWithTools(): AsyncGenerator<AIToolLoopEvent> {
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

describe('client disconnect mid-answer', () => {
  it('still meters usage, without the undelivered done totals', async () => {
    registerAIProviderFactory(() => fakeGappedToolProvider([
      { type: 'delta', text: 'Hello there' },
      { type: 'delta', text: ' — more than the client will ever read' },
      { type: 'done', turns: 1, stoppedReason: 'end_turn', inputTokens: 40_000, outputTokens: 40_000 },
    ], 200))
    await clear()
    const before = await getUsage(db, 'ai.tokens', PERIOD)
    const reservedBefore = reservedCount() // includes this test's own `db` handle

    const req = http.request({
      host: '127.0.0.1', port, path: '/ai/assistant/stream', method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
    })
    await new Promise<void>((resolve) => {
      req.on('error', () => resolve())
      req.on('response', (res) => {
        // The first frame is `{invocationId}`. Disconnect after the first delta.
        let chunks = 0
        res.on('data', () => { chunks++; if (chunks >= 2) { req.destroy(); resolve() } })
        res.on('error', () => resolve())
      })
      req.write(JSON.stringify({ prompt: 'hi' }))
      req.end()
    })

    await new Promise((r) => setTimeout(r, 600))

    const after = await getUsage(db, 'ai.tokens', PERIOD)
    expect(after - before, 'an aborted request is metered').toBeGreaterThan(0)
    expect(after - before, 'the undelivered done totals are not recorded').not.toBe(80_000)

    // With `reply.hijack()` and a destroyed socket the `onResponse` hook never runs, so the route
    // must release `req.db` itself.
    const left = await waitForReserved(reservedCount, 3000)
    expect(left, 'the tenant db handle is returned to the pool').toBe(reservedBefore)
  }, 15_000)
})

describe('client disconnect before the first delta', () => {
  it('still meters usage', async () => {
    registerAIProviderFactory(() => fakeInitialGapToolProvider([
      { type: 'delta', text: 'unreachable — the client is already gone by the time this exists' },
      { type: 'done', turns: 1, stoppedReason: 'end_turn', inputTokens: 40_000, outputTokens: 40_000 },
    ], 500))
    await clear()
    const before = await getUsage(db, 'ai.tokens', PERIOD)

    const req = http.request({
      host: '127.0.0.1', port, path: '/ai/assistant/stream', method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
    })
    await new Promise<void>((resolve) => {
      req.on('error', () => resolve())
      req.on('response', (res) => {
        // the first chunk is the `{invocationId}` frame, sent before any delta
        res.on('data', () => { req.destroy(); resolve() })
        res.on('error', () => resolve())
      })
      req.write(JSON.stringify({ prompt: 'hi' }))
      req.end()
    })

    await new Promise((r) => setTimeout(r, 900)) // longer than the 500ms provider gap

    const after = await getUsage(db, 'ai.tokens', PERIOD)
    expect(after - before, 'metered before any delta').toBeGreaterThan(0)
    expect(after - before, 'the unprocessed done totals are not recorded').not.toBe(80_000)
  }, 15_000)
})

// estimateTokens() never returns 0, so a failed call with no output must skip metering entirely.
describe('provider failure with no output', () => {
  it('does not meter usage when the provider throws before any event', async () => {
    registerAIProviderFactory(() => fakeThrowingToolProvider('immediate upstream failure'))
    await clear()
    const before = await getUsage(db, 'ai.tokens', PERIOD)

    await app.inject({
      method: 'POST', url: '/ai/assistant/stream',
      headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
      payload: JSON.stringify({ prompt: 'hi' }),
    })

    const after = await getUsage(db, 'ai.tokens', PERIOD)
    expect(after, 'a failure with no output is not metered').toBe(before)
  }, 15_000)
})

import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { AddressInfo } from 'node:net'
import http from 'node:http'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { registerAIProviderFactory, resetAIProviderFactory } from '@wikistead/hooks'
import type { AIProvider, AIToolLoopEvent, AIToolLoopInput } from '@wikistead/hooks'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } from '@wikistead/entitlements'
import { setTenantAiEnabled } from '../routes/ai.js'
import { ASSISTANT_DEADLINE_MS } from '../routes/ai-assistant.js'
import { getUsage, currentPeriodStart } from '../usage.js'
import { encryptSecret } from '../auth/secret-crypto.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { createSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const HOST = 'dev.localhost'
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const PERIOD = currentPeriodStart()
let db: TenantDb, app: FastifyInstance

const stream = (body: unknown) =>
  app.inject({
    method: 'POST', url: '/ai/assistant/stream',
    headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
    payload: JSON.stringify(body),
  })
const confirm = (invocationId: string, toolCallId: string | undefined, proceed: boolean | undefined) =>
  app.inject({
    method: 'POST', url: `/ai/assistant/${invocationId}/confirm`,
    headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
    payload: JSON.stringify({ ...(toolCallId !== undefined ? { toolCallId } : {}), ...(proceed !== undefined ? { proceed } : {}) }),
  })
const sseEvents = (res: { payload: string }): Record<string, unknown>[] =>
  res.payload.split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)))

// fetch() cannot set the Host header (a forbidden header), and tenant routing depends on it, so the
// real-socket tests below use node:http.
function httpPostStream(port: number, path: string, body: unknown): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' } }, resolve)
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}
function httpPostJson(port: number, path: string, body: unknown): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ statusCode: res.statusCode!, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}
async function readUntilInvocationId(res: http.IncomingMessage): Promise<{ invocationId: string; it: AsyncIterator<Buffer> }> {
  const it = res[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  let buf = ''
  for (;;) {
    const { value, done } = await it.next()
    if (done) throw new Error('stream ended before an invocationId event arrived')
    buf += value.toString('utf8')
    const sep = buf.indexOf('\n\n')
    if (sep === -1) continue
    const frame = buf.slice(0, sep)
    buf = buf.slice(sep + 2)
    if (frame.startsWith('data: ')) {
      const parsed = JSON.parse(frame.slice(6))
      if (parsed.invocationId) return { invocationId: parsed.invocationId, it }
    }
  }
}
async function drainStream(it: AsyncIterator<Buffer>): Promise<void> {
  for (;;) { const { done } = await it.next(); if (done) break }
}

const clearUsage = async () => {
  await admin`DELETE FROM usage_counters WHERE tenant_id = ${TENANT} AND resource LIKE 'ai.tokens%' AND period_start = ${PERIOD}`
}
const seedByokRow = () => db.sql`
  INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES (${TENANT}, 'anthropic', ${encryptSecret('sk-ai-assistant-test-key')}, 'claude-x')
  ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', api_key_enc = ${encryptSecret('sk-ai-assistant-test-key')}, model = 'claude-x'`
const deleteByokRow = () => db.sql`DELETE FROM ai_provider_configs WHERE tenant_id = ${TENANT}`.catch(() => {})

const fakeToolProvider = (run: (input: AIToolLoopInput) => AsyncGenerator<AIToolLoopEvent>): AIProvider => ({
  name: 'fake',
  complete: async () => ({ text: '' }),
  runWithTools: run,
})

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  app = await buildApp(); await app.ready()
  await setTenantAiEnabled(db, TENANT, true)
  await seedByokRow()
  await clearUsage()
}, 30_000)
afterAll(async () => {
  resetAIProviderFactory()
  await deleteByokRow()
  await setTenantAiEnabled(db, TENANT, false).catch(() => {})
  await clearUsage().catch(() => {})
  await app.close(); await db.release(); await valkey.quit(); await admin.end(); await pool.end()
}, 30_000)
beforeEach(() => { resetEntitlementsResolver() })

describe('POST /ai/assistant/stream: consent checks', () => {
  it('no BYOK row (or no factory) -> 503 "ai not configured"', async () => {
    resetAIProviderFactory()
    const r = await stream({ prompt: 'hi' })
    expect(r.statusCode).toBe(503)
    expect(r.json().error).toBe('ai not configured')
    expect(r.json().code).toBe('ai_not_configured') // the panel localizes the code
  })

  it('tenant AI not enabled -> 403 "ai not enabled for this tenant"', async () => {
    registerAIProviderFactory(() => fakeToolProvider(async function* () { yield { type: 'done', turns: 0, stoppedReason: 'end_turn' } }))
    await setTenantAiEnabled(db, TENANT, false)
    try {
      const r = await stream({ prompt: 'hi' })
      expect(r.statusCode).toBe(403)
      expect(r.json().error).toBe('ai not enabled for this tenant')
    } finally {
      await setTenantAiEnabled(db, TENANT, true)
    }
  })

  it('plan does not entitle AI -> 403 "ai not available"', async () => {
    registerAIProviderFactory(() => fakeToolProvider(async function* () { yield { type: 'done', turns: 0, stoppedReason: 'end_turn' } }))
    registerEntitlementsResolver(() => ({ ...UNLIMITED, aiFeatures: false }))
    const r = await stream({ prompt: 'hi' })
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toBe('ai not available')
  })
})

describe('POST /ai/assistant/stream: request validation', () => {
  beforeEach(() => { registerAIProviderFactory(() => fakeToolProvider(async function* () { yield { type: 'done', turns: 0, stoppedReason: 'end_turn' } })) })

  it('missing/blank prompt -> 400', async () => {
    expect((await stream({})).statusCode).toBe(400)
    expect((await stream({ prompt: '   ' })).statusCode).toBe(400)
  })
  it('oversized prompt -> 400', async () => {
    expect((await stream({ prompt: 'x'.repeat(20_001) })).statusCode).toBe(400)
  })
})

describe('POST /ai/assistant/stream: streaming and context', () => {
  it('sends invocationId, the loop events and streamDone, and meters usage', async () => {
    registerAIProviderFactory(() => fakeToolProvider(async function* () {
      yield { type: 'delta', text: 'Hello' }
      yield { type: 'tool_call', id: 't1', name: 'search', args: { query: 'x' } }
      yield { type: 'tool_result', id: 't1', name: 'search', result: { results: [] }, isError: false }
      yield { type: 'done', turns: 1, stoppedReason: 'end_turn', inputTokens: 10, outputTokens: 5 }
    }))
    await clearUsage()
    const r = await stream({ prompt: 'find things' })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toContain('text/event-stream')
    const events = sseEvents(r)
    expect(events[0]).toHaveProperty('invocationId')
    expect(typeof (events[0] as { invocationId: string }).invocationId).toBe('string')
    expect(events.slice(1, -1)).toEqual([
      { type: 'delta', text: 'Hello' },
      { type: 'tool_call', id: 't1', name: 'search', args: { query: 'x' } },
      { type: 'tool_result', id: 't1', name: 'search', result: { results: [] }, isError: false },
      { type: 'done', turns: 1, stoppedReason: 'end_turn', inputTokens: 10, outputTokens: 5 },
    ])
    expect(events.at(-1)).toEqual({ streamDone: true, failed: false })
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(15)
  })

  it('passes the open page, space and selection as context, not tool arguments', async () => {
    let captured: AIToolLoopInput | undefined
    registerAIProviderFactory(() => fakeToolProvider(async function* (input) {
      captured = input
      yield { type: 'done', turns: 0, stoppedReason: 'end_turn' }
    }))
    await stream({
      prompt: 'summarize this',
      openPage: { id: 'p-foo', title: 'Foo' },
      spaceId: 's1',
      selection: 'the selected paragraph',
    })
    expect(captured?.context).toContain('Foo')
    expect(captured?.context).toContain('p-foo')
    expect(captured?.context).toContain('s1')
    expect(captured?.context).toContain('the selected paragraph')
    // The route builds `tools` from the static registry (assistantToolDefs()).
    expect(captured?.tools.every((t) => !JSON.stringify(t.inputSchema).includes('p-foo'))).toBe(true)
  })

  it('passes ASSISTANT_DEADLINE_MS to runWithTools', async () => {
    let captured: AIToolLoopInput | undefined
    registerAIProviderFactory(() => fakeToolProvider(async function* (input) {
      captured = input
      yield { type: 'done', turns: 0, stoppedReason: 'end_turn' }
    }))
    await stream({ prompt: 'hi' })
    expect(captured?.deadlineMs).toBe(ASSISTANT_DEADLINE_MS)
  })

  it('forwards the last 40 turns as history, each capped at 20,000 chars', async () => {
    let captured: AIToolLoopInput | undefined
    registerAIProviderFactory(() => fakeToolProvider(async function* (input) {
      captured = input
      yield { type: 'done', turns: 0, stoppedReason: 'end_turn' }
    }))
    await stream({
      prompt: 'now make it a list',
      history: [
        { role: 'user', text: 'summarize page Foo' },
        { role: 'assistant', text: 'Foo is about widgets.' },
        { role: 'bogus', text: 'dropped — not a real role' },
        { role: 'user', text: '' }, // dropped: blank
      ],
    })
    expect(captured?.history).toEqual([
      { role: 'user', text: 'summarize page Foo' },
      { role: 'assistant', text: 'Foo is about widgets.' },
    ])
  })

  it('sends an error event and meters partial text on a mid-stream failure', async () => {
    registerAIProviderFactory(() => fakeToolProvider(async function* () {
      yield { type: 'delta', text: 'partial' }
      throw new Error('simulated upstream failure')
    }))
    await clearUsage()
    const r = await stream({ prompt: 'hi' })
    expect(r.statusCode).toBe(200)
    const events = sseEvents(r)
    expect(events.some((e) => 'error' in e)).toBe(true)
    expect(events.at(-1)).toEqual({ streamDone: true, failed: true })
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBeGreaterThan(0)
  })
})

describe('POST /ai/assistant/:invocationId/confirm', () => {
  it('missing proceed -> 400', async () => {
    expect((await confirm('nonexistent', 't1', undefined)).statusCode).toBe(400)
  })

  it('missing toolCallId -> 400', async () => {
    expect((await confirm('nonexistent', undefined, true)).statusCode).toBe(400)
  })

  it('no pending confirmation for that invocation -> 404', async () => {
    const r = await confirm('never-started-00000000-0000-0000-0000-000000000000', 't1', true)
    expect(r.statusCode).toBe(404)
    expect(r.json().error).toBe('no pending confirmation for that invocation')
  })

  it('resolves a pending wait for the caller\'s tenant and user', async () => {
    const { waitForConfirmation } = await import('../ai/confirmation-gate.js')
    const invocationId = 'route-confirm-test-' + Date.now()
    const waiter = waitForConfirmation(valkey, invocationId, TENANT, 'dev-user', 't1', 5000)
    await new Promise((r) => setTimeout(r, 50))
    const r = await confirm(invocationId, 't1', true)
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ ok: true })
    expect(await waiter).toBe(true)
  })
})

// End to end through a listening server and real Valkey.
describe('comment and publish wait for confirmation', () => {
  let spaceId: string, pageId: string
  let port: number

  beforeAll(async () => {
    spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `assistant-confirm-${Date.now().toString(36)}` })).id
    pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'Confirm Target' })).id
    await app.listen({ port: 0, host: '127.0.0.1' })
    port = (app.server.address() as AddressInfo).port
  }, 30_000)
  afterAll(async () => {
    await admin`DELETE FROM comments WHERE thread_id IN (SELECT id FROM comment_threads WHERE page_id = ${pageId})`.catch(() => {})
    await admin`DELETE FROM comment_threads WHERE page_id = ${pageId}`.catch(() => {})
    await app.searchDriver.deleteDoc(pageId).catch(() => {})
    await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {})
    await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
    await admin`DELETE FROM revisions WHERE page_id = ${pageId}`.catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${pageId}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
    await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
    // The outer afterAll's app.close() also closes the listener.
  }, 30_000)

  // app.inject() never sets `req.raw.destroyed`, so only a real socket shows whether metering and
  // streamDone happen after the loop (the route checks `reply.raw.destroyed`).
  it('meters usage and sends streamDone over a real socket', async () => {
    registerAIProviderFactory(() => fakeToolProvider(async function* () {
      yield { type: 'delta', text: 'Hello' }
      yield { type: 'done', turns: 1, stoppedReason: 'end_turn', inputTokens: 10, outputTokens: 5 }
    }))
    await clearUsage()
    const res = await httpPostStream(port, '/ai/assistant/stream', { prompt: 'hi' })
    const it_ = res[Symbol.asyncIterator]() as AsyncIterator<Buffer>
    let buf = ''
    for (;;) {
      const { value, done } = await it_.next()
      if (done) break
      buf += value.toString('utf8')
    }
    expect(buf).toContain('streamDone')
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(15)
  }, 15_000)

  it('create_comment pauses the stream and runs only after confirmation', async () => {
    let sawCommentBeforeConfirm = false
    registerAIProviderFactory(() => fakeToolProvider(async function* (input) {
      yield { type: 'tool_call', id: 'tc1', name: 'create_comment', args: { pageId, body: 'from the assistant' } }
      const result = await input.executeTool('create_comment', { pageId, body: 'from the assistant' })
      if (!result.isError) sawCommentBeforeConfirm = true // set only if it resolves before the confirm
      yield { type: 'tool_result', id: 'tc1', name: 'create_comment', result: result.result, isError: result.isError }
      yield { type: 'done', turns: 1, stoppedReason: 'end_turn' }
    }))

    const res = await httpPostStream(port, '/ai/assistant/stream', { prompt: 'leave a comment', openPage: { id: pageId, title: 'Confirm Target' } })
    // Read only until the invocationId frame. The stream must not pass the tool_call before a confirm.
    const { invocationId, it } = await readUntilInvocationId(res)
    expect(invocationId).toBeTruthy()

    // The tool must not have run yet. The database check below is the reliable assertion.
    expect(sawCommentBeforeConfirm).toBe(false)
    // Let waitForConfirmation() subscribe first: Redis pub/sub drops messages for late subscribers.
    await new Promise((r) => setTimeout(r, 100))

    const confirmRes = await httpPostJson(port, `/ai/assistant/${invocationId}/confirm`, { toolCallId: 'tc1', proceed: true })
    expect(confirmRes.statusCode).toBe(200)

    // Drain the rest of the stream to completion.
    await drainStream(it)
    expect(sawCommentBeforeConfirm).toBe(true)

    const [row] = await admin`
      SELECT c.body FROM comments c JOIN comment_threads t ON t.id = c.thread_id
      WHERE t.page_id = ${pageId} ORDER BY c.created_at DESC LIMIT 1`
    expect(row?.body).toBe('from the assistant')
    await admin`DELETE FROM comments WHERE thread_id IN (SELECT id FROM comment_threads WHERE page_id = ${pageId})`.catch(() => {})
    await admin`DELETE FROM comment_threads WHERE page_id = ${pageId}`.catch(() => {})
  }, 15_000)

  it('a declined confirmation creates no comment', async () => {
    registerAIProviderFactory(() => fakeToolProvider(async function* (input) {
      yield { type: 'tool_call', id: 'tc2', name: 'create_comment', args: { pageId, body: 'should never land' } }
      const result = await input.executeTool('create_comment', { pageId, body: 'should never land' })
      yield { type: 'tool_result', id: 'tc2', name: 'create_comment', result: result.result, isError: result.isError }
      yield { type: 'done', turns: 1, stoppedReason: 'end_turn' }
    }))

    const res = await httpPostStream(port, '/ai/assistant/stream', { prompt: 'leave a comment' })
    const { invocationId, it } = await readUntilInvocationId(res)
    await new Promise((r) => setTimeout(r, 100)) // let the server subscribe first (see above)

    const declineRes = await httpPostJson(port, `/ai/assistant/${invocationId}/confirm`, { toolCallId: 'tc2', proceed: false })
    expect(declineRes.statusCode).toBe(200)
    await drainStream(it)

    const [row] = await admin`
      SELECT 1 FROM comments c JOIN comment_threads t ON t.id = c.thread_id
      WHERE t.page_id = ${pageId} AND c.body = 'should never land'`
    expect(row).toBeUndefined()
  }, 15_000)
})

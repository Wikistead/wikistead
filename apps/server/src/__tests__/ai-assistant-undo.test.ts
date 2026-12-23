// A fake collab pod on Valkey acks `wks:mcpedit:*`. The collab side is in mcp-edit-apply.test.ts.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { registerAIProviderFactory, resetAIProviderFactory } from '@wikistead/hooks'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } from '@wikistead/entitlements'
import { setTenantAiEnabled } from '../routes/ai.js'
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
let db: TenantDb, app: FastifyInstance

const undo = (body: unknown) =>
  app.inject({
    method: 'POST', url: '/ai/assistant/undo/edit_body',
    headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
    payload: JSON.stringify(body),
  })

// Records every mcpedit request it decoded (for wire-level assertions) and acks each one with
// whatever `setAck` last configured (default: a bare success).
function fakePod() {
  const sub = new IORedis(TEST_VALKEY_URL)
  const seen: Record<string, unknown>[] = []
  let ackWith: (req: Record<string, unknown>) => Record<string, unknown> = () => ({ ok: true })
  const ready = sub.psubscribe('wks:mcpedit:*')
  sub.on('pmessage', (_pattern: string, _channel: string, data: string) => {
    const req = JSON.parse(data) as Record<string, unknown>
    seen.push(req)
    void valkey.publish(`wks:mcpeditack:${req.reqId as string}`, JSON.stringify(ackWith(req)))
  })
  return {
    seen,
    setAck: (fn: (req: Record<string, unknown>) => Record<string, unknown>) => { ackWith = fn },
    ready: ready.then(() => undefined),
    close: () => sub.disconnect(),
  }
}

const seedByokRow = () => db.sql`
  INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES (${TENANT}, 'anthropic', ${encryptSecret('sk-ai-assistant-undo-test-key')}, 'claude-x')
  ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', api_key_enc = ${encryptSecret('sk-ai-assistant-undo-test-key')}, model = 'claude-x'`
const deleteByokRow = () => db.sql`DELETE FROM ai_provider_configs WHERE tenant_id = ${TENANT}`.catch(() => {})

let spaceId: string, pageId: string
let pod: ReturnType<typeof fakePod>

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  app = await buildApp(); await app.ready()
  await setTenantAiEnabled(db, TENANT, true)
  await seedByokRow()
  registerAIProviderFactory(() => ({ name: 'fake', complete: async () => ({ text: '' }) }))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `assistant-undo-${Date.now().toString(36)}` })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'Undo Target' })).id
  pod = fakePod()
  await pod.ready
}, 30_000)
afterAll(async () => {
  pod.close()
  resetAIProviderFactory()
  await deleteByokRow()
  await setTenantAiEnabled(db, TENANT, false).catch(() => {})
  await app.searchDriver.deleteDoc(pageId).catch(() => {})
  await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {})
  await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
  await admin`DELETE FROM revisions WHERE page_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await app.close(); await db.release(); await valkey.quit(); await admin.end(); await pool.end()
}, 30_000)
beforeEach(() => { resetEntitlementsResolver(); pod.seen.length = 0; pod.setAck(() => ({ ok: true })) })

describe('POST /ai/assistant/undo/edit_body: consent checks', () => {
  it('plan does not entitle AI -> 403 "ai not available"', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, aiFeatures: false }))
    const r = await undo({ pageId, content: 'x' })
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toBe('ai not available')
  })

  it('tenant AI not enabled -> 403 "ai not enabled for this tenant"', async () => {
    await setTenantAiEnabled(db, TENANT, false)
    try {
      const r = await undo({ pageId, content: 'x' })
      expect(r.statusCode).toBe(403)
      expect(r.json().error).toBe('ai not enabled for this tenant')
    } finally {
      await setTenantAiEnabled(db, TENANT, true)
    }
  })

  it('no BYOK row -> 503 "ai not configured"', async () => {
    await deleteByokRow()
    try {
      const r = await undo({ pageId, content: 'x' })
      expect(r.statusCode).toBe(503)
      expect(r.json().error).toBe('ai not configured')
    } finally {
      await seedByokRow()
    }
  })
})

describe('POST /ai/assistant/undo/edit_body: request validation', () => {
  it('missing pageId -> 400', async () => {
    expect((await undo({ content: 'x' })).statusCode).toBe(400)
  })
  it('missing content -> 400', async () => {
    expect((await undo({ pageId })).statusCode).toBe(400)
  })
  it('oversized content -> 400, and the fake pod never sees it', async () => {
    const r = await undo({ pageId, content: 'x'.repeat(256_001) })
    expect(r.statusCode).toBe(400)
    expect(pod.seen.length).toBe(0)
  })
})

describe('POST /ai/assistant/undo/edit_body: authorization', () => {
  it('returns 403 for a page the caller cannot edit and dispatches nothing', async () => {
    const r = await undo({ pageId: 'nonexistent-page-id', content: 'x' })
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toBe('cannot edit that page')
    expect(pod.seen.length).toBe(0)
  })
})

describe('POST /ai/assistant/undo/edit_body: dispatch', () => {
  it('sends op:"restore_draft" with the caller-supplied content, and 200s on a successful ack', async () => {
    const r = await undo({ pageId, content: '# Restored\n\nprior text' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ ok: true })
    expect(pod.seen.length).toBe(1)
    expect(pod.seen[0]).toMatchObject({ op: 'restore_draft', content: '# Restored\n\nprior text', tenant: TENANT, user: 'user:dev-user' })
  })

  it('accepts empty content to restore a blank draft', async () => {
    const r = await undo({ pageId, content: '' })
    expect(r.statusCode).toBe(200)
    expect(pod.seen[0]).toMatchObject({ op: 'restore_draft', content: '' })
  })

  it('maps a "forbidden" refusal to 409 with the same message as edit_body', async () => {
    pod.setAck(() => ({ ok: false, error: 'forbidden' }))
    const r = await undo({ pageId, content: 'x' })
    expect(r.statusCode).toBe(409)
    expect(r.json().error).toBe('cannot edit that page')
  })

  it('a pod-side non-authz refusal maps to 409 with its own message', async () => {
    pod.setAck(() => ({ ok: false, error: 'edit failed' }))
    const r = await undo({ pageId, content: 'x' })
    expect(r.statusCode).toBe(409)
    expect(r.json().error).toBe('edit failed')
  })

})

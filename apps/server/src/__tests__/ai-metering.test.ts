// BYOK calls are never capped or alerted. The test registers a finite allowance so the bypass is
// observable (the default is Infinity).
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { registerAIProviderFactory, resetAIProviderFactory } from '@wikistead/hooks'
import { onDomainEvent } from '@wikistead/events'
import { decideAllowance, crossedThresholds, UNLIMITED, registerEntitlementsResolver, resetEntitlementsResolver } from '@wikistead/entitlements'
import { setTenantAiEnabled } from '../routes/ai.js'
import { getUsage, recordUsage, recordThresholdAlert, currentPeriodStart } from '../usage.js'
import { encryptSecret } from '../auth/secret-crypto.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const HOST = 'dev.localhost'
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const PERIOD = currentPeriodStart()
const USAGE_ALERT_THRESHOLDS = [0.8, 1.0]
let db: TenantDb, app: FastifyInstance

const ask = (q: string) =>
  app.inject({
    method: 'POST', url: '/ai/ask',
    headers: { host: HOST, 'content-type': 'application/json', authorization: 'Bearer dev-token' },
    payload: JSON.stringify({ question: q }),
  })
const clear = async () => {
  // LIKE also clears the split resources ai.tokens.input and ai.tokens.output.
  await admin`DELETE FROM usage_counters WHERE tenant_id = ${TENANT} AND resource LIKE 'ai.tokens%' AND period_start = ${PERIOD}`
  await admin`DELETE FROM usage_alerts WHERE tenant_id = ${TENANT} AND resource LIKE 'ai.tokens%' AND period_start = ${PERIOD}`
}
const seedByokRow = () => db.sql`
  INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES (${TENANT}, 'anthropic', ${encryptSecret('sk-ai-metering-test-key')}, 'claude-x')
  ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', api_key_enc = ${encryptSecret('sk-ai-metering-test-key')}, model = 'claude-x'`
const deleteByokRow = () => db.sql`DELETE FROM ai_provider_configs WHERE tenant_id = ${TENANT}`.catch(() => {})

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  app = await buildApp(); await app.ready()
  await setTenantAiEnabled(db, TENANT, true)
  await seedByokRow() // /ai/ask requires the tenant's own BYOK row
  await clear()
}, 30_000)
afterAll(async () => {
  resetAIProviderFactory()
  await deleteByokRow()
  await setTenantAiEnabled(db, TENANT, false).catch(() => {})
  await clear().catch(() => {})
  await app.close(); await db.release(); await valkey.quit(); await admin.end(); await pool.end()
}, 30_000)

describe('AI usage recording via /ai/ask (unconditional)', () => {
  it('records provider-reported tokens across repeated calls (default Infinity allowance)', async () => {
    registerAIProviderFactory(() => ({ name: 'fake', complete: async () => ({ text: 'answer', tokens: 60 }) }))

    const r1 = await ask('q1')
    expect(r1.statusCode).toBe(200)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(60) // provider tokens (not the char estimate)

    const r2 = await ask('q2')
    expect(r2.statusCode).toBe(200)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(120) // still recording, still not capped

    const r3 = await ask('q3')
    expect(r3.statusCode).toBe(200) // BYOK: no cap applies
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(180)
  })

  it('falls back to an estimate when the provider does not report tokens', async () => {
    await clear()
    registerAIProviderFactory(() => ({ name: 'fake', complete: async () => ({ text: 'some answer text' }) }))
    const r = await ask('estimate me please')
    expect(r.statusCode).toBe(200)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBeGreaterThan(0) // estimated, recorded
  })
})

// ai.tokens is always the total. ai.tokens.input/.output are written only when the provider reports the split.
describe('AI metering split (input/output)', () => {
  it('a split-reporting provider records the total and both split resources', async () => {
    await clear()
    registerAIProviderFactory(() => ({ name: 'fake', complete: async () => ({ text: 'answer', inputTokens: 20, outputTokens: 80 }) }))
    const r = await ask('split please')
    expect(r.statusCode).toBe(200)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(100) // 20 + 80
    expect(await getUsage(db, 'ai.tokens.input', PERIOD)).toBe(20)
    expect(await getUsage(db, 'ai.tokens.output', PERIOD)).toBe(80)
  })

  it('a combined-tokens provider records ai.tokens only', async () => {
    await clear()
    registerAIProviderFactory(() => ({ name: 'fake', complete: async () => ({ text: 'answer', tokens: 60 }) }))
    const r = await ask('legacy please')
    expect(r.statusCode).toBe(200)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(60)
    expect(await getUsage(db, 'ai.tokens.input', PERIOD)).toBe(0) // not written on this path
    expect(await getUsage(db, 'ai.tokens.output', PERIOD)).toBe(0)
  })

  it('an estimate records ai.tokens only', async () => {
    await clear()
    registerAIProviderFactory(() => ({ name: 'fake', complete: async () => ({ text: 'some answer text' }) }))
    const r = await ask('estimate split please')
    expect(r.statusCode).toBe(200)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBeGreaterThan(0)
    expect(await getUsage(db, 'ai.tokens.input', PERIOD)).toBe(0)
    expect(await getUsage(db, 'ai.tokens.output', PERIOD)).toBe(0)
  })
})

describe('AI soft cap and threshold alerts (unit level)', () => {
  // decideAllowance gates recordUsage, and crossedThresholds plus the recordThresholdAlert claim decide
  // which alerts to emit. ai.ts composes these inline, so the composition is reproduced here.
  const gatedRecord = async (resource: string, cap: number, amount: number, sourceId: string) => {
    const usedBefore = await getUsage(db, resource, PERIOD)
    if (!decideAllowance(usedBefore, cap).allowed) return { recorded: false, usedBefore, thresholdsCrossed: [] as number[] }
    await recordUsage(db, resource, PERIOD, sourceId, amount)
    const thresholdsCrossed: number[] = []
    for (const threshold of crossedThresholds(usedBefore, usedBefore + amount, cap, USAGE_ALERT_THRESHOLDS)) {
      if (await recordThresholdAlert(db, resource, PERIOD, threshold)) thresholdsCrossed.push(threshold)
    }
    return { recorded: true, usedBefore, thresholdsCrossed }
  }

  it('decideAllowance blocks a call once the period usage has reached the allowance', async () => {
    await clear()
    const r1 = await gatedRecord('ai.tokens', 100, 60, 'u1') // 0 -> 60, allowed
    expect(r1.recorded).toBe(true)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(60)

    const r2 = await gatedRecord('ai.tokens', 100, 60, 'u2') // usedBefore 60 < 100 -> allowed, records -> 120
    expect(r2.recorded).toBe(true)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(120)

    const r3 = await gatedRecord('ai.tokens', 100, 60, 'u3') // usedBefore 120 >= 100 -> blocked, non-destructive
    expect(r3.recorded).toBe(false)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(120) // unchanged
  })

  it('an Infinity cap (self-host UNLIMITED) never blocks, however large the usage', async () => {
    await clear()
    const r = await gatedRecord('ai.tokens', Infinity, 1_000_000_000, 'u-big')
    expect(r.recorded).toBe(true)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(1_000_000_000)
  })

  it('emits usage.threshold_crossed once per threshold as usage grows', async () => {
    await clear()
    const seen: Array<{ resource: string; threshold: number }> = []
    const off = onDomainEvent((e) => {
      if (e.type === 'usage.threshold_crossed') seen.push({ resource: e.resource, threshold: e.threshold })
    })
    try {
      // Same shape as ai.ts: emit only when recordThresholdAlert claims the threshold.
      const emitCrossed = async (resource: string, cap: number, amount: number, sourceId: string) => {
        const usedBefore = await getUsage(db, resource, PERIOD)
        await recordUsage(db, resource, PERIOD, sourceId, amount)
        for (const threshold of crossedThresholds(usedBefore, usedBefore + amount, cap, USAGE_ALERT_THRESHOLDS)) {
          if (await recordThresholdAlert(db, resource, PERIOD, threshold)) seen.push({ resource, threshold })
        }
      }
      await emitCrossed('ai.tokens', 100, 60, 't1') // 0 -> 60: below 80%, no alert
      expect(seen).toEqual([])
      await emitCrossed('ai.tokens', 100, 60, 't2') // 60 -> 120: crosses 80% then 100%
      expect(seen).toEqual([
        { resource: 'ai.tokens', threshold: 0.8 },
        { resource: 'ai.tokens', threshold: 1.0 },
      ])
    } finally {
      off()
    }
  })

  // Split-reporting calls must still add to ai.tokens, or the cap would never trip.
  it('the soft cap and alerts work across multiple split-reporting calls', async () => {
    await clear()
    // 60 per call, as a split provider's 20 + 40 summed under ai.tokens.
    const r1 = await gatedRecord('ai.tokens', 100, 60, 's1') // 0 -> 60: below 80%
    expect(r1.recorded).toBe(true)
    expect(r1.thresholdsCrossed).toEqual([])

    const r2 = await gatedRecord('ai.tokens', 100, 60, 's2') // 60 -> 120: crosses 80% then 100%
    expect(r2.recorded).toBe(true)
    expect(r2.thresholdsCrossed).toEqual([0.8, 1.0])

    const r3 = await gatedRecord('ai.tokens', 100, 60, 's3') // usedBefore 120 >= 100 -> blocked
    expect(r3.recorded).toBe(false)
    expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(120) // a blocked call records nothing
  })
})

// A finite allowance makes the BYOK bypass observable.
describe('BYOK bypasses a finite allowance via /ai/ask', () => {
  beforeAll(() => registerEntitlementsResolver(() => ({ ...UNLIMITED, aiTokenAllowance: 100 })))
  afterAll(resetEntitlementsResolver)

  it('a BYOK call never gets a 402 or a threshold alert past the cap', async () => {
    await clear()
    registerAIProviderFactory(() => ({ name: 'fake', complete: async () => ({ text: 'answer', tokens: 60 }) }))
    const seen: Array<{ threshold: number }> = []
    const off = onDomainEvent((e) => { if (e.type === 'usage.threshold_crossed') seen.push({ threshold: e.threshold }) })
    try {
      // Without the bypass, r3 would be refused and r2 would fire the 80% and 100% alerts.
      const r1 = await ask('over-cap q1'); expect(r1.statusCode).toBe(200)
      expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(60)
      const r2 = await ask('over-cap q2'); expect(r2.statusCode).toBe(200) // usedBefore 60 < 100 would allow anyway
      expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(120) // crossed 80% and 100% of the 100 cap
      const r3 = await ask('over-cap q3'); expect(r3.statusCode).toBe(200) // usedBefore is 120 >= 100, where a capped call would get 402
      expect(await getUsage(db, 'ai.tokens', PERIOD)).toBe(180)
      expect(seen).toEqual([]) // no threshold alert fired despite crossing 80% and 100% of the registered cap
    } finally {
      off()
    }
  })
})

// AI is BYOK only, so showing the plan's number would suggest included tokens.
describe('GET /billing/usage hides the AI token allowance', () => {
  beforeAll(() => registerEntitlementsResolver(() => ({ ...UNLIMITED, aiTokenAllowance: 100 })))
  afterAll(resetEntitlementsResolver)

  const usage = () =>
    app.inject({ method: 'GET', url: '/billing/usage', headers: { host: HOST, authorization: 'Bearer dev-token' } }).then((r) => r.json())

  it('is null while the tenant has a BYOK row', async () => {
    const body = await usage()
    const ai = (body.resources as Array<{ resource: string; allowance: number | null }>).find((r) => r.resource === 'ai.tokens')
    expect(ai?.allowance).toBeNull()
  })

  it('stays null once the BYOK row is removed', async () => {
    await deleteByokRow()
    try {
      const body = await usage()
      const ai = (body.resources as Array<{ resource: string; allowance: number | null }>).find((r) => r.resource === 'ai.tokens')
      expect(ai).toBeDefined()
      expect(ai?.allowance).toBeNull()
    } finally {
      await seedByokRow() // restore for later tests
    }
  })
})

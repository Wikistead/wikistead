import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { getUsage } from '../usage.js'
import { recordAiSplitUsage, AI_TOKENS_INPUT, AI_TOKENS_OUTPUT } from '../usage-ai.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const DEV = 'tenant_dev'
const P = '2026-07-01'

let db: TenantDb

beforeAll(async () => {
  await admin`DELETE FROM usage_counters WHERE resource LIKE 'ai.tokens%' AND period_start = ${P}`
  db = await acquireTenantDb(asTenant(DEV))
}, 30_000)
afterAll(async () => {
  await admin`DELETE FROM usage_counters WHERE resource LIKE 'ai.tokens%' AND period_start = ${P}`.catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
}, 30_000)

describe('recordAiSplitUsage', () => {
  it('records both resources independently', async () => {
    await recordAiSplitUsage(db, P, 'call-1', { inputTokens: 100, outputTokens: 400 })
    expect(await getUsage(db, AI_TOKENS_INPUT, P)).toBe(100)
    expect(await getUsage(db, AI_TOKENS_OUTPUT, P)).toBe(400)
  })

  it('counts a retried id once for each resource', async () => {
    await recordAiSplitUsage(db, P, 'call-1', { inputTokens: 999, outputTokens: 999 }) // same id, different amounts
    expect(await getUsage(db, AI_TOKENS_INPUT, P)).toBe(100) // unchanged
    expect(await getUsage(db, AI_TOKENS_OUTPUT, P)).toBe(400) // unchanged

    await recordAiSplitUsage(db, P, 'call-2', { inputTokens: 10, outputTokens: 20 })
    expect(await getUsage(db, AI_TOKENS_INPUT, P)).toBe(110) // 100 + 10
    expect(await getUsage(db, AI_TOKENS_OUTPUT, P)).toBe(420) // 400 + 20
  })
})

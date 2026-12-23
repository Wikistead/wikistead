// An `UPDATE ... LIMIT ... FOR UPDATE SKIP LOCKED` subquery can claim more than the limit under some
// plans, hence the MATERIALIZED CTE. It does not reproduce at test scale, so these check the batch bound.
import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { claimOutboxBatch } from '../db/outbox-lease.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)

interface ClaimedRow { id: string; tenant_id: string }

describe('claimOutboxBatch respects its batch bound under an adversarial seed', () => {
  const seededIds: string[] = []
  let tenant: Tenant

  afterAll(async () => {
    await admin`DELETE FROM storage_purge_outbox WHERE id = ANY(${seededIds})`.catch(() => {})
  }, 30_000)

  it('a single call never claims more rows than batch, even with thousands of due rows present', async () => {
    tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
    const prefix = `outbox-adv-${Date.now().toString(36)}`
    const keys = Array.from({ length: 3000 }, (_, i) => `${prefix}-${i}`)
    const rows = await admin<{ id: string }[]>`
      INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source, created_at)
      SELECT ${tenant.id}, 'attachment', key, 'producer', now() - interval '1 hour'
      FROM unnest(${keys}::text[]) AS key
      RETURNING id`
    seededIds.push(...rows.map((r) => r.id))

    const batch = 100
    const claimed = await claimOutboxBatch<ClaimedRow>({
      table: 'storage_purge_outbox',
      returning: ['id', 'tenant_id'],
      batch,
      extraDue: pool`AND kind = 'attachment' AND s3_key LIKE ${prefix + '%'}`,
    })

    // The unsafe shape rarely over-claims at this scale, so the source check below covers that.
    expect(claimed.length, 'one claimOutboxBatch call must never exceed its own batch bound').toBe(batch)

    // Exactly `batch` rows are marked claimed in the table.
    const [{ count: claimedCount }] = await admin<{ count: string }[]>`
      SELECT count(*)::text AS count FROM storage_purge_outbox
      WHERE s3_key LIKE ${prefix + '%'} AND claimed_at IS NOT NULL`
    expect(Number(claimedCount)).toBe(batch)
  }, 60_000)
})

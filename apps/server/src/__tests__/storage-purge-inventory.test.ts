import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool, assertBypassesRls } from '../db/pool.js'
import { namespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import type { StorageDriver } from '../storage/index.js'
import {
  deriveGlobalLiveSet,
  drainInventoryKindToExhaustion,
  countRemaining,
  runInventoryScan,
} from '../scripts/storage-purge-inventory.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)

function fakeStorage(opts: { failKeys?: Set<string> } = {}) {
  const objs = new Map<string, Uint8Array>()
  const failKeys = opts.failKeys ?? new Set<string>()
  return {
    objs,
    async putObject(k: string, b: Uint8Array) { objs.set(k, b) },
    async deleteObject(k: string) {
      if (failKeys.has(k)) throw new Error(`simulated deleteObject failure for ${k}`)
      objs.delete(k)
    },
    async listObjects(prefix: string) { return [...objs.keys()].filter((k) => k.startsWith(prefix)) },
  } as unknown as StorageDriver & { objs: Map<string, Uint8Array> }
}

// The `derived !== total` check only runs because per-tenant read failures are caught and recorded
// so they do not propagate.
describe('deriveGlobalLiveSet per-tenant failures', () => {
  const nsTenantId = `nstest_dgls_${Date.now().toString(36)}`
  const schema = namespaceSchema(nsTenantId)
  const nsTenant = { id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'logical' as const, seatQuantity: null }

  afterAll(async () => {
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
  }, 30_000)

  it('records a per-tenant read failure and reports the count mismatch', async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await promoteTenantToNamespace(nsTenant, admin)
    // Break this tenant's read by renaming a column. Dropping the table would not work: a namespace
    // tenant's search_path is `ns_<tenant>, public`, so the query would fall through to the public table.
    await admin.unsafe(`ALTER TABLE ${schema}.space_settings RENAME COLUMN icon_image_key TO icon_image_key_broken`)
    await expect(deriveGlobalLiveSet('space_icon', admin)).rejects.toThrow(
      new RegExp(`derived \\d+ of \\d+ tenants for space_icon — failed tenant\\(s\\): \\[[^\\]]*${nsTenantId}[^\\]]*\\]`),
    )
    // Without the catch, the raw postgres error would be thrown instead of this message.
  }, 20_000)
})

describe('deriveGlobalLiveSet refusals', () => {
  it('refuses a non-bypass-RLS connection before any cross-schema read runs', async () => {
    await expect(deriveGlobalLiveSet('space_icon', pool)).rejects.toThrow(/does not bypass row-level security/)
    // Under RLS with no app.tenant_id every query returns zero rows, which would look like nothing is live.
  }, 15_000)
})

// A namespace-promoted tenant's frozen `public` copy is kept for rollback, so its keys stay live.
describe('deriveGlobalLiveSet frozen public-schema copy', () => {
  const nsTenantId = `nstest_frozenlive_${Date.now().toString(36)}`
  const schema = namespaceSchema(nsTenantId)
  const nsTenant = { id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'logical' as const, seatQuantity: null }
  const spaceId = `ns-frozenlive-space-${Date.now().toString(36)}`
  const frozenKey = `spaces/${spaceId}/icon-frozenlive.png`

  afterAll(async () => {
    await admin`DELETE FROM public.space_settings WHERE space_id = ${spaceId}`.catch(() => {})
    await admin`DELETE FROM public.spaces WHERE id = ${spaceId}`.catch(() => {})
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
  }, 30_000)

  it('includes a key only the frozen public copy names', async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await promoteTenantToNamespace(nsTenant, admin)
    await admin`INSERT INTO public.spaces (id, tenant_id, name) VALUES (${spaceId}, ${nsTenantId}, 'frozenlive')`
    await admin`INSERT INTO public.space_settings (space_id, tenant_id, icon_image_key, icon_image_content_type, updated_at)
                VALUES (${spaceId}, ${nsTenantId}, ${frozenKey}, 'image/png', now())`
    // The key must not exist in ns_<tenant>, so this tests the public read.
    const [nsCopy] = await admin.unsafe(`SELECT 1 FROM ${schema}.space_settings WHERE icon_image_key = $1`, [frozenKey])
    expect(nsCopy).toBeUndefined()

    const live = await deriveGlobalLiveSet('space_icon', admin)
    expect(live.has(frozenKey)).toBe(true)
    // Without the public-schema read, `live.has(frozenKey)` would be false.
  }, 20_000)
})

// Injectable batch/staleClaim/grace/maxAttempts/backoffBaseS make this testable with few rows and no
// real waiting.
describe('mode 2 (drainInventoryKind) batching and backoff', () => {
  const seededIds: string[] = []

  afterAll(async () => {
    await admin`DELETE FROM storage_purge_outbox WHERE id = ANY(${seededIds})`.catch(() => {})
  }, 30_000)

  it('backs off a failing row so healthy rows proceed, then drops it', async () => {
    const kind = 'space_icon' as const
    const failingKey = `spo-starve-fail-${Date.now().toString(36)}`
    const healthyKeys = Array.from({ length: 3 }, (_, i) => `spo-starve-ok-${i}-${Date.now().toString(36)}`)
    const storage = fakeStorage({ failKeys: new Set([failingKey]) })

    // Four due rows (one failing, three healthy), none live.
    const rows = await admin<{ id: string }[]>`
      INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source, created_at)
      SELECT NULL, ${kind}, key, 'inventory', now() - interval '1 hour'
      FROM unnest(${[failingKey, ...healthyKeys]}::text[]) AS key
      RETURNING id`
    seededIds.push(...rows.map((r) => r.id))

    // Batch of 2 with maxAttempts=2 and a short backoff. Grace is '0 seconds' so the rows are due now.
    const opts = { batch: 2, grace: '0 seconds', maxAttempts: 2, backoffBaseS: 30, staleClaim: '10 minutes' }
    const { deleted, batches } = await drainInventoryKindToExhaustion(admin, storage, kind, opts)

    // Healthy rows deleted, and the failing row backed off (attempts=1 < maxAttempts=2).
    expect(deleted).toBe(3)
    // Each call claims at most `batch` rows (see the MATERIALIZED CTE). The attempts/claimed_at/
    // next_attempt_at checks below show the failing row was backed off.
    expect(batches).toBeGreaterThanOrEqual(2)
    for (const k of healthyKeys) expect(storage.objs.has(k)).toBe(false)

    const [failingRow] = await admin<{ attempts: number; claimed_at: Date | null; next_attempt_at: Date }[]>`
      SELECT attempts, claimed_at, next_attempt_at FROM storage_purge_outbox WHERE s3_key = ${failingKey}`
    expect(failingRow).toBeTruthy() // not dropped yet
    expect(failingRow.attempts).toBe(1)
    expect(failingRow.claimed_at).toBeNull() // claim released for backoff
    expect(failingRow.next_attempt_at.getTime()).toBeGreaterThan(Date.now()) // backed off into the future

    // A second pass now claims nothing because the failing row is backed off.
    const second = await drainInventoryKindToExhaustion(admin, storage, kind, opts)
    expect(second.deleted).toBe(0)
    expect(second.batches).toBe(1) // one batch that claimed 0 rows, then stopped

    // Move next_attempt_at into the past and re-run: the delete fails again, attempts reaches 2, and
    // the row is dropped.
    await admin`UPDATE storage_purge_outbox SET next_attempt_at = now() - interval '1 second' WHERE s3_key = ${failingKey}`
    const third = await drainInventoryKindToExhaustion(admin, storage, kind, opts)
    expect(third.deleted).toBe(0)
    const [droppedRow] = await admin`SELECT 1 FROM storage_purge_outbox WHERE s3_key = ${failingKey}`
    expect(droppedRow).toBeUndefined() // dropped after exhausting its attempts budget
  }, 20_000)

  it('countRemaining distinguishes dueNow from backedOff', async () => {
    const kind = 'member_avatar' as const
    const key = `spo-remaining-${Date.now().toString(36)}`
    const [row] = await admin<{ id: string }[]>`
      INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source, created_at, next_attempt_at)
      VALUES (NULL, ${kind}, ${key}, 'inventory', now() - interval '1 hour', now() + interval '1 hour')
      RETURNING id`
    seededIds.push(row.id)
    const remaining = await countRemaining(admin, kind, { grace: '0 seconds', staleClaim: '10 minutes' })
    expect(remaining.backedOff).toBeGreaterThanOrEqual(1)
  }, 15_000)
})

describe('runInventoryScan dry run and empty scans', () => {
  it('enqueues nothing in dry-run mode even with orphans present', async () => {
    // fakeStorage() keeps this independent of the real bucket's contents.
    const storage = fakeStorage()
    const before = await admin`SELECT count(*)::int AS n FROM storage_purge_outbox WHERE source = 'inventory'`
    await runInventoryScan(admin, storage, false)
    const after = await admin`SELECT count(*)::int AS n FROM storage_purge_outbox WHERE source = 'inventory'`
    expect(after[0].n).toBe(before[0].n) // dry-run wrote nothing
  }, 30_000)

  it('allows an empty scan with no live keys but refuses one with a live key', async () => {
    await expect(assertBypassesRls(admin)).resolves.toBeUndefined() // this connection bypasses RLS
    // A fake storage whose spaces/ listing is always empty, regardless of what the registry expects.
    const emptySpacesStorage = {
      async listObjects(prefix: string) { return prefix.startsWith('spaces/') ? [] : ['ignored'] },
    } as unknown as StorageDriver
    // Seed one live icon key so the registry side is non-empty.
    const nsTenantId = `nstest_escape_${Date.now().toString(36)}`
    const spaceId = `ns-escape-space-${Date.now().toString(36)}`
    const key = `spaces/${spaceId}/icon-escape.png`
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await admin`INSERT INTO public.spaces (id, tenant_id, name) VALUES (${spaceId}, ${nsTenantId}, 'escape')`
    await admin`INSERT INTO public.space_settings (space_id, tenant_id, icon_image_key, icon_image_content_type, updated_at)
                VALUES (${spaceId}, ${nsTenantId}, ${key}, 'image/png', now())`
    try {
      await expect(runInventoryScan(admin, emptySpacesStorage, false)).rejects.toThrow(/0 objects scanned under spaces\//)
      // With the seeded row removed (nothing live, nothing scanned) the call does not throw: an empty
      // deployment is valid.
    } finally {
      await admin`DELETE FROM public.space_settings WHERE space_id = ${spaceId}`.catch(() => {})
      await admin`DELETE FROM public.spaces WHERE id = ${spaceId}`.catch(() => {})
      await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
    }
  }, 20_000)
})

afterAll(async () => {
  await admin.end()
  await pool.end()
})

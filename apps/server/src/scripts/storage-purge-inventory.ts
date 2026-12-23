// One-time inventory of storage objects orphaned before the purge outbox existed.
// `pnpm --filter @wikistead/server storage:purge-inventory`.
//
//   (default)            dry run: print scanned and orphan counts per kind.
//   `--execute`          enqueue a `source='inventory'` purge row for every orphan. Attachment keys are
//                        tenant-scoped. Space icon and avatar keys have no tenant segment, so their live set
//                        is global (`deriveGlobalLiveSet`).
//   `--drain-inventory`  delete the tenant-less inventory rows after a grace period, re-checking each key
//                        against the live set. These rows have no tenant, so the resident drain never claims
//                        them. This script runs the whole cycle with its own attempts/backoff budget.
import postgres from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool, assertBypassesRls } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { LogicalStorageDriver } from '../storage/index.js'
import type { StorageDriver } from '../storage/index.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { exitUnlessPrimary } from '../site-gate.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { bootErrorTracking, captureError } from '@wikistead/hooks'

type GlobalKind = 'space_icon' | 'member_avatar'

// The live key set for a global kind, used by both the scan and the drain's delete-time re-check.
// One bulk read of `public` covers logical tenants and the frozen pre-promotion copy of namespace
// tenants. Each namespace tenant's own schema is read separately. The tenant registry is always read
// on the app-role `pool`. A tenant whose read fails is recorded and the whole derivation refuses.
export async function deriveGlobalLiveSet(kind: GlobalKind, adminSql: postgres.Sql): Promise<Set<string>> {
  await assertBypassesRls(adminSql) // cross-schema reads below
  const tenants = await pool<{ id: string; isolation: string }[]>`SELECT id, isolation FROM tenants` // no RLS on the registry
  if (tenants.length === 0) {
    throw new Error(`storage-purge-inventory: tenant registry answered zero tenants for ${kind} — refusing rather than treating an empty registry as "nothing references this key"`)
  }

  const keys = new Set<string>()
  const publicRows = kind === 'space_icon'
    ? await adminSql<{ icon_image_key: string }[]>`SELECT icon_image_key FROM public.space_settings WHERE icon_image_key IS NOT NULL`
    : await adminSql<{ avatar_image_key: string }[]>`SELECT avatar_image_key FROM public.members WHERE avatar_image_key IS NOT NULL`
  for (const row of publicRows) {
    keys.add(kind === 'space_icon' ? (row as { icon_image_key: string }).icon_image_key : (row as { avatar_image_key: string }).avatar_image_key)
  }

  let derived = 0
  const failedTenantIds: string[] = []
  for (const t of tenants) {
    if (t.isolation !== 'namespace') { derived++; continue } // already covered by the public read above
    try {
      const db = await acquireTenantDb(t as unknown as Tenant)
      try {
        const rows = kind === 'space_icon'
          ? await db.sql<{ icon_image_key: string }[]>`SELECT icon_image_key FROM space_settings WHERE icon_image_key IS NOT NULL`
          : await db.sql<{ avatar_image_key: string }[]>`SELECT avatar_image_key FROM members WHERE avatar_image_key IS NOT NULL`
        for (const r of rows) {
          keys.add(kind === 'space_icon' ? (r as { icon_image_key: string }).icon_image_key : (r as { avatar_image_key: string }).avatar_image_key)
        }
        derived++
      } finally {
        await db.release()
      }
    } catch {
      // Keep going so every failing tenant is named. The count check below still refuses.
      failedTenantIds.push(t.id)
    }
  }
  if (derived !== tenants.length) {
    throw new Error(`storage-purge-inventory: derived ${derived} of ${tenants.length} tenants for ${kind} — failed tenant(s): [${failedTenantIds.join(', ')}] — refusing rather than treating an undecidable tenant as "not referenced"`)
  }
  return keys
}

// ── Scan (dry run by default) ──

interface ScanResult { scanned: number; enqueued: number }

async function scanAttachmentInventory(adminSql: postgres.Sql, storage: StorageDriver, execute: boolean): Promise<ScanResult> {
  const tenants = await pool<({ id: string; slug: string; isolation: string } & TenantPlanRow)[]>`
    SELECT id, slug, isolation, ${pool(TENANT_PLAN_COLUMNS)} FROM tenants`
  if (tenants.length === 0) {
    throw new Error('storage-purge-inventory refused: the tenant registry answered zero tenants — a broken read, not an empty deployment')
  }
  let scanned = 0
  let enqueued = 0
  for (const row of tenants) {
    const objects = await storage.listObjects(`${row.id}/pages/`)
    scanned += objects.length
    let liveKeys: Set<string>
    if (row.isolation !== 'namespace') {
      const rows = await adminSql<{ s3_key: string }[]>`SELECT s3_key FROM public.attachments WHERE tenant_id = ${row.id}`
      liveKeys = new Set(rows.map((r) => r.s3_key))
    } else {
      const tenant = { id: row.id, slug: row.slug, isolation: row.isolation, plan: resolveTenantPlan(row).plan } as unknown as Tenant
      const db = await acquireTenantDb(tenant)
      try {
        const rows = await db.sql<{ s3_key: string }[]>`SELECT s3_key FROM attachments`
        liveKeys = new Set(rows.map((r) => r.s3_key))
      } finally {
        await db.release()
      }
    }
    const orphanKeys = objects.filter((k) => !liveKeys.has(k))
    console.log(`storage-purge-inventory: tenant ${row.id} scanned ${objects.length} attachment object(s), ${orphanKeys.length} orphan`)
    if (execute) {
      for (const key of orphanKeys) {
        await adminSql`
          INSERT INTO public.storage_purge_outbox (tenant_id, kind, s3_key, source) VALUES (${row.id}, 'attachment', ${key}, 'inventory')
          ON CONFLICT (kind, s3_key, (COALESCE(tenant_id, ''))) WHERE source = 'inventory' DO NOTHING`
      }
    }
    enqueued += orphanKeys.length
  }
  return { scanned, enqueued }
}

// Space icons (`spaces/`) and avatars (`avatars/`): global keys with no tenant segment. An empty
// listing is accepted only when nothing references the kind either. Otherwise the listing is broken.
async function scanGlobalKindInventory(adminSql: postgres.Sql, storage: StorageDriver, kind: GlobalKind, prefix: string, execute: boolean): Promise<ScanResult> {
  const objects = await storage.listObjects(prefix)
  const live = await deriveGlobalLiveSet(kind, adminSql)
  console.log(`storage-purge-inventory: scanned ${objects.length} object(s) under ${prefix}, ${live.size} live ${kind} key(s) in the registry`)
  if (objects.length === 0 && live.size > 0) {
    throw new Error(`storage-purge-inventory refused: 0 objects scanned under ${prefix} but the registry expects ${live.size} live ${kind} key(s) — a broken storage walk, not a genuinely empty deployment`)
  }
  const orphanKeys = objects.filter((k) => !live.has(k))
  if (execute) {
    for (const key of orphanKeys) {
      await adminSql`
        INSERT INTO public.storage_purge_outbox (tenant_id, kind, s3_key, source) VALUES (NULL, ${kind}, ${key}, 'inventory')
        ON CONFLICT (kind, s3_key, (COALESCE(tenant_id, ''))) WHERE source = 'inventory' DO NOTHING`
    }
  }
  return { scanned: objects.length, enqueued: orphanKeys.length }
}

export interface InventoryScanResult { attachment: ScanResult; space_icon: ScanResult; member_avatar: ScanResult }

export async function runInventoryScan(adminSql: postgres.Sql, storage: StorageDriver, execute: boolean): Promise<InventoryScanResult> {
  // Check before any admin-pool read.
  await assertBypassesRls(adminSql)
  const attachment = await scanAttachmentInventory(adminSql, storage, execute)
  const space_icon = await scanGlobalKindInventory(adminSql, storage, 'space_icon', 'spaces/', execute)
  const member_avatar = await scanGlobalKindInventory(adminSql, storage, 'member_avatar', 'avatars/', execute)
  return { attachment, space_icon, member_avatar }
}

// ── Drain (grace, re-verify, delete) for the two tenant-less kinds ──
//
// A stale claim here means an earlier run crashed mid-drain. Longer than the resident workers' window
// so two overlapping manual runs do not steal each other's claims.
export const INVENTORY_DRAIN_STALE_CLAIM = '10 minutes'
export const INVENTORY_DRAIN_BATCH = 500
export const INVENTORY_GRACE = '14 days'
// A row whose delete keeps failing is retried with backoff and eventually dropped with a log line,
// so it cannot occupy the head of the queue forever.
export const INVENTORY_MAX_ATTEMPTS = 6
export const INVENTORY_BACKOFF_BASE_S = 30

export interface InventoryClaimedRow { id: string; kind: GlobalKind; s3_key: string; source: 'inventory'; attempts: number }
// No `tenant_id`: the claim query only returns rows where it is NULL.

export interface InventoryDrainOpts {
  batch?: number
  staleClaim?: string
  grace?: string
  maxAttempts?: number
  backoffBaseS?: number
  maxBatches?: number
}

// Drains one batch of one kind. `drainInventoryKindToExhaustion` loops it. The limits are injectable
// so tests can use small batches and short windows.
export async function drainInventoryKind(
  adminSql: postgres.Sql, storage: StorageDriver, kind: GlobalKind, opts: InventoryDrainOpts = {},
): Promise<{ deleted: number; claimed: number }> {
  const batch = opts.batch ?? INVENTORY_DRAIN_BATCH
  const staleClaim = opts.staleClaim ?? INVENTORY_DRAIN_STALE_CLAIM
  const grace = opts.grace ?? INVENTORY_GRACE
  const maxAttempts = opts.maxAttempts ?? INVENTORY_MAX_ATTEMPTS
  const backoffBaseS = opts.backoffBaseS ?? INVENTORY_BACKOFF_BASE_S

  // MATERIALIZED: with `WHERE id IN (SELECT … LIMIT n FOR UPDATE SKIP LOCKED)`, a nested-loop plan can
  // re-evaluate the subquery per outer row and claim more than `n` rows. The CTE is evaluated once.
  const due = await adminSql<InventoryClaimedRow[]>`
    WITH due_rows AS MATERIALIZED (
      SELECT id FROM storage_purge_outbox
      WHERE tenant_id IS NULL AND source = 'inventory' AND kind = ${kind}
        AND (claimed_at IS NULL OR claimed_at < now() - ${staleClaim}::interval)
        AND created_at < now() - ${grace}::interval
        AND next_attempt_at <= now()
      ORDER BY created_at
      LIMIT ${batch}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE storage_purge_outbox o SET claimed_at = now()
    FROM due_rows
    WHERE o.id = due_rows.id
    RETURNING o.id, o.kind, o.s3_key, o.source, o.attempts
  `
  if (due.length === 0) return { deleted: 0, claimed: 0 }
  // A throw leaves this batch claimed until the stale-claim window frees it.
  const live = await deriveGlobalLiveSet(kind, adminSql)
  let deleted = 0
  for (const r of due) {
    if (live.has(r.s3_key)) { await adminSql`DELETE FROM storage_purge_outbox WHERE id = ${r.id}`; continue } // still referenced: not an orphan
    try {
      await storage.deleteObject(r.s3_key)
    } catch (e) {
      // Release the claim with backoff. Leaving it to the stale window would let the
      // exhaustion loop retry it immediately. Drop once the attempts are spent.
      const nextAttempts = r.attempts + 1
      // The final attempt is reported as an error, earlier ones as warnings.
      captureError(e, { worker: 'storage-purge-inventory', ...(nextAttempts >= maxAttempts ? {} : { level: 'warning' as const }) })
      if (nextAttempts >= maxAttempts) {
        console.error(`storage-purge-inventory: dropping ${kind} ${r.s3_key} (id=${r.id}) after ${nextAttempts} failed deleteObject attempts — last error: ${(e as Error).message}`)
        await adminSql`DELETE FROM storage_purge_outbox WHERE id = ${r.id}`
      } else {
        const backoffS = backoffBaseS * Math.pow(2, r.attempts)
        await adminSql`UPDATE storage_purge_outbox SET claimed_at = NULL, attempts = ${nextAttempts}, next_attempt_at = now() + (${backoffS} || ' seconds')::interval WHERE id = ${r.id}`
      }
      continue
    }
    await adminSql`DELETE FROM storage_purge_outbox WHERE id = ${r.id}`
    deleted++
  }
  return { deleted, claimed: due.length }
}

// Drains batches until nothing is claimable (empty, or everything left is backed off). `maxBatches` is
// only a safety cap.
export async function drainInventoryKindToExhaustion(
  adminSql: postgres.Sql, storage: StorageDriver, kind: GlobalKind, opts: InventoryDrainOpts = {},
): Promise<{ deleted: number; batches: number }> {
  const maxBatches = opts.maxBatches ?? 10_000
  let deleted = 0
  let batches = 0
  // Counts every call, including the final empty one.
  while (batches < maxBatches) {
    const { deleted: d, claimed } = await drainInventoryKind(adminSql, storage, kind, opts)
    batches++
    deleted += d
    if (claimed === 0) break
  }
  return { deleted, batches }
}

export async function countRemaining(adminSql: postgres.Sql, kind: GlobalKind, opts: InventoryDrainOpts = {}): Promise<{ dueNow: number; backedOff: number }> {
  const grace = opts.grace ?? INVENTORY_GRACE
  const staleClaim = opts.staleClaim ?? INVENTORY_DRAIN_STALE_CLAIM
  const [row] = await adminSql<{ due_now: string; backed_off: string }[]>`
    SELECT
      count(*) FILTER (WHERE next_attempt_at <= now()) AS due_now,
      count(*) FILTER (WHERE next_attempt_at > now()) AS backed_off
    FROM storage_purge_outbox
    WHERE tenant_id IS NULL AND source = 'inventory' AND kind = ${kind}
      AND created_at < now() - ${grace}::interval
      AND (claimed_at IS NULL OR claimed_at < now() - ${staleClaim}::interval)
  `
  return { dueNow: Number(row?.due_now ?? 0), backedOff: Number(row?.backed_off ?? 0) }
}

type PerKindResult = { deleted: number; batches: number; remaining: { dueNow: number; backedOff: number } } | { error: string }

// Never throws: each kind's failure is recorded in its own result and does not stop the other kind.
export async function drainInventory(adminSql: postgres.Sql, storage: StorageDriver, opts: InventoryDrainOpts = {}): Promise<{
  perKind: Record<GlobalKind, PerKindResult>
}> {
  const perKind = {} as Record<GlobalKind, PerKindResult>
  for (const kind of ['space_icon', 'member_avatar'] as const) {
    try {
      const { deleted, batches } = await drainInventoryKindToExhaustion(adminSql, storage, kind, opts)
      const remaining = await countRemaining(adminSql, kind, opts)
      perKind[kind] = { deleted, batches, remaining }
    } catch (e) {
      perKind[kind] = { error: (e as Error).message }
    }
  }
  return { perKind }
}

// CLI entry: only when run directly, not when imported by a test.
if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:storage-purge-inventory')
  await exitUnlessPrimary('storage-purge-inventory')
  const adminPool = postgres(requireAdminUrl('storage-purge-inventory'))
  const storage = new LogicalStorageDriver()
  try {
    const args = process.argv.slice(2)
    if (args.includes('--drain-inventory')) {
      const { perKind } = await drainInventory(adminPool, storage)
      for (const [kind, result] of Object.entries(perKind)) {
        console.log(`storage-purge-inventory --drain-inventory: ${kind} ->`, JSON.stringify(result))
      }
      if (Object.values(perKind).some((r) => 'error' in r)) process.exitCode = 1
    } else {
      const execute = args.includes('--execute')
      const result = await runInventoryScan(adminPool, storage, execute)
      console.log(`storage-purge-inventory: ${execute ? 'EXECUTE' : 'dry-run'} —`, JSON.stringify(result))
      if (!execute) console.log('storage-purge-inventory: dry-run only — pass --execute to enqueue orphan candidates')
    }
  } finally {
    await adminPool.end()
    // The registry reads use the app-role pool, which must be ended too or the process lingers.
    await pool.end()
  }
}

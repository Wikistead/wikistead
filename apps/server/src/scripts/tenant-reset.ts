// tenant:reset: empties a workspace but keeps the tenant row, slug, members and login configuration.
//
//   pnpm tenant:reset <tenantSlug> --confirm=<tenantSlug> [--keep=<spaceId>,<spaceId>,...] [--by=<operator>]
//
// An operator command for a workspace whose own settings screen cannot be used: admin DB credentials,
// bypasses RLS, and every run is recorded in the operator ledger. Refuses an unknown slug, a mismatched
// --confirm, namespace-isolated tenants (their rows are not in the tables this sweep reads), and --keep
// ids that are not spaces of the tenant (a typo would otherwise sweep the space while reporting it kept).
//
// An unfinished earlier sweep is resumed with its recorded keep-list. A per-tenant advisory lock covers
// the whole check-then-write section so two concurrent runs cannot both start a sweep.
import { createHash } from 'node:crypto'
import os from 'node:os'
import postgres from 'postgres'
import { fgaClient, resolveFgaReadOnly } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { appendOperatorEntry } from '../audit/operator-ledger.js'
import { writeResetManifest } from '../tenant-sweep/write-manifest.js'
import { runResetSweep } from '../tenant-sweep/run-sweep.js'
import { reconstructDoomedIds } from '../tenant-sweep/manifest-fga.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { bootErrorTracking } from '@wikistead/hooks'

// A distinct key range from the other advisory locks, so contention is limited to resets of one tenant.
// Exported so tests can hold the lock and check that `resetTenant` waits for it.
export function tenantResetLockKey(tenantId: string): number {
  return 810_000_000 + (parseInt(createHash('sha256').update(tenantId).digest('hex').slice(0, 6), 16) % 1_000_000)
}

export interface TenantResetResult {
  manifestId: string
  /** The number of --keep ids, each verified to be a space of this tenant. */
  keptSpaceCount: number
  doomedSpaceCount: number
  sweptPageCount: number
  /** Always false: editor sessions are not swept yet, so the manifest is kept. */
  fullyComplete: false
}

export async function resetTenant(
  sql: postgres.Sql,
  args: { slug: string; confirm: string; keepSlugsOrIds?: readonly string[]; operator: string },
): Promise<TenantResetResult> {
  if (args.confirm !== args.slug) {
    throw Object.assign(new Error(`confirmation "${args.confirm}" does not match "${args.slug}" — refusing`), { code: 'wrong_confirmation' })
  }
  const [tenant] = await sql<{ id: string; isolation: string }[]>`SELECT id, isolation FROM tenants WHERE slug = ${args.slug}`
  if (!tenant) throw Object.assign(new Error(`no tenant with slug "${args.slug}"`), { code: 'tenant_not_found' })
  if (tenant.isolation !== 'logical') {
    throw Object.assign(
      new Error(`tenant "${args.slug}" is namespace-isolated (isolation='${tenant.isolation}') — tenant:reset only knows how to sweep logical-isolation tenants; refusing rather than silently sweeping nothing`),
      { code: 'namespace_isolated' },
    )
  }
  const keepSpaceIds = args.keepSlugsOrIds ?? []

  // The ledger `reason` is a fixed code ('maintenance'), and details such as the keep-list live in the
  // manifest. The lock, the unfinished-sweep check and the manifest write share one transaction.
  const at = new Date().toISOString()
  const { manifestId, doomed } = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${tenantResetLockKey(tenant.id)})`

    // LEFT JOIN: a manifest without a progress row still counts as unfinished.
    const [unfinished] = await tx<{ id: string; keep_space_ids: string[]; fga_object_ids: string[] }[]>`
      SELECT m.id, m.keep_space_ids, m.fga_object_ids
      FROM tenant_sweep_manifests m
      LEFT JOIN tenant_sweep_progress p ON p.manifest_id = m.id
      WHERE m.tenant_id = ${tenant.id} AND m.operation = 'reset'
        AND (p.manifest_id IS NULL OR NOT (p.database_done AND p.fga_done AND p.search_done AND p.storage_done))
      LIMIT 1`

    if (unfinished) {
      // A resume uses the recorded keep-list. A different --keep is refused so the list never changes
      // mid-sweep.
      const recorded = new Set(unfinished.keep_space_ids)
      const requested = new Set(keepSpaceIds)
      const mismatch = recorded.size !== requested.size || [...recorded].some((id) => !requested.has(id))
      if (mismatch) {
        throw Object.assign(
          new Error(`tenant "${args.slug}" has an unfinished reset (manifest ${unfinished.id}) started with --keep=${unfinished.keep_space_ids.join(',') || '(none)'} — pass the same --keep to resume it (a mismatched --keep is refused rather than silently switched mid-sweep), or investigate manifest ${unfinished.id} manually`),
          { code: 'unfinished_sweep_keep_mismatch' },
        )
      }
      // Ensure a progress row exists to update.
      await tx`INSERT INTO tenant_sweep_progress (manifest_id) VALUES (${unfinished.id}) ON CONFLICT (manifest_id) DO NOTHING`
      await appendOperatorEntry(tx, { actor: `operator:${args.operator}`, action: 'tenant.reset_resumed', target: `tenant:${tenant.id}`, at, reason: 'maintenance' })
      return { manifestId: unfinished.id, doomed: reconstructDoomedIds(unfinished.fga_object_ids) }
    }

    // A mistyped --keep id would protect nothing while still being reported as kept. Validated only for
    // a new sweep: on a resume the kept rows may already be gone, and checking would block it forever.
    if (keepSpaceIds.length > 0) {
      const found = await tx<{ id: string }[]>`SELECT id FROM spaces WHERE tenant_id = ${tenant.id} AND id = ANY(${[...keepSpaceIds]})`
      const foundIds = new Set(found.map((r) => r.id))
      const invalid = keepSpaceIds.filter((id) => !foundIds.has(id))
      if (invalid.length > 0) {
        throw Object.assign(
          new Error(`--keep names ${invalid.length} id(s) that are not a space in "${args.slug}": ${invalid.join(', ')} — refusing rather than silently sweeping what you meant to protect`),
          { code: 'invalid_keep_id' },
        )
      }
    }

    const written = await writeResetManifest(tx, tenant.id, keepSpaceIds)
    await appendOperatorEntry(tx, { actor: `operator:${args.operator}`, action: 'tenant.reset_started', target: `tenant:${tenant.id}`, at, reason: 'maintenance' })
    return written
  })

  await runResetSweep(sql, { fga: fgaClient, search: new LogicalSearchDriver(), storage: new LogicalStorageDriver() }, manifestId, tenant.id, doomed)

  await sql.begin((tx) => appendOperatorEntry(tx, {
    actor: `operator:${args.operator}`,
    action: 'tenant.reset_swept',
    target: `tenant:${tenant.id}`,
    at: new Date().toISOString(),
    reason: 'maintenance',
  }))

  return {
    manifestId,
    keptSpaceCount: new Set(keepSpaceIds).size,
    doomedSpaceCount: doomed.spaceIds.length,
    sweptPageCount: doomed.pageIds.length,
    fullyComplete: false,
  }
}

export function renderResult(r: TenantResetResult): string {
  const lines = [
    `swept ${r.doomedSpaceCount} space(s) entirely, ${r.keptSpaceCount} space(s) kept (their rows/settings/share links survive, their pages were emptied like everyone else's)`,
    `${r.sweptPageCount} page(s) emptied across database/FGA/search/storage`,
    `manifest ${r.manifestId} is kept on purpose: editor sessions are not swept yet, so the sweep cannot be marked complete.`,
    'a live editor session open on a swept page before this ran may still be able to write for the rest of its connection lifetime (best-effort close is not implemented); a NEW connection or reconnect is rejected regardless (the FGA step already ran).',
  ]
  return lines.join('\n')
}

export async function cliMain(argv: string[] = process.argv): Promise<void> {
  const slug = argv[2]
  if (!slug || slug.startsWith('--')) {
    console.error('usage: pnpm tenant:reset <tenantSlug> --confirm=<tenantSlug> [--keep=<spaceId>,<spaceId>,...] [--by=<operator>]')
    process.exit(2)
  }
  const opt = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
  const confirm = opt('confirm')
  if (!confirm) {
    console.error('--confirm=<tenantSlug> is required — type the slug being reset, exactly')
    process.exit(2)
  }
  const keepRaw = opt('keep')
  const keepSlugsOrIds = keepRaw ? keepRaw.split(',').map((s) => s.trim()).filter(Boolean) : []
  const operator = opt('by') || process.env.WIKISTEAD_OPERATOR || os.userInfo().username || 'unknown'
  const adminPool = postgres(requireAdminUrl('tenant-reset'))
  try {
    const result = await resetTenant(adminPool, { slug, confirm, keepSlugsOrIds, operator })
    console.log(renderResult(result))
  } catch (err) {
    // error-capture: handled-by operator CLI: printed to the operator running it, non-zero exit
    console.error(`tenant:reset: ${(err as Error).message}`)
    process.exit(1)
  } finally {
    await adminPool.end()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:tenant-reset')
  await resolveFgaReadOnly(process.env, { who: 'tenant-reset' }) // the environment often names no store
  void cliMain()
}

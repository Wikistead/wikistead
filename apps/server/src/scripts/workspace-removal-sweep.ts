// workspace-removal:sweep: remove every workspace whose thirty-day removal grace has passed.
//
//   pnpm workspace-removal:sweep            (the CronJob runs the compiled script daily)
//
// A retention job: finds expired removal windows in `tenants` and runs tenant-sweep/removal.ts on each.
// Needs the admin connection and refuses one subject to row-level security. Asks the site gate first,
// like every loop that acts outside the site's own stores.
//
// Exits non-zero when a workspace failed, could not be reached (namespace-isolated), or still has an
// unreconciled billing failure, so the Job shows as failed.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { fgaClient, resolveFgaReadOnly } from '@wikistead/authz'
import { assertBypassesRls, pool } from '../db/pool.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { LogicalSearchDriver } from '../search/index.js'
import { exitUnlessPrimary } from '../site-gate.js'
import { drainOperatorLedgerOutbox } from '../audit/operator-ledger-outbox.js'
import { runWorkspaceRemovalSweep, type RemovalSweepReport } from '../tenant-sweep/removal.js'
import { bootErrorTracking } from '@wikistead/hooks'

export function renderReport(r: RemovalSweepReport): string {
  const lines = [
    `workspace-removal:sweep — ${r.swept.length} workspace(s) removed (${r.resumed.length} resumed), ${r.failed.length} failed, ${r.skippedNamespace.length} unreachable, ${r.skippedLocked.length} held by another run, ${r.remindersQueued.length} reminder(s) queued`,
  ]
  for (const f of r.failed) lines.push(`  FAILED ${f.tenantId} at ${f.step}: ${f.error}`)
  for (const id of r.skippedNamespace) lines.push(`  UNREACHABLE ${id}: namespace-isolated — remove it by hand`)
  for (const id of r.billingUnreconciled) lines.push(`  BILLING ${id}: the subscription was not cancelled at the removal request — reconcile it in Stripe`)
  // The workspaces held for payment past their deadline, stamped for removal first.
  const h = r.held
  lines.push(`held for payment — ${h.expired.length} expired, ${h.skippedLive.length} left for a live subscription, ${h.failed.length} not judged, ${h.remindersQueued.length} reminder pair(s) queued`)
  for (const id of h.skippedLive) lines.push(`  HELD ${id}: past its deadline but Stripe has a live subscription — waiting for the webhook to open it`)
  for (const f of h.failed) lines.push(`  HELD FAILED ${f.tenantId}: ${f.error}`)
  // The retention passes riding on this run.
  for (const p of r.retention) lines.push(`retention ${p.name}: ${p.count} record(s)`)
  if (r.retentionFailed) lines.push(`  RETENTION FAILED: ${r.retentionFailed}`)
  return lines.join('\n')
}

export function needsAttention(r: RemovalSweepReport): boolean {
  return r.failed.length > 0 || r.skippedNamespace.length > 0 || r.billingUnreconciled.length > 0 || r.held.failed.length > 0 || r.retentionFailed !== null
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  await bootErrorTracking('job:workspace-removal-sweep')
  await resolveFgaReadOnly(process.env, { who: 'workspace-removal-sweep' }) // the environment often names no store
  await exitUnlessPrimary('workspace-removal-sweep')
  const adminPool = postgres(requireAdminUrl('workspace-removal-sweep'), { onnotice: () => {} })
  try {
    await assertBypassesRls(adminPool)
    const report = await runWorkspaceRemovalSweep(adminPool, { fga: fgaClient, search: new LogicalSearchDriver() })
    console.log(renderReport(report))
    // Operator-ledger entries queued by the server (e.g. account deletion). This job has the admin connection.
    const ledger = await drainOperatorLedgerOutbox(adminPool)
    console.log(`operator ledger: ${ledger} queued fact(s) appended`)
    if (needsAttention(report)) process.exitCode = 1
  } finally {
    await adminPool.end()
    await pool.end() // imported modules open the app-role pool lazily. End it so the process exits
  }
}

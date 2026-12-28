// Manual search-outbox drain: `pnpm search:sync`.
//
// A running server drains search_outbox in the background. This drains what remains on demand, e.g.
// after Meilisearch comes back. Uses the worker's drainOutbox(), so it can run alongside a live worker
// and is safe to re-run. Failed rows are left for retry.
import { LogicalSearchDriver, drainOutbox, lastDrainOutcome, type SearchDriver } from './search/index.js'
import { pool } from './db/pool.js'
import { runStoreCommand } from './cli/run-store-command.js'

// The CLI's drain loop, separate so tests can call it. Loops on rows claimed (not rows processed), so a
// batch of failures at the head of the queue does not end the run early, and reports the failed count.
export async function runSearchSync(driver: SearchDriver): Promise<{ processed: number; failed: number; dropped: number; causes: Map<string, number> }> {
  await driver.ensureIndex()
  let processed = 0
  let failed = 0
  let dropped = 0
  const causes = new Map<string, number>()
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    await drainOutbox(driver)
    const outcome = lastDrainOutcome()
    if (outcome.claimed === 0) break
    processed += outcome.processed
    dropped += outcome.dropped
    for (const cause of outcome.causes) causes.set(cause, (causes.get(cause) ?? 0) + 1)
    failed += outcome.claimed - outcome.processed - outcome.dropped
    // Every claimed row failed, so claiming again would return the same rows. Stop.
    if (outcome.processed === 0 && outcome.dropped === 0) break
  }
  return { processed, failed, dropped, causes }
}

// Upper bound on passes (50 rows each) so the CLI always ends. Run again for a larger backlog.
const MAX_PASSES = 1000

// CLI entry: run only when invoked directly (not when imported by a test).
if (import.meta.url === `file://${process.argv[1]}`) {
  await runStoreCommand('search-sync', async () => {
    // `--all` first queues every live page for a full rebuild, then drains as usual.
    if (process.argv.includes('--all')) {
      const { enqueueFullReindex } = await import('./search/reindex-all.js')
      console.log(`search:sync queued ${await enqueueFullReindex()} page(s) for a full reindex`)
    }
    const { processed, failed, dropped, causes } = await runSearchSync(new LogicalSearchDriver())
    console.log(`search:sync drained ${processed} outbox entr${processed === 1 ? 'y' : 'ies'}`)
    if (dropped > 0) console.log(`search:sync dropped ${dropped} entr${dropped === 1 ? 'y' : 'ies'} whose tenant no longer exists`)
    if (failed > 0) console.warn(`search:sync left ${failed} entr${failed === 1 ? 'y' : 'ies'} for retry (they failed this run)`)
    for (const [cause, n] of causes) console.warn(`search:sync cause (${n}x): ${cause}`)
    await pool.end()
    // Exit non-zero when rows were left behind, so a scheduled run shows as failed.
    if (failed > 0) process.exitCode = 1
  })
}

// operator-ledger:drain: append the operator-ledger facts the serving process and the operator console queued.
//
//   pnpm operator-ledger:drain           (deploy as a CronJob running the compiled script every 15 minutes)
//
// Only the admin role can write the ledger, so the server and console queue facts in
// `operator_ledger_outbox`. This job drains it so facts are not up to a day late. Concurrent runs
// are safe (FOR UPDATE SKIP LOCKED). Not behind the site gate: it only touches this
// site's own database.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { assertBypassesRls, pool } from '../db/pool.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { drainOperatorLedgerOutbox } from '../audit/operator-ledger-outbox.js'
import { bootErrorTracking } from '@wikistead/hooks'

export async function runOperatorLedgerDrain(admin: postgres.Sql): Promise<number> {
  await assertBypassesRls(admin)
  return drainOperatorLedgerOutbox(admin)
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  await bootErrorTracking('job:operator-ledger-drain') // before anything the run can fail on
  const admin = postgres(requireAdminUrl('operator-ledger-drain'), { onnotice: () => {}, max: 1 })
  try {
    const n = await runOperatorLedgerDrain(admin)
    console.log(`operator-ledger:drain — ${n} queued fact(s) appended`)
  } finally {
    await admin.end()
    await pool.end() // pool.ts opens the app-role pool at import. End it so the process exits
  }
}

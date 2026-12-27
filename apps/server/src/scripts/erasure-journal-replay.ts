// Replay the erasure journal after a database restore so a restored backup does not bring erased
// people back. Run it before the workspace is reopened.
//
//   pnpm --filter @wikistead/server erasure:replay                      every retained entry
//   pnpm --filter @wikistead/server erasure:replay -- --since <ISO-8601> only entries at or after the
//                                                                        restore point
//
// Idempotent: entries for members not in the database are no-ops. Exits non-zero if a member could
// not be erased again or a journal key could not be read. The restore is then not safe to open.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import IORedis from 'ioredis'
import { fgaClient, runInAuthzScope, SYSTEM_SCOPE, resolveFgaReadOnly } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { replayErasureJournal } from '../auth/account-erasure-job.js'
import { exitUnlessPrimary } from '../site-gate.js'
import { bootErrorTracking } from '@wikistead/hooks'

export function parseSince(argv: string[]): Date | undefined {
  const i = argv.indexOf('--since')
  if (i < 0) return undefined
  const raw = argv[i + 1]
  const d = raw ? new Date(raw) : new Date(NaN)
  if (Number.isNaN(d.getTime())) throw new Error(`--since needs an ISO-8601 time (got ${JSON.stringify(raw)})`)
  return d
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  await bootErrorTracking('job:erasure-journal-replay') // before anything the run can fail on
  await resolveFgaReadOnly(process.env, { who: 'erasure-journal-replay' }) // the environment often names no store
  await exitUnlessPrimary('erasure-journal-replay')
  const since = parseSince(process.argv.slice(2))
  const valkey = new IORedis(process.env.VALKEY_URL ?? 'redis://localhost:6379')
  let exitCode = 0
  try {
    const r = await runInAuthzScope(SYSTEM_SCOPE, () => replayErasureJournal(
      { fga: fgaClient, valkey, searchDriver: new LogicalSearchDriver(), storage: new LogicalStorageDriver() },
      { since },
    ))
    console.log(`erasure-journal-replay: ${r.entries} entr${r.entries === 1 ? 'y' : 'ies'} read${since ? ` since ${since.toISOString()}` : ''}; `
      + `${r.reErased} restored member(s) erased again, ${r.absent} already absent, ${r.noWorkspace} for a workspace not in this database`)
    for (const key of r.unreadable) console.error(`erasure-journal-replay: unreadable journal object ${key}`)
    for (const f of r.failures) console.error(`erasure-journal-replay: failed in workspace ${f.tenantId}: ${f.reason}`)
    if (r.failures.length > 0 || r.unreadable.length > 0) {
      console.error('erasure-journal-replay: the restore is not safe to open until the failures above are resolved and the replay is clean')
      exitCode = 1
    }
  } finally {
    await valkey.quit().catch(() => {})
    await pool.end()
  }
  process.exit(exitCode)
}

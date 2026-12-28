// The step after a database restore, before the workspace is reopened. It ends every member session,
// because the backup holds sessions that were signed out or revoked after it was taken, and it replays the
// erasure journal so that the backup does not bring erased people back.
//
//   pnpm --filter @wikistead/server erasure:replay                      every retained entry
//   pnpm --filter @wikistead/server erasure:replay -- --since <ISO-8601> only entries at or after the
//                                                                        restore point
//
// It can be run again: entries for members not in the database are no-ops, and everybody signs in once
// more. Exits non-zero if a member could not be erased again or a journal key could not be read. The
// restore is then not safe to open.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { replayErasureJournal } from '../auth/account-erasure-job.js'
import { endAllStoredSessions } from '../auth/session.js'
import { exitUnlessPrimary } from '../site-gate.js'
import { runStoreCommand } from '../cli/run-store-command.js'

export function parseSince(argv: string[]): Date | undefined {
  const i = argv.indexOf('--since')
  if (i < 0) return undefined
  const raw = argv[i + 1]
  const d = raw ? new Date(raw) : new Date(NaN)
  if (Number.isNaN(d.getTime())) throw new Error(`--since needs an ISO-8601 time (got ${JSON.stringify(raw)})`)
  return d
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  await runStoreCommand('erasure-journal-replay', async ({ fga }) => {
    await exitUnlessPrimary('erasure-journal-replay')
    const since = parseSince(process.argv.slice(2))
    let exitCode = 0
    try {
      console.log(`erasure-journal-replay: ${await endAllStoredSessions()} member session(s) ended`)
      const r = await runInAuthzScope(SYSTEM_SCOPE, () => replayErasureJournal(
        { fga, searchDriver: new LogicalSearchDriver(), storage: new LogicalStorageDriver() },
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
      await pool.end()
    }
    process.exit(exitCode)
  })
}

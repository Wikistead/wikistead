// Waits until what a container needs is ready, then exits 0. The Helm chart runs it as an init container
// from this image, because Kubernetes starts every pod of a release at the same time.
//
//   node dist/scripts/wait-for.js [--timeout=SECONDS] CONDITION...
//
// Conditions, checked in the order given:
//   database    Postgres answers on DATABASE_URL (or OPENFGA_DATASTORE_URI, when only that is set)
//   migrations  every migration in this image has been applied
//   openfga     OPENFGA_API_URL is healthy
//   model       the API server has created the OpenFGA store and written its model
//
// It exits 1 with the last error once the timeout (default 300 seconds, for all conditions together) is over.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { bootErrorTracking } from '@wikistead/hooks'
import { resolveFgaReadOnly } from '@wikistead/authz'
import { appliedFromDb, judgeMigrations, shippedFromTree } from '../db/migration-guard.js'

const DEFAULT_TIMEOUT_S = 300
const INTERVAL_MS = 2000
const ATTEMPT_MS = 5000

type Env = NodeJS.ProcessEnv
/** Resolves when ready, throws with the reason when not. */
export type Check = (env: Env) => Promise<void>

function required(env: Env, name: string): string {
  const v = env[name]
  if (!v) throw new Error(`${name} is not set`)
  return v
}

async function withDb<T>(env: Env, use: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const url = env.DATABASE_URL || required(env, 'OPENFGA_DATASTORE_URI')
  const sql = postgres(url, { max: 1, connect_timeout: ATTEMPT_MS / 1000, onnotice: () => {} })
  try { return await use(sql) } finally { await sql.end({ timeout: 1 }) }
}

/** SQLSTATEs that mean "not yet": starting up or shutting down (57P0x), and out of connections (53300). */
const NOT_YET = new Set(['57P01', '57P02', '57P03', '53300'])

const database: Check = (env) => withDb(env, async (sql) => {
  try { await sql`SELECT 1` } catch (e) {
    // As with pg_isready, any other answer from Postgres means it accepts connections. A wrong password or
    // a missing role is reported by the step that needs it.
    const { name, code = '' } = e as { name?: string; code?: string }
    if (name === 'PostgresError' && !NOT_YET.has(code)) return
    throw e
  }
})

const migrations: Check = (env) => withDb(env, async (sql) => {
  const tree = shippedFromTree(fileURLToPath(new URL('..', import.meta.url)), env)
  if (tree.kind !== 'found') return // the server reports this at boot
  const verdict = await judgeMigrations({ shipped: tree.list, applied: () => appliedFromDb(sql) })
  if (verdict.kind === 'no-ledger') throw new Error('the migrate job has not run yet')
  if (verdict.kind === 'pending') throw new Error(`the migrate job has ${verdict.files.length} migration(s) left to apply`)
})

const openfga: Check = async (env) => {
  const url = `${required(env, 'OPENFGA_API_URL').replace(/\/+$/, '')}/healthz` // the base may carry a path prefix
  const res = await fetch(url, { signal: AbortSignal.timeout(ATTEMPT_MS) })
  await res.body?.cancel()
  if (res.status !== 200) throw new Error(`${url} answered ${res.status}`)
}

export const CONDITIONS: Record<string, Check> = {
  database,
  migrations,
  openfga,
  model: async (env) => { await resolveFgaReadOnly(env, { who: 'wait-for', log: () => {} }) },
}

/** The innermost message: fetch and postgres wrap the useful one ("connect ECONNREFUSED …"). */
function reason(e: unknown): string {
  const err = e as { message?: string; code?: string; cause?: unknown; errors?: unknown[] }
  const inner = err?.cause ?? err?.errors?.[0]
  return inner ? reason(inner) : err?.message || err?.code || String(e)
}

export async function waitFor(
  names: readonly string[],
  opts: { env?: Env; timeoutMs?: number; intervalMs?: number; conditions?: Record<string, Check>; log?: (line: string) => void } = {},
): Promise<void> {
  const { env = process.env, timeoutMs = DEFAULT_TIMEOUT_S * 1000, intervalMs = INTERVAL_MS, conditions = CONDITIONS, log = console.log } = opts
  const unknown = names.filter((n) => !Object.hasOwn(conditions, n))
  if (names.length === 0 || unknown.length > 0) {
    throw new Error(`wait-for: ${unknown.length ? `unknown condition ${unknown.join(', ')}` : 'no condition given'}. Known: ${Object.keys(conditions).join(', ')}`)
  }
  const deadline = Date.now() + timeoutMs
  for (const name of names) {
    let last = ''
    for (;;) {
      try { await conditions[name]!(env); break } catch (e) {
        const why = reason(e)
        if (Date.now() + intervalMs >= deadline) {
          throw new Error(`wait-for: gave up on "${name}" after ${Math.round(timeoutMs / 1000)} seconds: ${why}`)
        }
        if (why !== last) log(`wait-for: "${name}" is not ready yet: ${why}`)
        last = why
        await new Promise((r) => setTimeout(r, intervalMs))
      }
    }
    log(`wait-for: "${name}" is ready`)
  }
}

// CLI entry, which stays inert when a test imports the module.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  await bootErrorTracking('job:wait-for')
  const args = process.argv.slice(2)
  const timeout = args.find((a) => a.startsWith('--timeout='))
  const seconds = timeout ? Number(timeout.slice('--timeout='.length)) : DEFAULT_TIMEOUT_S
  try {
    if (!(seconds > 0)) throw new Error('wait-for: --timeout needs a number of seconds')
    await waitFor(args.filter((a) => a !== timeout), { timeoutMs: seconds * 1000 })
    process.exit(0)
  } catch (e) {
    console.error((e as Error).message) // error-capture: handled-by the init container fails with this message, and Kubernetes retries it
    process.exit(1)
  }
}

import postgres from 'postgres'
import { assertRuntimeRoleRestricted } from '@wikistead/auth'
import { readIntEnv } from '../env-number.js'

// Runtime pool: connects as the restricted 'app' role (NOSUPERUSER, NOBYPASSRLS).
// RLS policies apply to every query on this pool. Never use DATABASE_ADMIN_URL here.
const connect = (max: number) => postgres(process.env.DATABASE_URL!, {
  max,
  idle_timeout: 30,
  connect_timeout: 10,
  onnotice: () => {},
})
export const pool = connect(10)

// The connection each request holds until it is answered comes from a pool of its own. A request that
// writes takes a second one for the transaction. With one pool for both, as many simultaneous writes as
// it has connections would each hold one and wait for the other forever.
const requestPool = connect(20)

// Ending the pool while a reserved connection is on its way back deadlocks: `release()` resets
// app.tenant_id with a query, and queries issued after `end()` never run. Releases normally arrive
// just after `onResponse`, so `end()` first waits for outstanding handles and forces the close only
// if they never come, logging it (a handle that is never released is a separate leak).
// `reserveTracked` is the only way to reserve a connection, and a test checks for `.reserve()` calls
// elsewhere.
let reserved = 0

export function reservedCount(): number {
  return reserved
}

type Reserved = Awaited<ReturnType<typeof requestPool.reserve>>

export async function reserveTracked(): Promise<Reserved> {
  const handle = await requestPool.reserve()
  reserved++
  let released = false
  const giveBack = handle.release.bind(handle)
  // Ignore a double release so the count cannot drop below the real number of handles out.
  ;(handle as { release: () => void }).release = () => {
    if (released) return
    released = true
    reserved--
    giveBack()
  }
  return handle
}

/** Runs what a handle needs before its first use, and gives the connection back when that fails. */
export async function setUp(release: () => Promise<void>, steps: () => Promise<unknown>): Promise<void> {
  try {
    await steps()
  } catch (err) {
    await release().catch(() => {})
    throw err
  }
}

/**
 * The `release` of a tenant handle: `reset` clears the session, then the connection goes back. Only the
 * first call does anything. Fastify runs both `onError` and `onResponse` for a failed request, and by the
 * second call the connection may serve another request, whose tenant a second `reset` would clear.
 */
export function releaseOnce(handle: Reserved, reset: () => Promise<unknown>): () => Promise<void> {
  let released: Promise<void> | undefined
  return () => (released ??= (async () => {
    try {
      await reset()
    } finally {
      handle.release()
    }
  })())
}

// Exported for tests. Returns the number of handles still outstanding.
export async function waitForReserved(busy: () => number, timeoutMs: number, tickMs = 25): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (busy() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, tickMs))
  return busy()
}

// Admin-DSN GC scripts (revisions-gc.ts, storage-gc.ts) rely on bypassing RLS to see all tenants.
// If DATABASE_ADMIN_URL falls back to the restricted 'app' role, every query returns zero rows and
// the GC would treat every live object as an orphan. Call this before trusting a cross-tenant read.
export async function assertBypassesRls(sql: postgres.Sql): Promise<void> {
  const [row] = await sql<{ ok: boolean }[]>`
    SELECT (rolsuper OR rolbypassrls) AS ok FROM pg_roles WHERE rolname = current_user`
  if (!row?.ok) {
    throw new Error(
      'refused: this connection does not bypass row-level security (not superuser, no BYPASSRLS) '
      + '— set DATABASE_ADMIN_URL to a privileged role before running this command',
    )
  }
}

// The request-path pool must not be a superuser, a BYPASSRLS role or a table owner. Checked before
// the server listens, and there is no way to disable it.
export async function assertRuntimeRoleOk(sql: postgres.Sql = pool): Promise<void> {
  await assertRuntimeRoleRestricted(sql as never, 'the server')
}

const endPool = pool.end.bind(pool)
const gracefulEnd = async (options?: { timeout?: number }) => {
  await Promise.all([endPool(options), requestPool.end(options)])
}
;(pool as { end: typeof pool.end }).end = async (options?: { timeout?: number }) => {
  const left = await waitForReserved(reservedCount, readIntEnv('POOL_END_QUIESCE_MS', process.env.POOL_END_QUIESCE_MS, 10_000, { min: 0 }))
  if (left === 0) return gracefulEnd(options)
  // timeout: 0 terminates connections and rejects queued queries so shutdown does not hang.
  console.warn(`pool.end: ${left} reserved connection(s) never returned — forcing the close (a tenant handle was acquired and never released)`)
  return gracefulEnd({ timeout: 0 })
}

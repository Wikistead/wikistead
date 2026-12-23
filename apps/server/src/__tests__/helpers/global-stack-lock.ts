// One server suite at a time per test stack: test files assume they own the `tenant_dev` rows. A session advisory lock makes a second run wait, and a dead run releases it.
import postgres from 'postgres'
import { basename, resolve } from 'node:path'

// Any constant works. This one is only ever taken here.
const LOCK_KEY = 'wikistead:server-test-suite'
const POLL_MS = 5_000

export default async function setup(): Promise<() => Promise<void>> {
  const url = process.env.DATABASE_ADMIN_URL
  if (!url) throw new Error('global-stack-lock: DATABASE_ADMIN_URL is not set, so the suite cannot tell which stack it would lock')
  // Postgres keeps only 63 bytes of a name, so use the checkout's directory name. A full path would be cut off.
  const me = `server-suite pid ${process.pid} in ${basename(resolve(process.cwd(), '../..'))}`.slice(0, 63)
  const sql = postgres(url, { max: 1, connection: { application_name: me } })
  const waitMs = Number(process.env.SERVER_TEST_LOCK_WAIT_MS ?? 90 * 60_000)
  const started = Date.now()
  let announced = false
  for (;;) {
    const [{ ok }] = await sql<[{ ok: boolean }]>`SELECT pg_try_advisory_lock(hashtext(${LOCK_KEY})) AS ok`
    if (ok) break
    const holders = await sql<{ app: string }[]>`
      SELECT a.application_name AS app FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND l.granted AND l.objid = (hashtext(${LOCK_KEY})::bigint & 4294967295)::oid`
    const who = holders.map((h) => h.app || '(unnamed)').join(', ') || '(unknown)'
    if (Date.now() - started > waitMs) {
      await sql.end()
      throw new Error(`global-stack-lock: another server suite still holds this stack after ${Math.round(waitMs / 60_000)} min (${who}). Wait for it to finish.`)
    }
    if (!announced) {
      console.warn(`[global-stack-lock] another server suite is running against this stack (${who}); waiting for it to finish`)
      announced = true
    }
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
  return async () => {
    await sql`SELECT pg_advisory_unlock(hashtext(${LOCK_KEY}))`.catch(() => {})
    await sql.end({ timeout: 5 })
  }
}

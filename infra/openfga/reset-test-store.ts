// Start each server-test stack setup from a permission store that holds only the seed. The bootstrap
// reuses the `wikistead` store, so fixtures accumulate until batch checks exceed their three-second
// deadline. DeleteStore is a soft delete, so the old stores' rows are also deleted from OpenFGA's
// database. Refuses to run outside the server-test stack.
import { OpenFgaClient } from '@openfga/sdk'
import postgres from 'postgres'

const STORE_NAME = 'wikistead'
// The client wants a well-formed ULID even for store-level calls that do not use one.
const ANY_STORE = '01H5M3YCPQ3ZHWT1J8RYATM4WN'

/** OpenFGA's own database on the same Postgres server, derived from the admin URL. */
function openfgaDbUrl(adminUrl: string): string {
  const u = new URL(adminUrl)
  u.pathname = '/openfga'
  return u.toString()
}

async function main(): Promise<void> {
  if (process.env.WIKISTEAD_TEST_STACK !== 'server-test') {
    throw new Error(
      'refusing to reset a permission store outside the isolated server-test stack ' +
        '(WIKISTEAD_TEST_STACK != "server-test") — this deletes every tuple the store holds, and the ' +
        'dev store must never see it.',
    )
  }
  const apiUrl = process.env.OPENFGA_API_URL
  if (!apiUrl) throw new Error('OPENFGA_API_URL is not set — nothing to reset')

  const fga = new OpenFgaClient({ apiUrl, storeId: ANY_STORE })
  const { stores } = await (fga as unknown as { api: { listStores(): Promise<{ stores?: { id: string; name: string }[] }> } }).api.listStores()
  const mine = (stores ?? []).filter((s) => s.name === STORE_NAME)
  for (const s of mine) {
    await (fga as unknown as { api: { deleteStore(id: string): Promise<unknown> } }).api.deleteStore(s.id)
  }
  console.log(`[fga-reset] retired ${mine.length} store(s) named ${STORE_NAME}${mine.length ? `: ${mine.map((s) => s.id).join(', ')}` : ''}`)

  // Reclaim rows of retired stores. These are OpenFGA's internal tables, so failures here only log.
  const adminUrl = process.env.DATABASE_ADMIN_URL
  if (!adminUrl) {
    console.log('[fga-reset] no DATABASE_ADMIN_URL — the retired rows stay where they are')
    return
  }
  const sql = postgres(openfgaDbUrl(adminUrl), { max: 1, onnotice: () => {} })
  try {
    const dead = (await sql<{ id: string }[]>`SELECT id FROM store WHERE deleted_at IS NOT NULL`).map((r) => r.id)
    if (dead.length === 0) {
      console.log('[fga-reset] no retired stores to reclaim')
    } else {
      // Delete only stores marked deleted, never "everything but the live store".
      const tuples = await sql`DELETE FROM tuple WHERE store = ANY(${dead})`
      const changes = await sql`DELETE FROM changelog WHERE store = ANY(${dead})`
      console.log(`[fga-reset] reclaimed ${tuples.count} tuple(s) and ${changes.count} changelog row(s) from ${dead.length} retired store(s)`)
    }
  } catch (err) {
    console.log(`[fga-reset] could not reclaim retired rows (OpenFGA's own schema may have moved): ${(err as Error).message}`)
  } finally {
    await sql.end()
  }
}

void main()

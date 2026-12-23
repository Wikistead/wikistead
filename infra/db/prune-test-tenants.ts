// Remove tenants, roles and members left behind by interrupted runs in the isolated test database.
// Leftover tenants slow down per-tenant sweeps such as `sweepExpiredTrash`. Runs from
// `setup:server-test`, refuses any other stack, and keeps only what the seed wrote.
import postgres from 'postgres'
import { SEEDED_MEMBERS, SEEDED_TENANTS } from './seed-identities.js'

const KEEP = SEEDED_TENANTS

if (process.env.WIKISTEAD_TEST_STACK !== 'server-test') {
  throw new Error(
    'refusing to prune outside the isolated server-test stack (WIKISTEAD_TEST_STACK != "server-test") — ' +
      'this deletes every tenant that is not seeded, and the dev database must never see it.',
  )
}

async function main(): Promise<void> {
  const sql = postgres(process.env.DATABASE_ADMIN_URL!, { max: 1, onnotice: () => {} })

  const debris = (await sql<{ id: string }[]>`
    SELECT id FROM tenants WHERE id <> ALL(${KEEP})`).map((r) => r.id)

  if (debris.length === 0) {
    console.log('[prune] no leftover tenants')
  } else {
    // Read the referencing tables from the catalog so new tables are covered automatically.
    const children = (await sql<{ child: string }[]>`
      SELECT DISTINCT conrelid::regclass::text AS child
        FROM pg_constraint WHERE confrelid = 'tenants'::regclass AND contype = 'f'`).map((r) => r.child)

    let rows = 0
    // Children first (the foreign keys are NO ACTION). Several passes, because some child tables
    // reference each other and only succeed once the other is empty.
    for (let pass = 0; pass < 4 && children.length; pass++) {
      for (const table of [...children]) {
        try {
          const r = await sql.unsafe(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [debris])
          rows += r.count ?? 0
          children.splice(children.indexOf(table), 1)
        } catch { /* still referenced. Try again on the next pass */ }
      }
    }
    const gone = await sql`DELETE FROM tenants WHERE id = ANY(${debris})`
    console.log(`[prune] ${gone.count} leftover tenant(s) and ${rows} row(s) removed; ${children.length} table(s) still referenced`)
  }

  await pruneRoles(sql)
  await pruneUnseededMembers(sql)
  await sql.end()
}

/**
 * Delete all custom roles. The seed creates none (built-ins live in code), so every row here came from
 * a test. Without this, `/spaces/:id/assignable-roles` pages past a test's own role once enough pile up.
 */
async function pruneRoles(sql: postgres.Sql): Promise<void> {
  const referrers = (await sql<{ child: string }[]>`
    SELECT DISTINCT conrelid::regclass::text AS child
      FROM pg_constraint WHERE confrelid = 'roles'::regclass AND contype = 'f'`).map((r) => r.child)
  let rows = 0
  for (const table of referrers) rows += (await sql.unsafe(`DELETE FROM ${table}`)).count ?? 0
  const gone = await sql`DELETE FROM roles`
  console.log(`[prune] ${gone.count} leftover role(s) and ${rows} row(s) referencing them removed ` +
    `(${referrers.length} referencing table(s) asked of the database)`)
}

/**
 * Delete member rows in the seeded tenants that the seed did not write (see `seed-identities.ts`).
 * Each member is a seat, so leftovers break member counts and seat-cap assertions in other tests.
 */
async function pruneUnseededMembers(sql: postgres.Sql): Promise<void> {
  const present = await sql<{ tenant_id: string; sub: string }[]>`
    SELECT tenant_id, sub FROM members WHERE tenant_id = ANY(${KEEP})`
  const doomed = present.filter((r) => !SEEDED_MEMBERS.some((m) => m.tenantId === r.tenant_id && m.sub === r.sub))
  if (doomed.length === 0) {
    console.log('[prune] the seeded tenants hold only the members the seed wrote')
    return
  }
  // Children first, read from the catalog.
  const referrers = (await sql<{ child: string }[]>`
    SELECT DISTINCT conrelid::regclass::text AS child
      FROM pg_constraint WHERE confrelid = 'members'::regclass AND contype = 'f'`).map((r) => r.child)
  let gone = 0
  let rows = 0
  for (const tenantId of KEEP) {
    const subs = doomed.filter((r) => r.tenant_id === tenantId).map((r) => r.sub)
    if (subs.length === 0) continue
    for (const table of referrers) {
      rows += (await sql.unsafe(`DELETE FROM ${table} WHERE tenant_id = $1 AND member_sub = ANY($2)`, [tenantId, subs])).count ?? 0
    }
    gone += (await sql`DELETE FROM members WHERE tenant_id = ${tenantId} AND sub = ANY(${subs})`).count ?? 0
  }
  console.log(`[prune] ${gone} member row(s) no seed wrote and ${rows} row(s) referencing them removed ` +
    `from the seeded tenants (${referrers.length} referencing table(s) asked of the database)`)
}

void main()

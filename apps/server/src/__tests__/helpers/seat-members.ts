import type { Sql } from 'postgres'

// Routes refuse grants to a principal with no members row, so fixtures seat synthetic subs first and
// remove them in afterAll to keep the shared dev tenant small.
export async function seatMembers(sql: Sql, tenantId: string, subs: readonly string[]): Promise<void> {
  for (const sub of subs) {
    await sql`INSERT INTO members (tenant_id, sub, email, role)
              VALUES (${tenantId}, ${sub}, ${`${sub}@fixture.test`}, 'member')
              ON CONFLICT (tenant_id, sub) DO NOTHING`
  }
}

export async function unseatMembers(sql: Sql, tenantId: string, subs: readonly string[]): Promise<void> {
  for (const sub of subs) {
    await sql`DELETE FROM members WHERE tenant_id = ${tenantId} AND sub = ${sub}`.catch(() => {})
  }
}

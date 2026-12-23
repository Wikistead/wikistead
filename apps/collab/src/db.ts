// Tenant-scoped DB access for the collab server.
// Uses the same restricted 'app' role as the API server so RLS and
// FORCE ROW LEVEL SECURITY apply to every query.
import postgres from 'postgres'
import type { Sql } from 'postgres'

// One pool per collab process, shared across all Hocuspocus document rooms.
export const pool = postgres(process.env.DATABASE_URL!, { max: 10, onnotice: () => {} })

// Runs fn in a transaction with app.tenant_id set locally, so RLS scopes every query to that
// tenant. A cross-tenant query returns or affects 0 rows, and callers must handle that case.
export async function withTenant<T>(
  tenantId: string,
  fn: (tx: Sql) => Promise<T>,
): Promise<T> {
  return pool.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`
    return fn(tx as unknown as Sql)
  }) as Promise<T>
}

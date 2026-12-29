import type { Sql } from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool, releaseOnce, reserveTracked, setUp } from './pool.js'
import { acquireNamespace } from './namespace.js'

// The only DB interface features ever see. Isolation strategy is invisible here.
export interface TenantDb {
  // postgres.js tagged-template Sql scoped to this tenant's connection.
  // RLS (app.tenant_id) is active for every query on this handle.
  readonly sql: Sql
  // Run fn inside a transaction with app.tenant_id set for the transaction only.
  // Use when a write must be atomic with an external side effect (e.g., FGA).
  // If fn throws, postgres.js rolls back the transaction automatically.
  tx<T>(fn: (sql: Sql) => Promise<T>): Promise<T>
  // Reset app.tenant_id and return the connection to the pool.
  release(): Promise<void>
}

export async function acquireTenantDb(tenant: Tenant): Promise<TenantDb> {
  switch (tenant.isolation) {
    case 'logical':
      return acquireLogical(tenant)
    case 'namespace':
      return acquireNamespace(tenant) // dedicated schema per promoted tenant
    default:
      throw new Error(`unsupported isolation strategy: ${tenant.isolation}`)
  }
}

async function acquireLogical(tenant: Tenant): Promise<TenantDb> {
  // Uses reserveTracked instead of pool.reserve so shutdown waits for this handle. See pool.ts.
  const reserved = await reserveTracked()
  // Session-level: holds for the lifetime of this reserved connection.
  // Cleared in release() before returning the connection to the pool.
  const release = releaseOnce(reserved, () => reserved`SELECT set_config('app.tenant_id', '', false)`)
  // The schema too: the connection may have served a workspace with one of its own, and its reset may have failed.
  await setUp(release, () => reserved`
    SELECT set_config('search_path', 'public', false), set_config('app.tenant_id', ${tenant.id}, false)`)
  return {
    sql: reserved as unknown as Sql,
    // tx() uses its own pool connection, independent of the reserved one. The tenant_id
    // is transaction-local, so it resets at transaction end (safer than session scope).
    tx<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
      return pool.begin(async (txSql) => {
        await txSql`SELECT set_config('app.tenant_id', ${tenant.id}, true)`
        return fn(txSql as unknown as Sql)
      }) as Promise<T>
    },
    release,
  }
}

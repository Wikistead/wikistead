import type { Sql } from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool } from './pool.js'
import { registry } from './index.js'
import { namespaceSchema } from './namespace.js'

// Isolation-aware transaction for code outside a request (outbox drains, search doc builder, token
// exchange, provisioning, public reads). Request paths use `req.db`. Hand-writing
// `pool.begin(set_config('app.tenant_id'))` instead would read empty tables for a namespace tenant.
// A logical tenant gets app.tenant_id set locally. A namespace tenant also gets its search_path.
export async function withTenantTx<T>(tenantOrId: Tenant | string, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const tenant = typeof tenantOrId === 'string' ? await registry.findById(tenantOrId) : tenantOrId
  if (!tenant) throw new Error(`withTenantTx: unknown tenant ${JSON.stringify(tenantOrId)}`)
  switch (tenant.isolation) {
    case 'logical':
      return pool.begin(async (tx) => {
        await tx`SELECT set_config('app.tenant_id', ${tenant.id}, true)`
        return fn(tx as unknown as Sql)
      }) as Promise<T>
    case 'namespace': {
      const searchPath = `${namespaceSchema(tenant.id)}, public`
      return pool.begin(async (tx) => {
        await tx`SELECT set_config('search_path', ${searchPath}, true)`
        await tx`SELECT set_config('app.tenant_id', ${tenant.id}, true)`
        return fn(tx as unknown as Sql)
      }) as Promise<T>
    }
    default:
      throw new Error(`unsupported isolation strategy: ${(tenant as Tenant).isolation}`)
  }
}

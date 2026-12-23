import type { DoomedIds } from './manifest-keys.js'
import type { Queryable } from './derive.js'

// Computes `DoomedIds` from the operator's keep-list for the collectors in this directory.
// `pageIds` includes trashed pages, whose rows, tuples and objects remain until the trash sweep.
export async function computeDoomedIds(sql: Queryable, tenantId: string, keepSpaceIds: readonly string[]): Promise<DoomedIds> {
  const spaces = await sql<{ id: string }[]>`
    SELECT id FROM spaces WHERE tenant_id = ${tenantId} AND id <> ALL(${keepSpaceIds})`
  const pages = await sql<{ id: string }[]>`
    SELECT id FROM pages WHERE tenant_id = ${tenantId}`
  return { spaceIds: spaces.map((r) => r.id), pageIds: pages.map((r) => r.id) }
}

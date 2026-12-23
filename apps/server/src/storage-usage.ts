import type { TenantDb } from './db/index.js'

// Storage quota usage: confirmed attachments plus revision bodies. Live and published page content are
// bounded by the page count, so they are excluded. Queries filter by tenant_id as well as RLS.
// size_bytes is cast to text before Number() to avoid bigint truncation.
export async function getStorageUsage(db: TenantDb, tenantId: string): Promise<number> {
  const [{ attachments }] = await db.sql<[{ attachments: string }]>`
    SELECT COALESCE(SUM(size_bytes), 0)::text AS attachments
    FROM attachments WHERE tenant_id = ${tenantId} AND status = 'confirmed'
  `
  const [{ revisions }] = await db.sql<[{ revisions: string }]>`
    SELECT COALESCE(SUM(size_bytes), 0)::text AS revisions
    FROM revisions WHERE tenant_id = ${tenantId}
  `
  return Number(attachments) + Number(revisions)
}

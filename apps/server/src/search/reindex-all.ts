// Enqueue an 'upsert' for every live page of every tenant through the trusted outbox. Used when the
// search index gains the page embedder after it already held documents (they are opted out with a null vector first,
// so the setting can apply, and this pass gives each page its real vector), and by `pnpm search:sync -- --all`.
import { pool } from '../db/pool.js'
import { withTenantTx, listActiveTenantIds } from '../db/index.js'

export async function enqueueFullReindex(): Promise<number> {
  let total = 0
  for (const { id } of await listActiveTenantIds(pool)) {
    total += (await withTenantTx(id, async (tx) => (await tx`
      INSERT INTO search_outbox (tenant_id, page_id, operation)
      SELECT tenant_id, id, 'upsert' FROM pages WHERE deleted_at IS NULL
      RETURNING id`).length)) as number
  }
  return total
}

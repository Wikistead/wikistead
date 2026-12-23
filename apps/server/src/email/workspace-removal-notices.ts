// Queues a removal notice for every active admin (role = 'admin', not deactivated). The rows use the
// normal email outbox, and the claim lets their classes through the removal window.
import type { Sql } from 'postgres'
import { captureError } from '@wikistead/hooks'
import { withTenantTx } from '../db/with-tenant.js'
import { enqueueEmailOutbox } from './outbox.js'
import { WORKSPACE_REMOVAL_REQUESTED_CLASS, WORKSPACE_REMOVAL_RESTORED_CLASS } from './workspace-removal-classes.js'

/**
 * Best effort: a failed enqueue must not undo a committed removal request or restore, so the error
 * is captured and swallowed. (Reminders are queued transactionally by the sweep.)
 */
export async function notifyAdminsOfRemoval(tenantId: string, cls: typeof WORKSPACE_REMOVAL_REQUESTED_CLASS | typeof WORKSPACE_REMOVAL_RESTORED_CLASS): Promise<void> {
  try {
    await withTenantTx(tenantId, async (tx) => {
      const admins = await tx<{ sub: string }[]>`SELECT sub FROM members WHERE role = 'admin' AND deactivated_at IS NULL`
      await enqueueEmailOutbox(admins.map((a) => ({ tenantId, memberSub: a.sub, class: cls })))
    })
  } catch (err) {
    captureError(err, { worker: 'workspace-removal-notice' })
  }
}

/** For the sweep, which uses the admin connection (no RLS), so the tenant is in the WHERE clause. */
export async function enqueueRemovalReminders(sql: Sql, tenantId: string, cls: string): Promise<number> {
  const admins = await sql<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${tenantId} AND role = 'admin' AND deactivated_at IS NULL`
  await enqueueEmailOutbox(admins.map((a) => ({ tenantId, memberSub: a.sub, class: cls })), sql)
  return admins.length
}

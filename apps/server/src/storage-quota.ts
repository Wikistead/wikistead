import { resolveEntitlements, decideAllowance } from '@wikistead/entitlements'
import { getStorageUsage } from './storage-usage.js'
import type { TenantDb } from './db/index.js'
import { readBoolEnv } from './env-bool.js'

// Switches the page quota checks (createPage, publishPage, guestCreatePublishPage, restore) from
// counting-only to enforcing. Read on each call, and unset means counting-only. Attachment checks always
// enforce the attachments-only total.
export function isStorageQuotaEnforcing(): boolean {
  return readBoolEnv('STORAGE_QUOTA_ENFORCING', process.env.STORAGE_QUOTA_ENFORCING)
}

// Throws 402 code:'storage_quota' when enforcing and the tenant is at or over its total. Counting-only
// returns without querying. Call only from create/publish paths, since editing is never blocked.
export async function assertStorageQuotaNotExceeded(db: TenantDb, tenantId: string, plan: string): Promise<void> {
  if (!isStorageQuotaEnforcing()) return
  const quota = resolveEntitlements(plan).maxStorageBytes
  if (!isFinite(quota)) return // unlimited
  const used = await getStorageUsage(db, tenantId)
  if (!decideAllowance(used, quota).allowed) {
    throw Object.assign(new Error('storage quota exceeded'), { statusCode: 402, code: 'storage_quota' })
  }
}

// Mail branding, shared by the outbox drain and routes that send inline. `db` must be tenant-scoped:
// tenant_settings uses FORCE RLS, so a plain pool read returns nothing and mail would fall back to
// the deployment default.
import type { TenantDb } from '../db/index.js'
import { getTenantBranding } from '../routes/branding.js'
import { productName } from '../product-name.js'
import type { EmailBranding } from './outbox.js'

export async function mailBranding(db: TenantDb, plan: string): Promise<EmailBranding> {
  const b = await getTenantBranding(db, plan)
  return { productName: productName(), displayName: b.displayName, logoUrl: b.logoUrl, whitelabel: b.whitelabel, accentKey: b.accentKey }
}

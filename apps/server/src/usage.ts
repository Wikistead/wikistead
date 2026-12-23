import type { TenantDb } from './db/index.js'

// The billing-window start for `now`: the first day of its month, 'YYYY-MM-01' (UTC).
export function currentPeriodStart(now: Date = new Date()): string {
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}-01`
}

// Rough token estimate (~4 chars/token, rounded up) when a provider does not report usage.
export function estimateTokens(...parts: Array<string | undefined>): number {
  const chars = parts.reduce((n, p) => n + (p ? p.length : 0), 0)
  return Math.max(1, Math.ceil(chars / 4))
}

// Metered-usage ledger. RLS on the caller's TenantDb scopes every query, and no function takes a tenant
// id. recordUsage is idempotent by source_id, so a retried increment counts once. Allowance decisions
// live in the entitlement layer (decideAllowance), and this module only records.

// Records a metered increment. A repeat with the same (resource, sourceId) is a no-op. Returns true if a
// new row was written. `amount` is requests, tokens or bytes.
export async function recordUsage(
  db: TenantDb,
  resource: string,
  periodStart: string, // 'YYYY-MM-DD' billing-window anchor
  sourceId: string,
  amount: number,
): Promise<boolean> {
  const rows = await db.sql<{ inserted: boolean }[]>`
    INSERT INTO usage_counters (tenant_id, resource, period_start, source_id, amount)
    VALUES (current_setting('app.tenant_id', TRUE), ${resource}, ${periodStart}, ${sourceId}, ${amount})
    ON CONFLICT (tenant_id, resource, source_id) DO NOTHING
    RETURNING TRUE AS inserted
  `
  return rows.length > 0
}

// Claims a usage alert for (resource, period, threshold). Returns true only for the first caller, so
// concurrent requests crossing the same threshold alert once.
export async function recordThresholdAlert(
  db: TenantDb,
  resource: string,
  periodStart: string,
  threshold: number,
): Promise<boolean> {
  const rows = await db.sql<{ claimed: boolean }[]>`
    INSERT INTO usage_alerts (tenant_id, resource, period_start, threshold)
    VALUES (current_setting('app.tenant_id', TRUE), ${resource}, ${periodStart}, ${threshold})
    ON CONFLICT (tenant_id, resource, period_start, threshold) DO NOTHING
    RETURNING TRUE AS claimed
  `
  return rows.length > 0
}

// Total metered usage for a resource in a billing window (SUM of recorded increments). RLS scopes the
// read to the caller's tenant and returns 0 when nothing is recorded.
export async function getUsage(db: TenantDb, resource: string, periodStart: string): Promise<number> {
  const [row] = await db.sql<{ usage: string }[]>`
    SELECT COALESCE(SUM(amount), 0)::bigint AS usage
    FROM usage_counters
    WHERE resource = ${resource} AND period_start = ${periodStart}
  `
  return Number(row?.usage ?? 0)
}

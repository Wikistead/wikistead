// Browser first-run setup for a single-workspace self-host: name the workspace and create the first
// administrator. Requests must carry the setup token printed to the server log, so whoever merely finds
// the URL first cannot claim the instance.
//
// Open only while the deployment is single-tenant, password sign-in is allowed, setup has never
// completed, and the workspace has no members, all re-checked under the lock. It creates the same
// records as the `tenant:local-admin` operator command, through the same functions.
//
// A transaction-scoped try-lock makes one request win: a concurrent submit gets 409, a later one finds
// `completed_at` set (404).
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import type { OpenFgaClient } from '@openfga/sdk'
import type IORedis from 'ioredis'
import type { Tenant } from '@wikistead/types'
import { pool, registry, acquireTenantDb } from '../db/index.js'
import { singleTenantSlug } from '../tenancy-mode.js'
import { loginMethodCeiling } from '../auth/login-methods.js'
import { validatePasswordPolicy } from '../auth/password-policy.js'
import { checkPasswordBlocklist } from '../auth/password-blocklist.js'

export type SetupState = 'unavailable' | 'pending' | 'done'

/** An advisory key derived from a fixed label, distinct from the others in the tree. */
const SETUP_LOCK_KEY = (() => {
  const h = createHash('sha256').update('first-run-setup:instance-lock').digest()
  return h.readBigInt64BE(0).toString()
})()

// 24 symbols of Crockford's base32 (no I, L, O or U): 120 bits, typed by hand from a terminal, grouped
// in fours so it can be read aloud. 32 symbols exactly, so `byte % 32` carries no bias.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const TOKEN_SYMBOLS = 24

export function generateSetupToken(): string {
  const bytes = randomBytes(TOKEN_SYMBOLS)
  let out = ''
  for (let i = 0; i < TOKEN_SYMBOLS; i++) {
    out += ALPHABET[bytes[i]! % 32]
    if (i % 4 === 3 && i < TOKEN_SYMBOLS - 1) out += '-'
  }
  return out
}

/**
 * What was typed, reduced to the symbols that count: case, spaces and dashes are not part of it, and
 * the letters Crockford's alphabet leaves out read as the digits they are mistaken for (O→0, I/L→1).
 */
export function normalizeSetupToken(raw: string): string {
  return raw.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '')
}

function tokensEqual(stored: string, presented: string): boolean {
  const a = Buffer.from(normalizeSetupToken(stored))
  const b = Buffer.from(normalizeSetupToken(presented))
  // The length is fixed and public. The content is compared in constant time.
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
}

async function workspaceHasMembers(slug: string): Promise<boolean> {
  const tenant = await registry.findBySlug(slug)
  if (!tenant) return false
  const db = await acquireTenantDb(tenant)
  try {
    const rows = await db.sql`SELECT 1 FROM members LIMIT 1`
    return rows.length > 0
  } finally {
    await db.release()
  }
}

/** Whether setup is open, finished, or not available on this deployment. */
export async function setupState(): Promise<SetupState> {
  const slug = singleTenantSlug()
  if (slug === null) return 'unavailable'
  if (!loginMethodCeiling().has('local')) return 'unavailable'
  const [row] = await pool<{ completed_at: Date | null }[]>`SELECT completed_at FROM instance_setup WHERE id`
  if (row?.completed_at) return 'done'
  if (await workspaceHasMembers(slug)) return 'done'
  return 'pending'
}

/**
 * The token to print at boot, or null when setup is not open. Idempotent across restarts and
 * replicas: the first writer's token is kept, and every later boot reads the same one back.
 */
export async function ensureSetupToken(): Promise<string | null> {
  if ((await setupState()) !== 'pending') return null
  const [row] = await pool<{ token: string | null }[]>`
    INSERT INTO instance_setup (id, token) VALUES (TRUE, ${generateSetupToken()})
    ON CONFLICT (id) DO UPDATE SET token = COALESCE(instance_setup.token, EXCLUDED.token)
      WHERE instance_setup.completed_at IS NULL
    RETURNING token`
  return row?.token ?? null
}

/** The boot line. The URL is the deployment's declared address when there is one. */
export function setupAnnouncement(token: string, publicBaseUrl: string | undefined): string {
  let where = '/setup on this server'
  if (publicBaseUrl) {
    try { where = `${new URL(publicBaseUrl).origin}/setup` } catch { /* an unreadable address falls back to the path */ }
  }
  return `First-run setup is open: open ${where} and enter this setup token: ${token} ` +
    '(it stays the same across restarts and stops working once setup is complete)'
}

export interface SetupInput {
  token: string
  workspaceName: string
  displayName: string
  email: string
  password: string
}

export type SetupRefusal =
  | 'unavailable'      // not open: done already, not single-tenant, or password sign-in excluded
  | 'in_progress'      // another submit holds the lock right now
  | 'breached_password' // the password is on the blocklist
  | 'bad_token'        // the setup token does not match
  | 'invalid_input'    // a field is missing or malformed (the route names which)
  | 'weak_password'    // shorter than the policy

export const WORKSPACE_NAME_MAX = 80
export const SETUP_DISPLAY_NAME_MAX = 120

/** Field validation, shared by the route (for precise errors) and completeSetup (as the final check). */
export function invalidSetupField(input: SetupInput): 'workspaceName' | 'displayName' | 'email' | null {
  const name = input.workspaceName.trim()
  if (!name || [...name].length > WORKSPACE_NAME_MAX) return 'workspaceName'
  const who = input.displayName.trim()
  if (!who || [...who].length > SETUP_DISPLAY_NAME_MAX) return 'displayName'
  const email = input.email.trim()
  // The same minimal rule as the operator command (contains `@`), plus RFC 5321's length limit.
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 320) return 'email'
  return null
}

export async function completeSetup(
  deps: { fga: OpenFgaClient; valkey?: IORedis; log?: { warn: (o: Record<string, unknown>, m: string) => void } },
  input: SetupInput,
): Promise<{ ok: true; tenant: Tenant; sub: string } | { ok: false; reason: SetupRefusal }> {
  if ((await setupState()) !== 'pending') return { ok: false, reason: 'unavailable' }
  if (invalidSetupField(input)) return { ok: false, reason: 'invalid_input' }
  if (!validatePasswordPolicy(input.password)) return { ok: false, reason: 'weak_password' }
  if ((await checkPasswordBlocklist(input.password, { log: deps.log ? { warn: (o, m) => deps.log!.warn(o, m) } : undefined })) !== 'ok') {
    return { ok: false, reason: 'breached_password' }
  }
  const slug = singleTenantSlug()!

  return pool.begin(async (tx) => {
    const [{ locked }] = await tx<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(${SETUP_LOCK_KEY}::bigint) AS locked`
    if (!locked) return { ok: false as const, reason: 'in_progress' as const }
    const [row] = await tx<{ token: string | null; completed_at: Date | null }[]>`
      SELECT token, completed_at FROM instance_setup WHERE id FOR UPDATE`
    if (!row || row.completed_at || !row.token) return { ok: false as const, reason: 'unavailable' as const }
    if (!tokensEqual(row.token, input.token)) return { ok: false as const, reason: 'bad_token' as const }
    // Asked again under the lock: the operator command may have seated somebody since the check above.
    if (await workspaceHasMembers(slug)) return { ok: false as const, reason: 'unavailable' as const }

    // The workspace row is committed outside this transaction because the tenant-scoped connections
    // below cannot see uncommitted rows. Idempotent, so a half-finished setup can be retried.
    await pool`INSERT INTO tenants (slug, plan) VALUES (${slug}, 'free') ON CONFLICT (slug) DO NOTHING`
    const tenant = await registry.findBySlug(slug)
    if (!tenant) throw new Error(`first-run setup: workspace ${slug} was written but cannot be read back`)

    const db = await acquireTenantDb(tenant)
    let sub: string
    try {
      // Enable password sign-in first: a password invite cannot be issued while it is off.
      await db.sql`
        INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${tenant.id}, true)
        ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = true`
      const { createInvite, acceptLocalInvite } = await import('../auth/invites.js')
      const invite = await createInvite(db, {
        tenantId: tenant.id, plan: tenant.plan, seatQuantity: tenant.seatQuantity ?? null,
        // Same shape as the operator command's `operator:<who>`.
        invitedBy: 'operator:first-run-setup',
        email: input.email.trim(), role: 'admin', kind: 'local',
        // Operator-issued, since the setup token proves control of the server. This skips the emailed
        // address code. A fresh instance usually has no mail configured.
        operatorOverride: true,
      })
      const accepted = await acceptLocalInvite(
        { db, fga: deps.fga, ...(deps.log ? { log: deps.log } : {}), ...(deps.valkey ? { valkey: deps.valkey } : {}) },
        { id: tenant.id, plan: tenant.plan, seatQuantity: tenant.seatQuantity ?? null },
        invite.token, input.password, input.displayName.trim(),
        { mailDeliverable: false },
      )
      // Inputs were already validated, so this is a bug. Throwing rolls back the marker so setup stays open.
      if (!accepted.ok) throw new Error(`first-run setup: the administrator invite was refused (${accepted.reason ?? 'unknown'})`)
      sub = accepted.sub
      const { updateTenantBranding } = await import('../routes/branding.js')
      await updateTenantBranding(db, deps.fga, {
        tenantId: tenant.id, userId: sub, plan: tenant.plan, accentKey: null, displayName: input.workspaceName.trim(),
      })
    } finally {
      await db.release()
    }

    await tx`
      UPDATE instance_setup SET token = NULL, completed_at = now(), tenant_slug = ${slug} WHERE id`
    return { ok: true as const, tenant, sub }
  })
}

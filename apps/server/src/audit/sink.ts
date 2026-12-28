import type { Sql, TransactionSql } from 'postgres'
import { currentAuthzScope } from '@wikistead/authz'

// Audit vocabulary and registration point. Until a sink is registered at startup, every audited
// write below is a no-op. Call sites call `auditIfEntitled` unconditionally inside the operation's
// transaction.

export interface AuditCore {
  tenantId: string
  actor: string // 'user:<sub>' | 'api_key:<id>' | 'operator:<id>' | 'scim' | 'system'
  action: string // e.g. 'member.removed'
  target?: string // resource ref ('' when N/A)
  at?: string // ISO time, defaulting to the DB now() at enqueue
  /**
   * What this action changed, as `{field: {from, to}}`. Absent for most actions. Exported verbatim to
   * every holder of `view_audit`, in a row that cannot be amended.
   */
  changes?: AuditChanges
}

/**
 * The fields an audit row may record a before/after for.
 *
 * A type with no runtime check, because some call sites swallow audit errors and others share the user's
 * transaction, so a throw would either drop the row or roll back the operation.
 *
 * Every value here is published to all holders of `view_audit` and cannot be deleted. A value naming
 * the tenant's own object (a role's name, a setting) may be recorded. Anything a member wrote about
 * themselves (a factor's label, a display name) may not.
 */
export type AuditChangeField =
  | 'second_factor_kinds'
  // Distinguishes enabling from disabling required SSO.
  | 'sso_required'
  // Which guard (`last_admin` | `login_lockout`) deferred a SCIM removal.
  | 'pending_scim_removal_reason'
  // The paid seat count set by POST /billing/seats.
  | 'seat_quantity'
  // A custom role's name and capabilities, so the record stays readable after the role is deleted.
  | 'role_name'
  | 'role_capabilities'
  // Drafts a member's removal would orphan, recorded when an admin views the count (`{from: null, to: N}`).
  | 'orphanable_draft_count'
  // 'manual' (an admin) or 'failing' (it failed for about a day).
  | 'webhook_disabled_reason'
  // The theme preset keys as a flat string (`palette=warm;font=default;…`) or null.
  | 'theme'
  // The OAuth client id of a connected app: `{from: null, to: <id>}` on an action it took,
  // `{from: <id>, to: null}` on `member.app_revoked`. Never the app's self-chosen name.
  | 'connected_app'
  // Invite link settings on `invite.link_updated`, and old and new link ids on `invite.link_regenerated`.
  // Never the token.
  | 'invite_link'
  | 'invite_link_expires_at'
  | 'invite_link_max_uses'
  // Names of the fields an edit to an OIDC connection changed (`{from: null, to: 'issuer,client_secret'}`).
  // Never their values.
  | 'connection_fields'
  | 'invite_link_allowed_domains' | 'invite_link_require_approval'

export type AuditChanges = Partial<Record<AuditChangeField, { from: unknown; to: unknown }>>

/**
 * Records an API key's actions as the key, so a key's actions can be told apart
 * from the person's. Done here, where every row is written, so no call site has to. The owner
 * is a column on the key's row.
 *
 * Only `user:` actors are rewritten. `scim`, `system` and `operator:` cannot be acting through a key.
 */
export function auditActor(actor: string): string {
  if (!actor.startsWith('user:')) return actor
  const keyId = currentAuthzScope()?.apiKeyId
  return keyId ? `api_key:${keyId}` : actor
}

/**
 * Records the connected app beside the person for actions taken through it. Unlike an API key, an
 * OAuth client names no owner, so the person stays the actor.
 */
export function withConnectedApp<T extends { actor: string; changes?: AuditChanges }>(core: T): T {
  const clientId = currentAuthzScope()?.mcpClientId
  if (!clientId || !core.actor.startsWith('user:')) return core
  return { ...core, changes: { ...core.changes, connected_app: { from: null, to: clientId } } }
}

/** The entitlement-gated enqueue a sink performs inside the caller's transaction. */
export type AuditSink = (sql: Sql, tenant: { id: string; plan: string }, core: Omit<AuditCore, 'tenantId'>) => Promise<string | null>

let sink: AuditSink | null = null

// ── Access transparency ─────────────────────────────────────────────────────────────────────────────
// The operator ledger row is always written. A registered projector decides whether the tenant is
// told about that access. It runs in the operator ledger's transaction and returns the tenant it
// disclosed to, so the caller emits vendor.access only for new accesses.

export interface OperatorActionForProjection {
  actor: string
  action: string
  target: string
  at: string
  reason?: string
}

// Takes the caller's transaction: postgres.js's TransactionSql is not assignable to Sql.
export type TransparencyProjector = (tx: TransactionSql, action: OperatorActionForProjection) => Promise<string | null>

let projector: TransparencyProjector | null = null

export function registerTransparencyProjector(p: TransparencyProjector): void {
  projector = p
}

/** Null when nothing was disclosed (no projector registered, or a non-tenant target). */
export async function projectTransparency(tx: TransactionSql, action: OperatorActionForProjection): Promise<string | null> {
  return projector ? projector(tx, action) : null
}

// Called once at startup. Last registration wins so test setup can re-register.
export function registerAuditSink(s: AuditSink): void {
  sink = s
}

/** True when a ledger is registered. Used to filter the admin navigation. */
export function auditLedgerRegistered(): boolean {
  return sink !== null
}

// Enqueues an audit intent when a ledger is registered and the tenant is entitled to it. Call inside
// the operation's transaction so the intent commits with it. Returns null otherwise.
export async function auditIfEntitled(sql: Sql, tenant: { id: string; plan: string }, core: Omit<AuditCore, 'tenantId'>): Promise<string | null> {
  return sink ? sink(sql, tenant, withConnectedApp(core)) : null
}

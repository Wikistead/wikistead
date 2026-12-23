// The email outbox: enqueue, claim, retry and drop, plus the per-class builder registry.
// Rows hold no content. Each class's builder renders the message at send time. A row with no
// builder, tenant, member or address is dropped with a logged reason so it cannot block the queue.
import { resolveTenantEmailDriver, isEmailSuppressedError, type EmailDriver, type EmailMessage } from '@wikistead/hooks'
import { pool } from '../db/pool.js'
import { claimOutboxBatch, startOutboxDrainWorker } from '../db/outbox-lease.js'
import { withTenantTx } from '../db/with-tenant.js'
import { resolveMailLocale } from '../locale.js'
import type { MailContext } from './layout.js'
import { SEAT_OVERAGE_FROZEN_MEMBER_CLASS } from './seat-overage-classes.js'
import { SCIM_OFFBOARDING_DEFERRED_CLASS } from './scim-offboarding-classes.js'
import { SECURITY_CHANGE_CLASSES, EMAIL_CHANGED_CLASS } from './security-classes.js'
import { INVITE_LINK_REQUEST_DENIED_CLASS } from './invite-link-request-classes.js'
import { ACCOUNT_DELETION_BLOCKED_ADMIN_NOTICE_CLASS } from './account-deletion-classes.js'
import { WORKSPACE_REMOVAL_NOTICE_CLASSES } from './workspace-removal-classes.js'
import type { Sql } from 'postgres'

export interface EmailOutboxRow {
  id: string
  tenant_id: string
  member_sub: string
  class: string
  notification_id: string | null
  fold_key: string | null
  attempts: number
  // The recipient of an `email_changed` row, recorded at enqueue because the member's row holds the
  // new address by send time. NULL for every other class (enforced by a CHECK).
  to_address: string | null
  // The coarse browser label of the request that caused a security notice ("Chrome · macOS"), or NULL.
  device_label: string | null
  // Enqueue time, which security notices print as the time of the change.
  created_at: Date
}

// Classes still delivered to deactivated members: notices about the suspension itself, the SCIM
// deferral notice, and security-change notices (a suspended account's credentials can still change).
// Every other class is dropped for a deactivated member.
const DELIVER_TO_DEACTIVATED = new Set<string>([SEAT_OVERAGE_FROZEN_MEMBER_CLASS, SCIM_OFFBOARDING_DEFERRED_CLASS, ACCOUNT_DELETION_BLOCKED_ADMIN_NOTICE_CLASS, ...SECURITY_CHANGE_CLASSES])
// Rows that carry an address are deleted after a day even if unsent.
const TO_ADDRESS_MAX_AGE = '24 hours'
const MAX_ATTEMPTS = 8
const BACKOFF_BASE_S = 30

// A builder turns claimed rows (one fold group) into a message, a skip (rows are deleted), or a
// retry (rows are rescheduled within the attempts budget).
export type EmailBuildResult =
  | { kind: 'send'; message: Omit<EmailMessage, 'to'> }
  | { kind: 'skip'; reason: string }
  | { kind: 'retry'; reason: string }
// Branding is resolved by the drain inside a tenant transaction: `tenant_settings` has RLS, so a
// bare-pool read from a builder would return nothing. `accentKey` colours the button (see layout.ts).
export interface EmailBranding { productName: string; displayName: string | null; logoUrl: string | null; whitelabel: boolean; accentKey?: string | null }
export type EmailBuilder = (rows: EmailOutboxRow[], ctx: MailContext) => Promise<EmailBuildResult>

const builders = new Map<string, EmailBuilder>()
export function registerEmailBuilder(cls: string, builder: EmailBuilder): void {
  builders.set(cls, builder)
}
/** The registered classes and their builders. */
export function registeredEmailBuilders(): ReadonlyMap<string, EmailBuilder> {
  return builders
}

// Pass `exec` to enqueue inside the caller's transaction so the mail commits or rolls back with it.
// `email_outbox` has no RLS, so the connection only affects atomicity.
export async function enqueueEmailOutbox(rows: {
  tenantId: string
  memberSub: string
  class: string
  notificationId?: string | null
  foldKey?: string | null
  notBefore?: Date | null
  /** `email_changed` only: the member's address before the change. */
  toAddress?: string | null
  /** The coarse browser label of the request behind a security notice (auth/user-agent.ts `coarseDevice`). */
  deviceLabel?: string | null
}[], exec: Sql = pool): Promise<void> {
  if (rows.length === 0) return
  for (const r of rows) {
    // Use the DB clock. A host clock ahead of the database would make the row not yet due.
    await exec`
      INSERT INTO email_outbox (tenant_id, member_sub, class, notification_id, fold_key, to_address, device_label, next_attempt_at)
      VALUES (${r.tenantId}, ${r.memberSub}, ${r.class}, ${r.notificationId ?? null}, ${r.foldKey ?? null}, ${r.toAddress ?? null}, ${r.deviceLabel ?? null}, COALESCE(${r.notBefore ?? null}, now()))`
  }
}

const retryOrDrop = async (row: EmailOutboxRow, log: (m: string) => void, reason: string) => {
  if (row.attempts + 1 >= MAX_ATTEMPTS) {
    await pool`DELETE FROM email_outbox WHERE id = ${row.id}`
    log(`email outbox drop ${row.id} (${row.class}): retries exhausted after ${reason}`)
    return
  }
  const backoff = BACKOFF_BASE_S * Math.pow(2, row.attempts)
  await pool`UPDATE email_outbox SET attempts = attempts + 1, claimed_at = NULL, next_attempt_at = now() + (${backoff} || ' seconds')::interval WHERE id = ${row.id}`
}

const drop = async (ids: string[], log: (m: string) => void, reason: string) => {
  if (ids.length === 0) return
  await pool`DELETE FROM email_outbox WHERE id IN ${pool(ids)}`
  log(`email outbox drop ${ids.join(',')}: ${reason}`)
}

// One drain pass. External I/O runs outside any transaction. `deps.fallback` is the boot-time
// driver. Tenants with their own sender are resolved per row.
export async function drainEmailOutbox(deps: { fallback: EmailDriver; log?: (m: string) => void; batch?: number }): Promise<number> {
  const log = deps.log ?? (() => {})
  // Workspaces already logged as unaddressed in this pass.
  const unaddressed = new Set<string>()
  const swept = await pool<{ id: string }[]>`
    DELETE FROM email_outbox WHERE to_address IS NOT NULL AND created_at < now() - ${TO_ADDRESS_MAX_AGE}::interval RETURNING id`
  if (swept.length > 0) log(`email outbox drop ${swept.map((r) => r.id).join(',')}: to_address row older than ${TO_ADDRESS_MAX_AGE}`)
  const rows = await claimOutboxBatch<EmailOutboxRow>({
    table: 'email_outbox',
    returning: ['id', 'tenant_id', 'member_sub', 'class', 'notification_id', 'fold_key', 'attempts', 'to_address', 'device_label', 'created_at'],
    batch: deps.batch ?? 20,
    orderBy: 'next_attempt_at',
    extraDue: pool`AND next_attempt_at <= now()`,
    // The removal notices leave while the workspace is frozen, and nothing else of it does.
    admitFrozenClasses: WORKSPACE_REMOVAL_NOTICE_CLASSES,
  })
  let handled = 0
  const done = new Set<string>() // rows already handled as part of a fold group
  for (const row of rows) {
    if (done.has(row.id)) continue
    // Outside the try so the catch can drop the whole fold group.
    let group = [row]
    try {
      const builder = builders.get(row.class)
      if (!builder) { await drop([row.id], log, `no builder for class '${row.class}'`); handled++; continue }
      // Read members inside a tenant transaction: the table has RLS and a bare-pool read returns nothing.
      const { registry } = await import('../db/index.js')
      const tenant = await registry.findById(row.tenant_id)
      if (!tenant) { await drop([row.id], log, 'tenant gone'); handled++; continue }
      // The address is resolved at send time, so IdP-side changes are picked up.
      const members = await withTenantTx(tenant, async (tx) => tx<{ email: string | null; deactivated_at: Date | null; locale: string | null; ui_locale: string | null }[]>`
        SELECT email, deactivated_at, locale, ui_locale FROM members WHERE sub = ${row.member_sub}`)
      // Some classes carry their own recipient: `email_changed` goes to the old address, and a denied
      // join request goes to the requester, who was never a member. These are sent even without a member row.
      const ownAddress = row.class === EMAIL_CHANGED_CLASS || row.class === INVITE_LINK_REQUEST_DENIED_CLASS ? row.to_address : null
      if (members.length === 0 && !ownAddress) { await drop([row.id], log, 'member gone'); handled++; continue }
      if (members[0]?.deactivated_at != null && !DELIVER_TO_DEACTIVATED.has(row.class)) { await drop([row.id], log, 'member deactivated'); handled++; continue }
      const to = ownAddress ?? members[0]?.email
      const memberLocale = members[0]?.locale ?? null
      if (!to) { await drop([row.id], log, 'member has no address'); handled++; continue }
      const { tenantBaseUrl, noAddressReason } = await import('./base-url.js')
      const address = await withTenantTx(tenant, async (tx) => tenantBaseUrl(tx as never, { id: tenant.id, slug: tenant.slug }))
      const baseUrl = address.url
      // Log a missing base URL once per workspace per pass, however many messages it affects.
      if (baseUrl === null && !unaddressed.has(tenant.id)) {
        unaddressed.add(tenant.id)
        log(`email outbox: ${tenant.slug} has no address for links — ${noAddressReason(address)}`)
      }
      // Branding and the tenant's default locale come from `tenant_settings`, which has RLS.
      const { mailBranding } = await import('./branding.js')
      const { tenantMailLang } = await import('../auth/session.js')
      const { branding, locale } = await withTenantTx(tenant, async (tx) => ({
        branding: await mailBranding({ sql: tx } as never, tenant.plan),
        locale: resolveMailLocale(memberLocale, await tenantMailLang({ sql: tx } as never), members[0]?.ui_locale ?? null),
      }))
      // Fold: claim this key's due siblings so several rows become one message. SKIP LOCKED keeps
      // competing workers from claiming the same rows.
      if (row.fold_key != null) {
        const siblings = await pool<EmailOutboxRow[]>`
          UPDATE email_outbox SET claimed_at = now()
          WHERE id IN (
            SELECT id FROM email_outbox
            WHERE fold_key = ${row.fold_key} AND id <> ${row.id} AND next_attempt_at <= now()
            FOR UPDATE SKIP LOCKED
          )
          RETURNING id, tenant_id, member_sub, class, notification_id, fold_key, attempts, to_address, device_label, created_at`
        group = [row, ...siblings]
      }
      for (const g of group) done.add(g.id)
      const built = await builder(group, { tenantId: tenant.id, baseUrl, branding, locale })
      if (built.kind === 'skip') { await drop(group.map((g) => g.id), log, `builder skip: ${built.reason}`); handled++; continue }
      if (built.kind === 'retry') { for (const g of group) await retryOrDrop(g, log, built.reason); handled++; continue }
      const driver = resolveTenantEmailDriver({ tenantId: tenant.id, plan: String(tenant.plan), kind: 'notice' }, deps.fallback)
      await driver.send({ to, ...built.message })
      await pool`DELETE FROM email_outbox WHERE id IN ${pool(group.map((g) => g.id))}`
      handled++
    } catch (err) {
      // A suppressed address will not recover, so drop instead of retrying. Never log the address.
      if (isEmailSuppressedError(err)) {
        await drop(group.map((g) => g.id), log, `recipient suppressed (${row.class})`)
        handled++
        continue
      }
      await retryOrDrop(row, log, `send failed: ${err instanceof Error ? err.message : String(err)}`)
      handled++
    }
  }
  return handled
}

// Started by the server entry point. Tests call drainEmailOutbox directly.
export function startEmailDrainWorker(deps: { fallback: EmailDriver; log?: (m: string) => void }, intervalMs: number): () => void {
  return startOutboxDrainWorker(() => drainEmailOutbox(deps), intervalMs, 'email', { external: true })
}

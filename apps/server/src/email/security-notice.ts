// Queues "your sign-in details changed" notices. Every writer of a password, second factor, sign-in
// identity or member address calls this next to its write, and a lint keeps the list of writers closed.
//
// Inside a transaction the row is inserted under a SAVEPOINT: a rolled-back change takes its notice
// with it, and a failed insert rolls back only to the savepoint. (A bare `catch` is not enough in
// postgres.js: the transaction is already aborted and COMMIT would roll back the change.) Outside a
// transaction the row goes through the pool and failures are logged. The member's action never fails
// or waits because of mail. The drain sends later (outbox.ts).
//
// Bursts collapse: a row waits COLLAPSE_SECONDS, and while it waits another notice with the same key
// (tenant, member, class, hashed recipient) is not queued.
import { createHash } from 'node:crypto'
import type { Sql } from 'postgres'
import { pool } from '../db/pool.js'
import { EMAIL_CHANGED_CLASS, type SecurityChangeClass } from './security-classes.js'
import { captureError } from '@wikistead/hooks'

/** Delay before a notice is due. Repeats within this window collapse into one message. */
export const SECURITY_NOTICE_COLLAPSE_SECONDS = 60

/** Matches the column's CHECK constraint. */
const MAX_DEVICE_LABEL = 64

export interface SecurityNotice {
  tenantId: string
  memberSub: string
  class: SecurityChangeClass
  /** Coarse browser label (`coarseDevice`) when the member made the change themselves. */
  device?: string | null
  /** `email_changed` only: the address before the change. Required for that class, rejected otherwise. */
  toAddress?: string | null
}

type Warn = (err: unknown, msg: string) => void
const defaultWarn: Warn = (err, msg) => console.warn(`[security-notice] ${msg}`, err)

const isTransaction = (exec: Sql): boolean => typeof (exec as unknown as { savepoint?: unknown }).savepoint === 'function'

function foldKeyOf(n: SecurityNotice, to: string | null): string {
  const recipient = to ? createHash('sha256').update(to.trim().toLowerCase()).digest('hex').slice(0, 32) : ''
  return `security:${n.tenantId}:${n.memberSub}:${n.class}:${recipient}`
}

async function insert(exec: Sql, n: SecurityNotice, to: string | null, device: string | null): Promise<void> {
  const key = foldKeyOf(n, to)
  // The DB clock decides when it is due (see outbox.ts). NOT EXISTS collapses bursts.
  await exec`
    INSERT INTO email_outbox (tenant_id, member_sub, class, fold_key, to_address, device_label, next_attempt_at)
    SELECT ${n.tenantId}, ${n.memberSub}, ${n.class}, ${key}, ${to}, ${device},
           now() + (${SECURITY_NOTICE_COLLAPSE_SECONDS} || ' seconds')::interval
    WHERE NOT EXISTS (SELECT 1 FROM email_outbox WHERE fold_key = ${key})`
}

/**
 * Required argument for shared credential helpers (`confirmFactor`, `deleteFactor`,
 * `completePasswordReset`, ...) so each caller either sends the notice or states why not. The lint
 * covers writes that do not go through a helper.
 */
export type NoticeChoice = { send: true; device?: string | null } | { skip: string }
export const sendsNotice = (c: NoticeChoice): c is { send: true; device?: string | null } => 'send' in c

/**
 * Queue one security notice. Pass the transaction the change ran in, or `null` if the change has
 * already committed. Never throws.
 */
export async function noticeSecurityChange(exec: Sql | null, n: SecurityNotice, warn: Warn = defaultWarn): Promise<void> {
  const to = n.class === EMAIL_CHANGED_CLASS ? (n.toAddress?.trim() || null) : null
  if (n.class === EMAIL_CHANGED_CLASS && !to) { warn(null, 'email_changed notice without a former address was not queued'); return }
  const device = typeof n.device === 'string' && n.device.length > 0 ? n.device.slice(0, MAX_DEVICE_LABEL) : null
  try {
    if (exec && isTransaction(exec)) {
      await (exec as unknown as { savepoint: (fn: (sp: Sql) => Promise<unknown>) => Promise<unknown> })
        .savepoint((sp) => insert(sp, n, to, device))
    } else {
      await insert(pool, n, to, device)
    }
  } catch (err) {
    captureError(err, { worker: 'security-notice' })
    warn(err, `${n.class} notice could not be queued`)
  }
}

/**
 * True when a non-empty address is replaced by a different non-empty one (case-insensitive). A
 * first value, a case change, or a cleared claim from the identity provider is not reported.
 */
export function isAddressChange(previous: string | null | undefined, next: string | null | undefined): boolean {
  const a = (previous ?? '').trim().toLowerCase()
  const b = (next ?? '').trim().toLowerCase()
  return a !== '' && b !== '' && a !== b
}

/** Notify the old address when the member's address changed. */
export async function noticeAddressChange(
  exec: Sql | null,
  args: { tenantId: string; memberSub: string; previous: string | null | undefined; next: string | null | undefined },
  warn?: Warn,
): Promise<boolean> {
  if (!isAddressChange(args.previous, args.next)) return false
  await noticeSecurityChange(exec, { tenantId: args.tenantId, memberSub: args.memberSub, class: EMAIL_CHANGED_CLASS, toAddress: args.previous }, warn)
  return true
}

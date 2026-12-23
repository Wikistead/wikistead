// Extension point for transactional email. The default driver is SMTP, or a no-op when SMTP is not
// configured; registerEmailDriver replaces it. Email is best-effort and never part of authorization:
// an invite's link is what grants access.
export interface EmailMessage {
  to: string
  subject: string
  html: string
  text: string
  // Optional headers such as List-Unsubscribe (RFC 8058). Drivers may ignore them.
  headers?: Record<string, string>
}

export interface EmailDriver {
  send(msg: EmailMessage): Promise<void>
}

let _driver: EmailDriver | null = null

export function registerEmailDriver(driver: EmailDriver): void {
  _driver = driver
}

export function getEmailDriver(fallback: EmailDriver): EmailDriver {
  return _driver ?? fallback
}

/**
 * Kind of send. Used for the SES tag and to decide how a failing suppression check behaves.
 * Defaults to `notice` (mentions, digests and other notifications).
 */
export type EmailKind = 'invite' | 'reset' | 'notice'

export interface EmailDriverContext {
  tenantId: string
  plan: string
  kind?: EmailKind
}

export type EmailDriverResolver = (ctx: EmailDriverContext) => EmailDriver | null

// Per-tenant driver selection, so the plan can choose the transport. Order: resolver → registered
// global driver → caller's fallback. Every send site must go through resolveTenantEmailDriver.
let _resolver: EmailDriverResolver | null = null

export function registerEmailDriverResolver(resolver: EmailDriverResolver): void {
  _resolver = resolver
}

// ── Suppression ──────────────────────────────────────────────────────────────────────────────────────────────────────
// A shared sending domain must stop mailing addresses with permanent delivery failures or complaints.
// With no check registered, resolveTenantEmailDriver returns the driver unwrapped.

/** Matched by code. Separate bundles do not share class identity, so `instanceof` fails. */
export const EMAIL_SUPPRESSED_CODE = 'EMAIL_SUPPRESSED'

export class EmailSuppressedError extends Error {
  readonly code = EMAIL_SUPPRESSED_CODE
  constructor() {
    super('recipient address is suppressed: the send was not attempted')
    this.name = 'EmailSuppressedError'
  }
}

export function isEmailSuppressedError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === EMAIL_SUPPRESSED_CODE
}

/** True when this (already normalised) address must not be mailed. May throw (see `SuppressionAwareEmailDriver.send`). */
export type EmailSuppressionCheck = (address: string) => Promise<boolean>

export interface EmailSuppressionOptions {
  /**
   * SES configuration set. When set, every message carries `X-SES-CONFIGURATION-SET` and a tag
   * with the tenant and kind, so later delivery events can be matched to it.
   */
  configurationSet?: string
}

let _suppression: { check: EmailSuppressionCheck; opts: EmailSuppressionOptions } | null = null

export function registerEmailSuppressionCheck(check: EmailSuppressionCheck, opts: EmailSuppressionOptions = {}): void {
  _suppression = { check, opts }
}

/** Test-only: forget the registered check. */
export function resetEmailSuppressionForTests(): void {
  _suppression = null
}

// SES reports the address as sent, so only trim and lower-case (no plus-tag or dot folding).
export function normaliseEmailAddress(address: string): string {
  return address.trim().toLowerCase()
}

const SES_HEADER = /^x-ses-/i
// SES tag values must be ASCII [0-9A-Za-z_-]; other values still send but produce no events.
const TAG_VALUE = /^[0-9A-Za-z_-]+$/

/**
 * Outgoing headers when a configuration set is configured. Existing `X-SES-*` headers are dropped
 * (the tag names a tenant, so callers must not supply it). Other headers are kept. A tenant id outside
 * the tag alphabet gets no tag.
 */
export function sesHeadersFor(
  existing: Record<string, string> | undefined,
  configurationSet: string,
  ctx: { tenantId: string; kind: EmailKind },
): Record<string, string> {
  const kept = Object.fromEntries(Object.entries(existing ?? {}).filter(([name]) => !SES_HEADER.test(name)))
  const out: Record<string, string> = { ...kept, 'X-SES-CONFIGURATION-SET': configurationSet }
  if (TAG_VALUE.test(ctx.tenantId)) out['X-SES-MESSAGE-TAGS'] = `wks_t=${ctx.tenantId}, wks_k=${ctx.kind}`
  return out
}

class SuppressionAwareEmailDriver implements EmailDriver {
  constructor(
    readonly inner: EmailDriver,
    private readonly check: EmailSuppressionCheck,
    private readonly ctx: { tenantId: string; kind: EmailKind },
    private readonly configurationSet: string | undefined,
  ) {}

  async send(msg: EmailMessage): Promise<void> {
    const to = normaliseEmailAddress(msg.to)
    let suppressed: boolean
    try {
      suppressed = await this.check(to)
    } catch (e) {
      // Suppression is not a security control. On the request path (invite, reset) a failing check
      // lets the send proceed. For outbox `notice` sends it throws so the row is retried.
      if (this.ctx.kind !== 'notice') suppressed = false
      else throw e
    }
    if (suppressed) throw new EmailSuppressedError()
    await this.inner.send(
      this.configurationSet ? { ...msg, headers: sesHeadersFor(msg.headers, this.configurationSet, this.ctx) } : msg,
    )
  }
}

/**
 * The driver behind the suppression wrapper. Use this when checking driver identity (e.g. SCIM
 * offboarding checks for the no-op driver).
 */
export function unwrapEmailDriver(driver: EmailDriver): EmailDriver {
  return driver instanceof SuppressionAwareEmailDriver ? driver.inner : driver
}

export function resolveTenantEmailDriver(ctx: EmailDriverContext, fallback: EmailDriver): EmailDriver {
  const inner = _resolver?.(ctx) ?? _driver ?? fallback
  if (!_suppression) return inner
  return new SuppressionAwareEmailDriver(inner, _suppression.check, { tenantId: ctx.tenantId, kind: ctx.kind ?? 'notice' }, _suppression.opts.configurationSet)
}

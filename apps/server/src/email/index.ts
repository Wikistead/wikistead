// Transactional email drivers. The app only uses EmailDriver (@wikistead/hooks). By default it uses
// SMTP (nodemailer) when configured, otherwise a no-op.
//
// SMTP is optional: without it email is disabled, but invites still work through their link. The
// mode is logged once at startup, never on each send.
import nodemailer, { type Transporter } from 'nodemailer'
import { unwrapEmailDriver, resolveTenantEmailDriver, type EmailDriver, type EmailMessage } from '@wikistead/hooks'
import { productName } from '../product-name.js'
import { readBoolEnv } from '../env-bool.js'
import { readIntEnv } from '../env-number.js'

class SmtpEmailDriver implements EmailDriver {
  private readonly transporter: Transporter
  private readonly from: string
  constructor(cfg: { host: string; port: number; secure: boolean; user?: string; pass?: string; from: string }) {
    this.transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      ...(cfg.user ? { auth: { user: cfg.user, pass: cfg.pass ?? '' } } : {}),
    })
    this.from = cfg.from
  }
  async send(msg: EmailMessage): Promise<void> {
    await this.transporter.sendMail({ from: this.from, to: msg.to, subject: msg.subject, html: msg.html, text: msg.text, ...(msg.headers ? { headers: msg.headers } : {}) })
  }
}

// No SMTP configured: email is disabled. send() is a no-op that never throws, and callers
// rely on the invite link for delivery.
class NoopEmailDriver implements EmailDriver {
  async send(_msg: EmailMessage): Promise<void> {
    /* intentionally does nothing */
  }
}

// The SMTP driver from SMTP_* env vars, or null when SMTP_HOST is unset. Shared by the tenant default
// below and by account mail from an extension, which has no tenant to resolve a driver for.
export function smtpDriverFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpEmailDriver | null {
  const host = env.SMTP_HOST
  if (!host) return null
  return new SmtpEmailDriver({
    host,
    port: readIntEnv('SMTP_PORT', env.SMTP_PORT, 587, { min: 0 }),
    secure: readBoolEnv('SMTP_SECURE', env.SMTP_SECURE),
    user: env.SMTP_USER || undefined,
    pass: env.SMTP_PASS || undefined,
    // The display name follows the product name, and the address comes from EMAIL_FROM.
    from: env.EMAIL_FROM ?? `${productName()} <noreply@wikistead.local>`,
  })
}

// Resolve the default driver from env. `announce` is called once, at startup, with the chosen mode.
export function resolveEmailDriver(announce?: (msg: string) => void): EmailDriver {
  const smtp = smtpDriverFromEnv()
  if (!smtp) {
    announce?.('email: SMTP not configured — email disabled (invites work via copy-link)')
    return new NoopEmailDriver()
  }
  announce?.(`email: SMTP enabled via ${process.env.SMTP_HOST}:${process.env.SMTP_PORT || '587'}`)
  return smtp
}

export { SmtpEmailDriver, NoopEmailDriver }

// Whether this driver can deliver mail at all. False only for the no-op driver. Used by
// auth/invite-address-proof.ts so it never asks for a code that cannot arrive. Checks the unwrapped
// driver, since a suppression wrapper around a no-op is still a no-op.
export function canDeliverMail(driver: EmailDriver): boolean {
  return !(unwrapEmailDriver(driver) instanceof NoopEmailDriver)
}

// Whether a message for this workspace can leave the server. Callers check it before they spend a mail
// budget, stamp a row as sent, or tell anyone that mail is on its way.
export function tenantCanDeliverMail(tenant: { id: string; plan: string }, fallback: EmailDriver): boolean {
  return canDeliverMail(resolveTenantEmailDriver({ tenantId: tenant.id, plan: tenant.plan, kind: 'notice' }, fallback))
}

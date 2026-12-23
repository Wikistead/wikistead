// Every core mail rendered with sample values and no database, for the shell tests and the preview
// written to MAIL_PREVIEW_DIR (see mail-shell-discovery.test.ts).
//
// `cls` is the outbox class. The test requires one sample per registered class.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MailContext, RenderedMail } from '../../email/layout.js'
import { registeredEmailBuilders, type EmailOutboxRow } from '../../email/outbox.js'
import { mentionMessage } from '../../email/mention-builder.js'
import { digestMessage } from '../../email/digest.js'
import { webhookDisabledAdminMessage } from '../../email/webhook-disabled-admin-builder.js'
import { workspaceRemovalReminderMessage, workspaceRemovalRequestedMessage, workspaceRemovalRestoredMessage } from '../../email/workspace-removal-builder.js'
import { seatOverageFrozenAdminMessage } from '../../email/seat-overage-admin-builder.js'
import { seatOverageFrozenMemberMessage } from '../../email/seat-overage-member-builder.js'
import { inviteCodeMessage, inviteMessage } from '../../email/invite-message.js'
import { resetMessage } from '../../email/reset-message.js'
import { accountDeletionLinkMessage } from '../../email/account-deletion-link-message.js'
import '../../email/security-builder.js'
import '../../email/account-deletion-builder.js'
import '../../email/data-export-builder.js'
import '../../email/scim-offboarding-builder.js'
import '../../email/seat-quantity-changed-admin-builder.js'
import '../../email/invite-seat-charge-failed-admin-builder.js'
import '../../email/invite-link-seat-full-admin-builder.js'
import '../../email/invite-link-request-builders.js'

export interface MailSample { name: string; cls?: string; mail: RenderedMail }

export const SAMPLE_AT = new Date('2026-12-22T03:04:00Z')
const SAMPLE_EXPIRY = new Date('2026-12-29T03:04:00Z')
const TOKEN = 'k7Qe2Vn9sXwLr4Tb8YcHd1Mf6Zp3Ga5Ju0Ko'

/** The classes whose builder reads the database first. Each has a pure function for its words. */
const PURE: Record<string, (ctx: MailContext, base: string) => RenderedMail> = {
  mention: (ctx, base) => mentionMessage(ctx, { title: ctx.locale === 'ja' ? '四半期の計画' : 'Quarterly plan', more: '', link: `${base}/p/8f2c`, unsubUrl: `${base}/api/email/unsubscribe?token=${TOKEN}` }),
  digest: (ctx, base) => digestMessage(ctx, {
    items: ctx.locale === 'ja'
      ? [{ meta: 'ページの反映', title: '四半期の計画', href: `${base}/p/8f2c` }, { meta: '新しいコメント', title: 'オンボーディングの手順', href: `${base}/p/91aa` }]
      : [{ meta: 'Page published', title: 'Quarterly plan', href: `${base}/p/8f2c` }, { meta: 'New comment', title: 'Onboarding checklist', href: `${base}/p/91aa` }],
    unsubUrl: `${base}/api/email/unsubscribe?token=${TOKEN}`,
  }),
  webhook_disabled_admin: (ctx) => webhookDisabledAdminMessage(ctx, { url: 'https://hooks.example.com/services/deploy', since: SAMPLE_AT, lastFailure: 'HTTP 503' }),
  workspace_removal_requested: (ctx) => workspaceRemovalRequestedMessage(ctx, SAMPLE_AT),
  workspace_removal_reminder: (ctx) => workspaceRemovalReminderMessage(ctx, SAMPLE_AT),
  workspace_removal_restored: (ctx) => workspaceRemovalRestoredMessage(ctx),
  seat_overage_frozen_admin: (ctx) => seatOverageFrozenAdminMessage(ctx),
  seat_overage_frozen_member: (ctx) => seatOverageFrozenMemberMessage(ctx),
}

const row = (cls: string): EmailOutboxRow => ({
  id: 'r', tenant_id: 't', member_sub: 's', class: cls, notification_id: null, fold_key: null, attempts: 0,
  to_address: cls === 'email_changed' ? 'old@example.com' : null, device_label: 'Chrome · macOS', created_at: SAMPLE_AT,
})

export async function mailGallery(ctx: MailContext): Promise<MailSample[]> {
  const base = ctx.baseUrl ?? 'https://acme.example.com'
  const common = { lang: ctx.locale, branding: ctx.branding, baseUrl: ctx.baseUrl }
  const out: MailSample[] = [
    { name: 'invite', mail: inviteMessage({ ...common, slug: 'acme', inviterName: ctx.locale === 'ja' ? '佐藤 花子' : 'Hannah Sato', url: `${base}/invite?token=${TOKEN}`, expiresAt: SAMPLE_EXPIRY }) },
    { name: 'invite-no-names', mail: inviteMessage({ ...common, branding: { ...ctx.branding, displayName: null }, slug: 'acme', inviterName: null, url: `${base}/invite?token=${TOKEN}`, expiresAt: SAMPLE_EXPIRY }) },
    { name: 'invite-code', mail: inviteCodeMessage({ ...common, slug: 'acme', code: '493027' }) },
    { name: 'password-reset-link', mail: resetMessage({ ...common, url: `${base}/reset-password?token=${TOKEN}` }) },
    { name: 'account-deletion-link', mail: accountDeletionLinkMessage({ ...common, url: `${base}/settings/account?deletion=${TOKEN}`, minutes: 30 }) },
  ]
  for (const [cls, build] of registeredEmailBuilders()) {
    if (PURE[cls]) { out.push({ name: cls, cls, mail: PURE[cls](ctx, base) }); continue }
    const built = await build([row(cls)], ctx)
    if (built.kind !== 'send') throw new Error(`${cls}: no sample (${built.reason}); add it to PURE`)
    out.push({ name: cls, cls, mail: built.message })
  }
  return out
}

/** Write samples as .html and .txt files, to look at. Test-only. */
export function writeMailPreview(dir: string, group: string, samples: MailSample[]): void {
  const at = join(dir, group)
  mkdirSync(at, { recursive: true })
  for (const s of samples) {
    writeFileSync(join(at, `${s.name}.html`), s.mail.html)
    writeFileSync(join(at, `${s.name}.txt`), `Subject: ${s.mail.subject}\n\n${s.mail.text}`)
  }
}

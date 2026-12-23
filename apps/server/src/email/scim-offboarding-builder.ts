// Notice that a SCIM deprovision was deferred and needs an administrator. Sent by mail because a
// deferral usually means nobody can reach the console. Security class: no unsubscribe and no fold key
// (fold keys are not scoped per member). The caller decides recipients and timing.
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { SCIM_OFFBOARDING_DEFERRED_CLASS } from './scim-offboarding-classes.js'
import { scimOffboardingDeferredSubject, scimOffboardingDeferredBody } from './catalog.js'

export async function buildScimOffboardingDeferredEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  return { kind: 'send', message: renderNotice(ctx, scimOffboardingDeferredSubject(ctx.locale), scimOffboardingDeferredBody(ctx.locale)) }
}

// Importing this module registers the builder.
export { SCIM_OFFBOARDING_DEFERRED_CLASS }

registerEmailBuilder(SCIM_OFFBOARDING_DEFERRED_CLASS, buildScimOffboardingDeferredEmail)

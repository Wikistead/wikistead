// Mails to administrators about a plan grant with an end date. Transactional. State is read at send
// time, so a grant revoked, replaced or covered by an equal paid plan by then is not announced.
import { pool } from '../db/pool.js'
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { formatNoticeTime } from './notice-time.js'
import { PLAN_GRANT_ENDING_CLASS, PLAN_GRANT_ENDED_CLASS, grantIdFromFoldKey } from './plan-grant-classes.js'
import { planRank, planWithoutGrant, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { planGrantEndingSubject, planGrantEndingBody, planGrantEndedSubject, planGrantEndedBody, planGrantOpenLabel } from './catalog.js'

type Ctx = MailContext

/** The product names of the plans (the top tier's key is `team`, its name Business). */
const PLAN_NAME: Record<string, string> = { pro: 'Pro', team: 'Business' }

interface Grant { id: string; plan: string; ends_at: Date | null; lapses_at: Date | null; revoked_at: Date | null }

async function read(rows: EmailOutboxRow[], tenantId: string): Promise<{ grant: Grant; tenant: TenantPlanRow } | string> {
  const id = grantIdFromFoldKey(rows[0]?.fold_key ?? null)
  if (!id) return 'no grant named'
  const [grant] = await pool<Grant[]>`SELECT id, plan, ends_at, lapses_at, revoked_at FROM plan_grants WHERE id = ${id} AND tenant_id = ${tenantId}`
  if (!grant) return 'grant gone'
  if (grant.revoked_at) return 'grant revoked'
  if (!grant.ends_at || !grant.lapses_at) return 'grant has no end'
  const [tenant] = await pool<TenantPlanRow[]>`SELECT ${pool([...TENANT_PLAN_COLUMNS])} FROM tenants WHERE id = ${tenantId}`
  if (!tenant) return 'tenant gone'
  // A newer grant replaced this one and sends its own mails.
  if (tenant.grant_id && tenant.grant_id !== grant.id) return 'grant replaced'
  // The workspace pays for at least this plan: nothing is lost when the grant ends.
  if (planRank(planWithoutGrant(tenant).plan) >= planRank(grant.plan)) return 'paid plan covers the grant'
  return { grant, tenant }
}

function compose(ctx: Ctx, subject: string, body: string): EmailBuildResult {
  // The billing page is the button.
  const button = ctx.baseUrl ? { label: planGrantOpenLabel(ctx.locale), href: `${ctx.baseUrl.replace(/\/$/, '')}/admin/billing` } : undefined
  return { kind: 'send', message: renderNotice(ctx, subject, body, { button }) }
}

export async function buildPlanGrantEndingEmail(rows: EmailOutboxRow[], ctx: Ctx): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  const r = await read(rows, ctx.tenantId)
  if (typeof r === 'string') return { kind: 'skip', reason: r }
  // Already over: send the "ended" mail instead.
  if (r.grant.ends_at!.getTime() <= Date.now()) return { kind: 'skip', reason: 'grant already ended' }
  const plan = PLAN_NAME[r.grant.plan] ?? r.grant.plan
  return compose(ctx, planGrantEndingSubject(ctx.locale, plan),
    planGrantEndingBody(ctx.locale, plan, formatNoticeTime(r.grant.ends_at!, ctx.locale), formatNoticeTime(r.grant.lapses_at!, ctx.locale)))
}

export async function buildPlanGrantEndedEmail(rows: EmailOutboxRow[], ctx: Ctx): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  const r = await read(rows, ctx.tenantId)
  if (typeof r === 'string') return { kind: 'skip', reason: r }
  const plan = PLAN_NAME[r.grant.plan] ?? r.grant.plan
  return compose(ctx, planGrantEndedSubject(ctx.locale, plan),
    planGrantEndedBody(ctx.locale, plan, formatNoticeTime(r.grant.ends_at!, ctx.locale), formatNoticeTime(r.grant.lapses_at!, ctx.locale)))
}

registerEmailBuilder(PLAN_GRANT_ENDING_CLASS, buildPlanGrantEndingEmail)
registerEmailBuilder(PLAN_GRANT_ENDED_CLASS, buildPlanGrantEndedEmail)

import { randomBytes } from 'node:crypto'
import { requireTenantAdmin } from '@wikistead/authz'
import type { FastifyInstance } from 'fastify'
import type { TenantDb } from '../db/index.js'
import { CHALLENGE_PREFIX, txtChallengePresent, type ResolveTxt } from './dns-challenge.js'
import { ENROLL_POLICIES, isEnrollPolicy, type EnrollPolicy } from './enroll-policy.js'

// Enrolment domains and their DNS TXT verification, plus the enrolment config the login path reads.
// A domain counts for the `domain` policy only once verified, and `verified_at` is only set here.

// Lowercased FQDN of at most 253 chars, as for custom domains.
export function normalizeDomain(raw: string): string {
  const d = (raw ?? '').trim().toLowerCase()
  if (!/^(?=.{1,253}$)([a-z0-9](-?[a-z0-9])*\.)+[a-z]{2,}$/.test(d)) {
    throw Object.assign(new Error('invalid domain'), { statusCode: 400, code: 'invalid_domain' })
  }
  return d
}

export interface EnrollDomainView {
  domain: string; verified: boolean; verifiedAt: Date | null
  challengeRecord: string; challengeValue: string // what to publish in DNS until verified
}
function toView(row: { domain: string; verification_token: string; verified_at: Date | null }): EnrollDomainView {
  return {
    domain: row.domain, verified: row.verified_at != null, verifiedAt: row.verified_at,
    challengeRecord: `${CHALLENGE_PREFIX}.${row.domain}`, challengeValue: row.verification_token,
  }
}

export async function listEnrollDomains(db: TenantDb): Promise<EnrollDomainView[]> {
  const rows = await db.sql<{ domain: string; verification_token: string; verified_at: Date | null }[]>`
    SELECT domain, verification_token, verified_at FROM enroll_domains ORDER BY created_at
  `
  return rows.map(toView)
}

// Add a pending enrolment domain with a fresh challenge token. Pending domains admit nobody.
export async function addEnrollDomain(db: TenantDb, args: { tenantId: string; domain: string }): Promise<EnrollDomainView> {
  const domain = normalizeDomain(args.domain)
  const token = randomBytes(24).toString('base64url')
  const [row] = await db.sql<{ domain: string; verification_token: string; verified_at: Date | null }[]>`
    INSERT INTO enroll_domains (tenant_id, domain, verification_token)
    VALUES (${args.tenantId}, ${domain}, ${token})
    ON CONFLICT (tenant_id, domain) DO UPDATE SET verification_token = EXCLUDED.verification_token
    RETURNING domain, verification_token, verified_at
  `
  return toView(row!)
}

// Verify ownership via the DNS TXT challenge. The only writer of verified_at.
export async function verifyEnrollDomain(
  db: TenantDb,
  args: { tenantId: string; domain: string },
  opts: { resolveTxt?: ResolveTxt } = {},
): Promise<{ verified: boolean }> {
  const domain = normalizeDomain(args.domain)
  const [row] = await db.sql<{ verification_token: string }[]>`
    SELECT verification_token FROM enroll_domains WHERE domain = ${domain}
  `
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
  if (!(await txtChallengePresent(domain, row.verification_token, opts.resolveTxt))) {
    throw Object.assign(new Error('DNS challenge not found yet'), { statusCode: 400, code: 'not_verified' })
  }
  await db.sql`UPDATE enroll_domains SET verified_at = now() WHERE tenant_id = ${args.tenantId} AND domain = ${domain}`
  return { verified: true }
}

export async function removeEnrollDomain(db: TenantDb, args: { tenantId: string; domain: string }): Promise<void> {
  const domain = normalizeDomain(args.domain)
  await db.sql`DELETE FROM enroll_domains WHERE tenant_id = ${args.tenantId} AND domain = ${domain}`
}

export interface EnrollConfig {
  policy: EnrollPolicy
  verifiedDomains: string[] // only DNS-verified domains, which form enrollEligible's trust boundary
  allowedGroups: string[]
}

// The config the login path passes to enrollEligible. `verifiedDomains` contains only verified domains.
export async function getEnrollConfig(db: TenantDb): Promise<EnrollConfig> {
  const [settings] = await db.sql<{ enroll_policy: string; enroll_allowed_groups: string[] }[]>`
    SELECT enroll_policy, enroll_allowed_groups FROM tenant_settings LIMIT 1
  `
  const policy = isEnrollPolicy(settings?.enroll_policy) ? settings.enroll_policy : 'invite_only'
  const verified = await db.sql<{ domain: string }[]>`
    SELECT domain FROM enroll_domains WHERE verified_at IS NOT NULL
  `
  return {
    policy,
    verifiedDomains: verified.map((r) => r.domain),
    allowedGroups: settings?.enroll_allowed_groups ?? [],
  }
}

// Set the tenant's enrolment policy and group allow-list. Unknown policies are rejected.
export async function setEnrollPolicy(db: TenantDb, args: { tenantId: string; policy: string; allowedGroups?: string[] }): Promise<void> {
  if (!isEnrollPolicy(args.policy)) throw Object.assign(new Error('invalid enroll policy'), { statusCode: 400, code: 'invalid_policy' })
  const groups = (args.allowedGroups ?? []).map((g) => g.trim()).filter(Boolean)
  await db.sql`
    INSERT INTO tenant_settings (tenant_id, enroll_policy, enroll_allowed_groups)
    VALUES (${args.tenantId}, ${args.policy}, ${db.sql.array(groups)})
    ON CONFLICT (tenant_id) DO UPDATE SET enroll_policy = EXCLUDED.enroll_policy, enroll_allowed_groups = EXCLUDED.enroll_allowed_groups, updated_at = now()
  `
}

// Admin routes for enrolment configuration. Domains follow the custom-domain flow: add, publish the TXT
// record, verify.
export async function enrollmentPlugin(app: FastifyInstance) {
  app.get('/admin/enrollment', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const cfg = await getEnrollConfig(req.db)
    return { ...cfg, policies: ENROLL_POLICIES, domains: await listEnrollDomains(req.db) }
  })
  app.put<{ Body: { policy?: string; allowedGroups?: string[] } }>('/admin/enrollment', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    await setEnrollPolicy(req.db, { tenantId: req.tenant.id, policy: req.body?.policy ?? '', allowedGroups: req.body?.allowedGroups })
    return reply.code(204).send()
  })
  app.post<{ Body: { domain?: string } }>('/admin/enrollment/domains', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    return reply.code(201).send(await addEnrollDomain(req.db, { tenantId: req.tenant.id, domain: req.body?.domain ?? '' }))
  })
  app.post<{ Params: { domain: string } }>('/admin/enrollment/domains/:domain/verify', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    await verifyEnrollDomain(req.db, { tenantId: req.tenant.id, domain: req.params.domain })
    return reply.code(204).send()
  })
  app.delete<{ Params: { domain: string } }>('/admin/enrollment/domains/:domain', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    await removeEnrollDomain(req.db, { tenantId: req.tenant.id, domain: req.params.domain })
    return reply.code(204).send()
  })
}

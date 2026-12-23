// Tenant provisioning: signup creates a tenant with the creator as its only admin. DB writes come first
// and FGA last, so any failure rolls back the whole tenant.
import type { OpenFgaClient } from '@openfga/sdk'
import type { TransactionSql } from 'postgres'
import { writeTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import type { TenantDb } from '../db/index.js'

// A slug must be a valid DNS label and not reserved, because tenants are resolved from the Host header.
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  // The app's own hosts and well-known service labels.
  'www', 'app', 'api', 'auth', 'signup', 'login', 'logout', 'admin', 'status', 'help', 'docs', 'blog', 'static',
  'assets', 'cdn', 'mail', 'public', 'collab', 'dev',
  // The operator console hostname.
  'ops', 'operator',
  // The custom-domain fallback origin.
  'origin',
  // Names that would look like the account pages.
  'account', 'accounts',
  // Environment names, which would look like an official deployment.
  'demo', 'staging', 'stage', 'stg', 'test', 'testing', 'sandbox', 'preview', 'beta', 'alpha', 'qa', 'uat',
  'prod', 'production', 'local', 'localhost', 'internal',
  // Brand and business names that would look official or like a support or billing channel.
  'wikistead', 'official', 'team', 'about', 'pricing', 'legal', 'terms', 'privacy', 'security', 'abuse',
  'postmaster', 'hostmaster', 'webmaster', 'noreply', 'no-reply', 'info', 'hello', 'contact', 'support',
  'billing', 'invoice', 'payments', 'sales', 'jobs', 'careers', 'press', 'news', 'community', 'forum',
  'feedback', 'enterprise', 'partners', 'developer', 'developers',
  // Labels that DNS, mail autoconfiguration or service discovery expect to own.
  'smtp', 'imap', 'pop', 'pop3', 'mx', 'ns', 'ns1', 'ns2', 'dns', 'ftp', 'sftp', 'ssh', 'vpn', 's3', 'storage',
  'files', 'uploads', 'media', 'images', 'img', 'edge', 'cloud', 'git', 'ws', 'wss', 'socket', 'realtime',
  'search', 'graphql', 'rpc', 'webhook', 'webhooks', 'hooks', 'rss', 'feed', 'metrics', 'monitoring', 'health',
  'healthz', 'readyz', 'autoconfig', 'autodiscover', 'mta-sts', 'wpad', 'isatap',
  // Authentication names that would make convincing sign-in lookalikes.
  'oauth', 'oidc', 'sso', 'saml', 'scim', 'signin', 'sign-in', 'sign-up', 'register', 'verify', 'verification',
  'secure', 'password', 'passwords', 'reset', 'recover', 'recovery', '2fa', 'mfa', 'session', 'sessions', 'my',
  'me', 'user', 'users', 'root', 'system', 'sysadmin', 'administrator', 'console', 'dashboard', 'manage',
  'settings',
])
// Checked only when a slug is created. Tenant resolution does not consult it, so existing workspaces keep
// working after a name is reserved.
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug)
}

function adminTuples(tenantId: string, sub: string) {
  return [
    { user: `user:${sub}`, relation: 'admin', object: `tenant:${tenantId}` },
    { user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` },
    // Default: all members may create spaces (roles.ts can toggle this). Granted to this tenant's
    // member userset. `user:*` would include users of other tenants.
    { user: `tenant:${tenantId}#member`, relation: 'space_creator', object: `tenant:${tenantId}` },
  ]
}

// Signup: create a tenant and seat the creator as its only admin.
export async function provisionTenant(
  fga: OpenFgaClient,
  args: {
    slug: string
    plan?: string
    admin: { sub: string; email?: string | null; name?: string | null }
    /**
     * Allows a `wacct_` account subject as the admin. Passed only by the account workspace step, and honoured
     * only when PLATFORM_OIDC_SUBJECT_NAMESPACE is declared. The public sign-up route never passes it.
     */
    accountAdmin?: true
    /**
     * Runs in the creation transaction after the tenant and admin rows exist and before the FGA write, so its
     * writes commit with the workspace or not at all.
     */
    inTransaction?: (tx: TransactionSql, tenantId: string) => Promise<void>
  },
): Promise<{ tenantId: string }> {
  if (!isValidSlug(args.slug)) throw Object.assign(new Error('invalid slug'), { statusCode: 400 })
  // Reject reserved-prefix or over-long subs with a generic 400.
  const { assertExternalSub } = await import('./reserved-subs.js')
  const { platformMayAssertAccountSub } = await import('./platform-subject-namespace.js')
  const accountAdmin = args.accountAdmin === true && platformMayAssertAccountSub(args.admin.sub)
  if (!accountAdmin) assertExternalSub(args.admin.sub, () => Object.assign(new Error('invalid signup'), { statusCode: 400 }))

  const tenantId = await pool.begin(async (tx) => {
    // tenants has no RLS. UNIQUE(slug) also catches a concurrent signup.
    const taken = await tx`SELECT 1 FROM tenants WHERE slug = ${args.slug}`
    if (taken.length) throw Object.assign(new Error('slug taken'), { statusCode: 409 })
    const [t] = await tx<{ id: string }[]>`
      INSERT INTO tenants (slug, plan) VALUES (${args.slug}, ${args.plan ?? 'free'}) RETURNING id`
    // Set the RLS context by hand: the tenant was created in this transaction and is not yet visible to
    // the tenant registry.
    await tx`SELECT set_config('app.tenant_id', ${t.id}, true)`
    await tx`
      INSERT INTO members (tenant_id, sub, email, display_name, role)
      VALUES (${t.id}, ${args.admin.sub}, ${args.admin.email ?? null}, ${args.admin.name ?? null}, 'admin')`
    if (args.inTransaction) await args.inTransaction(tx, t.id)
    // FGA last: a failure rolls back the tenant and member.
    await writeTuples(fga, adminTuples(t.id, args.admin.sub))
    return t.id
  })
  return { tenantId }
}

// There is no "first login becomes admin" bootstrap: tenants are only created with an admin, via
// `provisionTenant` or `pnpm tenant:local-admin`.

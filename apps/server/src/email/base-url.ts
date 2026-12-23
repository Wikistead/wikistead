// Canonical tenant base URL for links built outside a request (e.g. the outbox drain). Order: the
// verified custom domain, then WKS_TENANT_URL_TEMPLATE, then the slug prefixed onto
// WKS_PUBLIC_BASE_URL (https://example.com -> https://<slug>.example.com). With none, the URL is
// null and the caller sends no link. It never guesses one.
import type postgres from 'postgres'
import { readTenantUrlTemplate } from '../auth/tenant-url-template.js'
import { singleTenantSlug } from '../tenancy-mode.js'

/**
 * The address, or the ordered list of steps that produced nothing (`ranOut`), so an unparseable
 * value and a missing one are reported differently.
 */
export interface TenantAddress {
  url: string | null
  ranOut: readonly string[]
  /**
   * Which step produced `url`, absent when `url` is null. Only `custom_domain` is a second live host
   * for the tenant (`loadTenant` accepts both it and the slug host). `template` and `compose` are the
   * deployment's declared address. Redirect and issuer logic (tenant-canonical-redirect.ts,
   * mcp-oauth-metadata.ts) keys off this field.
   */
  source?: 'custom_domain' | 'template' | 'compose'
}

/**
 * The sentence the drain logs. Reads "no verified custom domain, WKS_TENANT_URL_TEMPLATE is not set,
 * no WKS_PUBLIC_BASE_URL, so no link" when all three steps ran out.
 */
export function noAddressReason(a: TenantAddress): string {
  return `${a.ranOut.join(', ')}, so no link`
}

export function composeTenantUrl(slug: string, publicBaseUrl: string | undefined): string | null {
  return composeStep(slug, publicBaseUrl).url
}

function composeStep(slug: string, publicBaseUrl: string | undefined): TenantAddress {
  if (!publicBaseUrl) return { url: null, ranOut: ['no WKS_PUBLIC_BASE_URL'] }
  let u: URL
  try {
    u = new URL(publicBaseUrl)
  } catch {
    // Set but invalid: report it separately from "unset".
    return { url: null, ranOut: ['WKS_PUBLIC_BASE_URL is not a URL'] }
  }
  // `host` keeps the port, which `hostname` would drop.
  return { url: `${u.protocol}//${slug}.${u.host}`, ranOut: [], source: 'compose' }
}

// Reuses the template validation from auth/tenant-url-template.ts.
function templateStep(slug: string): TenantAddress {
  const t = readTenantUrlTemplate()
  return t.ok ? { url: t.render(slug), ranOut: [], source: 'template' } : { url: null, ranOut: [t.why] }
}

// Scheme for custom domains, taken from the template or WKS_PUBLIC_BASE_URL so a plain-http
// self-host is not announced as https (the slug host redirects there). Defaults to https.
function deploymentScheme(slug: string): 'http:' | 'https:' {
  const declared = templateStep(slug).url ?? composeStep(slug, process.env.WKS_PUBLIC_BASE_URL).url
  if (declared) {
    try {
      const p = new URL(declared).protocol
      if (p === 'http:' || p === 'https:') return p
    } catch { /* unparseable: fall through to https */ }
  }
  return 'https:'
}

// Single-tenant mode: WKS_PUBLIC_BASE_URL is the only address, used without a slug. Custom domains
// and templates are ignored by the resolver in this mode, so they are ignored here too.
export function singleTenantStep(publicBaseUrl: string | undefined): TenantAddress {
  if (!publicBaseUrl) return { url: null, ranOut: ['no WKS_PUBLIC_BASE_URL'] }
  let u: URL
  try {
    u = new URL(publicBaseUrl)
  } catch {
    return { url: null, ranOut: ['WKS_PUBLIC_BASE_URL is not a URL'] }
  }
  return { url: `${u.protocol}//${u.host}`, ranOut: [], source: 'compose' }
}

export async function tenantBaseUrl(
  sql: postgres.Sql | { <T extends readonly object[]>(template: TemplateStringsArray, ...args: never[]): Promise<T> },
  tenant: { id: string; slug: string },
): Promise<TenantAddress> {
  if (singleTenantSlug() !== null) return singleTenantStep(process.env.WKS_PUBLIC_BASE_URL)
  const domains = await (sql as postgres.Sql)<{ domain: string }[]>`
    SELECT domain FROM custom_domains WHERE tenant_id = ${tenant.id} AND status = 'verified' ORDER BY verified_at DESC LIMIT 1`
  if (domains.length > 0) return { url: `${deploymentScheme(tenant.slug)}//${domains[0]!.domain}`, ranOut: [], source: 'custom_domain' }
  const template = templateStep(tenant.slug)
  if (template.url) return template
  const composed = composeStep(tenant.slug, process.env.WKS_PUBLIC_BASE_URL)
  if (composed.url) return composed
  return { url: null, ranOut: ['no verified custom domain', ...template.ranOut, ...composed.ranOut] }
}

/**
 * Every origin the workspace app may be served on (for the extension frame's `frame-ancestors`):
 * each verified custom domain, the template host and the composed host. Never taken from the Host header.
 */
export async function tenantAppOrigins(
  sql: postgres.Sql,
  tenant: { id: string; slug: string },
): Promise<string[]> {
  if (singleTenantSlug() !== null) {
    const one = singleTenantStep(process.env.WKS_PUBLIC_BASE_URL).url
    return one ? [one] : []
  }
  const domains = await sql<{ domain: string }[]>`
    SELECT domain FROM custom_domains WHERE tenant_id = ${tenant.id} AND status = 'verified'`
  const out = domains.map((d) => `${deploymentScheme(tenant.slug)}//${d.domain}`)
  for (const step of [templateStep(tenant.slug), composeStep(tenant.slug, process.env.WKS_PUBLIC_BASE_URL)]) {
    if (step.url) {
      try { out.push(new URL(step.url).origin) } catch { /* not a URL: nothing to add */ }
    }
  }
  return [...new Set(out)]
}

/**
 * Detect a declared address (template or compose) whose host differs from the host the admin
 * actually reached, so invites do not link to a domain nobody serves. The request Host is only
 * compared, never used to build a link. Ports are ignored because proxies rewrite them. Null means
 * nothing to report.
 */
export function declaredAddressMismatch(address: TenantAddress, requestHost: string | undefined): { declared: string; served: string } | null {
  if (!address.url || (address.source !== 'template' && address.source !== 'compose')) return null
  const served = (requestHost ?? '').trim().toLowerCase().replace(/:\d+$/, '')
  if (!served) return null
  let declared: string
  try {
    declared = new URL(address.url).hostname.toLowerCase()
  } catch {
    return null
  }
  return declared === served ? null : { declared, served }
}

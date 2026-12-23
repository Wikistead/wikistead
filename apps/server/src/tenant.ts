// Tenant resolution. Features only see a resolved Tenant and a scoped TenantDb. The isolation method is
// decided in acquireTenantDb, and the tenancy mode (multi or single) only here.
import type { Tenant } from '@wikistead/types'
import { registry } from './db/index.js'
import { readTenancyMode } from './tenancy-mode.js'

export function resolveTenantFromHost(host: string): { slug: string; domain: string } {
  const hostname = host.split(':')[0]
  const mode = readTenancyMode()
  // Single-tenant: the host is not consulted for the slug at all, so `wiki.example.com`, an IP address
  // and `localhost` all reach the configured workspace.
  if (mode.kind === 'single') return { slug: mode.slug, domain: hostname }
  return { slug: hostname.split('.')[0], domain: hostname }
}

// Custom domains take priority over subdomains so enterprise tenants can use
// their own vanity domain without it conflicting with slug routing.
export async function loadTenant(slug: string, domain: string): Promise<Tenant | null> {
  const mode = readTenancyMode()
  // Single-tenant: always the configured workspace. The arguments are ignored so a leftover custom domain
  // or tenant row cannot answer for a host.
  if (mode.kind === 'single') return registry.findBySlug(mode.slug)
  const byDomain = await registry.findByDomain(domain)
  if (byDomain) return byDomain
  return registry.findBySlug(slug)
}

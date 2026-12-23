// Reserved workspace slugs (environments, brand, infrastructure, sign-in names) cannot be created.
// Existing workspaces that hold one still resolve.
import { describe, it, expect, vi, afterEach } from 'vitest'

import { isValidSlug, RESERVED_SLUGS } from '../auth/provisioning.js'
import { registry } from '../db/index.js'
import { loadTenant, resolveTenantFromHost } from '../tenant.js'
import type { Tenant } from '@wikistead/types'

const SAMPLES: Record<string, string[]> = {
  environments: ['demo', 'staging', 'stg', 'test', 'sandbox', 'prod', 'localhost', 'internal'],
  brand: ['wikistead', 'official', 'support', 'billing', 'security', 'noreply', 'no-reply', 'developers'],
  infra: ['smtp', 'ns1', 's3', 'cdn', 'ws', 'webhooks', 'healthz', 'mta-sts', 'autodiscover'],
  auth: ['sign-in', 'oauth', 'sso', 'scim', 'password', '2fa', 'me', 'sysadmin', 'settings'],
  original: ['www', 'api', 'dev', 'ops', 'origin', 'accounts'],
}

describe('reserved workspace slugs', () => {
  for (const [group, slugs] of Object.entries(SAMPLES)) {
    it(`refuses the ${group} names`, () => {
      for (const s of slugs) expect(isValidSlug(s), s).toBe(false)
    })
  }
  it('keeps every reserved name a well-formed label', () => {
    for (const s of RESERVED_SLUGS) expect(s, s).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
  })
  it('accepts ordinary names, including ones containing reserved words', () => {
    for (const s of ['acme', 'my-team-1', 'demo-corp', 'teams', 'testers', 'mysupport', 'tokyo-sales', 'a1', 'x']) {
      expect(isValidSlug(s), s).toBe(true)
    }
  })
  it('still rejects malformed labels', () => {
    for (const s of ['', '-x', 'x-', 'UPPER', 'a_b', 'a.b', 'x'.repeat(64)]) expect(isValidSlug(s), s).toBe(false)
  })
})

describe('existing workspaces with a reserved slug', () => {
  // Spy on the shared registry instance: vi.mock of db/index does not reach tenant.ts.
  afterEach(() => vi.restoreAllMocks())
  it('resolves the host without consulting the reserved list', async () => {
    vi.spyOn(registry, 'findByDomain').mockResolvedValue(null)
    vi.spyOn(registry, 'findBySlug').mockImplementation(async (slug: string) => ({ id: `tenant_${slug}`, slug }) as Tenant)
    const { slug, domain } = resolveTenantFromHost('demo.wikistead.com')
    expect(slug).toBe('demo')
    expect(isValidSlug(slug)).toBe(false)
    expect(await loadTenant(slug, domain)).toMatchObject({ slug: 'demo' })
    expect(registry.findBySlug).toHaveBeenCalledWith('demo')
  })
})

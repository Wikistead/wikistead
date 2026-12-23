import { describe, it, expect, afterEach } from 'vitest'
import { resolveTenantFromHost } from '../tenant.js'
import { readTenancyMode, assertTenancyModeValid, DEFAULT_SINGLE_TENANT_SLUG } from '../tenancy-mode.js'
import { KNOWN_BOOL_ENV_FLAGS } from '../env-bool.js'

const KEYS = ['WKS_SINGLE_TENANT', 'WKS_SINGLE_TENANT_SLUG', 'WKS_TENANT_URL_TEMPLATE'] as const
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('multi-tenant mode (default)', () => {
  it('uses the first host label as the slug and the full host as the custom domain', () => {
    delete process.env.WKS_SINGLE_TENANT
    expect(resolveTenantFromHost('acme.wikistead.com')).toEqual({ slug: 'acme', domain: 'acme.wikistead.com' })
    expect(resolveTenantFromHost('globex.wikistead.com:443')).toEqual({ slug: 'globex', domain: 'globex.wikistead.com' })
    // in multi mode a single host maps to a workspace named after its first label
    expect(resolveTenantFromHost('wiki.example.com').slug).toBe('wiki')
  })

  it('an explicit off is off', () => {
    process.env.WKS_SINGLE_TENANT = 'false'
    expect(readTenancyMode()).toEqual({ kind: 'multi' })
  })
})

describe('single-tenant mode', () => {
  it.each(['wiki.example.com', 'wiki.example.com:8443', 'acme.wikistead.com', '192.168.1.20', 'localhost', ''])(
    'host %j resolves to the configured workspace',
    (host) => {
      process.env.WKS_SINGLE_TENANT = 'true'
      process.env.WKS_SINGLE_TENANT_SLUG = 'kb'
      expect(resolveTenantFromHost(host).slug).toBe('kb')
    },
  )

  it('the slug defaults when unset', () => {
    process.env.WKS_SINGLE_TENANT = '1'
    delete process.env.WKS_SINGLE_TENANT_SLUG
    expect(readTenancyMode()).toEqual({ kind: 'single', slug: DEFAULT_SINGLE_TENANT_SLUG })
  })

  it('allows a reserved subdomain name as the slug', () => {
    process.env.WKS_SINGLE_TENANT = 'on'
    process.env.WKS_SINGLE_TENANT_SLUG = 'dev'
    expect(readTenancyMode()).toEqual({ kind: 'single', slug: 'dev' })
  })

  it.each(['Wiki', 'has space', '-lead', 'trail-', 'a'.repeat(64), 'dot.ted'])('refuses the unusable slug %j', (slug) => {
    process.env.WKS_SINGLE_TENANT = 'true'
    process.env.WKS_SINGLE_TENANT_SLUG = slug
    expect(() => readTenancyMode()).toThrow(/WKS_SINGLE_TENANT_SLUG/)
  })

  it('fails at boot on an invalid flag value', () => {
    process.env.WKS_SINGLE_TENANT = 'treu'
    expect(() => assertTenancyModeValid()).toThrow(/WKS_SINGLE_TENANT=treu/)
    expect(KNOWN_BOOL_ENV_FLAGS, 'should be in the boot-time flag check').toContain('WKS_SINGLE_TENANT')
  })

  it('refuses a workspace address template in single-tenant mode', () => {
    process.env.WKS_SINGLE_TENANT = 'true'
    process.env.WKS_TENANT_URL_TEMPLATE = 'https://{slug}.example.com'
    expect(() => assertTenancyModeValid()).toThrow(/WKS_TENANT_URL_TEMPLATE/)
    delete process.env.WKS_TENANT_URL_TEMPLATE
    expect(assertTenancyModeValid()).toEqual({ kind: 'single', slug: DEFAULT_SINGLE_TENANT_SLUG })
  })
})

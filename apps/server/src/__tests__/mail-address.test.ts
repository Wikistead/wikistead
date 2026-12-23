// Which step failed when a deployment cannot build a public address for its mail, and which scheme custom
// domains are announced on.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tenantBaseUrl, noAddressReason, composeTenantUrl } from '../email/base-url.js'
// @ts-expect-error repo-root script module, no types
import { ENV_DOCS } from '../../../../scripts/env-catalog.mjs'

// Only the custom-domain step is a query. The rest is env. Verified-domain ordering is covered by the
// custom-domain integration tests.
const noDomain = (async () => []) as never
const oneDomain = (async () => [{ domain: 'kb.example.com' }]) as never
const T = { id: 't1', slug: 'acme' }

let savedBase: string | undefined
let savedTemplate: string | undefined
beforeEach(() => {
  savedBase = process.env.WKS_PUBLIC_BASE_URL
  savedTemplate = process.env.WKS_TENANT_URL_TEMPLATE
  // Unset by default so each test controls only the env-driven steps it exercises.
  delete process.env.WKS_TENANT_URL_TEMPLATE
})
afterEach(() => {
  if (savedBase === undefined) delete process.env.WKS_PUBLIC_BASE_URL; else process.env.WKS_PUBLIC_BASE_URL = savedBase
  if (savedTemplate === undefined) delete process.env.WKS_TENANT_URL_TEMPLATE; else process.env.WKS_TENANT_URL_TEMPLATE = savedTemplate
})

describe('tenant address resolution', () => {
  it('a verified custom domain wins', async () => {
    delete process.env.WKS_PUBLIC_BASE_URL
    const a = await tenantBaseUrl(oneDomain, T)
    expect(a.url).toBe('https://kb.example.com')
    expect(a.ranOut, 'a step was reported as exhausted while an address was found').toEqual([])
  })

  it('the declared zone composes the workspace address', async () => {
    process.env.WKS_PUBLIC_BASE_URL = 'https://wikistead.example.com'
    const a = await tenantBaseUrl(noDomain, T)
    expect(a.url).toBe('https://acme.wikistead.example.com')
    expect(a.ranOut).toEqual([])
  })

  it('unset and unparseable values give different reasons', async () => {
    delete process.env.WKS_PUBLIC_BASE_URL
    const unset = await tenantBaseUrl(noDomain, T)
    process.env.WKS_PUBLIC_BASE_URL = 'wikistead.example.com' // no scheme: `new URL` refuses it
    const malformed = await tenantBaseUrl(noDomain, T)

    expect(unset.url).toBeNull()
    expect(malformed.url, 'a value `new URL` cannot parse produced an address').toBeNull()
    expect(noAddressReason(unset)).toBe('no verified custom domain, WKS_TENANT_URL_TEMPLATE is not set, no WKS_PUBLIC_BASE_URL, so no link')
    expect(noAddressReason(malformed)).toBe('no verified custom domain, WKS_TENANT_URL_TEMPLATE is not set, WKS_PUBLIC_BASE_URL is not a URL, so no link')
    expect(noAddressReason(unset), 'the two failures must read differently')
      .not.toBe(noAddressReason(malformed))
  })

  it('reports each exhausted step in the reason', async () => {
    delete process.env.WKS_PUBLIC_BASE_URL
    const a = await tenantBaseUrl(noDomain, T)
    expect(a.ranOut.length, 'unexpected number of steps').toBe(3)
    expect(noAddressReason(a).split(', ').length).toBe(4)
  })

  describe('the tenant URL template step', () => {
    it('wins over WKS_PUBLIC_BASE_URL when both are set', async () => {
      process.env.WKS_TENANT_URL_TEMPLATE = 'https://{slug}.wikistead.example.com'
      process.env.WKS_PUBLIC_BASE_URL = 'https://elsewhere.example.com'
      const a = await tenantBaseUrl(noDomain, T)
      expect(a.url).toBe('https://acme.wikistead.example.com')
      expect(a.ranOut).toEqual([])
    })

    it('a verified custom domain still wins over the template', async () => {
      process.env.WKS_TENANT_URL_TEMPLATE = 'https://{slug}.wikistead.example.com'
      const a = await tenantBaseUrl(oneDomain, T)
      expect(a.url).toBe('https://kb.example.com')
    })

    it('falls through to WKS_PUBLIC_BASE_URL when the template is unset', async () => {
      process.env.WKS_PUBLIC_BASE_URL = 'https://wikistead.example.com'
      const a = await tenantBaseUrl(noDomain, T)
      expect(a.url).toBe('https://acme.wikistead.example.com')
      expect(a.ranOut).toEqual([])
    })

    it('an invalid template has its own reason and still falls through', async () => {
      process.env.WKS_TENANT_URL_TEMPLATE = 'https://no-placeholder.example.com'
      process.env.WKS_PUBLIC_BASE_URL = 'https://wikistead.example.com'
      const a = await tenantBaseUrl(noDomain, T)
      // The malformed template is skipped, so the chain still reaches WKS_PUBLIC_BASE_URL.
      expect(a.url).toBe('https://acme.wikistead.example.com')

      delete process.env.WKS_PUBLIC_BASE_URL
      const bothExhausted = await tenantBaseUrl(noDomain, T)
      expect(noAddressReason(bothExhausted)).toContain('no {slug} placeholder')
      expect(noAddressReason(bothExhausted), 'unset and malformed must read differently')
        .not.toContain('is not set')
    })
  })

  it('composeTenantUrl treats a blank value as unset', () => {
    // The compose profile blanks the value instead of deleting the line, so `env_file:` cannot leak `.env` through.
    expect(composeTenantUrl('acme', undefined)).toBeNull()
    expect(composeTenantUrl('acme', ''), 'a blank value composed an address').toBeNull()
    expect(composeTenantUrl('acme', 'https://wikistead.example.com:8443'), 'the port was dropped')
      .toBe('https://acme.wikistead.example.com:8443')
  })
})

describe('the env catalog entry', () => {
  it('its example matches what the code composes', () => {
    // The entry describes the zone (the app origin would be wrong) because the code prefixes a slug onto it.
    const what = String((ENV_DOCS as Record<string, { what: string }>).WKS_PUBLIC_BASE_URL.what)
    const example = what.match(/`(https?:\/\/[^`]+)` produces `(https?:\/\/<slug>\.[^`]+)`/)
    expect(example, `the catalog stopped showing a composition example:\n${what}`).not.toBeNull()
    const [, zone, claimed] = example!
    expect(composeTenantUrl('acme', zone!), 'the catalog promises a composition the code does not perform')
      .toBe(claimed!.replace('<slug>', 'acme'))
  })

  it('names the zone rather than the application origin', () => {
    const what = String((ENV_DOCS as Record<string, { what: string }>).WKS_PUBLIC_BASE_URL.what)
    expect(what, 'the entry should say the slug is prefixed')
      .toMatch(/slug is prefixed/)
  })
})

// The custom domain uses the deployment's declared scheme. The slug host redirects browsers there, so a
// plain-http self-host announced as https would point members at nothing.
describe('a verified custom domain is announced on the deployment\'s own scheme', () => {
  it('a plain-http public base URL gives an http custom domain', async () => {
    process.env.WKS_PUBLIC_BASE_URL = 'http://wikistead.example.com'
    const a = await tenantBaseUrl(oneDomain, T)
    expect(a).toMatchObject({ url: 'http://kb.example.com', source: 'custom_domain' })
  })

  it('a plain-http tenant URL template gives http too', async () => {
    process.env.WKS_TENANT_URL_TEMPLATE = 'http://{slug}.example.com'
    process.env.WKS_PUBLIC_BASE_URL = 'https://ignored.example.com'
    expect((await tenantBaseUrl(oneDomain, T)).url).toBe('http://kb.example.com')
  })

  it('an https deployment, and one that declares nothing, keep https', async () => {
    process.env.WKS_PUBLIC_BASE_URL = 'https://wikistead.example.com'
    expect((await tenantBaseUrl(oneDomain, T)).url).toBe('https://kb.example.com')
    delete process.env.WKS_PUBLIC_BASE_URL
    expect((await tenantBaseUrl(oneDomain, T)).url).toBe('https://kb.example.com')
    process.env.WKS_PUBLIC_BASE_URL = 'not a url'
    expect((await tenantBaseUrl(oneDomain, T)).url, 'a declaration that does not parse is not evidence of http').toBe('https://kb.example.com')
  })

  it('the port of the declaration does not leak into the custom domain', async () => {
    process.env.WKS_PUBLIC_BASE_URL = 'http://wikistead.example.com:8080'
    expect((await tenantBaseUrl(oneDomain, T)).url).toBe('http://kb.example.com')
  })
})

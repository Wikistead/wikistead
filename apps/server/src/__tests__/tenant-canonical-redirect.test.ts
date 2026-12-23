import { describe, it, expect } from 'vitest'
import { canonicalOriginOf, canonicalRedirectTarget, redirectToCanonicalHost, CANONICAL_REDIRECT_MAX_AGE_SECONDS, type RedirectableReply } from '../tenant-canonical-redirect.js'
import { DEFAULT_RECHECK_MS } from '../routes/custom-domains.js'
import type { TenantAddress } from '../email/base-url.js'

// Defaults to `source: 'custom_domain'`, the only source this module redirects to. The template and
// compose cases override it.
const address = (url: string | null, source?: TenantAddress['source']): TenantAddress =>
  url
    ? { url, ranOut: [], source: source ?? 'custom_domain' }
    : { url: null, ranOut: ['no verified custom domain'] }

describe('canonicalOriginOf', () => {
  it('returns the origin (no path) of a valid custom-domain address', () => {
    expect(canonicalOriginOf(address('https://acme.example.com'))).toBe('https://acme.example.com')
  })

  it('null when the address has no url', () => {
    expect(canonicalOriginOf(address(null))).toBeNull()
  })

  it('null when the url does not parse', () => {
    expect(canonicalOriginOf(address('not a url'))).toBeNull()
  })

  // Only `source: 'custom_domain'` is a second live host for the tenant. `template` and `compose` are the
  // deployment's declared address for building links and are never a redirect target.
  it.each(['template', 'compose'] as const)('null for a %s-sourced address, even with a valid url', (source) => {
    expect(canonicalOriginOf(address('https://acme.wikistead.com', source))).toBeNull()
  })
})

describe('canonicalRedirectTarget', () => {
  it('redirects a GET to the canonical origin, keeping path and query', () => {
    const target = canonicalRedirectTarget(address('https://acme.example.com'), 'acme.wikistead.com', '/pub/abc?x=1', 'GET')
    expect(target).toBe('https://acme.example.com/pub/abc?x=1')
  })

  it('HEAD redirects too', () => {
    const target = canonicalRedirectTarget(address('https://acme.example.com'), 'acme.wikistead.com', '/pub/abc', 'HEAD')
    expect(target).toBe('https://acme.example.com/pub/abc')
  })

  it('null when already on the canonical host (case-insensitive)', () => {
    expect(canonicalRedirectTarget(address('https://acme.example.com'), 'ACME.example.com', '/pub/abc', 'GET')).toBeNull()
  })

  it('null when the tenant has no custom domain', () => {
    // tenantBaseUrl composes the same slug host the request already has, so there is nothing to redirect.
    expect(canonicalRedirectTarget(address('https://acme.wikistead.com'), 'acme.wikistead.com', '/pub/abc', 'GET')).toBeNull()
  })

  it('null when there is no canonical answer at all (dev / bare self-host)', () => {
    expect(canonicalRedirectTarget(address(null), 'acme.wikistead.com', '/pub/abc', 'GET')).toBeNull()
  })

  // A template or compose address whose host differs from the request (e.g. a mismatched
  // WKS_PUBLIC_BASE_URL port) must not redirect either. The source check prevents that.
  it.each(['template', 'compose'] as const)(
    'null for a %s-sourced address even when its host DIFFERS from the request (no second host exists)',
    (source) => {
      expect(canonicalRedirectTarget(address('http://acme.localhost:5173', source), 'acme.localhost', '/pub/abc', 'GET')).toBeNull()
    },
  )

  it('null for methods other than GET and HEAD', () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      expect(canonicalRedirectTarget(address('https://acme.example.com'), 'acme.wikistead.com', '/pub/abc', method), method).toBeNull()
    }
  })

  it('uses the canonical origin\'s scheme and port', () => {
    const target = canonicalRedirectTarget(address('http://dev.localhost:8443'), 'other.localhost:5173', '/x', 'GET')
    expect(target).toBe('http://dev.localhost:8443/x')
  })
})

// Redirects are 301 with a bounded `Cache-Control: max-age`: the liveness sweep can demote a domain
// automatically, and a 301 cached without limit would keep sending visitors to a domain that no longer
// belongs to this tenant. The bound matches the sweep interval.
describe('redirectToCanonicalHost', () => {
  function fakeReply(): RedirectableReply & { statusCode?: number; locationHeader?: string; cacheControlHeader?: string; sent: boolean } {
    const r: RedirectableReply & { statusCode?: number; locationHeader?: string; cacheControlHeader?: string; sent: boolean } = {
      sent: false,
      code(status: number) { r.statusCode = status; return r },
      header(name: string, value: string) {
        if (name.toLowerCase() === 'location') r.locationHeader = value
        if (name.toLowerCase() === 'cache-control') r.cacheControlHeader = value
        return r
      },
      send() { r.sent = true; return r },
    }
    return r
  }

  it('sends a 301 with Location and a bounded Cache-Control when a target is given', () => {
    const reply = fakeReply()
    const redirected = redirectToCanonicalHost(reply, 'https://acme.example.com/pub/abc')
    expect(redirected).toBe(true)
    expect(reply.statusCode).toBe(301)
    expect(reply.locationHeader).toBe('https://acme.example.com/pub/abc')
    // Every redirect must carry the header.
    expect(reply.cacheControlHeader).toBeTruthy()
    expect(reply.cacheControlHeader).toMatch(/max-age=\d+/)
    expect(reply.sent).toBe(true)
  })

  // The max-age matches the liveness sweep interval (DEFAULT_RECHECK_MS).
  it('sets max-age to the liveness recheck interval in seconds', () => {
    expect(CANONICAL_REDIRECT_MAX_AGE_SECONDS).toBe(Math.floor(DEFAULT_RECHECK_MS / 1000))
    const reply = fakeReply()
    redirectToCanonicalHost(reply, 'https://acme.example.com/pub/abc')
    expect(reply.cacheControlHeader).toBe(`max-age=${CANONICAL_REDIRECT_MAX_AGE_SECONDS}`)
  })

  it('does nothing and returns false when target is null', () => {
    const reply = fakeReply()
    expect(redirectToCanonicalHost(reply, null)).toBe(false)
    expect(reply.statusCode).toBeUndefined()
    expect(reply.sent).toBe(false)
  })
})

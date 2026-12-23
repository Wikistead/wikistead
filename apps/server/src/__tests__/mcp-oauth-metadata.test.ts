import { describe, it, expect } from 'vitest'
import { authorizationServerMetadata, protectedResourceMetadata } from '../routes/mcp-oauth-metadata.js'

const req = (host: string, protocol = 'https') => ({ protocol, headers: { host } }) as never

describe('MCP OAuth 2.1 discovery metadata', () => {
  it('serves RFC 8414 metadata with a tenant-bound issuer and endpoints derived from Host', () => {
    const m = authorizationServerMetadata(req('acme.wikistead.com'))
    const base = 'https://acme.wikistead.com'
    expect(m.issuer).toBe(base) // per-tenant issuer
    expect(m.authorization_endpoint).toBe(`${base}/mcp/oauth/authorize`)
    expect(m.token_endpoint).toBe(`${base}/mcp/oauth/token`)
    expect(m.registration_endpoint).toBe(`${base}/mcp/oauth/register`) // RFC 7591 DCR advertised (Claude connector)
    // PKCE S256 required (no `plain`), public clients only (DCR + PKCE, no secret), and read/write scopes.
    expect(m.code_challenge_methods_supported).toEqual(['S256'])
    expect(m.token_endpoint_auth_methods_supported).toEqual(['none'])
    expect(m.response_types_supported).toEqual(['code'])
    expect(m.grant_types_supported).toEqual(['authorization_code', 'refresh_token'])
    expect(m.scopes_supported).toEqual(['read', 'write'])
    // This AS puts `iss` on every authorization response (RFC 9207).
    expect(m.authorization_response_iss_parameter_supported).toBe(true)
  })

  it('names this tenant as its own AS in the RFC 9728 /mcp resource metadata', () => {
    const m = protectedResourceMetadata(req('acme.wikistead.com'))
    const base = 'https://acme.wikistead.com'
    expect(m.resource).toBe(`${base}/mcp`)
    expect(m.authorization_servers).toEqual([base]) // resource + AS are co-tenant (same origin)
    expect(m.scopes_supported).toEqual(['read', 'write'])
    expect(m.bearer_methods_supported).toEqual(['header'])
  })

  it('a different tenant Host yields a different issuer (per-tenant binding, not a shared AS)', () => {
    expect(authorizationServerMetadata(req('team-a.wikistead.com')).issuer).toBe('https://team-a.wikistead.com')
    expect(authorizationServerMetadata(req('team-b.example.org')).issuer).toBe('https://team-b.example.org') // vanity domain
  })

  it('the full origin (host:port + protocol) flows into the issuer verbatim', () => {
    // protocol honours trustProxy (x-forwarded-proto) at runtime. The builder just echoes protocol + Host.
    expect(authorizationServerMetadata(req('dev.localhost:8443', 'http')).issuer).toBe('http://dev.localhost:8443')
  })
})

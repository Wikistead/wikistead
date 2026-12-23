import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Tenant } from '@wikistead/types'
import type { TenantDb } from '../db/index.js'
import { tenantBaseUrl } from '../email/base-url.js'

// OAuth discovery metadata (authorization server and protected resource) for the MCP connector. The IdP
// has no Dynamic Client Registration, so /mcp is fronted by a small OAuth 2.1 server of our own.
// Both documents are public but still resolved per tenant from the Host, since the issuer is per tenant.

// Base URL from the request's Host (protocol honours trustProxy).
export function baseUrl(req: Pick<FastifyRequest, 'protocol' | 'headers'>): string {
  return `${req.protocol}://${req.headers.host}`
}

// The tenant's canonical origin, so a tenant reachable on both its slug host and a custom domain
// advertises a single issuer. Only a custom domain overrides the request's Host: without one the tenant
// has a single host, and a configured base URL that does not match it must not rewrite `iss`.
export async function canonicalOrigin(req: Pick<FastifyRequest, 'protocol' | 'headers'> & { db: TenantDb; tenant: Tenant }): Promise<string> {
  const address = await tenantBaseUrl(req.db.sql, req.tenant)
  return address.source === 'custom_domain' && address.url ? address.url : baseUrl(req)
}

// RFC 8414 metadata. Public clients with PKCE S256 only, plus RFC 7591 registration, which remote MCP
// connectors require. Real callers pass `canonicalOrigin(req)` as `base`.
export function authorizationServerMetadata(req: Pick<FastifyRequest, 'protocol' | 'headers'>, base: string = baseUrl(req)) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/mcp/oauth/authorize`,
    token_endpoint: `${base}/mcp/oauth/token`,
    registration_endpoint: `${base}/mcp/oauth/register`,
    response_types_supported: ['code'],
    // Refresh tokens rotate and are revoked per family.
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['read', 'write'],
    // Every authorization response carries `iss` (RFC 9207 mix-up mitigation).
    authorization_response_iss_parameter_supported: true,
  }
}

// RFC 9728 metadata. The resource is the /mcp transport and its authorization server is this tenant's issuer.
export function protectedResourceMetadata(req: Pick<FastifyRequest, 'protocol' | 'headers'>, base: string = baseUrl(req)) {
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ['read', 'write'],
    bearer_methods_supported: ['header'],
  }
}

export async function mcpOAuthMetadataPlugin(app: FastifyInstance) {
  // Unknown hosts get the usual 404. Short cache so endpoint changes propagate quickly.
  app.get('/.well-known/oauth-authorization-server', { config: { public: true } }, async (req, reply) => {
    reply.header('cache-control', 'public, max-age=300')
    return authorizationServerMetadata(req, await canonicalOrigin(req))
  })

  app.get('/.well-known/oauth-protected-resource', { config: { public: true } }, async (req, reply) => {
    reply.header('cache-control', 'public, max-age=300')
    return protectedResourceMetadata(req, await canonicalOrigin(req))
  })
}

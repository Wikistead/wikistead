// Email unsubscribe links. The token is a tenant-bound JWT with its own `typ`, so other tokens cannot
// be reused here. GET only renders a confirmation page because mail scanners prefetch links. The change
// is the POST, which is also what RFC 8058 one-click sends. Any invalid token gets the same 404.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { verifyUnsubToken, type UnsubTokenClaims } from '@wikistead/auth'
import { getTenantBranding } from './branding.js'
import { esc } from '../email/layout.js'
import { productName } from '../product-name.js'
import { resolveMailLocale, type Lang } from '../locale.js'
import { tenantMailLang } from '../auth/session.js'
import {
  unsubBody, unsubHeading, unsubKindDigest, unsubKindMention, unsubTitle,
  unsubscribeButton, unsubscribedBody, unsubscribedTitle,
} from '../email/catalog.js'
import { problem } from '../problem.js'

/** The member's locale, resolved the same way as for mail. */
async function resolveLocale(req: FastifyRequest, sub: string): Promise<Lang> {
  const [row] = await req.db.sql<[{ locale: string | null; ui_locale: string | null }?]>`SELECT locale, ui_locale FROM members WHERE sub = ${sub} LIMIT 1`
  return resolveMailLocale(row?.locale ?? null, await tenantMailLang(req.db), row?.ui_locale ?? null)
}

/** The tenant's display name, else the product's. Branding failures never block an unsubscribe. */
async function workspaceName(req: FastifyRequest): Promise<string> {
  try {
    const b = await getTenantBranding(req.db, req.tenant.plan)
    return b.displayName?.trim() || b.productName
  } catch {
    return productName()
  }
}

export async function emailUnsubscribePlugin(app: FastifyInstance) {
  const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 0 /* verify-only here */ }

  const claimsOf = async (req: FastifyRequest): Promise<UnsubTokenClaims | null> => {
    const token = (req.query as { token?: string } | undefined)?.token
    if (!token) return null
    let claims: UnsubTokenClaims
    try {
      claims = await verifyUnsubToken(cfg, token)
    } catch {
      return null
    }
    // The token must have been issued for the Host's tenant.
    if (claims.tenantId !== req.tenant.id) return null
    if (claims.action !== 'immediate' && claims.action !== 'digest') return null
    return claims
  }

  // GET has no side effects, and the page's only action is the POST form.
  app.get<{ Querystring: { token?: string } }>('/email/unsubscribe', { config: { public: true } }, async (req, reply) => {
    const claims = await claimsOf(req)
    if (!claims) return problem(reply, 404, 'not_found', 'not found')
    const lang = await resolveLocale(req, claims.sub)
    // `kind` is a fixed catalog string and never user input.
    const kind = claims.action === 'immediate' ? unsubKindMention(lang) : unsubKindDigest(lang)
    // Only `/api/*` reaches the server. Without the prefix the form would post to the SPA.
    const action = `/api/email/unsubscribe?token=${encodeURIComponent((req.query as { token?: string }).token!)}`
    // The workspace display name is stored unescaped and this page shares the session cookie's origin,
    // so it always goes through the shared `esc`.
    const brand = esc(await workspaceName(req))
    return reply.type('text/html').send(`<!doctype html>
<html><head><meta charset="utf-8"><title>${unsubTitle(lang, brand)}</title></head>
<body style="font-family:sans-serif;max-width:32rem;margin:4rem auto">
<p style="color:#666;font-size:0.9rem;margin:0 0 0.5rem">${brand}</p>
<h1 style="font-size:1.2rem">${unsubHeading(lang, kind)}</h1>
<p>${unsubBody(lang, kind, brand)}</p>
<form method="post" action="${esc(action)}"><button type="submit">${unsubscribeButton(lang)}</button></form>
</body></html>`)
  })

  // Handles both the confirmation form and RFC 8058 one-click. The token in the URL carries the intent.
  app.post<{ Querystring: { token?: string } }>('/email/unsubscribe', { config: { public: true } }, async (req, reply) => {
    const claims = await claimsOf(req)
    if (!claims) return problem(reply, 404, 'not_found', 'not found')
    const col = claims.action === 'immediate' ? 'email_immediate' : 'email_digest'
    // Tenant-scoped connection: only this tenant's row for this sub can change.
    await req.db.sql`UPDATE members SET ${req.db.sql(col)} = false WHERE sub = ${claims.sub}`
    const lang = await resolveLocale(req, claims.sub)
    const brand = esc(await workspaceName(req))
    return reply.type('text/html').send(`<!doctype html><html><head><meta charset="utf-8"><title>${unsubscribedTitle(lang)}</title></head><body style="font-family:sans-serif;max-width:32rem;margin:4rem auto"><p style="color:#666;font-size:0.9rem;margin:0 0 0.5rem">${brand}</p><p>${unsubscribedBody(lang)}</p></body></html>`)
  })
}

// Crawler-facing first response for /pub URLs. Not SSR: the server returns the SPA's built index.html
// with a per-page <head> (robots, title, canonical, og/twitter meta) and the client renders the page.
//
// Pages and spaces go through the same anonymous gate chain as the public JSON routes. Anything not
// publicly visible gets the same generic 404 shell, so a resource's existence is not revealed. Every
// injected string is HTML-escaped. Responses are no-store.
import { readFileSync } from 'node:fs'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { checkRelation, fgaClient } from '@wikistead/authz'
import { escapeHtml } from '@wikistead/macro-render'
import type { Tenant } from '@wikistead/types'
import { withTenantTx } from '../db/index.js'
import { resolveTenantForRequest, tenantPublicEnabled, loadPublicPage } from './public.js'
import { tenantBaseUrl, type TenantAddress } from '../email/base-url.js'
import { canonicalRedirectTarget, redirectToCanonicalHost, type RedirectableReply } from '../tenant-canonical-redirect.js'

// One canonical-address lookup per request, shared by the redirect decision and the emitted URLs so
// the two never disagree.
function loadCanonicalAddress(tenant: Tenant): Promise<TenantAddress> {
  return withTenantTx(tenant.id, (tx) => tenantBaseUrl(tx, tenant))
}

// Redirect to the canonical host first, so the same public page does not answer 200 on both the slug
// host and a verified custom domain. Returns the address when it did not redirect, or null when it
// did (the caller must return immediately).
async function redirectUnlessCanonical(req: FastifyRequest, reply: RedirectableReply, tenant: Tenant): Promise<TenantAddress | null> {
  const address = await loadCanonicalAddress(tenant)
  if (redirectToCanonicalHost(reply, canonicalRedirectTarget(address, req.headers.host ?? '', req.url, req.method))) return null
  return address
}

// Origin for emitted URLs (canonical tag, og:url, sitemap, robots.txt). A verified custom domain wins,
// otherwise this request's own host. The scheme comes from `req.protocol` (trust-proxy aware). A hardcoded
// `https` would make a plain-http self-host announce URLs nothing serves.
// `isHttpsRequest` is not used here because it must not feed anything a forged header could bend.
function canonicalOriginFrom(address: TenantAddress, req: FastifyRequest): string {
  return address.source === 'custom_domain' && address.url ? address.url : `${req.protocol}://${req.headers.host ?? ''}`
}

const ANON = 'user:anonymous'

// Replaces each `[label](address)`, or each image when `open` is `![`. No regex: one would read to the end
// of the text again for every bracket that is never closed.
function replaceLinks(text: string, open: '[' | '![', by: (label: string) => string): string {
  let out = ''
  let at = 0
  for (let start = text.indexOf(open); start !== -1;) {
    const close = text.indexOf(']', start + open.length)
    if (close === -1) break
    if (text[close + 1] !== '(') { start = text.indexOf(open, close + 1); continue }
    const end = text.indexOf(')', close + 2)
    if (end === -1) break
    out += text.slice(at, start) + by(text.slice(start + open.length, close))
    at = end + 1
    start = text.indexOf(open, at)
  }
  return out + text.slice(at)
}

// Plain-text description from the published markdown (never the draft): a cheap markdown strip,
// first ~160 characters. The caller escapes it.
export function descriptionFromMd(md: string | null): string {
  if (!md) return ''
  const source = md
    .replace(/^---\n[\s\S]*?\n---\n/, '')          // frontmatter
    .replace(/```[\s\S]*?```/g, ' ')                 // fenced code
    .replace(/^:{3,}[^\n]*$/gm, ' ')                  // directive markers
  const text = replaceLinks(replaceLinks(source, '![', () => ' '), '[', (label) => label)
    .replace(/[#>*_`~|-]/g, ' ')                       // markdown punctuation
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 160 ? `${text.slice(0, 159)}…` : text
}

// schema.org Article data for a public page, built from the published row. HTML escaping does not
// apply inside <script>, so `<`, `>`, `&` and U+2028/2029 are written as \u escapes. A hostile title
// cannot close the element. Exported for tests.
export function articleJsonLd(a: { headline: string; description: string; url: string; dateModified: Date | string | null }): string {
  const modified = a.dateModified ? new Date(a.dateModified) : null
  const data: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: a.headline.length > 110 ? `${a.headline.slice(0, 109)}…` : a.headline, // Google's headline guidance
    mainEntityOfPage: { '@type': 'WebPage', '@id': a.url },
    url: a.url,
  }
  if (a.description) data.description = a.description
  if (modified && !Number.isNaN(modified.getTime())) data.dateModified = modified.toISOString()
  const json = JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return `<script type="application/ld+json">${json}</script>`
}

// Load the built index.html the shell injects into. A configured path that cannot be read, or is not
// an HTML document, throws so the server does not boot with a broken shell. Unset returns null (dev).
export function loadShellTemplate(): string | null {
  const path = process.env.PUBLIC_SHELL_INDEX
  if (!path) return null
  const html = readFileSync(path, 'utf8') // throws on unreadable, failing boot
  if (!html.includes('</head>')) {
    throw new Error(`PUBLIC_SHELL_INDEX (${path}) does not look like the built index.html (no </head>)`)
  }
  return html
}

// Exported for tests.
export function injectShellHead(template: string, head: string): string {
  return template.replace('</head>', () => `${head}</head>`)
}

// The meta CSP in index.html allows `frame-src 'self' https:`. This header, sent only on /pub/*,
// narrows that to the tenant's embed allowlist. Browsers enforce the intersection of both policies,
// so it can only tighten. Only hostname-shaped entries are used, so a stray `;` or space in the
// allowlist cannot inject further directives. Each host is emitted with a wildcard subdomain to match
// `isAllowlistedEmbed` in the web app.
const EMBED_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
export function publicFrameSrc(providers: readonly string[]): string {
  const hosts = [...new Set(providers.map((h) => h.trim().toLowerCase().replace(/^\.+/, '')))].filter((h) => EMBED_HOST.test(h))
  const sources = hosts.flatMap((h) => [`https://${h}`, `https://*.${h}`])
  return `frame-src 'self'${sources.length ? ' ' + sources.join(' ') : ''}`
}

async function tenantEmbedProviders(tenantId: string): Promise<string[]> {
  return withTenantTx(tenantId, async (tx) => {
    const [row] = await tx<{ embed_providers: string[] | null }[]>`SELECT embed_providers FROM tenant_settings WHERE tenant_id = ${tenantId}`
    return row?.embed_providers ?? []
  }) as Promise<string[]>
}

export async function publicShellPlugin(app: FastifyInstance) {
  const template = loadShellTemplate()
  if (!template) return // no built index.html configured: shell disabled

  const generic404 = injectShellHead(template, '<meta name="robots" content="noindex">')
  // The generic 404 sends the bare `'self'` policy. Naming a tenant's allowlist would reveal it exists.
  const send = (reply: import('fastify').FastifyReply, code: number, html: string, frameSrc = publicFrameSrc([])) =>
    reply.code(code).header('cache-control', 'no-store').header('content-security-policy', frameSrc).type('text/html; charset=utf-8').send(html)

  // Single public page. robots is noindex if either the page or its space is noindex.
  app.get<{ Params: { pageId: string } }>('/pub/:pageId', async (req, reply) => {
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    if (!tenant) return send(reply, 404, generic404)
    // Check the publication switch before redirecting: a 301 to the custom domain would reveal a tenant
    // that has not published.
    if (!(await tenantPublicEnabled(tenant.id))) return send(reply, 404, generic404)
    const address = await redirectUnlessCanonical(req, reply, tenant)
    if (!address) return
    if (!(await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: req.params.pageId }))) {
      return send(reply, 404, generic404)
    }
    const page = await loadPublicPage(tenant.id, req.params.pageId)
    if (!page) return send(reply, 404, generic404)

    const title = escapeHtml(page.title)
    const canonical = `${escapeHtml(canonicalOriginFrom(address, req))}/pub/${escapeHtml(page.id)}`
    const description = escapeHtml(descriptionFromMd(page.published_md))
    let head = ''
    if (page.noindex) head += '<meta name="robots" content="noindex">'
    head += `<title>${title}</title><link rel="canonical" href="${canonical}">`
    // og:image is not emitted: an image URL would need scheme validation beyond escaping.
    head += `<meta property="og:title" content="${title}">`
    if (description) head += `<meta property="og:description" content="${description}"><meta name="description" content="${description}">`
    head += `<meta property="og:type" content="article"><meta property="og:url" content="${canonical}"><meta name="twitter:card" content="summary">`
    // Some consumers read twitter:* without falling back to og:*, so both are emitted.
    head += `<meta name="twitter:title" content="${title}">`
    if (description) head += `<meta name="twitter:description" content="${description}">`
    head += articleJsonLd({
      headline: page.title, description: descriptionFromMd(page.published_md),
      url: `${canonicalOriginFrom(address, req)}/pub/${page.id}`, dateModified: page.published_at,
    })
    return send(reply, 200, injectShellHead(template, head), publicFrameSrc(await tenantEmbedProviders(tenant.id)))
  })

  // Public space reader. robots follows the space's noindex (public spaces are noindex by default).
  app.get<{ Params: { spaceId: string } }>('/pub/space/:spaceId', async (req, reply) => {
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    if (!tenant) return send(reply, 404, generic404)
    // Publication switch first, as for /pub/:pageId above.
    if (!(await tenantPublicEnabled(tenant.id))) return send(reply, 404, generic404)
    const address = await redirectUnlessCanonical(req, reply, tenant)
    if (!address) return
    if (!(await checkRelation(fgaClient, ANON, 'viewer', { type: 'space', id: req.params.spaceId }))) {
      return send(reply, 404, generic404)
    }
    // The row must exist in this tenant, since the FGA store is shared across tenants.
    const spaceRow = await (withTenantTx(tenant.id, async (tx) => {
      const [r] = await tx<{ id: string; name: string; noindex: boolean }[]>`
        SELECT id, name, noindex FROM spaces WHERE id = ${req.params.spaceId}`
      return r ?? null
    }) as Promise<{ id: string; name: string; noindex: boolean } | null>)
    if (!spaceRow) return send(reply, 404, generic404)

    const title = escapeHtml(spaceRow.name)
    const canonical = `${escapeHtml(canonicalOriginFrom(address, req))}/pub/space/${escapeHtml(spaceRow.id)}`
    let head = ''
    if (spaceRow.noindex) head += '<meta name="robots" content="noindex">'
    head += `<title>${title}</title><link rel="canonical" href="${canonical}">`
    head += `<meta property="og:title" content="${title}"><meta property="og:type" content="website"><meta property="og:url" content="${canonical}"><meta name="twitter:card" content="summary">`
    return send(reply, 200, injectShellHead(template, head), publicFrameSrc(await tenantEmbedProviders(tenant.id)))
  })
}

// ── robots.txt + sitemap.xml ─────────────────────────────────────────────────
// With the tenant's public surface off, robots disallows everything and the sitemap is empty.
// Registered unconditionally (no built index.html needed).
export async function publicRobotsPlugin(app: FastifyInstance) {
  app.get('/robots.txt', async (req, reply) => {
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    // Redirect to the canonical host as /pub does. A tenant with the surface off answers like an
    // unknown host, so the two cannot be told apart.
    const enabled = tenant ? await tenantPublicEnabled(tenant.id) : false
    const address = tenant && enabled ? await redirectUnlessCanonical(req, reply, tenant) : null
    if (tenant && enabled && !address) return // redirected
    reply.type('text/plain; charset=utf-8').header('cache-control', 'no-store')
    if (!enabled) return reply.send('User-agent: *\nDisallow: /\n')
    // /assets lets JS-executing crawlers render the body. The Sitemap line names the canonical host.
    return reply.send(
      `User-agent: *\nAllow: /pub/\nAllow: /assets/\nDisallow: /\n\nSitemap: ${canonicalOriginFrom(address!, req)}/sitemap.xml\n`,
    )
  })

  app.get('/sitemap.xml', async (req, reply) => {
    const empty = '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>'
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    // Same convergence, and publication switch first, as for robots.txt above.
    const enabled = tenant ? await tenantPublicEnabled(tenant.id) : false
    const address = tenant && enabled ? await redirectUnlessCanonical(req, reply, tenant) : null
    if (tenant && enabled && !address) return // redirected
    reply.type('application/xml; charset=utf-8').header('cache-control', 'no-store')
    if (!tenant || !enabled) return reply.send(empty)
    const origin = canonicalOriginFrom(address!, req)
    // A sitemap reveals URLs by design, so list only published, indexable pages that are also
    // anonymously viewable in FGA.
    const rows = await (withTenantTx(tenant.id, async (tx) => {
      return tx<{ id: string; published_at: Date }[]>`
        SELECT p.id, p.published_at
        FROM pages p JOIN spaces s ON s.id = p.space_id
        WHERE p.published_at IS NOT NULL AND p.deleted_at IS NULL AND NOT (p.noindex OR s.noindex)
        ORDER BY p.published_at DESC
        LIMIT 5000
      `
    }) as Promise<{ id: string; published_at: Date }[]>)
    const urls: string[] = []
    for (const r of rows) {
      if (!(await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: r.id }))) continue
      urls.push(
        `<url><loc>${escapeHtml(origin)}/pub/${escapeHtml(r.id)}</loc><lastmod>${r.published_at.toISOString()}</lastmod></url>`,
      )
    }
    // Public, indexable spaces are listed the same way, with the `viewer` check their shell route uses.
    const spaces = await (withTenantTx(tenant.id, async (tx) => {
      return tx<{ id: string }[]>`SELECT id FROM spaces WHERE NOT noindex ORDER BY created_at LIMIT 500`
    }) as Promise<{ id: string }[]>)
    for (const sp of spaces) {
      if (!(await checkRelation(fgaClient, ANON, 'viewer', { type: 'space', id: sp.id }))) continue
      urls.push(`<url><loc>${escapeHtml(origin)}/pub/space/${escapeHtml(sp.id)}</loc></url>`)
    }
    return reply.send(
      `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`,
    )
  })
}

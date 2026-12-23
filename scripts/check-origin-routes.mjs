#!/usr/bin/env node
// Checks the edge configs against the single origin route table (infra/routes/origin-routes.mjs).
//
// The dev proxy is generated from the table. The Caddyfile and the Helm chart's ingress are
// hand-written (they carry TLS, timeouts and headers) and are compared to it here. This is a text
// comparison. scripts/traverse-origin.mjs probes each row through a real proxy.
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ORIGIN_ROUTES, PROXIED_ROUTES, NOT_EDGE_ROUTES, SIBLING_HOSTS } from '../infra/routes/origin-routes.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []

if (PROXIED_ROUTES.length === 0) problems.push('the route table has no proxied rows')

// ── Caddy ────────────────────────────────────────────────────────────────────────────────────
const caddy = readFileSync(join(root, 'deploy/caddy/Caddyfile'), 'utf8')
// Every matcher block, with the directive that introduces it: `handle_path` strips, `handle` does not.
const caddyBlocks = [...caddy.matchAll(/^\s*(handle_path|handle)\s+(\S+)\s*\{/gm)].map((m) => ({
  strips: m[1] === 'handle_path',
  matcher: m[2],
}))

for (const route of PROXIED_ROUTES) {
  // A prefix row needs the /* form. A row the client also opens bare needs the exact form too.
  const wanted = route.exact && route.path !== '/' ? [route.path] : []
  if (!route.exact) wanted.push(`${route.path}/*`)
  else if (route.ws || route.path === '/collab') wanted.push(`${route.path}/*`)
  for (const matcher of wanted) {
    const block = caddyBlocks.find((b) => b.matcher === matcher)
    if (!block) {
      problems.push(`Caddyfile: no block for "${matcher}" (${route.path} → ${route.upstream}). ${route.why}`)
      continue
    }
    if (block.strips !== route.strip) {
      problems.push(
        `Caddyfile: "${matcher}" uses ${block.strips ? 'handle_path (strips)' : 'handle (preserves)'} but the table says strip=${route.strip}. ` +
        'For example, the client sends /api/spaces and the server serves /spaces.',
      )
    }
  }
}
// Nothing routed that the table does not know.
const tablePrefixes = PROXIED_ROUTES.map((r) => r.path)
for (const block of caddyBlocks) {
  const bare = block.matcher.replace(/\/\*$/, '')
  if (!tablePrefixes.includes(bare)) {
    problems.push(`Caddyfile: "${block.matcher}" is routed but has no row in the table — add it there (with its reason) or remove the block`)
  }
}

// ── Sibling hosts ────────────────────────────────────────────────────────────────────────────
// Sibling hosts are separate site blocks whose path must not be rewritten. A site address is an
// unindented line ending in `{` (the address itself contains braces: `s3.{$SITE_HOST:…}`).
const siteBlocks = caddy
  .split('\n')
  .filter((l) => /^\S.*\{\s*$/.test(l) && !l.trimStart().startsWith('#'))
  .map((l) => l.replace(/\s*\{\s*$/, '').trim())
for (const sib of SIBLING_HOSTS) {
  const wanted = `${sib.subdomain}.{$SITE_HOST:app.wikistead.com}`
  if (!siteBlocks.includes(wanted)) {
    problems.push(`Caddyfile: no site block for "${wanted}" (${sib.subdomain} → ${sib.upstream}:${sib.port}). ${sib.why}`)
    continue
  }
  // The block body, up to the closing brace at column 0.
  const body = caddy.slice(caddy.indexOf(wanted)).split(/\n\}/)[0]
  if (!new RegExp(`reverse_proxy[^\\n]*${sib.upstream}:${sib.port}`).test(body)) {
    problems.push(`Caddyfile: "${wanted}" does not proxy to ${sib.upstream}:${sib.port}`)
  }
  if (!sib.strip && /handle_path|uri\s+strip_prefix/.test(body)) {
    problems.push(
      `Caddyfile: "${wanted}" rewrites the path, but the row says strip=false. A presigned URL's ` +
      'signature covers the path, so rewriting it makes every upload fail with 403.',
    )
  }
}
// No undeclared site blocks.
const declaredSites = new Set([
  '{$SITE_HOST:app.wikistead.com}',
  ...SIBLING_HOSTS.map((h) => `${h.subdomain}.{$SITE_HOST:app.wikistead.com}`),
])
for (const site of siteBlocks) {
  if (!declaredSites.has(site)) {
    problems.push(`Caddyfile: site block "${site}" is served but is not declared — add it to SIBLING_HOSTS (with its reason) or remove it`)
  }
}

// ── The SPA catch-all must exist, or a client route 404s ──────────────────────────────────────
if (!/^\s*handle\s*\{/m.test(caddy)) problems.push('Caddyfile: no fallback handle block — client routes would not reach the SPA')

// ── Health endpoints are deliberately not edge rows ──────────────────────────────────────────
for (const h of NOT_EDGE_ROUTES) {
  if (caddyBlocks.some((b) => b.matcher.startsWith(h))) {
    problems.push(`Caddyfile: ${h} is an orchestrator probe hit pod-directly; routing it through the edge hides pod health behind the proxy`)
  }
}

// ── The Helm chart ───────────────────────────────────────────────────────────────────────────
// The rendered chart is checked with the wildcard host on, since the default single-host shape would
// leave the per-tenant rows untested. Skipped (with a message) when charts/ or helm is missing.
const chartPath = join(root, 'charts/wikistead')
let chartRendered = false
if (!existsSync(chartPath)) {
  console.log('origin-routes: charts/wikistead is absent; skipping the chart check.')
} else {
  const rendered = spawnSync('helm', ['template', 'routes-check', chartPath, '--set', 'ingress.wildcardHost=true'], { encoding: 'utf8' })
  if (rendered.error) {
    console.log(`origin-routes: helm is not installed (${rendered.error.code}); skipping the chart check.`)
  } else if (rendered.status !== 0) {
    // A chart that fails to render counts as a failure. Only a missing helm is skipped.
    problems.push(
      `chart: helm template failed (exit ${rendered.status}) — a chart that cannot render cannot be ` +
      `compared to the table.\n      ${(rendered.stderr || '').trim().split('\n').slice(0, 3).join('\n      ')}`,
    )
  } else {
    chartRendered = true
    const out = rendered.stdout
    const ingressDocs = out.split(/^---$/m).filter((doc) => /^kind: Ingress$/m.test(doc))
    // App, api, and one object per sibling host. rewrite-target applies to a whole Ingress, so the api
    // object must stay separate from the others.
    const expectedIngress = 2 + SIBLING_HOSTS.length
    if (ingressDocs.length !== expectedIngress) {
      problems.push(
        `chart: rendered ${ingressDocs.length} Ingress object(s), expected ${expectedIngress} (app, api, and one per sibling host). ` +
        'The api object carries rewrite-target, and that annotation applies to a whole Ingress.',
      )
    }
    const pathsIn = (docs) => new Set(docs.flatMap((d) => [...d.matchAll(/\{\s*path:\s*(\S+?),/g)].map((m) => m[1])))
    const chartStripped = pathsIn(ingressDocs.filter((d) => /rewrite-target:/.test(d)))
    const chartPreserved = pathsIn(ingressDocs.filter((d) => !/rewrite-target:/.test(d)))
    // A path in both a stripping and a preserving object is ambiguous: nginx picks either one.
    for (const dup of [...chartStripped].filter((p) => chartPreserved.has(p))) {
      problems.push(
        `chart: ${dup} appears in both Ingress objects. rewrite-target applies per object, so which ` +
        'behaviour a request gets depends on which Ingress the controller matches.',
      )
    }
    // HSTS: every Ingress emits it with TLS on, and none does with TLS off (HSTS on a plain-http host
    // locks browsers out). Both renders enable ingress.securityHeaderSnippet, the only path that emits
    // headers. It defaults to off because stock ingress-nginx rejects snippets.
    const hstsCount = (text) => (text.match(/Strict-Transport-Security/g) ?? []).length
    const withSnippet = spawnSync('helm', ['template', 'routes-check', chartPath, '--set', 'ingress.wildcardHost=true,ingress.securityHeaderSnippet=true'], { encoding: 'utf8' })
    if (withSnippet.status !== 0) {
      problems.push(`chart: helm template with ingress.securityHeaderSnippet=true failed (exit ${withSnippet.status}); HSTS could not be checked.`)
    } else if (hstsCount(withSnippet.stdout) !== ingressDocs.length) {
      problems.push(
        `chart: ${hstsCount(withSnippet.stdout)} Strict-Transport-Security header(s) across ${ingressDocs.length} Ingress ` +
        'object(s) with the snippet on; every Ingress object needs the header.',
      )
    }
    const plaintext = spawnSync('helm', ['template', 'routes-check', chartPath, '--set', 'ingress.tls.enabled=false,ingress.securityHeaderSnippet=true'], { encoding: 'utf8' })
    if (plaintext.status !== 0) {
      problems.push(`chart: helm template with ingress.tls.enabled=false failed (exit ${plaintext.status}); the TLS-off case could not be checked.`)
    } else if (hstsCount(plaintext.stdout) !== 0) {
      problems.push(
        'chart: rendering with TLS disabled still emits Strict-Transport-Security. HSTS on a host that ' +
        'serves no https locks browsers out of it, and the server cannot take it back.',
      )
    }

    const chartByHost = new Map()
    for (const doc of ingressDocs) {
      for (const m of doc.matchAll(/-\s*host:\s*(\S+)\n([\s\S]*?)(?=\n\s*-\s*host:|\n---|$)/g)) {
        const host = m[1].replace(/"/g, '')
        const paths = [...m[2].matchAll(/\{\s*path:\s*(\S+?),\s*pathType:\s*(\w+)/g)].map((p) => p[1])
        chartByHost.set(host, [...(chartByHost.get(host) ?? []), ...paths])
      }
    }
    if (chartByHost.size === 0) problems.push('chart: no host blocks parsed from the rendered ingress')
    if (![...chartByHost.keys()].some((h) => h.startsWith('*.'))) {
      problems.push('chart: rendering with ingress.wildcardHost=true produced no wildcard host — per-tenant subdomains would not resolve')
    }
    // Sibling hosts: present, routed to the store, path kept. Excluded from the path-table loop below.
    for (const sib of SIBLING_HOSTS) {
      const entry = [...chartByHost].find(([h]) => h.startsWith(`${sib.subdomain}.`))
      if (!entry) { problems.push(`chart: no Ingress host for ${sib.subdomain}.<host> (→ ${sib.upstream}). ${sib.why}`); continue }
      const [host, paths] = entry
      if (!paths.includes('/')) problems.push(`chart (host ${host}): the sibling host must route / to the store`)
      if (chartStripped.has('/')) problems.push(`chart (host ${host}): the sibling host's / sits in a rewrite-target Ingress; the signature covers the path`)
      const doc = ingressDocs.find((d) => d.includes(`host: "${host}"`) || d.includes(`host: ${host}`))
      if (!doc || !new RegExp(`name:\\s*\\S*${sib.upstream}`).test(doc)) problems.push(`chart (host ${host}): does not route to the ${sib.upstream} service`)
      if (/rewrite-target:/.test(doc ?? '')) problems.push(`chart (host ${host}): the sibling host's Ingress carries rewrite-target`)
      chartByHost.delete(host)
    }
    for (const route of PROXIED_ROUTES) {
      for (const [host, paths] of chartByHost) {
        const hit = paths.find((p) => p === route.path || p === `${route.path}/(.*)`)
        if (!hit) {
          problems.push(`chart (host ${host}): no path for ${route.path} (→ ${route.upstream}). ${route.why}`)
          continue
        }
        if (chartStripped.has(hit) !== route.strip) {
          problems.push(
            `chart (host ${host}): ${hit} is ${chartStripped.has(hit) ? 'in a rewrite-target Ingress (strips)' : 'in an Ingress that preserves the path'} ` +
            `but the table says strip=${route.strip}.`,
          )
        }
      }
    }
  }
}

if (problems.length) {
  console.error('check-origin-routes: the edge does not match the route table:')
  for (const p of problems) console.error('  ' + p)
  console.error('\nThe table is infra/routes/origin-routes.mjs. Every row says why it exists — read it before deleting one.')
  process.exit(1)
}
console.log(
  `check-origin-routes OK — ${ORIGIN_ROUTES.length} declared routes + ${SIBLING_HOSTS.length} sibling host(s); Caddy agrees with the table ` +
  `(${PROXIED_ROUTES.filter((r) => r.strip).length} stripped, ${PROXIED_ROUTES.filter((r) => !r.strip).length} path-preserving` +
  (chartRendered ? '; the chart renders the same table' : '; chart check skipped') + ').',
)

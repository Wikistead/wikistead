#!/usr/bin/env node
// Probe the running origin: one request per routing table row.
//
// check-origin-routes compares config text. This probe catches rules that exist but do not match (e.g.
// Caddy's `handle /collab/*` against the bare `/collab` the client opens).
//
// Every probe asserts the response did not come from the SPA: the static container answers any path
// with index.html and a 200, so the status code alone says nothing about the route.
//
// Usage:  node scripts/traverse-origin.mjs --base http://localhost:8080 [--host app.example]
//         [--token <bearer>]
// Exits 0 only when every probe passes. Rows that need a missing credential are reported as skipped.
import { ORIGIN_ROUTES } from '../infra/routes/origin-routes.mjs'

const arg = (name, fallback = undefined) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const base = (arg('base') ?? 'http://localhost:8080').replace(/\/$/, '')
const host = arg('host')
const token = arg('token')
const headers = host ? { host } : {}

const isSpa = (body, contentType) =>
  /text\/html/i.test(contentType || '') && /<div id="root"|<script type="module"/i.test(body)

/** One probe per row: what the path is for, plus "the SPA did not answer". */
const PROBES = {
  '/api': {
    auth: 'api',
    path: '/api/healthz',
    expect: (r, body) => (r.status === 200 ? null : `expected 200 from a real API endpoint, got ${r.status}`),
  },
  '/collab': { path: '/collab', ws: true },
  '/auth': {
    path: '/auth/login',
    // 302 with an IdP configured, JSON 404 without. Both come from the server, and the SPA check decides.
    expect: () => null,
  },
  '/pub': {
    path: '/pub/__traversal_probe__',
    // The shell is the built index.html, so "looks like the SPA" cannot decide this row. The server's
    // shell route sends `cache-control: no-store` (404 for unknown pages). nginx's SPA fallback sends
    // `no-cache` and 200. Non-HTML means the shell is disabled and the server answered JSON, which
    // passes here, and a separate check reports the disabled shell.
    spaIsCorrect: true,
    expect: (r, body, ct) => {
      if (!/text\/html/i.test(ct || '')) return null
      const cc = r.headers?.get?.('cache-control') ?? ''
      return /no-store/.test(cc)
        ? null
        : `HTML came back without the shell's cache-control: no-store (got "${cc || 'none'}") — this is the static SPA answering, and every published page is dead`
    },
  },
  '/robots.txt': {
    path: '/robots.txt',
    expect: (r, body, ct) => (/text\/plain/i.test(ct || '') ? null : `robots.txt must be text/plain, got ${ct || '(none)'} — the SPA shell serves 200 HTML here and voids the public switch`),
  },
  '/sitemap.xml': {
    path: '/sitemap.xml',
    expect: (r, body, ct) => (/xml/i.test(ct || '') ? null : `sitemap must be XML, got ${ct || '(none)'}`),
  },
  '/.well-known/oauth-authorization-server': { path: '/.well-known/oauth-authorization-server', json: true },
  '/.well-known/oauth-protected-resource': { path: '/.well-known/oauth-protected-resource', json: true },
  '/mcp': {
    path: '/mcp',
    expect: (r) => ([400, 401, 404, 405].includes(r.status) ? null : `expected the MCP endpoint to answer, got ${r.status}`),
  },
  '/mcp/oauth': { path: '/mcp/oauth/authorize', expect: () => null },
  '/': {
    path: '/',
    expect: (r, body, ct) => (isSpa(body, ct) ? null : 'the root must serve the SPA shell'),
    spaIsCorrect: true,
  },
}

async function probeWs(url) {
    // Manual upgrade handshake: 101 means the socket reached collab, 200 means it reached the static site.
    //
    // node:http is used because undici (fetch) throws on a 101. node:https for TLS origins, otherwise
    // the request goes to port 80, where a proxy redirects everything.
  const u = new URL(url)
  const tls = u.protocol === 'https:'
  const mod = tls ? await import('node:https') : await import('node:http')
  return await new Promise((resolve) => {
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (tls ? 443 : 80),
      path: u.pathname,
      headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    })
    const done = (msg) => { try { req.destroy() } catch {} resolve(msg) }
    req.on('upgrade', (res, socket) => { socket.destroy(); done(res.statusCode === 101 ? null : `upgrade answered ${res.statusCode}`) })
    req.on('response', (res) => done(`the handshake got a plain ${res.statusCode} response instead of an upgrade — the socket is not reaching the collab service`))
    req.on('error', (e) => done(`the handshake failed: ${e.message}`))
    req.setTimeout(10_000, () => done('the handshake timed out'))
    req.end()
  })
}

let failed = 0
let skipped = 0
for (const route of ORIGIN_ROUTES) {
  const probe = PROBES[route.path]
  if (!probe) {
    console.error(`FAIL ${route.path.padEnd(42)} no probe for this row — every table row must be walked (add one here)`)
    failed++
    continue
  }
  const url = `${base}${probe.path}`
  let problem = null
  if (probe.ws) {
    problem = await probeWs(url)
  } else {
    const r = await fetch(url, {
      method: probe.method ?? 'GET',
      redirect: 'manual',
      headers: {
        ...headers,
        // Only where the row needs it: /mcp returns 404 for a non-MCP token.
        ...(probe.auth === 'api' && token ? { authorization: `Bearer ${token}` } : {}),
      },
    }).catch((e) => ({ status: 0, headers: new Headers(), text: async () => String(e.message) }))
    const ct = r.headers?.get?.('content-type') ?? ''
    const body = await r.text()
    if (!probe.spaIsCorrect && isSpa(body, ct)) {
      problem = `the SPA shell answered (status ${r.status}) — this path is not reaching its service`
    } else if (probe.json && !/application\/json/i.test(ct) && !(r.status === 404 && /application\/problem\+json/i.test(ct))) {
      // A 404 problem document is the server's answer for a host with no tenant yet (fresh self-host).
      // It still shows the path reached the API. Anything else is a failure.
      problem = `expected JSON, got ${ct || '(none)'} (status ${r.status})`
    } else {
      problem = probe.expect?.(r, body, ct) ?? null
    }
  }
  if (problem) {
    console.error(`FAIL ${route.path.padEnd(42)} ${problem}`)
    failed++
  } else {
    console.log(`ok   ${route.path.padEnd(42)} ${probe.path}`)
  }
}

console.log(`\n${ORIGIN_ROUTES.length} row(s): ${ORIGIN_ROUTES.length - failed - skipped} ok, ${failed} failed, ${skipped} skipped`)
if (failed) {
  console.error('traverse-origin: the running origin does not serve the route table.')
  process.exit(1)
}

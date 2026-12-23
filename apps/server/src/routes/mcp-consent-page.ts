import { escapeHtml } from '@wikistead/macro-render'
import { MCP_CONSENT_TEXT, type Lang } from '@wikistead/i18n-shared'

// The MCP consent page. Everything printed goes through `escapeHtml`, catalog text included: the form
// carries the CSRF nonce, so an injected script (e.g. via the untrusted client name) could approve
// the connection itself.

export interface ConsentPage {
  lang: Lang
  product: string
  /** Untrusted: the name the client registered itself under, or its id when it gave none. */
  clientName: string
  /** The stored, already validated redirect URI. Only its host is shown. */
  redirectUri: string
  scopes: string[]
  reqId: string
  nonce: string
}

/** Fill `{name}` / `{product}` in one pass over the template, so a name that itself reads "{product}" stays
 * text. A function replacement, so `$&` in a name stays text too. `wrapName` is trusted markup. */
function fill(template: string, values: { name: string; product: string }, wrapName: (escaped: string) => string = (s) => s): string {
  return escapeHtml(template).replace(/\{(name|product)\}/g, (_, key: string) =>
    key === 'name' ? wrapName(escapeHtml(values.name)) : escapeHtml(values.product))
}

/** The browser would be sent to the computer it runs on (RFC 8252 native clients). */
export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || /^127(\.\d{1,3}){3}$/.test(hostname)
}

export function renderConsentPage(p: ConsentPage): string {
  const text = MCP_CONSENT_TEXT[p.lang]
  const target = new URL(p.redirectUri)
  const values = { name: p.clientName, product: p.product }
  // <bdi>: a name in a right-to-left script orders itself without reordering the sentence around it.
  const named = (template: string) => fill(template, values, (n) => `<bdi>${n}</bdi>`)
  const items = p.scopes
    .flatMap((s) => (s === 'read' || s === 'write' ? text.scopes[s] : [s]))
    .map((line) => `<li>${escapeHtml(line)}</li>`).join('')
  const writes = p.scopes.includes('write')
  // Colours match the app's tokens. Dark mode follows the browser, since the in-app theme setting is
  // not available to a server-rendered page.
  return `<!doctype html>
<html lang="${p.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${fill(text.title, values)}</title>
<style>
  :root{--bg:#fff;--fg:#1f2328;--dim:#656d76;--panel:#f6f8fa;--border:#d8dee4;--accent:#2563eb;--accent-fg:#fff;--warn:#815700}
  @media (prefers-color-scheme:dark){:root{--bg:#1e1e1e;--fg:#ddd;--dim:#9a9a9a;--panel:#252526;--border:#3a3a3a;--accent:#4ea1ff;--accent-fg:#06243f;--warn:#e3b443}}
  *{box-sizing:border-box}
  body{font-family:system-ui,sans-serif;line-height:1.6;max-width:30rem;margin:8vh auto;padding:0 1rem 2rem;color:var(--fg);background:var(--bg);overflow-wrap:anywhere}
  h1{font-size:1.4rem;line-height:1.35;margin:0 0 .75rem}
  h2{font-size:1rem;margin:1.5rem 0 .25rem}
  p{margin:.5rem 0} .dim{color:var(--dim);font-size:.9rem}
  ul{margin:.25rem 0;padding-left:1.2rem} li{margin:.25rem 0}
  .host{padding:.5rem .75rem;border:1px solid var(--border);border-radius:6px;background:var(--panel);font-family:ui-monospace,monospace;font-size:.9rem}
  .warn{color:var(--warn);font-size:.9rem}
  form{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1.5rem}
  button{flex:1 1 9rem;min-height:2.75rem;padding:.5rem 1rem;border-radius:6px;border:1px solid var(--border);background:var(--panel);color:var(--fg);font:inherit;cursor:pointer}
  button[value=approve]{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
  button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
</style></head><body>
<h1>${named(text.title)}</h1>
<p>${named(text.lead)}</p>
<p class="dim">${named(text.nameUnverified)}</p>
<h2>${escapeHtml(text.permissions)}</h2>
<ul>${items}</ul>
${writes ? `<p>${escapeHtml(text.never)}</p>\n` : ''}<p>${escapeHtml(text.bounds)}</p>
<h2>${escapeHtml(text.destination)}</h2>
<p class="host">${escapeHtml(target.host)}</p>
${isLoopbackHost(target.hostname) ? `<p class="warn">${escapeHtml(text.localWarning)}</p>` : ''}
<form method="post" action="/mcp/oauth/consent">
  <input type="hidden" name="req" value="${escapeHtml(p.reqId)}">
  <input type="hidden" name="nonce" value="${escapeHtml(p.nonce)}">
  <button type="submit" name="decision" value="deny">${escapeHtml(text.deny)}</button>
  <button type="submit" name="decision" value="approve">${escapeHtml(text.approve)}</button>
</form>
<p class="dim">${escapeHtml(text.settingsHint)}</p>
</body></html>`
}

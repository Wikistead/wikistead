// Workspace addresses come from a template the deployment declares. They are never guessed from the
// request's Host, which produces unreachable URLs on single-host installs.
//
//     WKS_TENANT_URL_TEMPLATE=https://{slug}.example.com       # one subdomain per workspace
//     WKS_TENANT_URL_TEMPLATE=http://{slug}.localhost:5173     # development
//
// The placeholder must be the host's entire first label, because `resolveTenantFromHost` reads
// `hostname.split('.')[0]`. Shapes that are refused:
//
//     https://ws-{slug}.example.com   first label is `ws-<slug>`  → every workspace 404s
//     https://app.{slug}.com          first label is `app`        → never resolves
//     https://example.com/{slug}      resolution is by host       → everyone lands in one workspace
//     https://{slug}.com              the parent zone is a TLD    → a workspace named `google`
//                                                                   addresses somebody else's domain
//
// The last case is a safety issue, since the URL is used in invite mail and post-signup redirects.
// Keep this file in sync with the resolver.
//
// The template is optional. When unset, only self-serve workspace creation is disabled. Sign-in,
// existing workspaces and custom domains keep working.

export const TENANT_URL_TEMPLATE_ENV = 'WKS_TENANT_URL_TEMPLATE'

const PLACEHOLDER = '{slug}'

/** Stands in for the placeholder while the URL parser reads the template. Lower-case: hosts fold. */
const PROBE = 'wksslugprobe'

/** Why a template cannot be used. Each value names the problem, and callers word the message. */
export type TemplateFault =
  | 'unset'
  | 'no-placeholder'
  | 'repeated-placeholder'
  | 'unparseable'
  | 'scheme'
  | 'not-an-origin'
  | 'placeholder-outside-host'
  | 'placeholder-not-the-first-label'
  | 'parent-zone-is-a-public-suffix'

export type TenantUrlTemplate =
  | { ok: true; render: (slug: string) => string }
  | { ok: false; fault: TemplateFault; why: string }

/** Operator-facing explanation of a fault. */
export function explainTemplateFault(fault: TemplateFault): string {
  switch (fault) {
    case 'unset':
      return `${TENANT_URL_TEMPLATE_ENV} is not set`
    case 'no-placeholder':
      return `${TENANT_URL_TEMPLATE_ENV} has no ${PLACEHOLDER} placeholder — a fixed host cannot address more than one workspace`
    case 'repeated-placeholder':
      return `${TENANT_URL_TEMPLATE_ENV} repeats ${PLACEHOLDER}; it belongs in exactly one place, the host's first label`
    case 'unparseable':
      return `${TENANT_URL_TEMPLATE_ENV} is not a URL — it needs a scheme, e.g. https://${PLACEHOLDER}.example.com`
    case 'scheme':
      return `${TENANT_URL_TEMPLATE_ENV} must use http or https`
    case 'not-an-origin':
      return `${TENANT_URL_TEMPLATE_ENV} must be a bare origin — no path, query, fragment or credentials`
    case 'placeholder-outside-host':
      return `${TENANT_URL_TEMPLATE_ENV} puts ${PLACEHOLDER} somewhere other than the host; workspaces are resolved by hostname, so a slug anywhere else lands everybody in the same place`
    case 'placeholder-not-the-first-label':
      return `${TENANT_URL_TEMPLATE_ENV} must have ${PLACEHOLDER} as the host's entire first label (https://${PLACEHOLDER}.example.com), because tenant resolution reads that label and nothing else`
    case 'parent-zone-is-a-public-suffix':
      return `${TENANT_URL_TEMPLATE_ENV} leaves only a top-level domain after ${PLACEHOLDER}; a workspace could then be addressed at somebody else's registered domain`
  }
}

/**
 * Read and validate the template. Returns a renderer or a fault. It never throws or logs, so each caller
 * decides how to handle a fault.
 */
export function readTenantUrlTemplate(raw: string | undefined = process.env[TENANT_URL_TEMPLATE_ENV]): TenantUrlTemplate {
  const template = raw?.trim()
  if (!template) return fault('unset')

  const occurrences = template.split(PLACEHOLDER).length - 1
  if (occurrences === 0) return fault('no-placeholder')
  if (occurrences > 1) return fault('repeated-placeholder')

  let url: URL
  try {
    url = new URL(template.replace(PLACEHOLDER, () => PROBE))
  } catch {
    return fault('unparseable')
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return fault('scheme')
  if (url.username || url.password) return fault('not-an-origin')
  if (url.search || url.hash || (url.pathname !== '' && url.pathname !== '/')) {
    // Refused outright: `https://example.com/{slug}` would send every workspace to one host.
    return url.pathname.includes(PROBE) || url.search.includes(PROBE) || url.hash.includes(PROBE)
      ? fault('placeholder-outside-host')
      : fault('not-an-origin')
  }
  if (url.port.includes(PROBE)) return fault('placeholder-outside-host')

  const labels = url.hostname.split('.')
  if (labels[0] !== PROBE) {
    // `app.{slug}.com` or `ws-{slug}.example.com`: both resolve to the wrong workspace or none.
    return url.hostname.includes(PROBE) ? fault('placeholder-not-the-first-label') : fault('placeholder-outside-host')
  }
  const parentZone = labels.slice(1)
  if (parentZone.some((label) => label.includes(PROBE))) return fault('placeholder-not-the-first-label')

  // `{slug}.com` would let a workspace named `google` resolve to someone else's domain. Rather than
  // depend on the public suffix list, refuse any single-label parent zone except `localhost`.
  if (parentZone.length === 0) return fault('parent-zone-is-a-public-suffix')
  if (parentZone.length === 1 && parentZone[0] !== 'localhost') return fault('parent-zone-is-a-public-suffix')

  return {
    ok: true,
    // Rendered from the raw template to keep the operator's spelling. Trailing slashes are dropped
    // because callers append a path.
    render: (slug: string) => template.replace(PLACEHOLDER, () => slug).replace(/\/+$/, ''),
  }
}

function fault(f: TemplateFault): TenantUrlTemplate {
  return { ok: false, fault: f, why: explainTemplateFault(f) }
}

// How a request's host maps to a workspace (the deployment's tenancy mode).
//
//   multi  (default)         the host's first label is the workspace slug, or a verified custom domain
//                            names the workspace. `acme.wikistead.com` → workspace `acme`.
//   single (self-host)       every request belongs to one workspace, whatever host it arrived on, so
//                            `https://wiki.example.com` serves that workspace with no wildcard DNS and
//                            no rule that the first label must be the workspace's name.
//
// Only reads configuration. The resolver (`tenant.ts`) acts on it, and features never branch on the mode.
// Other readers are deployment-level (mail addresses, first-run setup, boot checks). Read per call so
// tests can change the environment.

import { readBoolEnv } from './env-bool.js'
import { TENANT_URL_TEMPLATE_ENV } from './auth/tenant-url-template.js'

export const SINGLE_TENANT_ENV = 'WKS_SINGLE_TENANT'
export const SINGLE_TENANT_SLUG_ENV = 'WKS_SINGLE_TENANT_SLUG'
/** The workspace's internal name when the operator does not choose one. Never shown in a URL. */
export const DEFAULT_SINGLE_TENANT_SLUG = 'default'

// The DNS-label shape `isValidSlug` enforces, without the reserved list: in single-tenant mode the slug
// is never a subdomain.
const SLUG_SHAPE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export type TenancyMode = { kind: 'multi' } | { kind: 'single'; slug: string }

type Env = Record<string, string | undefined>

/** The deployment's tenancy mode. Throws on a value that cannot be read (boot surfaces it first). */
export function readTenancyMode(env: Env = process.env): TenancyMode {
  if (!readBoolEnv('WKS_SINGLE_TENANT', env.WKS_SINGLE_TENANT)) return { kind: 'multi' }
  const slug = (env.WKS_SINGLE_TENANT_SLUG ?? '').trim() || DEFAULT_SINGLE_TENANT_SLUG
  if (!SLUG_SHAPE.test(slug)) {
    throw new Error(
      `${SINGLE_TENANT_SLUG_ENV}=${slug} is not a usable workspace name — lowercase letters, digits and hyphens, ` +
      'starting and ending with a letter or digit, at most 63 characters.',
    )
  }
  return { kind: 'single', slug }
}

/** Shorthand for the deployment-shape readers. */
export function singleTenantSlug(env: Env = process.env): string | null {
  const mode = readTenancyMode(env)
  return mode.kind === 'single' ? mode.slug : null
}

/**
 * Boot check: fails on an unreadable mode, and on a workspace address template in single-tenant mode
 * (mail and invite links would use `<slug>.` addresses this deployment does not serve).
 */
export function assertTenancyModeValid(env: Env = process.env): TenancyMode {
  const mode = readTenancyMode(env)
  if (mode.kind === 'single' && (env[TENANT_URL_TEMPLATE_ENV] ?? '').trim()) {
    throw new Error(
      `${SINGLE_TENANT_ENV} is on and ${TENANT_URL_TEMPLATE_ENV} is set. A single-workspace deployment has one ` +
      `address (WKS_PUBLIC_BASE_URL); unset ${TENANT_URL_TEMPLATE_ENV}, or turn ${SINGLE_TENANT_ENV} off to host several workspaces.`,
    )
  }
  return mode
}

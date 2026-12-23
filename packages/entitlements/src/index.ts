// Entitlement resolution: the only place plan-conditional logic lives. Routes and
// services call resolveEntitlements(plan) instead of comparing plan names.
//
// By default every plan resolves to UNLIMITED. Code that enforces plan limits registers a resolver at
// boot and asserts the registration, so a missing one fails closed. There is no env flag for this: a
// missing variable would fail open.

export interface Entitlements {
  // Gates share-link issuance only, and is true on every plan. Collab does not check it,
  // so existing links survive a downgrade.
  guestAccess: boolean

  // Billable members. Enforced at invite acceptance (under a per-tenant advisory lock, with a 402 over cap)
  // and on SCIM provisioning. Issuing an invite only warns. Guests never take a seat.
  maxSeats: number

  // Not a paid lever. The POST /spaces check is inert while this is Infinity.
  maxSpaces: number

  // Not a paid lever. The POST /templates check is inert while this is Infinity.
  maxTemplates: number

  // Days of revision history a member can see and restore. Enforced at read time.
  historyRetentionDays: number

  // Confirmed attachment storage per tenant, in bytes. Enforced at presign time.
  maxStorageBytes: number

  // Logo, white-label public pages and workspace theme (accent colour is on every plan).
  // When false, writes get 403 and reads strip branding. Stored values survive a downgrade.
  branding: boolean

  // Gates API key creation and every API-key request.
  apiAccess: boolean

  // Active (unrevoked, unexpired) API keys. Checked at issuance under a per-tenant advisory lock.
  // A downgrade keeps existing keys.
  maxApiKeys: number

  // Gates webhook creation only. Existing hooks keep delivering after a downgrade.
  webhooks: boolean

  // Gates adding and verifying a custom domain. Losing it on downgrade revokes the domain.
  customDomain: boolean

  // Directory provisioning tokens and endpoints (served only when a module registers them).
  scim: boolean

  // Hash-chained audit log (written only when a sink is registered). When false, nothing is enqueued.
  auditLog: boolean
  // Access Transparency: the tenant's view of operator break-glass.
  accessTransparency: boolean

  // Per-viewer page analytics. Gates collection itself, so an unentitled tenant records
  // no reading history.
  analytics: boolean

  // Plan switch for AI features. AI also needs a registered AIProvider.
  aiFeatures: boolean

  // AI tokens per billing window (soft cap). Once usage ('ai.tokens') reaches it, new AI calls are
  // refused. Alerts fire before that. Checked with decideAllowance() before each billable call.
  aiTokenAllowance: number

  // Tenant SAML config and login (served only when a module registers them).
  samlSso: boolean

  // API-key requests per fixed window (API_RATE_LIMIT_WINDOW_S, default 60s), per key and per
  // tenant, and whichever trips first returns 429. Resolved per request. Infinity skips the limiter.
  apiRateLimit: { perKey: number; perTenant: number }

  // There is intentionally no lever for editor features. Every plan gets all of them.

  // Installed (non-bundled) extensions and maximum package size. Checked at install and update.
  // A downgrade uninstalls nothing. On self-host the package size is an operator setting (default 5 MB).
  maxInstalledExtensions: number
  maxExtensionPackageBytes: number

  // MCP write tools (create/edit/publish). Read tools are not gated.
  mcpWrite: boolean
  // Issuing space edit share-links. Already-issued links keep working after a downgrade.
  spaceEditLink: boolean
  // Defining and assigning custom roles. Existing grants are plain FGA tuples and survive a downgrade.
  customRoles: boolean
  // Selects the managed email transport. Email itself is never gated: unentitled tenants use the
  // default driver (SMTP or no-op).
  managedEmail: boolean
}

// Default (self-host): never plan-limited.
export const UNLIMITED: Entitlements = {
  guestAccess: true,
  maxSeats: Infinity,
  maxSpaces: Infinity,
  maxTemplates: Infinity,
  webhooks: true,
  historyRetentionDays: Infinity,
  maxStorageBytes: Infinity,
  branding: true,
  apiAccess: true,
  maxApiKeys: Infinity,
  customDomain: true,
  samlSso: true,
  scim: true,
  auditLog: true,
  accessTransparency: true,
  analytics: true,
  aiFeatures: true,
  aiTokenAllowance: Infinity,
  apiRateLimit: { perKey: Infinity, perTenant: Infinity },
  maxInstalledExtensions: Infinity,
  maxExtensionPackageBytes: Infinity,
  mcpWrite: true,
  spaceEditLink: true,
  customRoles: true,
  managedEmail: true,
}

// This package holds the interface, UNLIMITED and the resolver registry. Plan tables live with the
// registered resolver.

// ── Resolver registry ───────────────────────────────────────────────────────

let _resolver: (plan: string) => Entitlements = () => UNLIMITED
let _registered = false

export function registerEntitlementsResolver(fn: (plan: string) => Entitlements): void {
  _resolver = fn
  _registered = true
}

// Called at boot by an entry point that enforces plans, so a missing registration fails closed
// instead of running unlimited.
export function assertEntitlementsResolverRegistered(): void {
  if (!_registered) {
    throw new Error(
      'entitlements: no resolver registered; refusing to start with every plan UNLIMITED. ' +
        'Call registerEntitlementsResolver() before assertEntitlementsResolverRegistered().',
    )
  }
}

export function resolveEntitlements(plan: string): Entitlements {
  return _resolver(plan)
}

// ── Seat-limit registry ────────────────────────────────────────────────────
// A paid tenant's seat cap is the number of seats it bought, so it depends on more than the plan.
// Defaults to `resolveEntitlements(plan).maxSeats`.
export interface SeatLimitTenant { plan: string; seatQuantity: number | null }

let _seatLimitResolver: ((tenant: SeatLimitTenant) => number) | null = null

export function registerSeatLimitResolver(fn: (tenant: SeatLimitTenant) => number): void {
  _seatLimitResolver = fn
}

export function resolveSeatLimit(tenant: SeatLimitTenant): number {
  return _seatLimitResolver ? _seatLimitResolver(tenant) : resolveEntitlements(tenant.plan).maxSeats
}

// Test-only, mirrors resetEntitlementsResolver.
export function resetSeatLimitResolver(): void {
  _seatLimitResolver = null
}

// ── Plan ladder ─────────────────────────────────────────────────────────────
// Lets upgrade notices name the lowest plan that grants a feature, derived from the registered
// resolver. Self-host registers no ladder, so the answer is null.

let _planLadder: readonly string[] = []

/** The marketed plans, lowest first. Registered by the managed composition root next to the resolver. */
export function registerPlanLadder(plans: readonly string[]): void {
  _planLadder = [...plans]
}

/** Test-only, mirrors resetEntitlementsResolver. */
export function resetPlanLadder(): void {
  _planLadder = []
}

type BooleanLever = { [K in keyof Entitlements]: Entitlements[K] extends boolean ? K : never }[keyof Entitlements]

/** The lowest registered plan whose resolved entitlements turn `lever` on, or null when none does (or none is registered). */
export function lowestPlanGranting(lever: BooleanLever): string | null {
  return _planLadder.find((plan) => resolveEntitlements(plan)[lever] === true) ?? null
}

/** The most seats `plan` can hold if unlimited seats are bought (unbounded on plans that sell seats). */
function seatCeiling(plan: string): number {
  return resolveSeatLimit({ plan, seatQuantity: Number.POSITIVE_INFINITY })
}

/** Whether buying seats raises `plan`'s seat limit. False on self-host. */
export function planSellsSeats(plan: string): boolean {
  return seatCeiling(plan) > resolveEntitlements(plan).maxSeats
}

/**
 * The lowest plan above `plan` on the ladder that can hold more seats, or null. Only higher plans are
 * considered: a Pro workspace with no subscription has a seat floor of 1, below Free's cap.
 */
export function lowestPlanWithMoreSeats(plan: string): string | null {
  const current = resolveEntitlements(plan).maxSeats
  const above = _planLadder.slice(_planLadder.indexOf(plan) + 1)
  return above.find((p) => seatCeiling(p) > current) ?? null
}

/**
 * For each boolean lever off on `plan`, the lowest plan that turns it on, plus the lowest plan with
 * more seats. Returned by `/entitlements` for upgrade notices.
 */
export function requiredPlans(plan: string): Partial<Record<BooleanLever | 'maxSeats', string>> {
  const current = resolveEntitlements(plan)
  const out: Partial<Record<BooleanLever | 'maxSeats', string>> = {}
  for (const key of Object.keys(current) as (keyof Entitlements)[]) {
    if (current[key] !== false) continue
    const lowest = lowestPlanGranting(key as BooleanLever)
    if (lowest) out[key as BooleanLever] = lowest
  }
  const moreSeats = lowestPlanWithMoreSeats(plan)
  if (moreSeats) out.maxSeats = moreSeats
  return out
}

/**
 * Whether this is the managed deployment (a resolver was registered). Not derived from levers: a
 * top-plan hosted tenant and a self-hosted install both resolve to all-on. Used to show operator-only help.
 */
export function isManagedDeployment(): boolean {
  return _registered
}

// Test-only: restore the default (UNLIMITED) resolver.
export function resetEntitlementsResolver(): void {
  _resolver = () => UNLIMITED
  _registered = false
}

// Lever catalog and its Markdown generator.
export { LEVER_CATALOG, type LeverDoc, type LeverUnit } from './catalog.js'
export { renderEntitlementsMarkdown } from './gen-doc.js'

// Metered-usage soft-cap + alert decision core.
export { decideAllowance, crossedThresholds, type AllowanceDecision } from './metering.js'

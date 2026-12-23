// Domain event bus. Routes emit events after successful operations. Subscribers (the webhook
// outbox, optional modules) register at startup. Handlers never block or fail the API response.

/** Any event that names an actor may also name the API key that actor used. */
type WithActorKey<E> = E extends { actorId: string } ? E & { actorKeyId?: string } : E

/**
 * Control field, not part of any payload. Purging or privatising a page destroys the state the
 * webhook drain uses to decide whether the event may be delivered, so the emit site computes the
 * answer beforehand and carries it here. `webhooks/egress.ts` does not list this field, so the
 * outbox strips it. Keep it that way.
 */
export type PageWasDeliverable = boolean

export type DomainEvent = WithActorKey<RawDomainEvent>

type RawDomainEvent =
  // ── Pages ────────────────────────────────────────────────────────────
  | { type: 'page.created';   tenantId: string; pageId: string; spaceId: string; actorId: string }
  // No generic `page.updated`: it would suggest body edits, which are `page.published`.
  | { type: 'page.renamed';   tenantId: string; pageId: string; actorId: string }
  | { type: 'page.moved';     tenantId: string; pageId: string; actorId: string; pageWasDeliverable?: PageWasDeliverable }
  | { type: 'page.deleted';   tenantId: string; pageId: string; actorId: string; pageWasDeliverable?: PageWasDeliverable }
  // Trash lifecycle. `page.deleted` fires at purge (explicit or retention).
  // `page.restored` is the revision restore.
  | { type: 'page.trashed';        tenantId: string; pageId: string; actorId: string }
  | { type: 'page.trash_restored'; tenantId: string; pageId: string; actorId: string }
  | { type: 'page.restored';  tenantId: string; pageId: string; fromRevisionId: string; actorId: string }
  | { type: 'page.published'; tenantId: string; pageId: string; revisionId: string; actorId: string }
  | { type: 'page.access_granted'; tenantId: string; pageId: string; grantee: string; relation: string; actorId: string }
  | { type: 'page.access_revoked'; tenantId: string; pageId: string; grantee: string; relation: string; actorId: string }
  | { type: 'page.access_restricted'; tenantId: string; pageId: string; grantee: string; relation: string; actorId: string }
  | { type: 'page.access_unrestricted'; tenantId: string; pageId: string; grantee: string; relation: string; actorId: string }
  // Per-page private (allowlist) toggle. `made_private` also strips public (view@user:*).
  | { type: 'page.made_private'; tenantId: string; pageId: string; actorId: string; pageWasDeliverable?: PageWasDeliverable }
  | { type: 'page.made_non_private'; tenantId: string; pageId: string; actorId: string }
  // Per-page anonymous public toggle (view_base@user:* grant/revoke, with noindex forced on).
  | { type: 'page.made_public'; tenantId: string; pageId: string; actorId: string }
  | { type: 'page.made_non_public'; tenantId: string; pageId: string; actorId: string }
  // Page freeze (staged edit lock). Carries the level, never content
  | { type: 'page.frozen'; tenantId: string; pageId: string; level: 'full' | 'guests'; actorId: string }
  | { type: 'page.unfrozen'; tenantId: string; pageId: string; actorId: string }
  // ── Spaces ───────────────────────────────────────────────────────────
  | { type: 'space.created';  tenantId: string; spaceId: string; actorId: string }
  | { type: 'space.updated';  tenantId: string; spaceId: string; actorId: string }
  // An operator break-glass touched this tenant (Access Transparency). New accesses only,
  // never carries the operator id.
  | { type: 'vendor.access';  tenantId: string; action: string; at: string }
  | { type: 'space.deleted';  tenantId: string; spaceId: string; actorId: string }
  | { type: 'space.access_granted'; tenantId: string; spaceId: string; grantee: string; relation: string; actorId: string }
  | { type: 'space.access_revoked'; tenantId: string; spaceId: string; grantee: string; relation: string; actorId: string }
  | { type: 'space.branding_updated'; tenantId: string; spaceId: string; actorId: string }
  // Space-level anonymous public toggle (space#viewer@user:* grant/revoke, with noindex forced on).
  | { type: 'space.made_public'; tenantId: string; spaceId: string; actorId: string }
  | { type: 'space.made_non_public'; tenantId: string; spaceId: string; actorId: string }
  | { type: 'tenant.branding_updated'; tenantId: string; actorId: string }
  | { type: 'tenant.removal_requested'; tenantId: string; actorId: string }
  | { type: 'tenant.removal_cancelled'; tenantId: string; actorId: string }
  // External-embed host allowlist changed (it widens the iframe surface). `count` = hosts allowed.
  | { type: 'tenant.embed_providers_updated'; tenantId: string; actorId: string; count: number }
  | { type: 'tenant.oidc_updated'; tenantId: string; actorId: string; enabled: boolean }
  // Platform-login toggle (SSO enforcement). The tenant's own IdP config uses
  // tenant.oidc_updated / tenant.saml_updated.
  | { type: 'tenant.login_methods_updated'; tenantId: string; actorId: string; platformLoginEnabled: boolean }
  // Break-glass recovery by an operator via the admin-DB CLI (hence `operator`, not `actorId`).
  // It flips the login gate and grants no access.
  | { type: 'tenant.oidc_recovered'; tenantId: string; operator: string }
  | { type: 'tenant.login_methods_recovered'; tenantId: string; operator: string }
  | { type: 'tenant.saml_recovered'; tenantId: string; operator: string }
  // A tenant admin listed orphaned private drafts (creator gone, no live viewer). Read-only but audited.
  | { type: 'orphan_draft.enumerated'; tenantId: string; actorId: string; count: number }
  // Claim gives the admin a temporary grant. Reassign hands the page to a live member and revokes
  // it, and claim_expired is the TTL sweep revoking an unreassigned claim.
  | { type: 'orphan_draft.claimed'; tenantId: string; actorId: string; pageId: string; expiresAt: string }
  | { type: 'orphan_draft.reassigned'; tenantId: string; actorId: string; pageId: string; newOwner: string }
  | { type: 'orphan_draft.claim_expired'; tenantId: string; pageId: string; adminSub: string }
  // An admin saw how many drafts removing a member would orphan. Count only.
  | { type: 'orphan_draft.removal_count_viewed'; tenantId: string; actorId: string; targetSub: string; count: number }
  // Custom domain lifecycle: added (pending), verified (active in host resolution), removed.
  | { type: 'tenant.custom_domain_added'; tenantId: string; domain: string }
  | { type: 'tenant.custom_domain_verified'; tenantId: string; domain: string }
  | { type: 'tenant.custom_domain_removed'; tenantId: string; domain: string }
  | { type: 'tenant.custom_domain_unverified'; tenantId: string; domain: string }
  | { type: 'tenant.saml_updated'; tenantId: string; actorId: string; enabled: boolean }
  // Tenant half of the two-stage AI egress consent.
  | { type: 'tenant.ai_toggled'; tenantId: string; actorId: string; enabled: boolean }
  // BYOK provider configured or replaced. Never carries the key.
  | { type: 'tenant.ai_provider_configured'; tenantId: string; actorId: string; provider: string; model: string | null }
  // Extension installed, updated (with its grant), toggled or uninstalled. Never carries the code.
  | { type: 'tenant.extension_changed'; tenantId: string; actorId: string; action: 'installed' | 'update_staged' | 'update_approved' | 'enabled' | 'disabled' | 'uninstalled'; extensionId: string; version: string | null; grantedCapabilities?: string[]; grantedDomains?: string[] }
  // Usage crossed an alert threshold before the soft cap. Once per (resource, period, threshold).
  | { type: 'usage.threshold_crossed'; tenantId: string; resource: string; threshold: number; period: string }
  // SCIM provisioning tokens.
  | { type: 'scim_token.created'; tenantId: string; actorId: string; tokenId: string }
  | { type: 'scim_token.revoked'; tenantId: string; actorId: string; tokenId: string }
  // ── Attachments ──────────────────────────────────────────────────────
  | { type: 'attachment.confirmed'; tenantId: string; attachmentId: string; pageId: string; actorId: string }
  | { type: 'attachment.deleted';   tenantId: string; attachmentId: string; pageId: string; actorId: string }
  // ── Share links ──────────────────────────────────────────────────────
  // Emitted by every revocation path (explicit revoke, and the sweeps when a page is made private
  // or deleted), only after the DB revoke commits. app.ts forwards it so live guests disconnect.
  | { type: 'share_link.revoked'; tenantId: string; shareLinkId: string; pageId: string; actorId: string; pageWasDeliverable?: PageWasDeliverable }
  // ── API keys ─────────────────────────────────────────────────────────
  | { type: 'api_key.created'; tenantId: string; keyId: string; actorId: string }
  // `ownerId` is set only when an admin revokes another member's key.
  | { type: 'api_key.revoked'; tenantId: string; keyId: string; actorId: string; ownerId?: string }
  // ── Tenant / billing ─────────────────────────────────────────────────
  | { type: 'tenant.plan_changed'; tenantId: string; oldPlan: string | null; newPlan: string }
  // ── Auth ─────────────────────────────────────────────────────────────
  | { type: 'auth.success'; tenantId: string; actorId: string; method: 'oidc' | 'apikey' | 'guest' | 'dev' | string }
  | { type: 'auth.failed';  tenantId: string; method: string; reason: string }
  // ── Members / invites (P1.4) ──────────────────────────────────────────
  | { type: 'member.added';        tenantId: string; targetSub: string; role: string; via: 'invite' | 'provision' | 'bootstrap' | 'auto' | 'link' }
  | { type: 'member.role_changed'; tenantId: string; actorId: string; targetSub: string; role: string }
  | { type: 'member.removed';      tenantId: string; actorId: string; targetSub: string }
  // Password sign-in locked an identifier after repeated failures. Carries the identifier in place of a
  // sub: resolving it would reveal to webhook consumers whether the account exists. Expires on its own.
  | { type: 'member.locked';        tenantId: string; identifier: string }
  | { type: 'member.password_changed'; tenantId: string; targetSub: string }
  // An admin added a password sign-in to an account that had none.
  | { type: 'member.password_enabled'; tenantId: string; actorId: string; targetSub: string }
  // Suspension blocks sign-in and strips grants, keys and sessions. Unlike `member.removed`
  // (emitted by SCIM), the account stays in the tenant's directory.
  | { type: 'member.suspended'; tenantId: string; actorId: string; targetSub: string }
  | { type: 'member.reactivated'; tenantId: string; actorId: string; targetSub: string }
  | { type: 'member.password_removed'; tenantId: string; actorId: string; targetSub: string }
  // Self-service: actor and target are the same member.
  | { type: 'member.factor_enrolled'; tenantId: string; actorId: string; targetSub: string }
  // Only for confirmed factors. Clearing an abandoned enrolment emits nothing.
  | { type: 'member.factor_removed'; tenantId: string; actorId: string; targetSub: string }
  // All second factors cleared, either by an admin (`admin`) or by the member through the opt-in
  // reset (`self`, actorId === targetSub). `reason` is optional for older subscribers.
  | { type: 'member.factors_reset'; tenantId: string; actorId: string; targetSub: string; count: number; reason?: 'admin' | 'self' }
  // Count only: the codes are one-time secrets and must never reach the webhook log.
  | { type: 'member.recovery_codes_minted'; tenantId: string; actorId: string; targetSub: string; count: number }
  // One recovery code replaced the second factor for a sign-in. Only that code is burned.
  // `remaining` is the number of live codes left.
  | { type: 'member.recovery_code_used'; tenantId: string; actorId: string; targetSub: string; remaining: number }
  // `re-mint`: replaced by a fresh set. `admin_reset` / `self_reset`: factors were reset.
  | { type: 'member.recovery_codes_revoked'; tenantId: string; actorId: string; targetSub: string; reason: 're-mint' | 'admin_reset' | 'self_reset' }
  // `kinds` is the accepted factors ('off' | 'any' | 'passkey' | 'totp'). `required` is derived
  // from it and kept for older subscribers. Without `kinds`, `any → passkey` would look like no change.
  | { type: 'tenant.second_factor_policy_changed'; tenantId: string; actorId: string; required: boolean; kinds?: string }
  // `actorId` is set only when an admin re-issues the link. A self-service request is
  // unauthenticated so its response cannot confirm an address.
  | { type: 'member.password_reset_requested'; tenantId: string; targetSub: string; actorId?: string }
  | { type: 'member.password_reset_completed'; tenantId: string; targetSub: string }
  // Emitted from `establishMemberSession`, which every member login goes through. `door` values
  // must match `SessionDoor` in apps/server/src/auth/session.ts. For `operator` sign-ins the event
  // never names the operator. Emit sites pass only the member's sub. `account` / `account+factor`
  // are Wikistead-account sign-ins, kept apart from `federated` because the second-factor policy applies.
  | { type: 'member.signed_in'; tenantId: string; actorId: string; targetSub: string; door: 'local' | 'local+factor' | 'federated' | 'operator' | 'account' | 'account+factor' }
  | { type: 'invite.created';      tenantId: string; actorId: string; role: string }
  | { type: 'invite.revoked';      tenantId: string; actorId: string }
  | { type: 'invite.reissued';     tenantId: string; actorId: string; emailed: boolean }
  // ── Comments (P4) ─────────────────────────────────────────────────────
  | { type: 'comment.created'; tenantId: string; actorId: string; pageId: string; threadId: string }

type Handler = (event: DomainEvent) => void | Promise<void>

const _handlers: Handler[] = []

// Register a handler. Returns an unsubscribe function.
export function onDomainEvent(handler: Handler): () => void {
  _handlers.push(handler)
  return () => { const i = _handlers.indexOf(handler); if (i !== -1) _handlers.splice(i, 1) }
}

/**
 * Resolves the API key behind the current request. `actorId` stays the key owner's member sub
 * (it is a published webhook contract) and `actorKeyId` is added beside it. Registered by the
 * server so this package keeps no dependencies.
 */
type ActorKeyResolver = () => string | undefined
let _actorKey: ActorKeyResolver | null = null

export function registerActorKeyResolver(fn: ActorKeyResolver): void { _actorKey = fn }
export function resetActorKeyResolver(): void { _actorKey = null }

/**
 * The API key the current actor used, if any. `emit` adds it automatically. Call sites that write
 * durable rows outside the bus (e.g. `page.published`) use this directly.
 */
export function currentActorKeyId(): string | undefined { return _actorKey?.() }

// Fire-and-forget: handlers run concurrently and failures are only logged.
// TODO: use a structured logger or dead-letter queue so a failed handler can be told apart
// from an event that never fired.
export function emit(event: DomainEvent): void {
  const keyId = _actorKey?.()
  if (keyId && 'actorId' in event) event = { ...event, actorKeyId: keyId } as DomainEvent
  for (const h of _handlers) {
    void Promise.resolve(h(event)).catch((err) => {
      console.error('[events:handler-error]', event.type, err)
    })
  }
}

// Event catalog and its Markdown generator. The catalog is keyed by every event type, so a
// missing entry is a compile error.
export { EVENT_CATALOG } from './catalog.js'
export { EVENT_CATALOG_JA } from './catalog-ja.js'
export { renderEventsMarkdown, renderEventsMarkdownJa } from './gen-doc.js'

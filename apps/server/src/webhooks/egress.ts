// What each event type may send outside the tenant. Webhook URLs are tenant-controlled and only page
// events are checked per instance at delivery, so each type's payload is decided here.
//
// Keyed on the `DomainEvent['type']` union so a new event type does not compile until it has a verdict.
// The field lists describe the delivered payload, which also includes `actorKeyId` and `occurredAt`
// (stamped by `enqueueWebhookOutbox`).
import type { DomainEvent } from '@wikistead/events'

/**
 * What a type may send outside the tenant.
 *
 * `send`   only the fields named.
 * `drop`   nothing. No outbox row is written.
 * `redact` the fields named. `withheld` records what was held back and why.
 *
 * `fields` is an allow-list, so a field newly added to an event is not sent until it is listed here.
 */
export type EgressVerdict =
  | { kind: 'send'; fields: readonly string[] }
  | { kind: 'drop'; why: string }
  | { kind: 'redact'; fields: readonly string[]; withheld: readonly string[]; why: string }

const send = (...fields: string[]) => ({ kind: 'send', fields }) as const
const drop = (why: string) => ({ kind: 'drop', why }) as const
// Withheld fields are always removed from `fields`, even if both lists name them.
const redact = (withheld: readonly string[], why: string, ...fields: string[]) =>
  ({ kind: 'redact', fields: fields.filter((f) => !withheld.includes(f)), withheld, why }) as const

/**
 * Every catalogued type with its verdict. Plain `send` entries carry only data the tenant can already
 * see in its own console. The exceptions are explained below.
 */
export const EGRESS: Record<DomainEvent['type'], EgressVerdict> = {
  // Why some entries are not plain `send`:
  //
  //   - The break-glass recovery events would name the operator, which tenants never see.
  //   - `member.locked`'s identifier is whatever an unauthenticated caller typed at the login form, so
  //     sending it would relay attacker input to a tenant-controlled URL.
  //   - The auth events fire per request, including unauthenticated ones (e.g. anonymous share-link
  //     editing), so they would let anyone fill the outbox.
  //   - Orphan-draft claim events omit `pageId`: an unpublished draft would always fail the delivery
  //     gate, and the draft's identity stays inside the tenant.
  //   - `member.signed_in` does not send `remoteAddress`, which has no retention handling.
  'page.created': send('pageId', 'spaceId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.renamed': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.moved': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.deleted': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.trashed': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.trash_restored': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.restored': send('pageId', 'fromRevisionId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.published': send('pageId', 'revisionId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.access_granted': send('pageId', 'grantee', 'relation', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.access_revoked': send('pageId', 'grantee', 'relation', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.access_restricted': send('pageId', 'grantee', 'relation', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.access_unrestricted': send('pageId', 'grantee', 'relation', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.made_private': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.made_non_private': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.made_public': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.made_non_public': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.frozen': send('pageId', 'level', 'actorId', 'actorKeyId', 'occurredAt'),
  'page.unfrozen': send('pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'space.created': send('spaceId', 'actorId', 'actorKeyId', 'occurredAt'),
  'space.updated': send('spaceId', 'actorId', 'actorKeyId', 'occurredAt'),
  'vendor.access': send('action', 'at', 'occurredAt'), // redacted at the source
  'space.deleted': send('spaceId', 'actorId', 'actorKeyId', 'occurredAt'),
  'space.access_granted': send('spaceId', 'grantee', 'relation', 'actorId', 'actorKeyId', 'occurredAt'),
  'space.access_revoked': send('spaceId', 'grantee', 'relation', 'actorId', 'actorKeyId', 'occurredAt'),
  'space.branding_updated': send('spaceId', 'actorId', 'actorKeyId', 'occurredAt'),
  'space.made_public': send('spaceId', 'actorId', 'actorKeyId', 'occurredAt'),
  'space.made_non_public': send('spaceId', 'actorId', 'actorKeyId', 'occurredAt'),
  'tenant.branding_updated': send('actorId', 'actorKeyId', 'occurredAt'),
  // Outbox claims skip a workspace inside its removal window, so these are delivered on restore or
  // removed with the workspace.
  'tenant.removal_requested': send('actorId', 'actorKeyId', 'occurredAt'),
  'tenant.removal_cancelled': send('actorId', 'actorKeyId', 'occurredAt'),
  'tenant.embed_providers_updated': send('actorId', 'count', 'actorKeyId', 'occurredAt'),
  'tenant.oidc_updated': send('actorId', 'enabled', 'actorKeyId', 'occurredAt'),
  'tenant.login_methods_updated': send('actorId', 'platformLoginEnabled', 'actorKeyId', 'occurredAt'),
  'tenant.oidc_recovered': drop('never the operator id'),
  'tenant.login_methods_recovered': drop('never the operator id'),
  'tenant.saml_recovered': drop('never the operator id'),
  'orphan_draft.enumerated': send('actorId', 'count', 'actorKeyId', 'occurredAt'),
  'orphan_draft.claimed': redact(['pageId'], 'the claim is reportable, which draft it is on is not', 'actorId', 'pageId', 'expiresAt', 'actorKeyId', 'occurredAt'),
  'orphan_draft.reassigned': redact(['pageId'], 'the claim is reportable, which draft it is on is not', 'actorId', 'pageId', 'newOwner', 'actorKeyId', 'occurredAt'),
  'orphan_draft.claim_expired': redact(['pageId'], 'the claim is reportable, which draft it is on is not', 'pageId', 'adminSub', 'occurredAt'),
  'orphan_draft.removal_count_viewed': send('actorId', 'targetSub', 'count', 'actorKeyId', 'occurredAt'),
  'tenant.custom_domain_added': send('domain', 'occurredAt'),
  'tenant.custom_domain_verified': send('domain', 'occurredAt'),
  'tenant.custom_domain_removed': send('domain', 'occurredAt'),
  'tenant.custom_domain_unverified': send('domain', 'occurredAt'),
  'tenant.saml_updated': send('actorId', 'enabled', 'actorKeyId', 'occurredAt'),
  'tenant.ai_toggled': send('actorId', 'enabled', 'actorKeyId', 'occurredAt'),
  'tenant.ai_provider_configured': send('actorId', 'provider', 'model', 'actorKeyId', 'occurredAt'),
  'tenant.extension_changed': send('actorId', 'action', 'extensionId', 'version', 'grantedCapabilities', 'grantedDomains', 'actorKeyId', 'occurredAt'),
  'usage.threshold_crossed': send('resource', 'threshold', 'period', 'occurredAt'),
  'scim_token.created': send('actorId', 'tokenId', 'actorKeyId', 'occurredAt'),
  'scim_token.revoked': send('actorId', 'tokenId', 'actorKeyId', 'occurredAt'),
  'attachment.confirmed': send('attachmentId', 'pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'attachment.deleted': send('attachmentId', 'pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'share_link.revoked': send('shareLinkId', 'pageId', 'actorId', 'actorKeyId', 'occurredAt'),
  'api_key.created': send('keyId', 'actorId', 'actorKeyId', 'occurredAt'),
  'api_key.revoked': send('keyId', 'actorId', 'ownerId', 'actorKeyId', 'occurredAt'), // enqueued in its call site's transaction
  'tenant.plan_changed': send('oldPlan', 'newPlan', 'occurredAt'),
  'auth.success': drop('one row per request, reachable unauthenticated'),
  'auth.failed': drop('one row per request, reachable unauthenticated'),
  'member.added': send('targetSub', 'role', 'via', 'occurredAt'),
  'member.role_changed': send('actorId', 'targetSub', 'role', 'actorKeyId', 'occurredAt'),
  'member.removed': send('actorId', 'targetSub', 'actorKeyId', 'occurredAt'),
  'member.locked': redact(['identifier'], 'the value is supplied by whoever is attacking the door', 'identifier', 'occurredAt'),
  'member.password_changed': send('targetSub', 'occurredAt'),
  'member.password_enabled': send('actorId', 'targetSub', 'actorKeyId', 'occurredAt'),
  'member.suspended': send('actorId', 'targetSub', 'actorKeyId', 'occurredAt'),
  'member.reactivated': send('actorId', 'targetSub', 'actorKeyId', 'occurredAt'),
  'member.password_removed': send('actorId', 'targetSub', 'actorKeyId', 'occurredAt'),
  'member.factor_enrolled': send('actorId', 'targetSub', 'actorKeyId', 'occurredAt'),
  'member.factor_removed': send('actorId', 'targetSub', 'actorKeyId', 'occurredAt'),
  'member.factors_reset': send('actorId', 'targetSub', 'count', 'reason', 'actorKeyId', 'occurredAt'),
  'member.recovery_codes_minted': send('actorId', 'targetSub', 'count', 'actorKeyId', 'occurredAt'),
  'member.recovery_code_used': send('actorId', 'targetSub', 'remaining', 'actorKeyId', 'occurredAt'),
  'member.recovery_codes_revoked': send('actorId', 'targetSub', 'reason', 'actorKeyId', 'occurredAt'),
  'tenant.second_factor_policy_changed': send('actorId', 'required', 'kinds', 'actorKeyId', 'occurredAt'),
  'member.password_reset_requested': send('actorId', 'targetSub', 'actorKeyId', 'occurredAt'),
  'member.password_reset_completed': send('targetSub', 'occurredAt'),
  // `door` is sent: factor events already reveal who has 2FA, and detecting sign-ins without it is the
  // point of this event. `door: 'operator'` reveals only that a break-glass sign-in happened, never who.
  'member.signed_in': send('actorId', 'targetSub', 'door', 'actorKeyId', 'occurredAt'),
  'invite.created': send('actorId', 'role', 'actorKeyId', 'occurredAt'),
  'invite.revoked': send('actorId', 'actorKeyId', 'occurredAt'),
  'invite.reissued': send('actorId', 'emailed', 'actorKeyId', 'occurredAt'),
  'comment.created': send('actorId', 'pageId', 'threadId', 'actorKeyId', 'occurredAt'),
}

/** What this type may send, if anything. */
export const egressVerdict = (type: DomainEvent['type']): EgressVerdict => EGRESS[type]

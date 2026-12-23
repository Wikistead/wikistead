// The export surface for packages that extend the server (`@wikistead/server/cloud-host`).
// Dependencies run from those packages to the server only. Everything they may use from the app is
// listed here, so adding an export widens that contract.

export { startServer } from './server.js'
export { buildApp } from './app.js'
export { problem, problemFromLegacy, tooManyRequests } from './problem.js' // extension routes answer errors through the same helpers

export { pool } from './db/pool.js'
export { requireAdminUrl } from './db/admin-url.js' // the one reader of the admin DSN (no fallback to the runtime role)
export { acquireTenantDb, withTenantTx } from './db/index.js' // isolation-aware non-request tx
export type { TenantDb } from './db/index.js'

export { resolveTenantFromHost, loadTenant } from './tenant.js'
export { provisionTenant, isValidSlug } from './auth/provisioning.js'
export { groupFgaId, syncMemberGroups } from './auth/group-sync.js'
// A group never confers tenant admin.
export { isLastAdmin } from './auth/last-admin.js'
export { registerSamlEntitlement } from './auth/saml-entitlement.js'
// A module's wrapper of these CLIs registers its predicates, then calls the same mains.
export { cliMain as loginMethodsCliMain } from './scripts/login-methods.js'
export { cliMain as localAdminCliMain } from './scripts/local-admin.js'
export { loginMethodCeiling, assertClosingIsSafe, effectiveConnectionIds } from './auth/login-methods.js'
export { billableMemberCount, lockSeats, memberWithEmail, acceptInvite, withInviteEmailTrust } from './auth/invites.js'
// A registered hook raises the seat cap by one when an invite is accepted at the cap, instead of
// refusing the join.
export { registerSeatRaiseHook } from './auth/invites.js'
export type { SeatRaiseHook } from './auth/invites.js'
// An extension entry point calls this after registering its entitlement resolver, so the batch uses that resolver
// instead of the unlimited default a bare script would get.
export { reconcilePlans, printReconcileReport } from './scripts/plan-reconcile.js'
// The seat cap's two halves, called inside one tenant-scoped transaction.
export { freezeSeatOverage, restoreSeatRoom } from './scripts/plan-reconcile.js'
export { promoteTenantToNamespace } from './db/namespace.js'
export type { ReconcilePlansResult } from './scripts/plan-reconcile.js'
// An admin connection must be checked to bypass RLS before it is trusted with a cross-tenant write.
export { assertBypassesRls } from './db/pool.js'
// The server owns the audit vocabulary, the registration point and `auditIfEntitled`, which module code
// calls the same way server routes do.
export { auditIfEntitled, registerAuditSink, auditActor, registerTransparencyProjector } from './audit/sink.js'
export type { AuditCore, AuditChanges, AuditChangeField, AuditSink, TransparencyProjector, OperatorActionForProjection } from './audit/sink.js'
// The hash chain lives here (the operator ledger uses it), and a module links with the same code.
export { computeEntryHash, verifyAuditChain, linkEntry, GENESIS_PREV } from './audit/chain.js'
export type { AuditEntry, AuditEntryCore, ChainVerdict } from './audit/chain.js'
export { claimOutboxBatch, startOutboxDrainWorker } from './db/outbox-lease.js'
export { registerSiteGate, mayDoExternalWork, assertSiteGateRegistered, siteGateRegistered } from './site-gate.js'
export type { SiteGate } from './site-gate.js'
export { createS3ObjectReader } from './storage/object-reader.js'
export type { ObjectSource } from './storage/object-reader.js'
export { takeMarkBudget, MARKS_PER_TENANT_PER_DAY } from './email/undeliverable.js'
export { bumpRateBucket } from './rate-limit.js'
export { registerPageViewCollector } from './analytics/sink.js'
export type { PageViewEvent, PageViewCollector } from './analytics/sink.js'
export { entitlementDenied } from './entitlement-ux.js'
// Optional registration hooks. Each reader stays internal, and modules only register.
export { registerScim } from './scim-sink.js'
export { registerMemberIdentities } from './member-identities-sink.js'
export { registerBilling } from './billing-sink.js'
export { registerCustomDomainTarget, customDomainTarget } from './custom-domain-target-sink.js'
export { isDowngrade, resolveTenantPlan, planWithoutGrant, TENANT_PLAN_COLUMNS, PLAN_DOWNGRADE_GRACE_S, type TenantPlanRow } from './plan.js'
export { LANGS, isKnownLang, type Lang } from './locale.js'
export { publicLogoAvailable } from './routes/branding.js'
export { listMemberIdentityLinksForAdmin, nameConnectionForAdmin } from './auth/member-identities.js'
// The whole admin-unlink sequence (guard, delete, audit, revoke). The extension route only wraps it in HTTP.
export { adminUnlinkMemberIdentity, type AdminUnlinkResult } from './auth/member-identities.js'
// The server reports these events; a registered collector decides what to record.
export { registerFunnelCollector, funnelRegistered, reportLinkVisit } from './funnel/sink.js'
export { registerActivityCollector, activityRegistered, reportMemberActivity } from './activity/sink.js'
export { createApiKey } from './routes/api-keys.js'
export { verifyApiKey } from './api-key-auth.js'

// Auth helpers shared by OIDC and other sign-in modules.
export { coerceGroups } from './auth/oidc.js'
export { encryptSecret, decryptSecret } from './auth/secret-crypto.js'
export { SESSION_COOKIE, establishMemberSession, sessionCookieOptions, destroyMemberSessions, createSession, readSession } from './auth/session.js'
export { coarseDevice } from './auth/user-agent.js'
export { safeReturnTo } from './auth/return-to.js'
// Other sign-in modules run the same test sign-in and not-a-member notice as OIDC.
export { SIGN_IN_TEST_TTL_S, hashSessionId, boundedReason, saveSignInTestResult, recordSignInTestSuccess, describeWouldMatch } from './auth/sign-in-test.js'
export type { SignInTestBinding, SignInTestClaims } from './auth/sign-in-test.js'
export { NOT_MEMBER_NOTICE_COOKIE, saveNotMemberNotice } from './auth/not-member-notice.js'
// Admin-supplied URLs go through the same SSRF guard as OIDC discovery, including the
// OIDC_ALLOW_PRIVATE_ISSUER opt-in.
export { guardedFetch } from './safe-fetch.js'
export { readBoolEnv } from './env-bool.js'
// The local-credential password scheme, KDF concurrency cap, same-origin check and sign-in throttle.
export { hashPassword, verifyPassword } from './auth/password-hash.js'
export { checkPasswordBlocklist, setBreachLookupDefault, type BlocklistVerdict } from './auth/password-blocklist.js'
export { dummyHash, needsRehash } from './auth/password-hash.js'
export { sameOriginOk } from './routes/auth-local.js'
export {
  signinThrottleLimits, signinThrottleKeys, signinAccountKeys, precheckSignin, recordSigninFailure, recordSigninSuccess,
  type ThrottleStore, type SigninThrottleLimits, type SigninThrottleKeys,
} from './auth/signin-throttle.js'
export { readTenantUrlTemplate } from './auth/tenant-url-template.js'
export { appendOperatorEntry, OPERATOR_CHAIN_LOCK, type OperatorAction } from './audit/operator-ledger.js'
export { enqueueOperatorLedgerFact, type QueuedLedgerFact } from './audit/operator-ledger-outbox.js'

// One suspension path, so "suspended" means the same thing wherever it is set.
export { suspendMember, reactivateMember, isScimSuspension, grantsShouldBeRebuilt, LastAdminSuspensionError } from './auth/member-suspension.js'
export type { SuspensionReason, SuspendOutcome, ReactivateOutcome } from './auth/member-suspension.js'
// `instanceof NoopEmailDriver` tells whether a notice can be sent.
export { NoopEmailDriver } from './email/index.js'
export { smtpDriverFromEnv } from './email/index.js'
// Account mail from an extension uses the same layout as tenant mail, with the product's own branding.
export { renderMail, type MailBlock, type RenderedMail } from './email/layout.js'
export { formatNoticeTime } from './email/notice-time.js'
export { productName } from './product-name.js'
export { securityContact, type SecurityContact } from './email/security-contact.js'
// Mail classes extensions enqueue through the shared outbox. Their builders stay here.
export { enqueueEmailOutbox } from './email/outbox.js'
export { SCIM_OFFBOARDING_DEFERRED_CLASS } from './email/scim-offboarding-builder.js'
export { noticeAddressChange } from './email/security-notice.js'
export { SEAT_OVERAGE_FROZEN_MEMBER_CLASS, SEAT_OVERAGE_FROZEN_ADMIN_CLASS } from './email/seat-overage-classes.js'
export { SEAT_QUANTITY_CHANGED_ADMIN_CLASS } from './email/seat-overage-classes.js'
export { PLAN_GRANT_ENDING_CLASS, PLAN_GRANT_ENDED_CLASS, planGrantMailFoldKey } from './email/plan-grant-classes.js'
export { INVITE_SEAT_CHARGE_FAILED_ADMIN_CLASS } from './email/seat-overage-classes.js'
// `tenants` has no RLS, so a sweep lists tenants on the ordinary pool and then checks each one through
// its RLS-scoped connection. No BYPASSRLS role needed.
export { registerScimReconcileHook } from './auth/scim-reconcile-seam.js'
export type { ScimReconcileHook } from './auth/scim-reconcile-seam.js'
export { registry, listActiveTenantIds } from './db/index.js'
// Shared-secret bearer check for listeners off the ingress, like /metrics.
export { bearerMatches } from './metrics.js'
export { registerHostCounter, registerHostGauge } from './metrics.js'
export type { HostCounter } from './metrics.js'
export { PURGE_GRACE_DAYS, NO_GRACE_KINDS } from './storage/purge-outbox.js'
export { requireAuthzScope } from '@wikistead/authz'
// The evaluator decides what a restriction means; the server still owns the refusal.
export { registerAuthzRestrictionEvaluator } from '@wikistead/authz'
export type { AuthzRestrictionEvaluator } from '@wikistead/authz'
export { isApiKeyIssuer, checkRelation, fgaClient } from '@wikistead/authz'
// BYOK providers are built in, but an extension entry point that does not import index.ts must register them itself.
export { registerBuiltinAiProviders } from './ai/providers.js'
export { requireMailForInviteAddressProof } from './auth/invite-address-proof.js'
// Account-wide deletion runs the per-workspace request in each workspace and registers its hooks.
export { registerAccountDeletionGuard, registerBeforeErasureHook, registerAccountDeletionCancelledHook } from './auth/account-deletion-hooks.js'
export type { DeletionGuardHook, BeforeErasureHook, DeletionCancelledHook } from './auth/account-deletion-hooks.js'
export { scheduleAccountDeletion, cancelAccountDeletion, deletionGuard, ACCOUNT_DELETION_GRACE_DAYS } from './auth/account-deletion.js'
export type { DeletionGuardCode } from './auth/account-deletion.js'
export { requestWorkspaceRemoval, restoreWorkspaceRemoval, registerWorkspaceRemovalHooks, type WorkspaceRemovalHooks } from './routes/workspace-removal.js'
// Hooks for cleanup outside the deployment.
export { registerRemovalSweepHooks, REMOVAL_SWEEP_ACTOR, type RemovalSweepHooks, type HeldExpiryReport } from './tenant-sweep/removal.js'
export { WORKSPACE_REMOVAL_GRACE_DAYS } from './workspace-removal-window.js'

// Operator data-request tooling runs the member's export.
export { requestDataExport, readDataExport } from './export/personal-data-job.js'
export { buildOperatorApp, verifyOperatorToken } from './operator/app.js'
export type { OperatorConsoleOpts, OperatorConsoleContext, OperatorAuthStrategy, OperatorJwks } from './operator/app.js'
export { exitUnlessPrimary } from './site-gate.js'
// Account second factors in an extension reuse the TOTP and recovery codes.
export { generateTotpSecret, verifyTotp, totpUri, totpCode, TOTP_DIGITS } from './auth/totp.js'
export { normalizeCode as normalizeRecoveryCode, hashCode as hashRecoveryCode, formatCode as formatRecoveryCode, CODE_BYTES as RECOVERY_CODE_BYTES, RECOVERY_CODE_COUNT, RECOVERY_LOW_THRESHOLD } from './auth/recovery-codes.js'
export { counterAcceptable as passkeyCounterAcceptable } from './auth/passkeys.js'

export { registerAuthzHooks, getAuthzHooks } from './authz-hooks.js'
export type { AuthzHooks, AuthzCheckContext } from './authz-hooks.js'
export { registerAuthProvider, getAuthProviders, resetAuthProviders } from './auth-providers.js'
export type { AuthProvider } from './auth-providers.js'
export { registerSearchDriver, getSearchDriver, SearchUnavailableError, isSearchUnavailable } from './search-driver.js'
export type { SearchDriver, SearchHit, SimilarScope } from './search-driver.js'
export {
  registerEmailDriver, getEmailDriver, registerEmailDriverResolver, resolveTenantEmailDriver,
  registerEmailSuppressionCheck, resetEmailSuppressionForTests, unwrapEmailDriver, isEmailSuppressedError, EmailSuppressedError, EMAIL_SUPPRESSED_CODE,
  normaliseEmailAddress, sesHeadersFor,
} from './email-driver.js'
export type { EmailDriver, EmailMessage, EmailDriverContext, EmailDriverResolver, EmailKind, EmailSuppressionCheck, EmailSuppressionOptions } from './email-driver.js'
export { registerAIProviderFactory, getAIProviderFactory, resetAIProviderFactory } from './ai-provider.js'
export type {
  AIProvider, AIProviderConfig, AIStreamEvent, AIStreamDelta, AIStreamDone,
  AIToolDef, AIToolCallEvent, AIToolResultEvent, AIToolLoopDone, AIToolLoopEvent, AIToolExecution, AIToolLoopInput,
  AIConversationTurn,
} from './ai-provider.js'
export { registerCloudModules, getCloudModules, resetCloudModules } from './cloud-modules.js'
export { registerNarrowedKeyGate, getNarrowedKeyGate, resetNarrowedKeyGate, isNarrowedKey } from './api-key-narrowing.js'
export type { NarrowedKeyGate, NarrowedKeyRequest } from './api-key-narrowing.js'
export type { CloudMount } from './cloud-modules.js'
export { RESERVED_SUB_RE, ACCOUNT_SUB_PREFIX, ACCOUNT_SUB_RE, MAX_EXTERNAL_SUB_LENGTH, TOMBSTONE_SUB_PREFIX, TOMBSTONE_SUB_RE, isTombstoneSub, externalSubViolation, assertExternalSub } from './reserved-subs.js'
export type { ExternalSubViolation } from './reserved-subs.js'
export { initErrorTracking, bootErrorTracking, captureError, flushErrorTracking, errorTrackingEnabled, errorInLogArgs, pinoErrorCaptureHook, captureFastifyErrors, resetReportedErrorsForTests } from './error-tracking.js'
export type { ErrorTrackingOptions, ErrorContext, ErrorHookHost } from './error-tracking.js'
export { redactEvent, redactText, redactUrl } from './error-redact.js'
export type { RedactableEvent } from './error-redact.js'
export { readIntEnv } from './env-number.js'

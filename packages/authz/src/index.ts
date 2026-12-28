export { makeFga, fgaClient, fgaModelId, supplyResolvedFga, resetResolvedFgaForTests } from './client.js'
// DSL transform and canonical model comparison, shared by the server's guard and the drift check.
export { dslToModel, canonicalModel, modelsMatch } from './model.js'
// Store-binding decision table (pure, no IO).
export { decideStoreBinding, describeRefusal } from './store-binding.js'
export type { Witness, Candidate, StoreBindingOutcome, RefusalReason } from './store-binding.js'
// Store lookup by name, and the read-only resolution used by non-boot processes.
export { STORE_NAME, DUMMY_STORE_ID, listAllStores, searchByName, storeExists, resolveFgaReadOnly } from './store-lookup.js'
export type { FgaStoreSummary, NameSearch, ReadOnlyFgaResolution } from './store-lookup.js'
export { check, checkRelation, checkMemberAccess, filterAuthorized } from './check.js'
export { isTenantAdmin, requireTenantAdmin, requireTenantAdminOr404, isSpaceCreator, isApiKeyIssuer, isConnectionManager, requireConnectionManager, isRoleManager, requireRoleManager, isAuditReader, requireAuditReader, isBillingManager, requireBillingManager, isTenantMember } from './tenant-admin.js'
export type { CheckContext, MemberAccess } from './check.js'
export { writeTuples, deleteTuples, replaceTuples, deleteObjectTuples, readObjectTuples, readObjectTuplesPage, readUserTuplesByType, FGA_WRITE_CHUNK, isAlreadyConverged } from './tuples.js'
export type { TupleInput } from './tuples.js'
// Ambient authorization scope (see scope.ts).
export { runInAuthzScope, openAuthzScope, setAuthzRestriction, setAuthzApiKey, setAuthzMcpClient, currentAuthzScope, requireAuthzScope, resetAuthzScopeRequirement, authzScopeForCheck, SYSTEM_SCOPE } from './scope.js'
export type { AuthzScope } from './scope.js'
// Restriction applied by every primitive, and the evaluator that decides it.
export { registerAuthzRestrictionEvaluator, getAuthzRestrictionEvaluator, resetAuthzRestrictionEvaluator, restrictionAllows } from './restriction.js'
export type { AuthzRestrictionEvaluator } from './restriction.js'
// Reporting for degraded batch checks. A sink cannot change a verdict.
export { registerAuthzDegradationSink, resetAuthzDegradationSink, hasAuthzDegradationSink } from './degradation.js'
export type { AuthzDegradation, AuthzDegradationSink } from './degradation.js'
// Group id formula, shared by the membership sync and the store rebuild script.
export { groupFgaId, groupGrantee } from './group-id.js'

import type { ResourceRef } from '@wikistead/types'
import { authzScopeForCheck, type AuthzScope } from './scope.js'

// Credential restrictions (e.g. an API key limited to some spaces), ANDed into every authorization
// primitive. The hook and the refusal live here: if a request carries a restriction and no evaluator
// is registered, access is denied, so unregistering the evaluator never widens a key.
//
// This is a second layer. Some raw FGA calls bypass the primitives, so completeness relies on the
// allow-list of routes a restricted key may use.

/**
 * Decides whether a restricted principal may reach one resource. 'unresolvable' is distinct from
 * 'deny' but is never treated as allow.
 */
export type AuthzRestrictionEvaluator = (
  restriction: NonNullable<AuthzScope['restriction']>,
  resource: ResourceRef,
  scope: AuthzScope,
) => Promise<'allow' | 'deny' | 'unresolvable'>

let _evaluator: AuthzRestrictionEvaluator | null = null

export function registerAuthzRestrictionEvaluator(e: AuthzRestrictionEvaluator): void { _evaluator = e }
export function getAuthzRestrictionEvaluator(): AuthzRestrictionEvaluator | null { return _evaluator }
/** Test-only: registry state must not leak between suites. */
export function resetAuthzRestrictionEvaluator(): void { _evaluator = null }

// Tenant membership and admin checks are not subject to restrictions. They need no exemption here
// because isTenantMember and isTenantAdmin call fga.check directly.

/** True when the current scope permits reaching `resource`. Cheap when no restriction is set. */
export async function restrictionAllows(resource: ResourceRef): Promise<boolean> {
  const scope = authzScopeForCheck()
  const restriction = scope.restriction
  if (!restriction) return true
  const evaluate = _evaluator
  // Without an evaluator the restriction still applies: deny.
  if (!evaluate) return false
  const verdict = await evaluate(restriction, resource, scope)
  return verdict === 'allow'
}

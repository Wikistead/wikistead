// Extension point for authorization: hooks that `check()` in @wikistead/authz (and helpers built on
// it, such as filterAuthorized) calls around the FGA check.
//
// Only page/space capability checks go through these hooks. Tenant-admin gates, collab's
// checkMemberAccess, the public reader's checkRelation calls, listObjects and search candidate
// enumeration do not. A deny that must cover those belongs in the FGA model as a `but not`
// subtraction. Hooks must not call check() themselves (it would recurse). Use checkRelation.
//
// beforeCheck: undefined → continue to FGA; boolean → short-circuit.
// afterCheck:  undefined → use the FGA result; boolean → override.
import type { ResourceRef } from '@wikistead/types'

export interface AuthzCheckContext {
  user: string            // "user:alice" | "share_link:Y" | "user:anonymous"
  relation: string        // 'view' | 'edit' | 'manage' | 'viewer' | 'manager' ...
  resource: ResourceRef
  tenantId: string
}

export interface AuthzHooks {
  beforeCheck?: (ctx: AuthzCheckContext) => Promise<boolean | undefined>
  afterCheck?:  (ctx: AuthzCheckContext, fgaResult: boolean) => Promise<boolean | undefined>
}

let _hooks: AuthzHooks = {}

export function registerAuthzHooks(hooks: Partial<AuthzHooks>): void {
  _hooks = { ..._hooks, ...hooks }
}

export function getAuthzHooks(): Readonly<AuthzHooks> {
  return _hooks
}

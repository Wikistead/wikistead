import { AsyncLocalStorage } from 'node:async_hooks'

// Per-request authorization scope, carried in AsyncLocalStorage so restrictions such as "this key
// may only reach space S" apply inside check/filterAuthorized/checkRelation without threading an
// argument through every call site (where a forgotten one would fail open). A process can declare
// that scopes are required, after which an authz call outside a scope throws.
//
// `enterWith` is not used: its context does not propagate out of an async hook.
//
// This is not a completeness guarantee. Raw FGA calls bypass the primitives, and the route allow-list
// for restricted keys is the primary control.

/** What a scope carries. `restriction: null` means explicitly unrestricted. */
export interface AuthzScope {
  restriction: { spaces: ReadonlySet<string> } | null // set by authentication (see openAuthzScope)
  /** How to learn which space a page belongs to, when a restriction needs it. */
  spaceOfPage?: (pageId: string) => Promise<string | null>
  /**
   * The API key the request arrived on, if any. `enqueueAudit` reads it to attribute actions to the
   * key and not to its owner.
   */
  apiKeyId?: string
  /**
   * The OAuth client (connected app) the request arrived through, if any. Used for audit attribution
   * only, since the app acts with the user's own access.
   */
  mcpClientId?: string
}

/** Explicitly unrestricted scope for background work (sweeps, outbox drains, detached jobs). */
export const SYSTEM_SCOPE: AuthzScope = Object.freeze({ restriction: null })

const storage = new AsyncLocalStorage<AuthzScope>()
let required = false

/** Run `fn` with `scope` in effect for everything it awaits. */
export function runInAuthzScope<T>(scope: AuthzScope, fn: () => T): T {
  return storage.run(scope, fn)
}

/**
 * Open an empty, unrestricted scope around the rest of a request. Authentication fills it in later,
 * once it has looked up the credential.
 */
export function openAuthzScope(run: () => void): void {
  storage.run({ restriction: null }, run)
}

/**
 * Record what the current request is restricted to. Throws outside a scope, since the restriction
 * would otherwise be dropped.
 */
export function setAuthzRestriction(restriction: AuthzScope['restriction'], spaceOfPage?: AuthzScope['spaceOfPage']): void {
  const scope = storage.getStore()
  if (!scope) throw new Error('setAuthzRestriction outside an authorization scope — the outermost hook must open one first')
  scope.restriction = restriction
  if (spaceOfPage) scope.spaceOfPage = spaceOfPage
}

/** Record that this request arrived on an API key. Called by authentication. */
export function setAuthzApiKey(keyId: string): void {
  const scope = storage.getStore()
  if (!scope) throw new Error('setAuthzApiKey outside an authorization scope — the outermost hook must open one first')
  scope.apiKeyId = keyId
}

/**
 * Record that this request arrived through a connected app. A no-op outside a scope, since the
 * value never restricts access.
 */
export function setAuthzMcpClient(clientId: string): void {
  const scope = storage.getStore()
  if (scope) scope.mcpClientId = clientId
}

/** The scope in effect, or null outside one. */
export function currentAuthzScope(): AuthzScope | null {
  return storage.getStore() ?? null
}

/**
 * Declare that this process runs every authorization call inside a scope. Called from `main.ts`
 * and not from `buildApp()`, which tests and collab also use.
 */
export function requireAuthzScope(): void {
  required = true
}

/** Test-only: undo `requireAuthzScope()`. */
export function resetAuthzScopeRequirement(): void {
  required = false
}

/**
 * The scope an authorization primitive should use. Outside a scope this throws if the process
 * called `requireAuthzScope()`, and otherwise returns the unrestricted system scope.
 */
export function authzScopeForCheck(): AuthzScope {
  const scope = storage.getStore()
  if (scope) return scope
  if (required) {
    throw new Error(
      'authz call outside an authorization scope: this process declared requireAuthzScope(), so every ' +
      'check must run inside runInAuthzScope() — wrap the entry point rather than removing the declaration',
    )
  }
  return SYSTEM_SCOPE
}

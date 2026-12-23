// Whether this client's edits reach the server. A read-only connection looks synced while the server
// silently drops updates (a member who lost edit rights), so `authorizedScope` is checked too.
// Unlike `hasUnsyncedChanges` this only changes on connection events.

/** The provider's scope values that liveness reads. */
export type AuthorizedScope = 'read-write' | 'readonly' | undefined

export interface LivenessInputs {
  /** socket up */
  connected: boolean
  /** token accepted */
  authenticated: boolean
  /** granted by the server */
  authorizedScope: AuthorizedScope
  /** initial exchange done */
  synced: boolean
  /** Refused at `TENANT_MAX_OPEN_DOCS`. A slot must be freed. */
  atCapacity: boolean
  /** Refused by permissions (ACCESS_DENIED_REASON), e.g. after re-authorization. Reported `read-only`. */
  accessDenied?: boolean
}

export function isLive(s: LivenessInputs): boolean {
  return s.connected && s.authenticated && s.authorizedScope === 'read-write' && s.synced
}

/** `read-only` and `at-capacity` don't resolve by reconnecting. The rest are transient. */
export type NotLiveReason = 'connecting' | 'unauthenticated' | 'read-only' | 'syncing' | 'at-capacity'

export function notLiveReason(s: LivenessInputs): NotLiveReason | null {
  if (isLive(s)) return null
  // First: a capacity refusal keeps the socket open.
  if (s.atCapacity) return 'at-capacity'
  if (s.accessDenied) return 'read-only'
  if (!s.connected) return 'connecting'
  if (!s.authenticated) return 'unauthenticated'
  if (s.authorizedScope !== 'read-write') return 'read-only'
  return 'syncing'
}

// Tenant-wide cap and guest sub-cap. Consumers must handle both.
export const CAPACITY_REASONS: ReadonlySet<string> = new Set(['tenant_open_document_limit', 'tenant_guest_open_document_limit'])

// Mirrors apps/collab/src/authenticate.ts.
export const ACCESS_DENIED_REASON = 'access_denied'

// Guest capacity copy omits member-only remedies (as in useNotLiveToast.ts).
export function capacityNoticeBodyKey(isGuest: boolean): string {
  return isGuest ? 'collab.notSaving.atCapacityGuest' : 'collab.notSaving.atCapacity'
}

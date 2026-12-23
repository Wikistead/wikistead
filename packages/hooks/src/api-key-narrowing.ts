// Whether a narrowed API key may reach the route it is calling. With no gate registered there is no
// narrowing (narrowed keys cannot be created).
//
// The gate receives the registered route pattern so that `/pages/:id` matches.
export interface NarrowedKeyRequest {
  /**
   * Undefined means not narrowed by capability. An empty list means the key may reach nothing.
   * Do not default to `[]`.
   */
  capabilities?: readonly string[]
  method: string
  /** Fastify's `req.routeOptions.url`. */
  routePattern: string | undefined
  /** Null means not confined by space, and an empty set means confined to nothing. */
  spaces?: ReadonlySet<string> | null
  /**
   * Permission model version and, for v2, the resource-type matrix. The model is passed explicitly
   * because an empty matrix means "narrowed to nothing" and must never fall back to v1.
   */
  permissionModel?: 1 | 2
  permissions?: Readonly<Record<string, string>> | null
}

/**
 * Whether a key is narrowed in any dimension. Credential-minting routes such as
 * `POST /auth/collab-token` refuse narrowed keys, because the minted token carries the owner's full
 * identity. Any new narrowing dimension must be added here, or such keys fail open.
 */
export function isNarrowedKey(key: {
  capabilities?: readonly string[] | null
  spaces?: ReadonlySet<string> | readonly string[] | null
  permissions?: Readonly<Record<string, string>> | null
}): boolean {
  return key.capabilities != null || key.spaces != null || key.permissions != null
}

/** True when the request is allowed. Unknown routes must return false. */
export type NarrowedKeyGate = (req: NarrowedKeyRequest) => boolean

let _gate: NarrowedKeyGate | null = null

export function registerNarrowedKeyGate(gate: NarrowedKeyGate): void {
  _gate = gate
}

export function getNarrowedKeyGate(): NarrowedKeyGate | null {
  return _gate
}

/** Test-only: restore the default (no narrowing). */
export function resetNarrowedKeyGate(): void {
  _gate = null
}

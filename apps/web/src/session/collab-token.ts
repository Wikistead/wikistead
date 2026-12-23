// A member's collab credential, renewed on demand (it lives five minutes). Kept out of React state:
// the editor's collab effect is keyed on it, and re-running it destroys the Y.Doc and unsynced edits.
import { needsRenewal } from "./guest-session";

export interface CollabTokenSource {
  /** Ref-stable. Handed to the collaboration provider, called on every connection. */
  get: () => Promise<string>;
  /** Adopt a token minted elsewhere (the bootstrap probe already fetched one). */
  set: (token: string) => void;
  /** Forget it, so a socket opened after sign-out cannot present the previous user's credential. */
  clear: () => void;
}

/**
 * @param mint asks the server for a new token, returning `null` when it could not.
 * @param fixed a credential that cannot be renewed (the dev-token bypass).
 */
export function makeCollabTokenSource(mint: () => Promise<string | null>, fixed?: string): CollabTokenSource {
  let held = fixed ?? "";
  let inFlight: Promise<void> | null = null;

  return {
    get: async () => {
      // The dev bypass token is the credential, so there is nothing to renew.
      if (fixed && held === fixed) return held;
      if (held && !needsRenewal(held)) return held;
      // One renewal at a time, so two connections opening together do not each mint a token.
      inFlight ??= (async () => {
        const fresh = await mint().catch(() => null);
        // Keep the current token when the mint fails. Throwing would reach the provider's
        // permissionDeniedHandler, which disables reconnection. Let the server reject the old token
        // and the next reconnect try again.
        if (fresh) held = fresh;
      })().finally(() => { inFlight = null; });
      await inFlight;
      return held;
    },
    set: (token) => { held = token; },
    clear: () => { held = ""; },
  };
}

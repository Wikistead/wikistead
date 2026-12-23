// A guest's session token, used by the collab socket and every HTTP call. It lives five minutes.
// Kept out of React state, because re-running the editor's effects would destroy the Y.Doc, caret
// and undo history. getToken() must not throw: that would reach the provider's
// `permissionDeniedHandler`, which disables reconnection.
import { fetchGuestToken, refreshGuestToken, type GuestToken } from "../data/apiClient";

/**
 * Why the session is over, after any recovery was tried: `unauthorized` when the server refused the token
 * or the link now asks for its password again, `gone` when the link is revoked, expired or unknown. The
 * server's `session_ended` refusal is not one of these: re-entering with the live token continues it.
 */
export type SessionEnd = "unauthorized" | "gone";

/**
 * Seconds left on a token, from its `exp` claim (not verified). Reading the token instead of a timer
 * stays correct after the tab sleeps. An unreadable token counts as expired.
 */
export function secondsLeft(token: string, nowMs: number = Date.now()): number {
  const part = token.split(".")[1];
  if (!part) return 0;
  try {
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    if (typeof exp !== "number") return 0;
    return exp - Math.floor(nowMs / 1000);
  } catch {
    return 0;
  }
}

/**
 * Whether to renew. Checked lazily at connection time (no timer). The margin covers a
 * connection and its first requests.
 */
export const RENEW_MARGIN_SECONDS = 60;

/**
 * Backoff before reconnecting. Bounded: when the list runs out, retries stop and the banner keeps
 * saying edits are not saved.
 */
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
export function needsRenewal(token: string, nowMs?: number): boolean {
  return secondsLeft(token, nowMs) <= RENEW_MARGIN_SECONDS;
}

/** How the session waits. Injectable for tests. */
export type Schedule = (fn: () => void, ms: number) => void;

export interface GuestSession {
  /** Ref-stable. Handed to the collaboration provider, called on every connection. */
  getToken: () => Promise<string>;
  /** The current value, for one HTTP request. Never stored in React state. */
  current: () => string;
  /** Non-null once the session cannot be continued at all. */
  ended: () => SessionEnd | null;
  /**
   * Register the reconnect callback (`null` clears it). The provider does not reconnect on its own
   * after a rejected token, so this retries and keeps the backoff across provider rebuilds.
   */
  onReconnect: (fn: (() => void) | null) => void;
  /** Retries left before the session stops. For tests and the banner. */
  retriesLeft: () => number;
}

/**
 * Hold one guest session's credential and keep it alive. `onMinted` reports a changed capability or
 * document name. It does not carry the token, which must stay out of the React tree.
 */
export function makeGuestSession(
  linkId: string,
  initial: GuestToken,
  onMinted?: (minted: GuestToken) => void,
  schedule: Schedule = (fn, ms) => { setTimeout(fn, ms); },
): GuestSession {
  let token = initial.token;
  let end: SessionEnd | null = null;
  let inFlight: Promise<void> | null = null;
  let reconnect: (() => void) | null = null;
  let attempt = 0;
  let waiting = false;

  // One retry at a time, never after the session ends, no wrap-around.
  const scheduleRetry = () => {
    if (waiting || end) return;
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    attempt += 1;
    waiting = true;
    schedule(() => {
      waiting = false;
      if (!end) reconnect?.();
    }, delay);
  };

  const adopt = (minted: GuestToken) => {
    token = minted.token;
    attempt = 0; // a successful renewal resets the backoff

    // The capability can change (a link narrowed), and the host decides what to do. The token is not passed.
    onMinted?.(minted);
  };

  const renew = async (): Promise<void> => {
    const outcome = await refreshGuestToken(linkId, token);
    if (outcome.kind === "renewed") { adopt(outcome.minted); return; }
    // Keep the old token (the server will reject it) and retry after the delay, since nothing else
    // will open a new connection.
    if (outcome.kind === "retry") { scheduleRetry(); return; }
    if (outcome.kind === "ended") { end = outcome.why; return; }
    // `reenter`: the twelve-hour ceiling. Exchanging with the still-live token keeps the same
    // pseudonym, so page history stays attributed to one name.
    const again = await fetchGuestToken(linkId, undefined, token);
    if (again === "password_required") { end = "unauthorized"; return; } // the link asks for the password again
    // "unavailable" (e.g. a rolling restart) is retried like the rate limit. It does not mean revoked.
    if (again === "rate_limited" || again === "unavailable") { scheduleRetry(); return; }
    // `null` means 404: the link is revoked, expired, or unknown. The session ends.
    if (again === null) { end = "gone"; return; }
    adopt(again);
  };

  return {
    getToken: async () => {
      // Never throws (see the header).
      if (!end && needsRenewal(token)) {
        // One renewal at a time, so two connections opening together do not each mint a token.
        inFlight ??= renew().finally(() => { inFlight = null; });
        await inFlight;
      }
      return token;
    },
    current: () => token,
    ended: () => end,
    onReconnect: (fn) => { reconnect = fn; },
    retriesLeft: () => Math.max(0, RETRY_DELAYS_MS.length - attempt),
  };
}

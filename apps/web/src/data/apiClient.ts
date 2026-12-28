// Authenticated fetch wrapper. The server takes the tenant from the Host header, so callers only supply a
// bearer. Same-origin "/api" by default so the BFF session cookie is sent.
const API_URL = (import.meta as any).env?.VITE_API_URL ?? "/api";

// For server-served assets (e.g. space icons). A bare path would get the SPA's index.html.
export const assetUrl = (path: string) => `${API_URL}${path}`;

export class ApiError extends Error {
  // From the error body. An entitlement denial is 403 `<feature>_not_entitled` and may offer an upgrade.
  // An authz denial is a 404 and never does (see disclosureKindFromError).
  code?: string;
  upgrade?: boolean;
  // `still_covered`: what else still grants the capability.
  coveredBy?: string[];
  // `confirm_required`: the only sign-in method that would remain.
  remainingKind?: string;
  // `members_stranded`: members who would lose their only sign-in method.
  strandedSubs?: string[];
  // Which check raised a `confirm_required` (e.g. 'sso_exempt'), so the dialog can word it.
  floor?: string;
  // `seat_floor` from `POST /billing/seats`, so the dialog can say "remove N more".
  activeMemberCount?: number;
  mustRemove?: number;
  // `above_ceiling` from `PATCH /admin/revision-retention`.
  ceiling?: number;
  constructor(public status: number, public path: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

// Build an ApiError from a status and parsed error body. A non-object body (e.g. an HTML error page)
// gets a generic message.
export function apiErrorFrom(status: number, path: string, body: unknown): ApiError {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const message = typeof b.message === "string" && b.message ? b.message : `API ${status} for ${path}`;
  const err = new ApiError(status, path, message);
  if (typeof b.code === "string") err.code = b.code;
  if (b.upgrade === true) err.upgrade = true;
  if (Array.isArray(b.coveredBy) && b.coveredBy.every((v) => typeof v === "string")) err.coveredBy = b.coveredBy as string[];
  if (typeof b.remainingKind === "string") err.remainingKind = b.remainingKind;
  if (Array.isArray(b.strandedSubs) && b.strandedSubs.every((v) => typeof v === "string")) err.strandedSubs = b.strandedSubs as string[];
  if (typeof b.floor === "string") err.floor = b.floor;
  if (typeof b.activeMemberCount === "number") err.activeMemberCount = b.activeMemberCount;
  if (typeof b.mustRemove === "number") err.mustRemove = b.mustRemove;
  if (typeof b.ceiling === "number") err.ceiling = b.ceiling;
  return err;
}

/** The server's code for a write refused during a workspace's removal grace. */
export const WORKSPACE_REMOVAL_PENDING = "workspace_removal_pending";
/** Fired on `window` when such a write is refused, and the banner listens for it. */
export const WORKSPACE_FROZEN_EVENT = "wks:workspace-removal-pending";
function announceWorkspaceFrozen(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(WORKSPACE_FROZEN_EVENT));
}

/** The server's code for a member whose seat the plan has paused. */
export const MEMBER_DEACTIVATED = "member_deactivated";
/** Fired on `window` on such a refusal. SessionProvider then shows the paused screen. */
export const SEAT_PAUSED_EVENT = "wks:seat-paused";

/**
 * A bearer string, or a getter for the current one. Guest tokens are renewed in the background, and the
 * editor rebuilds when its credential changes identity, so guests pass a stable getter.
 */
export type Bearer = string | (() => string);

/** The bearer's current value, for callers that build a `fetch` by hand. */
export const bearerValue = (b: Bearer): string => (typeof b === "function" ? b() : b);

export async function apiFetch<T = unknown>(
  path: string,
  bearer: Bearer,
  init: RequestInit = {},
  // Receives the Response of a successful call, for callers that need a header (e.g. X-Retention-Limited).
  observe?: (res: Response) => void,
): Promise<T | null> {
  const token = bearerValue(bearer);
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    credentials: "include", // send the BFF session cookie (same-origin)
    headers: {
      // Fastify rejects an empty body declared as JSON (FST_ERR_CTP_EMPTY_JSON_BODY).
      ...(init.body != null ? { "content-type": "application/json" } : {}),
      // Browser members use the cookie. The bearer is for guests and programmatic callers.
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON error body */
    }
    const failure = apiErrorFrom(res.status, path, body);
    // 423 during a workspace's removal grace: tell the banner, and still throw.
    if (failure.status === 423 && failure.code === WORKSPACE_REMOVAL_PENDING) announceWorkspaceFrozen();
    if (failure.status === 403 && failure.code === MEMBER_DEACTIVATED && typeof window !== "undefined") window.dispatchEvent(new Event(SEAT_PAUSED_EVENT));
    throw failure;
  }
  observe?.(res);
  return res.status === 204 ? null : ((await res.json()) as T);
}

export interface GuestToken {
  token: string;
  docName: string;
  capability: "view" | "edit";
  readOnly: boolean;
}

// Exchanging a share link for a guest token. null means a dead link (404, the same for missing, revoked
// or expired). "unavailable" covers transient failures, so a redeploy does not look like a dead link.
export type GuestTokenResult = GuestToken | "password_required" | "rate_limited" | "unavailable" | null;

// Renews a guest token without counting a visit. The server re-checks the link each time, so revocation
// takes effect at once.
export type RefreshOutcome =
  | { kind: "renewed"; minted: GuestToken }
  | { kind: "retry" }                      // 429 or a transient failure
  | { kind: "reenter" }                    // 401 session_ended (the session ceiling). Re-entering continues it
  | { kind: "ended"; why: "unauthorized" | "gone" };

export async function refreshGuestToken(linkId: string, token: string): Promise<RefreshOutcome> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}/public/share-links/${encodeURIComponent(linkId)}/token/refresh`, {
      method: "POST",
      credentials: "include",
      headers: { authorization: `Bearer ${token}` },
    });
  } catch {
    return { kind: "retry" }; // network failure
  }
  if (res.ok) {
    // A truncated 200 body rejects. Treat it as transient instead of throwing.
    try {
      return { kind: "renewed", minted: (await res.json()) as GuestToken };
    } catch {
      return { kind: "retry" };
    }
  }
  if (res.status === 429) return { kind: "retry" };
  if (res.status === 401) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    // `session_ended` is the twelve-hour ceiling, which re-entering continues. Any other 401 is final.
    return body.error === "session_ended" ? { kind: "reenter" } : { kind: "ended", why: "unauthorized" };
  }
  if (res.status === 404) return { kind: "ended", why: "gone" };
  // Only 401 and 404 are terminal, and anything else (502, gateway timeout) is transient.
  return { kind: "retry" };
}

/**
 * Exchange a share link for a token.
 *
 * `carrying` is a token the visitor still holds. Sending it keeps their pseudonym across the twelve-hour
 * ceiling. Without it they become a new person and lose attribution of earlier edits.
 */
export async function fetchGuestToken(linkId: string, password?: string, carrying?: string): Promise<GuestTokenResult> {
  let res: Response
  try {
    res = await fetch(`${API_URL}/public/share-links/${encodeURIComponent(linkId)}/token`, {
      method: "POST",
      credentials: "include",
      headers: {
        ...(password !== undefined ? { "content-type": "application/json" } : {}),
        ...(carrying ? { authorization: `Bearer ${carrying}` } : {}),
      },
      body: password !== undefined ? JSON.stringify({ password }) : undefined,
    })
  } catch {
    // Network failure. Uncaught, the page would stay on its loading skeleton.
    return "unavailable"
  }
  if (res.status === 401) return "password_required";
  if (res.status === 429) return "rate_limited";
  // Only 404 means a dead link. Other failures (502, gateway timeout) are transient.
  if (res.status === 404) return null;
  if (!res.ok) return "unavailable";
  try {
    return (await res.json()) as GuestToken;
  } catch {
    // A 200 whose body is cut off mid-stream rejects here.
    return "unavailable";
  }
}

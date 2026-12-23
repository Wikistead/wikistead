// Client-side move to the workspace's canonical host (the server's 301 never runs for the SPA).
// Guards: a reachability probe, at most one move per tab per origin, and top-level only. Only member
// routes and the sign-in screen call this, replaying path, query and hash.

const MARKER_KEY = "wks.canonicalMoved";
export const PROBE_TIMEOUT_MS = 3000;

type Loc = Pick<Location, "origin" | "protocol" | "hostname" | "pathname" | "search" | "hash">;

// Development and loopback hosts never move.
function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * The address to move to, or null to stay (nothing announced, not a plain https origin, already
 * there, or a local host). Only the origin of the announced value is used.
 */
export function moveTarget(canonicalOrigin: string | null | undefined, loc: Loc): string | null {
  if (!canonicalOrigin || isLocalHost(loc.hostname)) return null;
  let to: URL;
  try {
    to = new URL(canonicalOrigin);
  } catch {
    return null;
  }
  if (to.protocol !== "https:" || to.origin === loc.origin) return null;
  return to.origin + loc.pathname + loc.search + loc.hash;
}

function markerSet(): boolean {
  try {
    return window.sessionStorage.getItem(MARKER_KEY) !== null;
  } catch {
    return true; // without storage there is no loop guard, so never move
  }
}

function setMarker(): boolean {
  try {
    window.sessionStorage.setItem(MARKER_KEY, "1");
    return true;
  } catch {
    return false;
  }
}

// One HTTPS request to the origin's root. `no-cors` makes the response opaque, so this only detects
// failures below HTTP (TLS, connection refused, DNS, timeout), which is the case it guards against.
async function probe(origin: string): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
  try {
    await fetch(origin + "/", { mode: "no-cors", cache: "no-store", credentials: "omit", signal: ctl.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Move to the canonical host if every guard allows it. `stillEligible` is checked again after the
 * probe (up to three seconds, during which the user may have started typing).
 */
export async function moveToCanonical(
  canonicalOrigin: string | null | undefined,
  stillEligible: () => boolean = () => true,
): Promise<boolean> {
  const target = moveTarget(canonicalOrigin, window.location);
  if (target === null || window.top !== window || markerSet()) return false;
  if (!(await probe(new URL(target).origin))) return false;
  if (!stillEligible() || markerSet() || !setMarker()) return false;
  window.location.replace(target);
  return true;
}

// Member routes decide once per page load from the bootstrap /auth/me value, so a later refresh never
// moves a live session and in-app navigation reuses the first answer.
let bootstrapDecision: Promise<boolean> | null = null;
let settledStay = false;

/** True when this page load is being moved away (the caller keeps its loader up), false to render here. */
export function decideMemberMove(canonicalOrigin: string | null | undefined): Promise<boolean> {
  bootstrapDecision ??= moveToCanonical(canonicalOrigin).then((moving) => {
    if (!moving) settledStay = true;
    return moving;
  });
  return bootstrapDecision;
}

/**
 * Synchronous: should a member route hold its loader for the decision? False when there is nothing to
 * decide (no announcement, already on it, a local host, an embed) and once the decision was "stay".
 */
export function memberMoveUndecided(canonicalOrigin: string | null | undefined): boolean {
  return !settledStay && moveTarget(canonicalOrigin, window.location) !== null && window.top === window;
}

export function resetCanonicalMoveForTests(): void {
  bootstrapDecision = null;
  settledStay = false;
}

import { useEffect, useState } from "react";
import { apiFetch } from "../data/apiClient";

// Re-authentication at the account issuer (the `issuer` proof). The browser leaves and returns with
// `?reauth=ok|failed`. sessionStorage records which screen started the trip, and only that one consumes
// the result. The server holds the grant.

const KEY = "wks.issuerReauth";

interface Pending { screen: string; saved: string }

function readPending(): Pending | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Pending | null;
    return v && typeof v.screen === "string" && typeof v.saved === "string" ? v : null;
  } catch {
    return null;
  }
}

/** Reads the `?reauth=` marker and removes it from the address bar. */
function takeMarker(): "ok" | "failed" | null {
  const url = new URL(window.location.href);
  const v = url.searchParams.get("reauth");
  if (v !== "ok" && v !== "failed") return null;
  url.searchParams.delete("reauth");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  return v;
}

let marker: "ok" | "failed" | null | undefined;

export interface IssuerReauth {
  /** Returned from the issuer with a grant. */
  proved: boolean;
  /** Returned from the issuer without a grant. */
  failed: boolean;
  /** State saved before leaving ("" when none). */
  saved: string;
  starting: boolean;
  /** Redirects to the issuer. `saved` is returned on the way back. Resolves false if the start fails. */
  start: (saved?: string) => Promise<boolean>;
  /** Clears the result once the grant has been used or refused. */
  clear: () => void;
}

export function useIssuerReauth(screen: string): IssuerReauth {
  const [state, setState] = useState<{ proved: boolean; failed: boolean; saved: string }>({ proved: false, failed: false, saved: "" });
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    // The first screen to mount reads the marker once per page load.
    if (marker === undefined) marker = takeMarker();
    const pending = readPending();
    if (!marker || !pending || pending.screen !== screen) return;
    sessionStorage.removeItem(KEY);
    setState({ proved: marker === "ok", failed: marker === "failed", saved: pending.saved });
    marker = null;
  }, [screen]);

  const start = async (saved = "") => {
    setStarting(true);
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ screen, saved } satisfies Pending));
      // No bearer token: the trip is bound to the session cookie.
      const r = await apiFetch<{ url: string }>("/auth/reauth/start", "", {
        method: "POST", body: JSON.stringify({ returnTo: window.location.pathname }),
      });
      if (!r?.url) throw new Error("no url");
      window.location.assign(r.url);
      return true;
    } catch {
      sessionStorage.removeItem(KEY);
      setStarting(false);
      return false;
    }
  };

  return { ...state, starting, start, clear: () => setState({ proved: false, failed: false, saved: "" }) };
}

/** Test helper: forgets the marker from an earlier page load. */
export function resetIssuerReauthForTests(): void {
  marker = undefined;
}

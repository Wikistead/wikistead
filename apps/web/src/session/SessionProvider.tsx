import { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense, type ReactNode } from "react";
import i18n from "i18next";
import type { EditorUser } from "../editor/Editor";
import { notify } from "../ui/toast";
import { apiFetch, assetUrl, SEAT_PAUSED_EVENT } from "../data/apiClient";
import { shortPrincipalId } from "../ui/principal-label";
import { colorFromString } from "../ui/avatar";
import { makeCollabTokenSource, type CollabTokenSource } from "./collab-token";
import { clearAllRecentPages } from "../search/commands";
import { clearAllLastPages } from "../app/last-page";
import { isServerFaultError } from "../app/serverFault";
import { takeEarlyMe } from "./early-me";
// Lazy: the hold pulls in the auth-card chrome and i18n bootstrap, which nothing else here needs.
const AccountDeletionHold = lazy(() => import("./AccountDeletionHold").then((m) => ({ default: m.AccountDeletionHold })));
const SeatPaused = lazy(() => import("./SeatPaused").then((m) => ({ default: m.SeatPaused })));

// Uploaded avatars are relative API paths that need the API base, while OIDC pictures are absolute URLs.
const normPicture = (p: string | null | undefined): string | null =>
  p ? (p.startsWith("/") ? assetUrl(p) : p) : null;

// Auth modes: dev (VITE_DEV_TOKEN, used for API and collab, no login screen) or real (BFF cookie).
// "unavailable" means /auth/me failed, which says nothing about being signed in, so it must not fall
// back to the sign-in screen. See isServerFaultError.
export type AuthStatus = "loading" | "authed" | "anon" | "unavailable";

export interface Session {
  status: AuthStatus;
  token: string; // Bearer for apiFetch (dev-token) or "" (cookie member)
  /**
   * The collab credential as a ref-stable getter, renewed on demand. The token lives five minutes,
   * so a stored string would go stale on reconnect. It is not React state because the editor's
   * collab effect is keyed on it, and re-running that effect destroys the Y.Doc and unsynced edits.
   */
  getCollabToken: () => Promise<string>;
  tenantId: string;
  // The tenant's canonical origin (verified custom domain), or null. Share links are built on it,
  // falling back to `location.origin`.
  canonicalOrigin: string | null;
  sub: string | null;
  // True while the dev-token god-mode identity is active. A real cookie session always wins over
  // the bypass, and the header shows a dev badge while this is set.
  devMode: boolean;
  // UI-convenience flag (tenant#admin) for menu/route gating only. It is no security
  // boundary, and every admin action re-checks tenant#admin server-side.
  isAdmin: boolean;
  // Peer-visible identity for the header avatar and collab cursor. Never includes email.
  displayName: string | null;
  picture: string | null;
  user: EditorUser; // presence identity (name + deterministic colour + picture)
  logout: () => Promise<void>;
  // Re-fetch /auth/me so a just-saved account-settings change shows without a reload.
  refresh: () => Promise<void>;
  // Re-runs the bootstrap probe, for the "unavailable" screen's retry button. `refresh` assumes an
  // established session and would do nothing there.
  retryAuth: () => void;
}

const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error("useSession must be used within <SessionProvider>");
  return ctx;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const env = (import.meta as any).env ?? {};
  // VITE_DEV_TOKEN_DISABLE=1 turns the bypass off from .env.local, since .env.development wins over
  // .env.local for the same var. An empty string counts as unset.
  const devToken: string | undefined =
    env.VITE_DEV_TOKEN_DISABLE === "1" ? undefined : env.VITE_DEV_TOKEN || undefined;
  // The build-time tenant is only a fallback for the dev bypass. A real session uses the tenant the
  // server resolved from the Host, because collab rejects a room whose tenant differs from the token's.
  const envTenant: string = env.VITE_TENANT ?? "tenant_dev";
  const [tenantId, setTenantId] = useState<string>(envTenant);
  const [canonicalOrigin, setCanonicalOrigin] = useState<string | null>(null);

  const [status, setStatus] = useState<AuthStatus>(devToken ? "authed" : "loading");
  const [sub, setSub] = useState<string | null>(devToken ? "dev-user" : null);
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [picture, setPicture] = useState<string | null>(null);
  // dev-token is god-mode (tenant admin) to match the server's dev bypass.
  const [isAdmin, setIsAdmin] = useState<boolean>(!!devToken);
  // Kept outside React, see `collab-token.ts`.
  const collabRef = useRef<CollabTokenSource | null>(null);
  collabRef.current ??= makeCollabTokenSource(
    async () => (await apiFetch<{ token: string }>("/auth/collab-token", "", { method: "POST" }))?.token ?? null,
    devToken,
  );
  const collab = collabRef.current;

  // God-mode is provisional: the probe below switches to a real cookie session if one exists.
  // Until then the dev token renders immediately, with no loading flash.
  const [devMode, setDevMode] = useState<boolean>(!!devToken);
  // Set while the user's own account deletion is pending. The app is not mounted until they choose.
  const [deletionScheduledFor, setDeletionScheduledFor] = useState<string | null>(null);
  // Set while the plan has paused this member's seat, from /auth/me or from any refused request.
  const [seatPaused, setSeatPaused] = useState(false);
  const signedIn = status === "authed";
  useEffect(() => {
    // Not while signed out: the sign-in form shows the same refusal itself.
    if (!signedIn) return;
    const onPaused = () => setSeatPaused(true);
    window.addEventListener(SEAT_PAUSED_EVENT, onPaused);
    return () => window.removeEventListener(SEAT_PAUSED_EVENT, onPaused);
  }, [signedIn]);

  // Bumping this re-runs the bootstrap effect. `retryAuth` also sets `status` to "loading" right away.
  const [bootAttempt, setBootAttempt] = useState(0);
  const retryAuth = useCallback(() => {
    setStatus("loading");
    setBootAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Fetch the dev user's display name from /auth/me so the header matches member management.
    const resolveGodModeIdentity = async () => {
      if (!devToken) return;
      try {
        const dev = await apiFetch<{ displayName?: string | null; picture?: string | null }>("/auth/me", devToken);
        if (!cancelled && dev) {
          setDisplayName(dev.displayName ?? null);
          setPicture(normPicture(dev.picture));
        }
      } catch { /* keep the sub fallback on a transient error */ }
    };
    void (async () => {
      try {
        // Cookie only. With a dev token this checks for a real session, which must win over the
        // bypass. Without one it decides authed vs anon.
        type Me = { sub: string; tenantId?: string; canonicalOrigin?: string | null; isAdmin?: boolean; displayName?: string | null; picture?: string | null; deletionScheduledFor?: string | null; deactivated?: boolean };
        // Adopt the probe main.tsx already sent before the first render, if any.
        const me = await (takeEarlyMe<Me | null>() ?? apiFetch<Me>("/auth/me", "")); // cookie
        if (cancelled) return;
        if (!me) {
          if (!devToken) { setStatus("anon"); return; }
          await resolveGodModeIdentity();
          return; // stay in god-mode (a real cookie session still takes over when it exists)
        }
        setSub(me.sub);
        if (me.tenantId) setTenantId(me.tenantId);
        setCanonicalOrigin(me.canonicalOrigin ?? null);
        setIsAdmin(!!me.isAdmin);
        setDisplayName(me.displayName ?? null);
        setPicture(normPicture(me.picture));
        setDeletionScheduledFor(me.deletionScheduledFor ?? null);
        setSeatPaused(me.deactivated === true);
        if (me.deletionScheduledFor || me.deactivated) {
          // Held: the server refuses everything outside the hold's own screen.
          setDevMode(false);
          setStatus("authed");
          return;
        }
        const ct = await apiFetch<{ token: string }>("/auth/collab-token", "", { method: "POST" });
        if (cancelled) return;
        collab.set(ct?.token ?? "");
        setDevMode(false); // the real session owns the identity from here on
        setStatus("authed");
      } catch (err) {
        if (cancelled) return;
        if (!devToken) {
          // A 401 means not signed in. A 500 or network failure means unknown, so show the
          // "unavailable" screen instead of asking for credentials.
          setStatus(isServerFaultError(err) ? "unavailable" : "anon");
          return;
        }
        await resolveGodModeIdentity(); // 401 (or any failure) with a dev token = plain god-mode
      }
    })();
    return () => { cancelled = true; };
  }, [devToken, bootAttempt]);

  // Presence identity: colour is seeded from the stable `sub` so it is the same across reloads and
  // peers, and the name is the display name.
  const user = useMemo<EditorUser>(() => {
    const seed = sub ?? "anon";
    // Other people see this on the collab cursor, so use a short id instead of the full `sub`.
    return { name: displayName ?? (sub ? shortPrincipalId(sub) : "anon"), color: colorFromString(seed), picture, seed };
  }, [sub, displayName, picture]);

  const logout = async () => {
    try {
      await apiFetch("/auth/logout", "", { method: "POST" });
    } catch (err) {
      // A 401 means the session is already gone. Anything else may leave the cookie session alive, so
      // the screen must not look signed out.
      if ((err as { status?: number }).status !== 401) {
        notify.error(i18n.t("toast.signOutFailed"), {
          id: "sign-out-failed",
          action: { label: i18n.t("sidebar.retry"), onClick: () => void logout() },
        });
        return;
      }
    }
    setStatus("anon");
    setSub(null);
    setDisplayName(null);
    setPicture(null);
    setIsAdmin(false);
    setDeletionScheduledFor(null);
    setSeatPaused(false);
    // Drop the credential so a socket opened after sign-out cannot reuse it.
    collab.clear();
    // Recent pages are per-user history, so clear them on a shared device.
    clearAllRecentPages();
    // Same for the last page "/" reopens.
    clearAllLastPages();
  };

  const refresh = useCallback(async () => {
    try {
      // Once a real session owns the identity, refresh must not fall back to the dev bearer.
      const me = await apiFetch<{ displayName?: string | null; picture?: string | null }>("/auth/me", devMode ? devToken ?? "" : "");
      if (!me) return;
      setDisplayName(me.displayName ?? null);
      setPicture(normPicture(me.picture));
    } catch { /* keep the current identity on a transient error */ }
  }, [devToken, devMode]);

  const value: Session = {
    status,
    // The dev bearer is used only while god-mode is active. A real session uses the cookie.
    token: devMode ? devToken ?? "" : "",
    getCollabToken: collab.get,
    tenantId,
    canonicalOrigin,
    sub,
    devMode,
    isAdmin,
    displayName,
    picture,
    user,
    logout,
    refresh,
    retryAuth,
  };
  if (deletionScheduledFor && status === "authed") {
    return (
      <SessionContext.Provider value={value}>
        <Suspense fallback={null}>
          <AccountDeletionHold
            scheduledFor={deletionScheduledFor}
            onKept={() => { setDeletionScheduledFor(null); retryAuth(); }}
            onSignOut={logout}
          />
        </Suspense>
      </SessionContext.Provider>
    );
  }
  if (seatPaused && status === "authed") {
    return (
      <SessionContext.Provider value={value}>
        <Suspense fallback={null}>
          <SeatPaused onSignOut={logout} />
        </Suspense>
      </SessionContext.Provider>
    );
  }
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Building2, CircleUserRound, KeyRound, Loader2 } from "lucide-react";
import { AuthCard, OrDivider } from "./AuthCard";
import { safeReturnTo } from "../data/return-to";
import { useBranding, type LoginConnection } from "../data/queries";
export type { LoginConnection };
import { FALLBACK_PRODUCT_NAME } from "./product-name";
import { assetUrl } from "../data/apiClient";
import { Button } from "../ui/Button";
import { NoticeBand } from "../ui/NoticeBand";
import { LoadFailed } from "../ui/LoadFailed";
import { ProviderMark } from "./ProviderMark";
import { LocalLoginForm } from "./LocalLoginForm";
import { moveToCanonical } from "../session/canonical-move";
import { LoadingRows } from "../ui/Skeleton";

// The sign-in screen. A branded card that starts sign-in as a top-level navigation to /auth/login. The auth
// callback redirects failures to /login?error=<kind>, which is shown here. `access` stays vague so IdP
// subjects cannot be enumerated. The available methods come from the public login-options endpoint.
// Display names for preset providers. A preset not listed here still renders, using its label.
const PRESET_LABELS: Record<string, string> = { google: "Google", github: "GitHub", microsoft: "Microsoft" };
// Loading and failed fetches draw no buttons. Guessing `["oidc"]` would show a dead-end button on a
// password-only tenant (`/auth/login` with no connection returns a raw 404), so a failure shows a retry instead.
type LoginOptionsState =
  | { status: "pending" }
  | { status: "error"; retry: () => void }
  // No workspace at this address. That is a definite answer, so there is nothing to retry.
  | { status: "missing"; accountHomeUrl: string | null }
  | { status: "success"; methods: string[]; connections?: LoginConnection[]; canonicalOrigin: string | null; accountHomeUrl: string | null; mailOff: boolean };
/** The server's code for a host that names no workspace (apps/server routes/auth.ts `workspaceNotFound`). */
export const WORKSPACE_NOT_FOUND = "workspace_not_found";

export function useLoginOptions(): LoginOptionsState {
  const q = useQuery({
    queryKey: ["login-options"],
    queryFn: async () => {
      const r = await fetch(assetUrl("/auth/login-options"));
      if (!r.ok) {
        const body = r.status === 404 ? await r.json().catch(() => null) as { code?: unknown; accountHomeUrl?: unknown } | null : null;
        if (body?.code === WORKSPACE_NOT_FOUND) return { missing: true as const, accountHomeUrl: body.accountHomeUrl };
        throw new Error(`login-options: ${r.status}`);
      }
      return r.json() as Promise<{ missing?: undefined; methods?: string[]; connections?: LoginConnection[]; canonicalOrigin?: string | null; accountHomeUrl?: string | null; mail?: boolean }>;
    },
    staleTime: 60_000,
  });
  if (q.isPending) return { status: "pending" };
  if (q.isError) return { status: "error", retry: () => { void q.refetch(); } };
  if (q.data.missing) return { status: "missing", accountHomeUrl: safeAccountHomeUrl(q.data.accountHomeUrl) };
  // A server with no `methods` field degrades to the plain OIDC button.
  return {
    status: "success",
    methods: q.data.methods ?? ["oidc"],
    connections: q.data.connections,
    // Absent on older servers: no canonical move.
    canonicalOrigin: q.data.canonicalOrigin ?? null,
    // Absent on older servers and self-hosted deployments: no link.
    accountHomeUrl: safeAccountHomeUrl(q.data.accountHomeUrl),
    // Sent only as `false`, when the server cannot send mail.
    mailOff: q.data.mail === false,
  };
}

/** The "Go to your workspaces" target from the same (deduplicated) login-options read, or null. */
function useAccountHomeUrl(): string | null {
  const o = useLoginOptions() as { status?: string; accountHomeUrl?: string | null };
  return o.status === "success" ? o.accountHomeUrl ?? null : null;
}

/** Only an absolute http(s) URL whose path is the account's workspaces page. Anything else draws no link. */
export function safeAccountHomeUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.pathname !== "/accounts/continue") return null;
    return u.href;
  } catch {
    return null;
  }
}

// The ordered connection list, rendered in order. A server without the list falls back to synthesising
// connections from `methods`, whose empty ids produce the legacy connection-less start URL.
export function connectionsFor(connections: LoginConnection[] | undefined, methods: string[]): LoginConnection[] {
  if (connections) return connections;
  const out: LoginConnection[] = [];
  if (methods.includes("oidc")) out.push({ id: "", kind: "oidc", label: null, brand: null });
  if (methods.includes("saml")) out.push({ id: "", kind: "saml", label: null, brand: null });
  return out;
}

// The start URL for one connection. SAML has its own route (one per tenant, so no id), and an empty id
// is the legacy connection-less start. The server binds an invite token, when given, to this sign-in.
export function connectionStartUrl(conn: LoginConnection, returnTo: string, invite?: string): string {
  const rt = `${invite ? `invite=${encodeURIComponent(invite)}&` : ""}returnTo=${encodeURIComponent(returnTo)}`;
  if (conn.kind === "saml") return `/auth/saml/login?${rt}`;
  return conn.id ? `/auth/login?connection=${encodeURIComponent(conn.id)}&${rt}` : `/auth/login?${rt}`;
}

// Button wording per connection kind.
export function connectionButtonText(conn: LoginConnection, t: (k: string, o?: Record<string, string>) => string, product: string): string {
  if (conn.kind === "saml") return t("auth.signInSaml");
  // PLATFORM_OIDC_LABEL uses the same "Continue with …" wording as a preset.
  if (conn.kind === "platform") return conn.label ? t("auth.continueWith", { provider: conn.label }) : t("auth.signInPlatform", { product });
  // A preset always shows its brand ("Continue with Google"), and the server never sends a label for one.
  if (conn.brand && conn.brand in PRESET_LABELS) return t("auth.continueWith", { provider: PRESET_LABELS[conn.brand]! });
  // Fall back to "single sign-on". `auth.signIn` is taken by the password form's submit, and the issuer
  // host would reveal the organisation's IdP domain on this public screen. Only older connections created
  // without a label reach this line.
  return conn.label ?? t("auth.signInSso");
}

function ConnectionKindIcon({ kind }: { kind: LoginConnection["kind"] }) {
  const Icon = kind === "platform" ? CircleUserRound : kind === "saml" ? Building2 : KeyRound;
  return <Icon size={16} aria-hidden="true" />;
}

// The connection's name without a verb, for account settings. Same precedence as the button.
export function connectionName(conn: LoginConnection, t: (k: string, o?: Record<string, string>) => string, product: string): string {
  if (conn.brand && conn.brand in PRESET_LABELS) return PRESET_LABELS[conn.brand]!;
  if (conn.label) return conn.label;
  if (conn.kind === "saml") return t("auth.connectionNameSaml");
  if (conn.kind === "platform") return t("auth.connectionNamePlatform", { product });
  return t("auth.connectionNameSso");
}

// Password sign-in for administrators exempt from an SSO requirement. It uses the ordinary form and
// endpoint. The server enforces the exemption, and a non-exempt attempt fails like a wrong password.
// Linked only from the sign-in errors where it may be needed.
export function RecoveryScreen() {
  const { t } = useTranslation();
  // The title and body describe the password stage, so hide them once the second-factor step shows its own.
  const [half, setHalf] = useState(false);
  const options = useLoginOptions();
  return (
    <AuthCard testId="login-recovery">
      {!half && (
        <>
          <h1 className="mb-1 text-xl font-semibold">{t("auth.recoveryTitle")}</h1>
          <p className="mb-5 text-sm text-fg-dim">{t("auth.recoveryBody")}</p>
        </>
      )}
      <LocalLoginForm returnTo="/" onStage={(stage) => setHalf(stage !== null)} mailOff={options.status === "success" && options.mailOff} />
      {!half && (
        <p className="mt-6 text-center text-xs">
          <a href="/login" className="text-fg-dim underline hover:text-foreground" data-testid="login-recovery-back">{t("auth.backToSignIn")}</a>
        </p>
      )}
    </AuthCard>
  );
}

// Buttons shown before the rest fold away. More than four pushes the password form off a phone screen.
export const VISIBLE_BUTTONS = 4;

function useAuthError(): string | null {
  const { t } = useTranslation();
  const kind = new URLSearchParams(window.location.search).get("error");
  if (!kind) return null;
  if (kind === "seat_full") return t("auth.errorSeatFull");
  // Buying the extra seat failed (unlike `seat_full`, where no purchase was possible).
  if (kind === "seat_purchase_failed") return t("auth.errorSeatPurchaseFailed");
  // The IdP was unreachable or misconfigured. Does not say which IdP.
  if (kind === "idp_unavailable") return t("auth.errorIdpUnavailable");
  // Federated auto-enrolment only: the user's own IdP asserted this address, so naming it reveals nothing.
  if (kind === "address_taken") return t("auth.errorAddressTaken");
  if (kind === "email_required") return t("auth.errorEmailRequired");
  // An emailed invite accepted by another account. The invitee has already seen the invited address.
  if (kind === "invite_email_mismatch") return t("auth.errorInviteEmailMismatch");
  // The right account, but its provider did not confirm the address is verified.
  if (kind === "invite_email_unverified") return t("auth.errorInviteEmailUnverified");
  // A workspace invite link whose domain list does not include the signed-in address.
  if (kind === "invite_link_domain") return t("auth.errorInviteLinkDomain");
  // Signed in but not a member here. The server decides whether this may be disclosed at all.
  if (kind === "not_member") return t("auth.errorNotMember");
  // The workspace requires a second factor and the sign-in did not provide one, even after step-up.
  if (kind === "second_factor_required") return t("auth.errorSecondFactorRequired");
  // access / auth / saml share one vague message so the reason is not revealed.
  return t("auth.errorAccess");
}

// After error=not_member: the address the user's IdP asserted and a URL to retry with another account.
// The server answers only with the HttpOnly cookie set by the refusal, so a hand-typed query gets nothing.
export function useNotMemberNotice(active: boolean): { email: string | null; name: string | null; switchAccountUrl: string } | null {
  const [notice, setNotice] = useState<{ email: string | null; name: string | null; switchAccountUrl: string } | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    fetch(assetUrl("/auth/login-notice"), { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((n) => { if (live && n && typeof n.switchAccountUrl === "string" && n.switchAccountUrl.startsWith("/auth/")) setNotice(n); })
      .catch(() => {});
    return () => { live = false; };
  }, [active]);
  return notice;
}

export function LoginScreen() {
  const { t } = useTranslation();
  const branding = useBranding();
  const product = branding.data?.productName || FALLBACK_PRODUCT_NAME;
  // Drawn in place of a member page, the screen returns there. On /login the query names the address.
  const returnTo = window.location.pathname === "/login"
    ? safeReturnTo(new URLSearchParams(window.location.search).get("returnTo"))
    : window.location.pathname + window.location.search;
  const error = useAuthError();
  const errorKind = new URLSearchParams(window.location.search).get("error");
  const notMember = useNotMemberNotice(errorKind === "not_member");
  const loginOptions = useLoginOptions();
  // Pending and error states draw no connections (see `useLoginOptions`), so `auth.noMethods` only appears
  // when the server really offers none.
  const methods = loginOptions.status === "success" ? loginOptions.methods : [];
  const connections = loginOptions.status === "success" ? loginOptions.connections : undefined;
  const canonicalOrigin = loginOptions.status === "success" ? loginOptions.canonicalOrigin : null;
  const conns = connectionsFor(connections, methods);
  const accountHome = useAccountHomeUrl();
  // Password sign-in renders as a form. Its position in the tenant's order decides whether
  // the form comes before or after the buttons.
  const localIndex = conns.findIndex((c) => c.kind === "local");
  const hasLocal = localIndex !== -1;
  const localLeads = localIndex === 0;
  const buttons = conns.filter((c) => c.kind !== "local");
  const visible = buttons.slice(0, VISIBLE_BUTTONS);
  const folded = buttons.slice(VISIBLE_BUTTONS);
  const platformId = conns.find((c) => c.kind === "platform")?.id ?? "";
  // Navigate from an effect (the click handler is too early), so the spinner paints before the page unloads.
  // `half`: the password was accepted and a second factor is pending, so other sign-in options are hidden.
  const [half, setHalf] = useState(false);
  const [pending, setPending] = useState<{ key: string; url: string } | null>(null);
  useEffect(() => { if (pending) window.location.href = pending.url; }, [pending]);
  const navigating = pending?.key ?? null;
  const go = (key: string, url: string) => setPending({ key, url });
  // Move to the canonical host only while no sign-in has begun (password typed, second-factor step shown,
  // or provider pressed). The probe can take seconds, so eligibility is checked again afterwards.
  const [engaged, setEngaged] = useState(false);
  const movable = useRef(true);
  movable.current = !half && pending === null && !engaged;
  useEffect(() => {
    if (!canonicalOrigin || !movable.current) return;
    let live = true;
    void moveToCanonical(canonicalOrigin, () => live && movable.current);
    return () => { live = false; };
  }, [canonicalOrigin]);

  // One provider button, or the password submit, is primary.
  const buttonVariant = buttons.length === 1 && !hasLocal ? "primary" : "default";
  const providerButton = (c: LoginConnection, i: number) => {
    const key = i === 0 ? "signin" : (c.id || c.kind);
    const testId = i === 0 ? "login-signin" : c.kind === "saml" ? "login-saml" : `login-conn-${c.id || i}`;
    return (
      <Button
        key={c.id || `${c.kind}-${i}`}
        variant={buttonVariant}
        className="w-full"
        data-testid={testId}
        disabled={navigating !== null}
        onClick={() => go(key, connectionStartUrl(c, returnTo))}
      >
        {navigating === key
          ? <Loader2 size={16} className="animate-spin" data-testid="login-spinner" />
          : c.brand ? <ProviderMark preset={c.brand} /> : <ConnectionKindIcon kind={c.kind} />}
        {connectionButtonText(c, t, product)}
      </Button>
    );
  };
  const buttonGroup = !half && buttons.length > 0 && (
    <div className="flex flex-col gap-2" data-testid="login-buttons">
      {visible.map(providerButton)}
      {/* Past VISIBLE_BUTTONS, the rest fold, in the tenant's order. */}
      {folded.length > 0 && (
        <details className="mt-1" data-testid="login-more">
          <summary className="cursor-pointer text-sm text-fg-dim hover:text-foreground">{t("auth.moreWays")}</summary>
          <div className="mt-2 flex flex-col gap-2">
            {folded.map((c, i) => providerButton(c, i + VISIBLE_BUTTONS))}
          </div>
        </details>
      )}
    </div>
  );
  const localForm = hasLocal && (
    <LocalLoginForm returnTo={returnTo} disabled={navigating !== null} onStage={(stage) => setHalf(stage !== null)} onEngage={() => setEngaged(true)} mailOff={loginOptions.status === "success" && loginOptions.mailOff} />
  );
  const divider = !half && hasLocal && buttons.length > 0 && <OrDivider label={t("auth.or")} />;

  if (loginOptions.status === "missing") return <WorkspaceNotFound accountHome={loginOptions.accountHomeUrl} />;

  return (
    <AuthCard testId="login-card" brandTestIds={{ logo: "login-brand-logo", name: "login-brand" }}>
      {!half && <h1 className="mb-5 text-xl font-semibold">{t("auth.signInTitle", { product })}</h1>}
      {error && (
        <NoticeBand kind="danger" title={t("auth.errorTitle")} testId="login-error" role="alert" className="mb-4">
          {error}
          {notMember && (notMember.email || notMember.name) && (
            <div className="mt-1 text-xs" data-testid="login-not-member-account">
              {t("auth.notMemberSignedInAs", { account: notMember.email ?? notMember.name })}
            </div>
          )}
          {notMember && (
            <div className="mt-2">
              <Button variant="default" size="sm" data-testid="login-switch-account" onClick={() => { window.location.href = notMember.switchAccountUrl; }}>
                {t("auth.switchAccount")}
              </Button>
            </div>
          )}
          {notMember && accountHome && (
            <div className="mt-1">
              <a href={accountHome} className="text-xs underline" data-testid="login-not-member-your-workspaces">{t("auth.goToYourWorkspaces")}</a>
            </div>
          )}
          {/* The SSO-exempt admin link appears only on failures where it may be needed: an IdP outage,
              a misconfigured IdP (`access`), or an IdP subject that no longer maps to a member. */}
          {(errorKind === "idp_unavailable" || errorKind === "access" || errorKind === "not_member") && (
            <div className="mt-1">
              <a href="/login/recovery" className="text-xs underline" data-testid="login-recovery-link">{t("auth.recoveryLink")}</a>
            </div>
          )}
        </NoticeBand>
      )}
      {loginOptions.status === "pending" && (
        <LoadingRows testid="login-options-loading" />
      )}
      {loginOptions.status === "error" && (
        <LoadFailed testId="login-options-failed" variant="inline" onRetry={loginOptions.retry} />
      )}
      {loginOptions.status === "success" && (
        <>
          {localLeads ? <>{localForm}{divider}{buttonGroup}</> : <>{buttonGroup}{divider}{localForm}</>}
          {buttons.length === 0 && !hasLocal && (
            <p className="text-sm text-fg-dim" data-testid="login-none">{t("auth.noMethods")}</p>
          )}
          {accountHome && (
            <p className="mt-4 text-center text-sm">
              <a href={accountHome} className="underline" data-testid="login-your-workspaces">{t("auth.goToYourWorkspaces")}</a>
            </p>
          )}
        </>
      )}
    </AuthCard>
  );
}

/**
 * A host that names no workspace (mistyped or removed). No retry, since it cannot help. On a deployment
 * with accounts, links to the user's own workspaces.
 */
export function WorkspaceNotFound({ accountHome }: { accountHome: string | null }) {
  const { t } = useTranslation();
  return (
    <AuthCard testId="workspace-not-found">
      <h1 className="mb-2 text-xl font-semibold">{t("auth.workspaceNotFoundTitle")}</h1>
      <p className="text-sm text-fg-dim">{t("auth.workspaceNotFoundBody", { host: window.location.host })}</p>
      {accountHome && (
        <p className="mt-5 text-sm">
          <a href={accountHome} className="underline" data-testid="workspace-not-found-your-workspaces">{t("auth.goToYourWorkspaces")}</a>
        </p>
      )}
    </AuthCard>
  );
}

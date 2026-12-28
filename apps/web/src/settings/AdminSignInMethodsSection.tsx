import { SettingsSection } from "../ui/SettingsSection";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Plus, Trash2, X } from "lucide-react";
import {
  useAdminConnections, useUpdateConnection, useDeleteConnection, useReorderConnections,
  useLoginMethods, useUpdatePlatformLogin, useUpdateLocalLogin, useTenantSaml, useUpdateTenantSaml, useTestTenantOidc,
  useUpdateSsoRequired, useUpdateSecondFactorRequired, useUpdateSecondFactorStance, useStanceImpact,
  useSsoExemptions, useGrantSsoExemption, useRevokeSsoExemption,
  useTenantMemberCandidates, useTenantMemberNames, type FactorStance,
  type AdminConnectionDTO, type LoginMethodState,
} from "../data/queries";
import { useStartSignInTest, useSignInTestRefresh } from "../data/signInTestApi";
import { ApiError } from "../data/apiClient";
import { Button, IconButton } from "../ui/Button";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { memberLabel } from "../ui/principal-label";
import { SIGN_IN_RECOVERY_GUIDE, useProductName } from "../app/product-name";
import { ConfirmDialog } from "../ui/dialogs";
import { notify } from "../ui/toast";
import { MemberSearchInput } from "../ui/MemberSearchInput";
import { AdminSamlSection, samlSaveErrorKey } from "./AdminSamlSection";
import { useSettledSaml } from "./saml-settled";
import { methodBadge } from "./login-method-badge";
import { AddSignInMethod } from "./AddSignInMethod";
import { SamlLockedBadge } from "./SamlLockedBadge";
import { problemMessage, problemToast } from "../data/problem-message";

// Sign-in methods and security policies, one row per way in. `enabled` (the tenant's choice) and
// `effective` (what actually answers a login) get separate badges: e.g. a connection whose secret cannot
// be decrypted is enabled but not effective.

// A blank editor form for a connection row.
interface Draft {
  issuer: string; clientId: string; clientSecret: string; scopes: string
  groupsClaim: string; label: string; trustGroups: boolean; mcpEnabled: boolean; trustEmail: boolean
}
const draftOf = (c: AdminConnectionDTO): Draft => ({
  issuer: c.issuer, clientId: c.clientId, clientSecret: "",
  scopes: c.scopes ?? "", groupsClaim: c.groupsClaim ?? "", label: c.label ?? "",
  // Trust and MCP flags are part of the draft, so Cancel discards them too.
  trustGroups: c.trustGroups,
  mcpEnabled: c.mcpEnabled,
  trustEmail: c.trustEmail,
});

// The row's name: the brand for a preset, else the admin's label, else the issuer's host.
export function connectionName(c: Pick<AdminConnectionDTO, "preset" | "label" | "issuer">): string {
  if (c.preset === "google") return "Google";
  if (c.preset === "microsoft") return "Microsoft";
  // The server rejects non-URL issuers, but one bad row must not crash the settings page.
  try { return c.label || new URL(c.issuer).host; } catch { return c.label || c.issuer; }
}

// The second-factor kinds, in display order. `off` is the switch and is no kind.
const STANCE_CHOICES = ["any", "passkey", "totp"] as const;
const STANCE_LABEL: Record<(typeof STANCE_CHOICES)[number], string> = {
  any: "adminAuth.stanceAny",
  passkey: "adminAuth.stancePasskey",
  totp: "adminAuth.stanceTotp",
};

/**
 * Stance confirmation copy per direction, in one table so a heading cannot pair with the wrong body.
 */
export const STANCE_COPY: Record<"factor" | "sso", Record<"on" | "off", { title: string; message: string }>> = {
  factor: {
    on: { title: "adminAuth.secondFactorEnableTitle", message: "adminAuth.secondFactorEnableConfirm" },
    off: { title: "adminAuth.secondFactorDisableTitle", message: "adminAuth.secondFactorDisableConfirm" },
  },
  sso: {
    on: { title: "adminAuth.ssoRequiredEnableTitle", message: "adminAuth.ssoRequiredEnableConfirm" },
    off: { title: "adminAuth.ssoRequiredDisableTitle", message: "adminAuth.ssoRequiredDisableConfirm" },
  },
};

/**
 * Every headed confirmation on this screen. Each `<ConfirmDialog` in this file must be listed here or in
 * HEADLESS_CONFIRMS. `message` is the question the heading must agree with.
 */
export const CONFIRM_COPY: Record<string, { title: string; message: string }> = {
  "factor/on": STANCE_COPY.factor.on,
  "factor/off": STANCE_COPY.factor.off,
  "sso/on": STANCE_COPY.sso.on,
  "sso/off": STANCE_COPY.sso.off,
  kinds: { title: "adminAuth.stanceKindsTitle", message: "adminAuth.stanceConfirmTail" },
  // Server-initiated: answers a 409 when a write would leave only one way in.
  lastWayIn: { title: "adminConnections.confirmLastWayInTitle", message: "adminConnections.confirmLastWayInBody" },
  // Server-initiated: a connection delete that would lock specific members out.
  membersStranded: { title: "adminConnections.confirmStrandedTitle", message: "adminConnections.confirmStrandedBody" },
  ssoExemptionRevoke: { title: "adminAuth.ssoExemptionRevokeTitle", message: "adminAuth.ssoExemptionRevokeConfirm" },
};

// Maps a 409 to the dialog it needs: `confirm_required` (last way in) or `members_stranded`.
export type NeededConfirmation =
  | { kind: "lastWayIn"; door: string }
  | { kind: "membersStranded"; subs: string[] }
  | null;
export function confirmationNeededFor(
  e: { code?: string; remainingKind?: string; strandedSubs?: string[] } | null | undefined,
): NeededConfirmation {
  if (!e) return null;
  if (e.code === "confirm_required") return { kind: "lastWayIn", door: e.remainingKind ?? "" };
  if (e.code === "members_stranded") return { kind: "membersStranded", subs: e.strandedSubs ?? [] };
  return null;
}

// Confirmations without a heading. Empty because ConfirmDialog requires `title`. It is kept so any future
// exception has to be listed by name.
export const HEADLESS_CONFIRMS: readonly string[] = [];

// Border only, no fill, to match the other admin lists.
const METHOD_ROW = "flex flex-col gap-1.5 rounded-md border border-border px-3 py-2 text-sm";
const METHOD_ROW_HEAD = "flex items-center gap-2";
// Folds the rarely used settings (scopes, groups claim, group trust, MCP access).
const DISCLOSURE = "flex w-fit items-center gap-1 text-xs text-fg-dim underline-offset-2 hover:underline";

export function AdminSignInMethodsSection() {
  const { t } = useTranslation();
  // Derived from the current origin as the server does, so it stays right after a custom-domain move.
  const productName = useProductName();
  const oidcRedirectUri = `${window.location.origin.replace(/\/$/, "")}/auth/callback`;
  const connections = useAdminConnections();
  const update = useUpdateConnection();
  const remove = useDeleteConnection();
  const reorder = useReorderConnections();
  const methods = useLoginMethods();
  // Connection managers can read this screen, but stance, platform, password and SSO exemption settings are
  // admin-only. `!== false` covers older servers that omit the field.
  const canManageStance = methods.data?.canManageStance !== false;
  const platform = useUpdatePlatformLogin();
  const localLogin = useUpdateLocalLogin();
  const saml = useTenantSaml(canManageStance);
  const updateSaml = useUpdateTenantSaml();
  const test = useTestTenantOidc();
  // Test sign-in opens the IdP in a new tab. The result page there notifies this tab to refresh
  // "last tested".
  const startTest = useStartSignInTest();
  useSignInTestRefresh();
  const runTest = (target: { kind: "oidc"; id: string } | { kind: "saml" }) => {
    // Opened synchronously so popup blockers allow it. The opener is cleared so the IdP page cannot reach back.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    startTest.mutate(target, {
      onSuccess: (r) => { if (!r) { tab?.close(); return; } if (tab) tab.location.href = r.url; else window.location.href = r.url; },
      onError: () => { tab?.close(); notify.error(t("signInTest.startFailed")); },
    });
  };
  const lastTested = (at: string | null | undefined) => (
    <span className="text-xs text-fg-dim" data-testid="sign-in-test-last">
      {at ? t("signInTest.lastSucceeded", { when: new Date(at).toLocaleString() }) : t("signInTest.neverTested")}
    </span>
  );

  const ssoRequired = useUpdateSsoRequired();
  const secondFactorRequired = useUpdateSecondFactorRequired();
  const secondFactorStance = useUpdateSecondFactorStance();
  // The kind picker is nested under the switch and only shown once a second factor is required.
  const [pickingStance, setPickingStance] = useState<FactorStance | null>(null);
  const exemptions = useSsoExemptions(canManageStance);
  const grantExemption = useGrantSsoExemption();
  const revokeExemption = useRevokeSsoExemption();
  const [exemptQuery, setExemptQuery] = useState("");
  const exemptCandidates = useTenantMemberCandidates(exemptQuery, canManageStance);
  // Resolves member subs to display names for the exemption rows and the revoke confirmation.
  const memberNames = useTenantMemberNames(canManageStance);
  // Falls back to the shared "unknown member" wording, never the raw sub.
  const nameOf = (sub: string): string => memberLabel(sub, memberNames.get(sub), t("spaceMembers.unknownMember"));
  const [expanded, setExpanded] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; error: string | null } | null>(null);
  const [adding, setAdding] = useState(false);
  // Which disclosures are open: the editor's (keyed by connection id) and the add form's.
  const [advancedFor, setAdvancedFor] = useState<string | null>(null);

  // A new connection starts disabled, so its row opens with the remaining steps (test, then enable).
  const [justCreated, setJustCreated] = useState<string | null>(null);
  // The SAML provider picked in the add flow: the SAML row opens with that provider's steps.
  const [samlPreset, setSamlPreset] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<AdminConnectionDTO | null>(null);
  // Revoking an exemption removes someone's emergency way in, so it is confirmed first.
  const [revokingExemption, setRevokingExemption] = useState<string | null>(null);
  // Stance changes confirm both ways (on signs people out, off lowers security). `canEnable` gates only
  // turning it on, so a requirement can always be lifted.
  const [confirming, setConfirming] = useState<{ stance: "factor" | "sso"; to: boolean } | null>(null);

  const rows = connections.data ?? [];
  // Server refusals possible after the row looked writable, mapped to a message naming the fix. The passkey
  // minimum comes from `stanceFloors`, with no client default.
  const floors = methods.data?.secondFactorRequired?.stanceFloors;
  const refusalText = (code: string | undefined): string | null =>
    code === "admin_factor_required" ? t("adminAuth.secondFactorNoAdmin")
    : code === "admin_passkey_floor" ? t("adminAuth.passkeyFloorUnmet", { count: floors?.passkey })
    : code === "admin_totp_floor" ? t("adminAuth.totpFloorUnmet")
    : code === "passkey_needs_second_member" ? t("adminAuth.passkeyNeedsSecondMember")
    : code === "stance_unreachable" ? t("adminAuth.stanceUnreachable")
    : code === "mfa_policy_not_entitled" ? t("adminAuth.method_unentitled")
    : null;
  const stanceError = (e: unknown) => {
    notify.error(refusalText(e instanceof ApiError ? e.code : undefined) ?? t("adminAuth.methodsSaveFailed"));
  };
  const saveStance = (kinds: FactorStance) => secondFactorStance.mutate(kinds, {
    onSuccess: () => notify.success(t("toast.saved")),
    onError: stanceError,
  });
  const saveFactorPolicy = (on: boolean) => secondFactorRequired.mutate(on, {
    onSuccess: () => notify.success(t("toast.saved")),
    onError: stanceError,
  });
  const saveSsoStance = (on: boolean) => ssoRequired.mutate(on, {
    onSuccess: () => notify.success(t("toast.saved")),
    onError: (e) => {
      const code = e instanceof ApiError ? e.code : undefined;
      notify.error(
        code === "own_idp_required" ? t("adminAuth.ssoNeedsIdp")
        : code === "sso_exemption_required" ? t("adminAuth.ssoNeedsExemption")
        : t("adminAuth.methodsSaveFailed"),
      );
    },
  });
  // Keys are spelled out in STANCE_COPY (never built from a stem) so the unused-key check finds them.
  const stanceQuestion = (c: { stance: "factor" | "sso"; to: boolean }) => {
    const said = CONFIRM_COPY[`${c.stance}/${c.to ? "on" : "off"}`]!;
    // The SSO-on body names the platform account among the methods it disables.
    return { title: t(said.title), message: t(said.message, { product: productName }) };
  };
  const m = methods.data?.methods;
  // The operator's display name for the platform connection, used on this row when set.
  const platformLabel = m?.["platform-oidc"]?.label ?? null;
  // The server answers `confirm_required` when a write would leave one way in. Hold the retry and replay it
  // with the confirmation.
  const [lastWayIn, setLastWayIn] = useState<{ door: string; retry: () => void } | null>(null);
  const [membersStranded, setMembersStranded] = useState<{ subs: string[]; retry: () => void } | null>(null);
  // The server names the remaining method by connection kind. Unknown kinds get generic wording.
  const doorName = (kind: string): string =>
    kind === "saml" ? t("adminAuth.methodSaml")
    : kind === "platform" ? t("adminConnections.platformName", { product: productName })
    : kind === "local" ? t("adminAuth.methodLocal")
    : t("adminConnections.doorGeneric");
  const askedFirst = (e: unknown, retry: () => void): boolean => {
    if (!(e instanceof ApiError)) return false;
    const needed = confirmationNeededFor(e);
    if (needed?.kind === "lastWayIn") { setLastWayIn({ door: needed.door, retry }); return true; }
    if (needed?.kind === "membersStranded") { setMembersStranded({ subs: needed.subs, retry }); return true; }
    return false;
  };

  const onError = (e: unknown) => {
    // Match the code, never the English message.
    const code = (e as { code?: string })?.code;
    notify.error(
      code === "login_lockout" ? t("adminConnections.lockoutRefused")
      : code === "oidc_unreachable" ? t("adminAuth.saveFailed")
      : code === "connection_limit_reached" ? t("adminConnections.limitReached", { count: methods.data?.oidcConnectionCap })
      : problemMessage(e, t, "toast.actionFailed"),
    );
  };
  // Under a field that decides who a sign-in proves, for a connection manager who is not an admin.
  const adminOnly = (field: string) => canManageStance ? null
    : <span className="block text-xs text-fg-dim" data-testid={`oidc-admin-only-${field}`}>{t("adminConnections.adminOnly")}</span>;
  const move = (idx: number, dir: -1 | 1) => {
    const ids = rows.map((r) => r.id);
    const j = idx + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j]!, ids[idx]!];
    reorder.mutate(ids, { onError });
  };
  const openEditor = (c: AdminConnectionDTO) => {
    if (expanded === c.id) { setExpanded(null); setJustCreated(null); return; }
    setExpanded(c.id); setDraft(draftOf(c)); setTestResult(null); setAdvancedFor(null);
  };
  const saveRow = (c: AdminConnectionDTO) => {
    if (!draft) return;
    update.mutate(
      {
        id: c.id,
        // Preset connections reject issuer and label. Otherwise always send the label: "" clears it.
        ...(c.preset ? {} : { issuer: draft.issuer, label: draft.label }),
        clientId: draft.clientId,
        // A new issuer or client needs its secret stated. A connection saved without one stays public.
        ...(draft.clientSecret ? { clientSecret: draft.clientSecret }
          : !c.hasSecret && (draft.issuer !== c.issuer || draft.clientId !== c.clientId) ? { clientSecret: null } : {}),
        scopes: draft.scopes,
        groupsClaim: draft.groupsClaim.trim() || null,
        trustGroups: draft.trustGroups,
        mcpEnabled: draft.mcpEnabled,
        trustEmail: draft.trustEmail,
      },
      {
        onSuccess: () => { notify.success(t("toast.saved")); setDraft({ ...draft, clientSecret: "" }); },
        onError,
      },
    );
  };
  const onTest = (issuer: string) => {
    setTestResult(null);
    test.mutate(issuer.trim(), {
      onSuccess: (r) => setTestResult(r),
      onError: () => setTestResult({ ok: false, error: t("adminAuth.testFail") }),
    });
  };
  // Seed the new row's editor once the list it lives in has been refetched.
  useEffect(() => {
    if (!justCreated || draft || expanded !== justCreated) return;
    const c = rows.find((r) => r.id === justCreated);
    if (c) setDraft(draftOf(c));
  }, [justCreated, draft, expanded, rows]);

  const onTogglePlatform = (on: boolean) => {
    platform.mutate(on, {
      onSuccess: () => notify.success(t("toast.saved")),
      onError: (e) => {
        const code = e instanceof ApiError ? e.code : undefined;
        notify.error(code === "own_idp_required"
          ? (platformLabel ? t("adminAuth.platformOwnIdpRequiredLabeled", { label: platformLabel }) : t("adminAuth.platformOwnIdpRequired", { product: productName }))
          : t("adminAuth.methodsSaveFailed"));
      },
    });
  };

  // Only what contradicts the row's switch: deployment policy, plan, or an unusable configuration. At most
  // one reason is shown.
  const stateBadges = (
    enabled: boolean,
    method?: LoginMethodState & { entitled?: boolean },
    working?: boolean,
    /** a reason only the row knows, such as the SSO stance */
    rowReason?: { label: string; testId: string },
  ) => {
    const badge = method ? methodBadge(method) : undefined;
    const blocked = enabled && badge && (badge === "byPolicy" || badge === "unentitled") ? badge : null;
    const reason = rowReason ?? (blocked ? { label: t(`adminAuth.method_${blocked}`), testId: "sign-in-method-blocked" } : null);
    // Only when the method-wide state is known and no more specific reason applies.
    const notWorking = enabled && !reason && working === false;
    if (!reason && !notWorking) return null;
    return (
      <span className="flex flex-none items-center gap-2">
        {/* The row is not dimmed: the setting is kept, it just has no effect right now. */}
        {reason && (
          <span
            className="rounded border border-[var(--state-warning-fg)] bg-panel-2 px-1.5 py-px text-xs font-medium text-[var(--state-warning-fg)]"
            data-testid={reason.testId}
          >
            {reason.label}
          </span>
        )}
        {notWorking && (
          <span className="text-xs text-fg-dim" data-testid="sign-in-method-blocked">{t("signInMethods.notWorking")}</span>
        )}
      </span>
    );
  };

  // The last settled answer is used, because a refetch of the unentitled 403 reads as pending
  // and would unmount the row while it is expanded.
  const samlSettled = useSettledSaml(saml);
  const samlState = samlSettled?.state ?? { kind: "hidden" as const };
  // Not configured hides the row. Excluded by deployment policy keeps it, with a badge saying why.
  const showPlatform = !!m && m["platform-oidc"].configured;

  // One name for the platform account everywhere (admin row, confirmations, login button).
  const platformDisplayName = platformLabel ?? t("adminAuth.methodPlatformOidc", { product: productName });

  // Disable the add button at the server's OIDC connection cap. The server still enforces it, and without
  // the field the button stays enabled.
  const cap = methods.data?.oidcConnectionCap;
  const atCap = cap !== undefined && rows.length >= cap;
  // Lockout recovery lives in the docs and not in a shell command: the admin is not necessarily the operator.
  const recoveryLink = (
    <a href={SIGN_IN_RECOVERY_GUIDE} target="_blank" rel="noreferrer" className="text-sm underline underline-offset-2"
      data-testid="sign-in-recovery-docs">
      {t("adminConnections.recoveryDocsLink")}
    </a>
  );

  // Whether the SSO connections have been tested. Warns only, since the SSO exemption is the lockout guard.
  const evidence = methods.data?.ssoRequired?.testEvidence;
  const ssoTestWarning = evidence ? (
    evidence.tested === 0 ? (
      <p className="m-0 text-sm font-medium text-destructive" data-testid="sso-required-untested">{t("signInTest.ssoUntested")}</p>
    ) : (
      <p className="m-0 text-sm text-fg-dim" data-testid="sso-required-tested">
        {t("signInTest.ssoLastTested", { when: new Date(evidence.lastTestSucceededAt!).toLocaleString() })}
        {evidence.tested < evidence.connections && <span className="block text-[var(--state-warning-fg)]">{t("signInTest.ssoSomeUntested", { count: evidence.connections - evidence.tested })}</span>}
      </p>
    )
  ) : undefined;

  return (
    <>
    {/* Sign-in methods. The add form opens at the top of this list. */}
    <SettingsSection
      testId="sign-in-methods"
      heading={t("signInMethods.title")}
      description={t("signInMethods.body")}
      action={!adding ? (
        <Button variant="default" size="sm" data-testid="admin-connection-add"
          disabled={atCap} onClick={() => { setAdding(true); setJustCreated(null); }}>
          <Plus size={14} aria-hidden="true" />
          {t("signInPresets.add")}
        </Button>
      ) : undefined}
    >
      {!adding && atCap && (
        <p className="mb-2 mt-0 text-xs text-fg-dim" data-testid="admin-connection-cap-note">
          {t("adminConnections.limitReached", { count: cap })}
        </p>
      )}

      {/* Every switch below is nested under `m &&`, so a failed read must be shown explicitly. */}
      {methods.isError && <LoadFailed testId="sign-in-methods-failed" onRetry={() => { void methods.refetch(); }} />}

      <div className="flex flex-col gap-1.5" data-testid="sign-in-methods-list">
        {adding && (
          <AddSignInMethod
            redirectUri={oidcRedirectUri}
            productName={productName}
            canTrust={canManageStance}
            saml={!canManageStance || samlSettled === null || samlState.kind === "hidden" ? "absent" : samlState.kind === "locked" ? "locked" : "available"}
            onPickSaml={(id) => { setAdding(false); setSamlPreset(id); setExpanded("saml"); }}
            onCancel={() => setAdding(false)}
            onError={onError}
            onCreated={(id) => {
              setAdding(false);
              // Open the new row with its next steps. The draft is seeded once the refetched list carries it.
              if (id) { setExpanded(id); setDraft(null); setTestResult(null); setAdvancedFor(null); setJustCreated(id); }
            }}
          />
        )}

        {rows.map((c, i) => (
          <div key={c.id} className={METHOD_ROW} data-method-row data-testid={`admin-connection-${c.id}`}>
            <div className={METHOD_ROW_HEAD}>
              <IconButton aria-label={t("signInMethods.edit")} data-testid={`admin-connection-edit-${c.id}`} onClick={() => openEditor(c)}>
                {expanded === c.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </IconButton>
              {/* The issuer is clipped to one line. The full value is in the editor. */}
              <div className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className="flex-none font-medium">{connectionName(c)}</span>
                {/* `data-clip` marks intentional truncation for the clipped-text test. */}
                <span className="min-w-0 truncate text-xs text-fg-dim" data-clip="value" data-testid={`admin-connection-issuer-${c.id}`}>
                  {c.preset ? t("adminConnections.presetBadge", { preset: c.preset }) : c.issuer}
                </span>
              </div>
              {/* The aggregate's `selected` reflects the first row only, so this row's own flag is used. */}
              {stateBadges(c.enabled, m && { ...m["tenant-oidc"], selected: c.enabled })}
              {/* Row order is the login screen's order. */}
              {rows.length > 1 && (
                <>
                  <IconButton aria-label={t("adminConnections.moveUp")} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={14} /></IconButton>
                  <IconButton aria-label={t("adminConnections.moveDown")} disabled={i === rows.length - 1} onClick={() => move(i, 1)}><ArrowDown size={14} /></IconButton>
                </>
              )}
              <Button variant="default" size="sm" data-testid={`admin-connection-test-sign-in-${c.id}`}
                disabled={startTest.isPending} onClick={() => runTest({ kind: "oidc", id: c.id })}>
                {t("signInTest.action")}
              </Button>
              {/* Confirmed: identities from a deleted connection cannot be reconnected. */}
              <IconButton aria-label={t("adminConnections.delete")} variant="danger" data-testid={`admin-connection-delete-${c.id}`}
                onClick={() => setDeleting(c)}><Trash2 size={14} /></IconButton>
              <Switch checked={c.enabled} ariaLabel={t("adminConnections.enabled")} testId={`admin-connection-enabled-${c.id}`}
                onChange={(on: boolean) => update.mutate({ id: c.id, enabled: on }, {
                  onSuccess: () => { if (on && justCreated === c.id) setJustCreated(null); },
                  onError: (e) => { if (!askedFirst(e, () => update.mutate({ id: c.id, enabled: on, confirm: true }, { onError }))) onError(e); },
                })} />
            </div>

            <div className="pl-8">{lastTested(c.lastTestSucceededAt)}</div>
            {expanded === c.id && draft && (
              <div className="mt-1 flex flex-col gap-2 border-t border-border pt-2" data-testid={`admin-connection-editor-${c.id}`}>
                {/* New connections start disabled and are not on the login screen until enabled. */}
                {justCreated === c.id && !c.enabled && (
                  <div className="rounded-md border border-border px-3 py-2 text-xs" data-testid={`admin-connection-next-steps-${c.id}`}>
                    <div className="font-medium">{t("signInMethods.nextStepsTitle")}</div>
                    <ol className="mb-0 mt-1 list-decimal pl-4 text-fg-dim">
                      <li className={testResult?.ok ? "line-through" : undefined} data-testid="next-step-test">{t("signInMethods.nextStepTest")}</li>
                      <li data-testid="next-step-enable">{t("signInMethods.nextStepEnable")}</li>
                    </ol>
                  </div>
                )}
                {/* Presets own their issuer and reject a label. */}
                {!c.preset && (
                  <>
                    <label className="flex flex-col gap-1 text-xs text-fg-dim">
                      {t("adminAuth.issuer")}
                      <Input inputSize="sm" value={draft.issuer} data-testid="oidc-issuer" readOnly={!canManageStance}
                        onChange={(e) => setDraft({ ...draft, issuer: e.target.value })} />
                      {adminOnly("issuer")}
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-fg-dim">
                      {t("adminConnections.labelField")}
                      {/* The placeholder shows the default sign-in button wording as an example. */}
                      <Input inputSize="sm" value={draft.label} data-testid="oidc-label"
                        placeholder={t("auth.signInSso")}
                        onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
                    </label>
                  </>
                )}
                <label className="flex flex-col gap-1 text-xs text-fg-dim">
                  {t("adminAuth.clientId")}
                  <Input inputSize="sm" value={draft.clientId} data-testid="oidc-client-id" readOnly={!canManageStance}
                    onChange={(e) => setDraft({ ...draft, clientId: e.target.value })} />
                  {adminOnly("client-id")}
                </label>
                <label className="flex flex-col gap-1 text-xs text-fg-dim">
                  {t("adminAuth.clientSecret")}
                  <Input inputSize="sm" type="password" value={draft.clientSecret} data-testid="oidc-client-secret"
                    placeholder={c.hasSecret ? t("adminAuth.clientSecretKeep") : ""}
                    onChange={(e) => setDraft({ ...draft, clientSecret: e.target.value })} />
                </label>
                {/* Shown and not editable: the login flow derives the redirect URI from the request. */}
                <p className="flex flex-col gap-1 text-xs text-fg-dim">
                  {t("adminAuth.oidcRedirectHint", { product: productName })}
                  <code className="select-all" data-testid="oidc-redirect">{oidcRedirectUri}</code>
                </p>

                <button type="button" className={DISCLOSURE} aria-expanded={advancedFor === c.id}
                  aria-controls={`admin-connection-advanced-${c.id}`} data-testid={`admin-connection-advanced-toggle-${c.id}`}
                  onClick={() => setAdvancedFor(advancedFor === c.id ? null : c.id)}>
                  {advancedFor === c.id ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                  {t("signInMethods.advanced")}
                </button>
                {advancedFor === c.id && (
                  <div id={`admin-connection-advanced-${c.id}`} className="flex flex-col gap-2" data-testid={`admin-connection-advanced-${c.id}`}>
                    <label className="flex flex-col gap-1 text-xs text-fg-dim">
                      {t("adminAuth.scopes")}
                      <Input inputSize="sm" value={draft.scopes} data-testid="oidc-scopes"
                        onChange={(e) => setDraft({ ...draft, scopes: e.target.value })} />
                    </label>
                    {/* The id_token claim that carries the user's groups (blank → 'groups'). */}
                    <label className="flex flex-col gap-1 text-xs text-fg-dim">
                      {t("adminAuth.groupsClaim")}
                      <Input inputSize="sm" value={draft.groupsClaim} placeholder="groups" data-testid="oidc-groups-claim" readOnly={!canManageStance}
                        onChange={(e) => setDraft({ ...draft, groupsClaim: e.target.value })} />
                      {adminOnly("groups-claim")}
                    </label>
                    {/* Whether the connection's groups are trusted. */}
                    <label className="flex w-fit items-center gap-2 text-xs text-fg-dim">
                      {/* Turning trust off is open to every connection manager; turning it on is not. */}
                      <Switch checked={draft.trustGroups} disabled={!canManageStance && !c.trustGroups} ariaLabel={t("adminConnections.trustGroups")} testId={`admin-connection-trust-groups-${c.id}`}
                        onChange={(on: boolean) => setDraft({ ...draft, trustGroups: on })} />
                      {t("adminConnections.trustGroups")}
                      {!c.trustGroups && adminOnly("trust-groups")}
                    </label>
                    {/* Whether addresses count as verified when the ID token omits email_verified.
                        Invites are accepted only on a verified address. */}
                    <label className="flex w-fit items-start gap-2 text-xs text-fg-dim">
                      <Switch checked={draft.trustEmail} disabled={!canManageStance && !c.trustEmail} ariaLabel={t("adminConnections.trustEmail")} testId={`admin-connection-trust-email-${c.id}`}
                        onChange={(on: boolean) => setDraft({ ...draft, trustEmail: on })} />
                      <span>
                        {t("adminConnections.trustEmail")}
                        <span className="block">{t("adminConnections.trustEmailHint")}</span>
                        {!c.trustEmail && adminOnly("trust-email")}
                        {/* With this off, email invites depend on the provider sending email_verified. */}
                        {!draft.trustEmail && (
                          <span className="block text-[var(--state-warning-fg)]" data-testid={`admin-connection-trust-email-warning-${c.id}`}>
                            {t("adminConnections.trustEmailOffWarning")}
                          </span>
                        )}
                      </span>
                    </label>
                    {/* A connection that does not namespace its subs cannot be recognised by MCP, so the
                        switch is disabled with a reason. */}
                    <label className="flex w-fit items-center gap-2 text-xs text-fg-dim">
                      <Switch checked={draft.mcpEnabled} disabled={!c.mcpEnforceable} ariaLabel={t("adminConnections.mcpEnabled")}
                        testId={`admin-connection-mcp-${c.id}`}
                        onChange={(on: boolean) => setDraft({ ...draft, mcpEnabled: on })} />
                      {t("adminConnections.mcpEnabled")}
                      {!c.mcpEnforceable && <span data-testid={`admin-connection-mcp-note-${c.id}`}>{t("adminConnections.mcpUnavailable")}</span>}
                    </label>
                  </div>
                )}

                {testResult && (
                  <div className={testResult.ok ? "text-xs text-[var(--state-success-fg)]" : "text-xs text-destructive"} data-testid="oidc-test-result">
                    {testResult.ok ? t("adminAuth.testOk") : (testResult.error ?? t("adminAuth.testFail"))}
                  </div>
                )}
                {/* The server re-validates discovery when an enabled row is saved. */}
                <p className="mt-0 mb-0 text-xs text-fg-dim" data-testid={`admin-connection-verify-${c.id}`}>
                  {t("adminConnections.verifyBeforeEnable")}
                </p>
                <div className="flex gap-2">
                  {/* Validates the issuer's discovery document (POST /admin/oidc/test). */}
                  <Button variant="default" size="sm" data-testid="oidc-test" disabled={test.isPending || !(c.preset ? c.issuer : draft.issuer).trim()}
                    onClick={() => onTest(c.preset ? c.issuer : draft.issuer)}>
                    {test.isPending ? t("adminAuth.testing") : t("adminAuth.test")}
                  </Button>
                  {/* The server rejects an empty label on a non-preset row. */}
                  <Button variant="primary" size="sm" data-testid="oidc-save"
                    disabled={update.isPending || (!c.preset && !draft.label.trim())} onClick={() => saveRow(c)}>
                    {t("common.save")}
                  </Button>
                  <Button variant="default" size="sm" onClick={() => { setExpanded(null); setJustCreated(null); }}>{t("common.cancel")}</Button>
                </div>
              </div>
            )}
          </div>
        ))}

        {/* No row when the SAML routes answer 404. Unentitled plans keep the row with an
            upgrade notice. Wait for a settled answer so the row never flashes. */}
        {canManageStance && samlSettled !== null && samlState.kind !== "hidden" && (
          <div className={METHOD_ROW} data-method-row data-testid="sign-in-method-saml">
            <div className={METHOD_ROW_HEAD}>
              <IconButton aria-label={t("signInMethods.edit")} data-testid="sign-in-method-saml-edit" onClick={() => setExpanded(expanded === "saml" ? null : "saml")}>
                {expanded === "saml" ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </IconButton>
              <div className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className="flex-none font-medium">{t("adminAuth.methodSaml")}</span>
                <span className="min-w-0 truncate text-xs text-fg-dim" data-clip="value" data-testid="sign-in-method-saml-detail">
                  {samlState.kind === "form" && samlState.data?.ssoUrl ? samlState.data.ssoUrl : t("adminAuth.samlNotConfigured")}
                </span>
              </div>
              {/* An unentitled row shows the lock and required plan without being opened. */}
              {samlState.kind === "locked"
                ? <SamlLockedBadge />
                : stateBadges(samlState.kind === "form" && !!samlState.data?.enabled, m?.saml, m?.saml.effective)}
              {/* The switch stays disabled until the IdP details exist. */}
              {samlState.kind === "form" && samlState.data?.hasCert && (
                <Button variant="default" size="sm" data-testid="sign-in-method-saml-test-sign-in"
                  disabled={startTest.isPending} onClick={() => runTest({ kind: "saml" })}>
                  {t("signInTest.action")}
                </Button>
              )}
              {samlState.kind === "form" && (
                <Switch
                  checked={!!samlState.data?.enabled}
                  disabled={!samlState.data?.ssoUrl || updateSaml.isPending}
                  ariaLabel={t("adminAuth.methodSaml")}
                  testId="sign-in-method-saml-toggle"
                  onChange={(on: boolean) => {
                    // PATCH is partial, so `{ enabled }` keeps the other fields. A disable may answer
                    // confirm_required, so retry with `confirm` after the dialog.
                    const send = (confirm?: boolean) => updateSaml.mutate({ enabled: on, ...(confirm ? { confirm: true } : {}) }, {
                      onSuccess: () => notify.success(t("toast.saved")),
                      onError: (e) => {
                        if (askedFirst(e, () => send(true))) return;
                        notify.error(t(samlSaveErrorKey(e instanceof ApiError ? e.code : undefined)));
                      },
                    });
                    send();
                  }}
                />
              )}
            </div>
            {samlState.kind === "form" && samlState.data?.hasCert && <div className="pl-8">{lastTested(samlState.data.lastTestSucceededAt)}</div>}
            {expanded === "saml" && <AdminSamlSection askFirst={askedFirst} settled={samlSettled} preset={samlPreset} />}
          </div>
        )}

        {/* Password sign-in. Turning it off is refused when it is the only way in (409 login_lockout). */}
        {m && m.local.inCeiling && (
          <div className={METHOD_ROW} data-method-row data-testid="sign-in-method-local">
            <div className={METHOD_ROW_HEAD}>
            <div className="min-w-0 flex-1">
              <div className="font-medium">{t("adminAuth.methodLocal")}</div>
              {/* Not truncated: this description is a sentence and may wrap to two lines. */}
              <div className="text-xs text-fg-dim">{t("adminAuth.localBody")}</div>
            </div>
            {stateBadges(m.local.selected, m.local, m.local.effective,
              m.local.blockedByStance ? { label: t("adminAuth.blockedByStance"), testId: "blocked-by-stance" } : undefined)}
            {/* While the stance blocks it the track is grey, but the switch stays usable since the selection is
                kept. */}
            <Switch checked={m.local.selected} testId="local-login-toggle" ariaLabel={t("adminAuth.methodLocal")}
              className={m.local.blockedByStance ? "data-[state=checked]:bg-[var(--panel-3)]" : undefined}
              disabled={!canManageStance}
              onChange={(on: boolean) => localLogin.mutate(on, {
                onSuccess: () => notify.success(t("toast.saved")),
                onError: (e) => {
                  const code = e instanceof ApiError ? e.code : undefined;
                  notify.error(code === "login_lockout" ? t("adminConnections.lockoutRefused") : t("adminAuth.methodsSaveFailed"));
                },
              })} />
            </div>
          </div>
        )}

        {/* The platform account. Absent when the deployment has no platform IdP; PLATFORM_OIDC_LABEL
            replaces the default name when set. */}
        {showPlatform && m && (
          <div className={METHOD_ROW} data-method-row data-testid="sign-in-method-platform">
            <div className={METHOD_ROW_HEAD}>
              <div className="min-w-0 flex-1 font-medium">{platformDisplayName}</div>
              {stateBadges(m["platform-oidc"].selected, m["platform-oidc"], m["platform-oidc"].effective,
                m["platform-oidc"].blockedByStance ? { label: t("adminAuth.blockedByStance"), testId: "blocked-by-stance" } : undefined)}
              {m["platform-oidc"].inCeiling && (
                <Switch checked={m["platform-oidc"].selected} onChange={onTogglePlatform} testId="platform-login-toggle"
                  className={m["platform-oidc"].blockedByStance ? "data-[state=checked]:bg-[var(--panel-3)]" : undefined}
                  disabled={!canManageStance} ariaLabel={platformDisplayName} />
              )}
            </div>
          </div>
        )}

        {/* A failed load must not read as "no sign-in methods configured". */}
        {connections.isError && !adding && <LoadFailed testId="admin-connections-failed" onRetry={() => { void connections.refetch(); }} />}
        {rows.length === 0 && !adding && !connections.isLoading && !connections.isError && samlState.kind === "hidden" && !showPlatform && (
          <p className="text-sm text-fg-dim">{t("adminConnections.empty")}</p>
        )}
      </div>
    </SettingsSection>

    {/* Security policies. Each applies to every sign-in method, with its follow-up settings nested. */}
    {m && (
    <SettingsSection testId="security-policies" heading={t("signInMethods.policiesTitle")} description={t("signInMethods.policiesBody")}>
      <div className="flex flex-col gap-1.5" data-testid="security-policies-list">
        {/* SSO affects sign-in only (not API keys, share links or SCIM). The exemptions sit in the row
            because one is required before turning it on. */}
        {m && (
          <div className={METHOD_ROW} data-policy-row data-testid="sign-in-method-sso-required">
            <div className={METHOD_ROW_HEAD}>
              <div className="min-w-0 flex-1">
                <div className="font-medium">{t("adminAuth.ssoRequired")}</div>
                <div className="text-xs text-fg-dim">{t("adminAuth.ssoRequiredBody")}</div>
              </div>
              {methods.data?.ssoRequired?.selected && !methods.data.ssoRequired.biting && (
                <span className="rounded border border-[var(--state-warning-fg)] bg-panel-2 px-1.5 py-px text-xs font-medium text-[var(--state-warning-fg)]" data-testid="sso-required-lapsed" data-tip={t("adminAuth.ssoRequiredLapsedTip")}>{t("adminAuth.ssoRequiredLapsed")}</span>
              )}
              <Switch checked={!!methods.data?.ssoRequired?.selected} testId="sso-required-toggle" ariaLabel={t("adminAuth.ssoRequired")}
                disabled={!canManageStance}
                onChange={(on: boolean) => setConfirming({ stance: "sso", to: on })} />
            </div>
            {canManageStance && (
            <div className="flex flex-col gap-1 border-t border-border pt-1.5" data-testid="sso-exemptions">
              <div className="text-xs text-fg-dim">{t("adminAuth.ssoExemptionsLead")}</div>
              {/* A failed fetch must not look empty: the admin could require SSO and lock out exempt
                  members. */}
              {exemptions.isError ? (
                <LoadFailed testId="sso-exemptions-failed" onRetry={() => { void exemptions.refetch(); }} />
              ) : (
                <>
                  {(exemptions.data ?? []).map((x) => (
                    <div key={x.memberSub} className="flex items-center gap-2 text-xs" data-testid="sso-exemption-row">
                      <span className="min-w-0 flex-1 truncate" data-clip="value" data-testid="sso-exemption-name">{nameOf(x.memberSub)}</span>
                      {x.isAdmin && (
                        /* The SSO refusal asks for an exempt administrator, so admins are marked. */
                        <span className="rounded bg-panel-2 px-1.5 py-px text-[length:var(--text-xs)] text-fg-dim" data-testid="sso-exemption-admin">{t("adminAuth.ssoExemptionAdmin")}</span>
                      )}
                      {!x.hasCredential && (
                        /* An exempt member without a credential cannot sign in yet. */
                        <span className="rounded bg-panel-2 px-1.5 py-px text-[length:var(--text-xs)] text-fg-dim" data-testid="sso-exemption-no-credential">{t("adminAuth.ssoExemptionNoCredential")}</span>
                      )}
                      <IconButton aria-label={t("adminAuth.ssoExemptionRevoke")} data-testid="sso-exemption-revoke" variant="danger"
                        onClick={() => setRevokingExemption(x.memberSub)}><X size={12} /></IconButton>
                    </div>
                  ))}
                  {/* Picking a member grants the exemption immediately. */}
                  <div className="flex max-w-[320px] items-center gap-2">
                    <MemberSearchInput
                      query={exemptQuery}
                      onQueryChange={setExemptQuery}
                      picked={null}
                      onPick={(c) => {
                        if (!c) return;
                        grantExemption.mutate(c.sub, {
                          onSuccess: () => { notify.success(t("toast.saved")); setExemptQuery(""); },
                          onError: problemToast(t),
                        });
                      }}
                      candidates={exemptCandidates.candidates.filter((c) => !(exemptions.data ?? []).some((x) => x.memberSub === c.sub))}
                      // Shared placeholder. The accessible name carries the exemption-specific wording.
                      placeholder={t("common.memberSearch")}
                      ariaLabel={t("adminAuth.ssoExemptionSearch")}
                      inputTestId="sso-exemption-input"
                      listTestId="sso-exemption-list"
                      itemTestId="sso-exemption-add"
                      unknownMemberLabel={t("spaceMembers.unknownMember")}
                      inputSize="sm"
                    />
                    {/* Distinguish a failed directory read from "no matches". */}
                    {exemptCandidates.isError && (
                      <span className="text-xs text-fg-dim" data-testid="sso-exemption-candidates-failed">{t("adminAuth.memberSearchFailed")}</span>
                    )}
                  </div>
                </>
              )}
            </div>
            )}
          </div>
        )}

        {/* Plan (`entitled`) and missing admin factor (`canEnable`) get separate reasons, since only the
            second is fixable right away. */}
        {m && methods.data?.secondFactorRequired && (
          <div className={METHOD_ROW} data-policy-row data-testid="sign-in-method-second-factor-required">
            <div className={METHOD_ROW_HEAD}>
              <div className="min-w-0 flex-1">
                <div className="font-medium">{t("adminAuth.secondFactorRequired")}</div>
                <div className="text-xs text-fg-dim">{t("adminAuth.secondFactorRequiredBody")}</div>
              </div>
              {!methods.data.secondFactorRequired.entitled && (
                <span className="text-xs text-fg-dim" data-testid="second-factor-unentitled">{t("adminAuth.method_unentitled")}</span>
              )}
              <Switch checked={!!methods.data.secondFactorRequired.selected} testId="second-factor-required-toggle"
                ariaLabel={t("adminAuth.secondFactorRequired")}
                disabled={!canManageStance || !methods.data.secondFactorRequired.entitled
                  || (!methods.data.secondFactorRequired.selected && !methods.data.secondFactorRequired.canEnable)}
                onChange={(on: boolean) => setConfirming({ stance: "factor", to: on })} />
            </div>
            {/* Below the head row: as a flex sibling this sentence would shrink the title column to zero. */}
            {methods.data.secondFactorRequired.entitled
              && !methods.data.secondFactorRequired.canEnable
              && !methods.data.secondFactorRequired.selected && (
              <div className="text-xs text-[var(--state-warning-fg)]" data-testid="second-factor-no-admin">{t("adminAuth.secondFactorNoAdmin")}</div>
            )}
            {/* Allowed kinds, shown once a second factor is required. Passkeys resist phishing but are
                bound to the host, which codes are not. */}
            {methods.data.secondFactorRequired.selected && canManageStance && ((sf) => {
              // Refusable options are disabled with the reason beside the picker. Unknown codes stay
              // enabled so the 409 explains. The server is the real check.
              const refused = new Map(STANCE_CHOICES.flatMap((s) => {
                // Never disable the current stance.
                if (s === sf.stance) return [];
                const why = refusalText(sf.stanceRefusals?.[s] ?? undefined);
                return why ? [[s, why] as const] : [];
              }));
              return (
              <div className="flex flex-col gap-1 border-t border-border pt-1.5" data-testid="second-factor-kinds">
                <div className="text-xs text-fg-dim">{t("adminAuth.secondFactorKindsLead")}</div>
                <Select size="sm" value={sf.stance ?? "any"}
                  ariaLabel={t("adminAuth.secondFactorKindsLead")} testId="second-factor-kinds-select"
                  options={STANCE_CHOICES.map((s) => ({
                    value: s,
                    label: t(STANCE_LABEL[s]),
                    disabled: refused.has(s),
                  }))}
                  onChange={(v) => setPickingStance(v as FactorStance)} />
                {[...refused].map(([s, why]) => (
                  <div key={s} className="text-xs text-[var(--state-warning-fg)]" data-testid={`stance-refused-${s}`}>
                    {t("adminAuth.stanceRefused", { kind: t(STANCE_LABEL[s]), reason: why })}
                  </div>
                ))}
              </div>
              );
            })(methods.data.secondFactorRequired)}
          </div>
        )}

      </div>
    </SettingsSection>
    )}

      <ConfirmDialog
        open={revokingExemption !== null}
        title={t(CONFIRM_COPY.ssoExemptionRevoke!.title)}
        message={revokingExemption ? t("adminAuth.ssoExemptionRevokeConfirm", { sub: nameOf(revokingExemption) }) : ""}
        confirmTestId="sso-exemption-revoke-confirm"
        confirmLabel={t("adminAuth.ssoExemptionRevoke")}
        onClose={() => setRevokingExemption(null)}
        onConfirm={() => {
          if (revokingExemption) revokeExemption.mutate(revokingExemption, {
            onSuccess: () => notify.success(t("toast.saved")),
            onError: (e) => notify.error(e instanceof ApiError && e.code === "sso_exemption_required" ? t("adminAuth.ssoNeedsExemption") : t("toast.actionFailed")),
          });
          setRevokingExemption(null);
        }}
      />
      {/* Each message says what changes. The testid is keyed to the stance, whatever the direction. */}
      <ConfirmDialog
        open={confirming !== null}
        title={confirming ? stanceQuestion(confirming).title : ""}
        message={confirming ? stanceQuestion(confirming).message : ""}
        warning={confirming?.stance === "sso" && confirming.to ? ssoTestWarning : undefined}
        confirmTestId={confirming?.stance === "sso" ? "sso-required-confirm" : "second-factor-required-confirm"}
        confirmLabel={t(confirming?.to === false ? "adminAuth.stanceStopRequiringAction" : "adminAuth.stanceRequireAction")}
        onClose={() => setConfirming(null)}
        onConfirm={() => {
          if (confirming?.stance === "factor") saveFactorPolicy(confirming.to);
          else if (confirming) saveSsoStance(confirming.to);
          setConfirming(null);
        }}
      />
      {/* Narrowing signs people out immediately, so the dialog shows how many members are affected. */}
      {pickingStance !== null && (
        <StanceConfirm stance={pickingStance} onClose={() => setPickingStance(null)}
          onConfirm={() => { saveStance(pickingStance); setPickingStance(null); }} />
      )}
      {/* Confirms closing all but one way in, naming the method that remains. */}
      <ConfirmDialog
        open={lastWayIn !== null}
        title={t("adminConnections.confirmLastWayInTitle")}
        message={lastWayIn ? t("adminConnections.confirmLastWayInBody", { door: doorName(lastWayIn.door) }) : ""}
        warning={recoveryLink}
        confirmTestId="admin-last-way-in-confirm"
        confirmLabel={t("adminConnections.confirmLastWayInAction")}
        onClose={() => setLastWayIn(null)}
        onConfirm={() => { lastWayIn?.retry(); setLastWayIn(null); }}
      />
      {/* Deleting a connection would lock out these members, listed by display name. */}
      <ConfirmDialog
        open={membersStranded !== null}
        title={t("adminConnections.confirmStrandedTitle")}
        message={membersStranded ? t("adminConnections.confirmStrandedBody", { names: membersStranded.subs.map(nameOf).join(", ") }) : ""}
        warning={recoveryLink}
        confirmTestId="admin-members-stranded-confirm"
        confirmLabel={t("adminConnections.delete")}
        onClose={() => setMembersStranded(null)}
        onConfirm={() => { membersStranded?.retry(); setMembersStranded(null); }}
      />
      <ConfirmDialog
        open={deleting !== null}
        title={t("adminConnections.deleteTitle")}
        message={deleting ? t("adminConnections.deleteConfirm", { name: connectionName(deleting) }) : ""}
        confirmLabel={t("adminConnections.delete")}
        confirmTestId="admin-connection-delete-confirm"
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (deleting) {
            const id = deleting.id;
            remove.mutate({ id }, {
              onSuccess: () => notify.success(t("adminConnections.deleted")),
              onError: (e) => { if (!askedFirst(e, () => remove.mutate({ id, confirm: true }, { onSuccess: () => notify.success(t("adminConnections.deleted")), onError }))) onError(e); },
            });
          }
          setDeleting(null);
        }}
      />
    </>
  );
}

/**
 * Confirmation before changing the allowed second-factor kinds. A separate component so the impact
 * query only runs while the dialog is open.
 */
function StanceConfirm(
  { stance, onClose, onConfirm }: { stance: FactorStance; onClose: () => void; onConfirm: () => void },
) {
  const { t } = useTranslation();
  const impact = useStanceImpact(stance);
  const n = impact.data?.signedOut ?? 0;
  // `n` is 0 on a failed read too, so an error swaps in "could not check" and a retry. Kept as one dialog
  // element because confirm-heading-coverage.test.ts counts them.
  return (
    <ConfirmDialog
      open
      // Not the switch's label: the requirement is already on and the question is which kinds count.
      title={t(CONFIRM_COPY.kinds.title)}
      message={impact.isError ? t("adminAuth.stanceImpactUnknown") : [
        // Uses a `_zero` variant so zero affected members gets its own sentence in every locale.
        t("adminAuth.stanceConfirmSweep", { count: n }),
        // Passkeys cannot be exported, and losing one means contacting the operator.
        stance === "passkey" ? t("adminAuth.stancePasskeyWarning") : "",
        t("adminAuth.stanceConfirmTail"),
      ].filter(Boolean).join(" ")}
      confirmTestId="second-factor-kinds-confirm"
      confirmLabel={impact.isError ? t("common.loadRetry") : t("adminAuth.stanceKindsAction")}
      tone={impact.isError ? "primary" : "danger"}
      onClose={onClose}
      onConfirm={impact.isError ? () => { void impact.refetch(); } : onConfirm}
    />
  );
}

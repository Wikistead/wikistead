import { SettingsSection } from "../ui/SettingsSection";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link2, Check } from "lucide-react";
import { Button } from "../ui/Button";
import { notify } from "../ui/toast";
import { ApiError } from "../data/apiClient";
import { startAuthentication } from "@simplewebauthn/browser";
import {
  useMyConnections, useStartConnectionLink, useUnlinkConnection, useMyFactors, useMyRecoveryCodes,
  useRecoveryReauthChallenge, type AccountConnection,
} from "../data/queries";
import { browserCanUseFactorKind, proofBeginsOnChoice } from "./factor-kind";
import { ProviderMark } from "../app/ProviderMark";
import { connectionName } from "../app/LoginScreen";
import { useProductName } from "../app/product-name";
import { LoadFailed } from "../ui/LoadFailed";
import {
  RecoveryReauthForm, proofsHeld, initialMethod, pickReauthMethod, type ReauthMethod,
} from "./RecoveryCodesPanel";
import { useIssuerReauth } from "./issuer-reauth";

// Links more OIDC connections to an existing account after re-authentication. The IdP round trip comes
// back as `?linked=1` or `?linkError=<reason>` from /auth/link-callback.

/** Reads `?linked=1` / `?linkError=<reason>` left by the link-callback redirect. */
function useLinkResult(): void {
  const { t } = useTranslation();
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("linked") === "1") notify.success(t("account.connectionLinked"));
    else if (params.get("linkError") === "taken") notify.error(t("account.connectionLinkTaken"));
    else if (params.get("linkError")) notify.error(t("account.connectionLinkFailed"));
    if (params.has("linked") || params.has("linkError")) {
      params.delete("linked"); params.delete("linkError");
      const qs = params.toString();
      window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : ""));
    }
    // Once, on mount.
  }, []);
}

function ConnectionRow({ conn, onLink, onUnlink, busy }: {
  conn: AccountConnection; onLink: () => void; onUnlink: () => void; busy: boolean;
}) {
  const { t } = useTranslation();
  const product = useProductName();
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-border p-2" data-testid={`connection-row-${conn.id}`}>
      <div className="flex items-center gap-2 text-sm">
        {conn.brand && <ProviderMark preset={conn.brand} />}
        <span>{connectionName(conn, t, product)}</span>
      </div>
      {conn.linked ? (
        <div className="flex items-center gap-2">
          <span className="flex items-center gap-1 text-xs text-fg-dim" data-testid={`connection-linked-${conn.id}`}>
            <Check size={14} aria-hidden />{t("account.connectionLinkedBadge")}
          </span>
          <Button variant="dangerGhost" size="sm" type="button" disabled={busy} data-testid={`connection-unlink-${conn.id}`} onClick={onUnlink}>
            {t("account.connectionUnlinkButton")}
          </Button>
        </div>
      ) : (
        <Button variant="default" type="button" disabled={busy} data-testid={`connection-link-${conn.id}`} onClick={onLink}>
          {t("account.connectionLinkButton")}
        </Button>
      )}
    </div>
  );
}

export function ConnectionsLinkPanel() {
  const { t } = useTranslation();
  const product = useProductName();
  useLinkResult();
  const connections = useMyConnections();
  const factors = useMyFactors();
  const recovery = useMyRecoveryCodes(); // shares its cache with RecoveryCodesPanel
  const start = useStartConnectionLink();
  const unlink = useUnlinkConnection();
  // The recovery-code passkey challenge is keyed to tenant and member, so it serves here too.
  const challenge = useRecoveryReauthChallenge();

  const [pendingId, setPendingId] = useState<string | null>(null);
  // Link and unlink share one re-auth form, and the pending action selects which mutation runs afterwards.
  const [pendingAction, setPendingAction] = useState<"link" | "unlink" | null>(null);
  const [proving, setProving] = useState<null | { code: string; password: string }>(null);
  const [method, setMethod] = useState<ReauthMethod | null>(null);
  // The trip to the account issuer carries which connection and which action, so the row reopens on return.
  const issuer = useIssuerReauth("connections");

  const methods = proofsHeld({
    factors: factors.data?.factors ?? [],
    hasPassword: recovery.data?.hasPassword === true,
    webauthn: browserCanUseFactorKind("passkey"),
    issuerReauth: recovery.data?.issuerReauth === true,
  });
  const onlyMethod = initialMethod(methods);

  useEffect(() => {
    if (issuer.failed) { notify.error(t("account.connectionReauthFailed")); issuer.clear(); return; }
    if (!issuer.proved) return;
    let back: { id?: unknown; action?: unknown } = {};
    try { back = JSON.parse(issuer.saved) as typeof back; } catch { /* nothing to reopen */ }
    if (typeof back.id !== "string" || (back.action !== "link" && back.action !== "unlink")) { issuer.clear(); return; }
    setPendingId(back.id); setPendingAction(back.action); setProving({ code: "", password: "" }); setMethod("issuer");
  }, [issuer.proved, issuer.failed]);

  const beginAction = (action: "link" | "unlink", id: string) => {
    setPendingId(id);
    setPendingAction(action);
    setProving({ code: "", password: "" });
    setMethod(onlyMethod);
  };
  const cancel = () => { setPendingId(null); setPendingAction(null); setProving(null); setMethod(null); issuer.clear(); };

  const failed = (e: unknown) => {
    if (e instanceof ApiError && e.code === "reauth_required") return notify.error(t("account.connectionReauthFailed"));
    if (e instanceof ApiError && e.code === "factor_locked") return notify.error(t("account.recoveryReauthFailed"));
    if (e instanceof ApiError && e.code === "last_way_in") return notify.error(t("account.connectionUnlinkLastWay"));
    notify.error(pendingAction === "unlink" ? t("account.connectionUnlinkFailed") : t("account.connectionLinkFailed"));
  };

  const goToUrl = (res: { url: string } | null | undefined) => {
    if (!res?.url) return notify.error(t("account.connectionLinkFailed"));
    window.location.href = res.url; // full-page navigation to the IdP
  };

  const finishUnlink = async (connectionId: string, proof: { password?: string; code?: string; passkey?: unknown; issuerReauth?: true }) => {
    // error-path: both callers (submitProof, proveWithPasskey) await this inside a try that words the failure
    await unlink.mutateAsync({ connectionId, proof });
    notify.success(t("account.connectionUnlinked"));
    cancel();
  };

  const submitProof = async () => {
    if (!proving || !pendingId) return;
    try {
      const proof = method === "totp" ? { code: proving.code.trim() } : method === "password" ? { password: proving.password }
        : method === "issuer" ? { issuerReauth: true as const } : {};
      if (pendingAction === "unlink") await finishUnlink(pendingId, proof);
      else goToUrl(await start.mutateAsync({ connectionId: pendingId, proof }));
    } catch (e) {
      if (method === "issuer") issuer.clear();
      failed(e);
    }
  };

  const proveWithPasskey = async () => {
    if (!pendingId) return;
    try {
      const started = await challenge.mutateAsync();
      if (!started?.options) return notify.error(t("account.connectionReauthFailed"));
      const assertion = await startAuthentication({ optionsJSON: started.options as never });
      if (pendingAction === "unlink") await finishUnlink(pendingId, { passkey: assertion });
      else goToUrl(await start.mutateAsync({ connectionId: pendingId, proof: { passkey: assertion } }));
    } catch (e) {
      if (e instanceof ApiError) return failed(e);
      // Includes a dismissed passkey prompt.
      notify.error(t("account.connectionReauthFailed"));
    }
  };

  const rows = (connections.data ?? []).filter((c) => c.kind === "oidc" || c.kind === "platform");
  // Hidden while loading and on password-only tenants. A failed fetch is reported and stays visible.
  if (connections.isLoading) return null;
  if (connections.isError) return (
    <SettingsSection icon={Link2} heading={t("account.connectionsTitle")} testId="connections-link-panel">
      <LoadFailed testId="connections-link-failed" onRetry={() => { void connections.refetch(); }} />
    </SettingsSection>
  );
  if (rows.length === 0) return null;

  return (
    <SettingsSection icon={Link2} heading={t("account.connectionsTitle")} testId="connections-link-panel"
      description={<span data-testid="connections-explainer">{t("account.connectionsExplainer")}</span>}>
      <div className="flex flex-col gap-2">
        {rows.map((conn) =>
          pendingId === conn.id && proving ? (
            <RecoveryReauthForm key={conn.id} method={method} methods={methods} proving={proving} onChange={setProving}
              onPick={(m) => pickReauthMethod(m, {
                setMethod, resetProof: () => setProving({ code: "", password: "" }), present: () => void proveWithPasskey(),
              })}
              busy={start.isPending || unlink.isPending} passkeyBusy={challenge.isPending}
              onSubmit={() => void submitProof()} onPasskey={() => void proveWithPasskey()}
              onCancel={cancel}
              issuer={{ proved: issuer.proved, starting: issuer.starting,
                onStart: () => void issuer.start(JSON.stringify({ id: conn.id, action: pendingAction }))
                  .then((ok) => { if (!ok) notify.error(t("account.connectionReauthFailed")); }) }}
              prompt={pendingAction === "unlink"
                ? t("account.connectionUnlinkReauthPrompt", { name: connectionName(conn, t, product) })
                : t("account.connectionLinkReauthPrompt", { name: connectionName(conn, t, product) })}
              passkeyLabel={pendingAction === "unlink" ? t("account.connectionUnlinkReauthPasskey") : t("account.connectionLinkReauthPasskey")}
              submitLabel={pendingAction === "unlink" ? t("account.connectionUnlinkButton") : t("account.connectionLinkButton")} />
          ) : (
            <ConnectionRow key={conn.id} conn={conn} busy={start.isPending || unlink.isPending}
              onLink={() => (methods.length === 0
                ? notify.error(t("account.connectionNoProof"))
                : beginAction("link", conn.id))}
              onUnlink={() => (methods.length === 0
                ? notify.error(t("account.connectionNoProof"))
                : beginAction("unlink", conn.id))} />
          ),
        )}
      </div>
    </SettingsSection>
  );
}

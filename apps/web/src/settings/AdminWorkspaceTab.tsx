import { useMail } from "../data/mail-delivery";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Trash2 } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { startAuthentication } from "@simplewebauthn/browser";
import { SettingsSection } from "../ui/SettingsSection";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { ApiError, apiFetch } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";
import {
  useWorkspaceRemoval, useRestoreWorkspaceRemoval, useMyFactors, useMyRecoveryCodes, useRecoveryReauthChallenge,
} from "../data/queries";
import { browserCanUseFactorKind } from "./factor-kind";
import { RecoveryReauthForm, proofsHeld, initialMethod, pickReauthMethod, type ReauthMethod } from "./RecoveryCodesPanel";
import { useIssuerReauth } from "./issuer-reauth";
import { restoreFailureKey, restoredKey } from "../app/WorkspaceRemovalBanner";
import { SettingsPane } from "./SettingsShell";
import { WorkspaceNameSection } from "./WorkspaceNameSection";

// Workspace deletion ("Danger zone"). It needs the typed workspace name and a fresh re-authentication, so
// a stolen session alone cannot schedule it (401 `reauth_required`). Restorable until the deletion date.
type Stage = "idle" | "confirm" | "proving";

export function AdminWorkspaceTab() {
  const { t, i18n } = useTranslation();
  const mail = useMail();
  const { token } = useSession();
  const qc = useQueryClient();
  const state = useWorkspaceRemoval();
  const restore = useRestoreWorkspaceRemoval();
  const factors = useMyFactors();
  const recovery = useMyRecoveryCodes(); // shares its cache with RecoveryCodesPanel
  const challenge = useRecoveryReauthChallenge();

  const [stage, setStage] = useState<Stage>("idle");
  const [typed, setTyped] = useState("");
  const [proving, setProving] = useState({ code: "", password: "" });
  const [method, setMethod] = useState<ReauthMethod | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // The typed name survives the round trip to the identity provider.
  const issuer = useIssuerReauth("workspace-removal");

  useEffect(() => {
    if (issuer.failed) { setRefusal(t("adminWorkspace.reauthFailed")); issuer.clear(); return; }
    if (!issuer.proved) return;
    setTyped(issuer.saved); setRefusal(null); setProving({ code: "", password: "" }); setMethod("issuer"); setStage("proving");
  }, [issuer.proved, issuer.failed]);

  const methods = proofsHeld({
    factors: factors.data?.factors ?? [],
    hasPassword: recovery.data?.hasPassword === true,
    webauthn: browserCanUseFactorKind("passkey"),
    issuerReauth: recovery.data?.issuerReauth === true,
  });

  const reset = () => { setStage("idle"); setTyped(""); setProving({ code: "", password: "" }); setMethod(null); issuer.clear(); };
  const begin = () => { setRefusal(null); setStage("confirm"); };
  const toProof = () => {
    if (methods.length === 0) { reset(); setRefusal(t("adminWorkspace.proofUnavailable")); return; }
    setProving({ code: "", password: "" }); setMethod(initialMethod(methods)); setStage("proving");
  };

  const send = async (proof: { password?: string; code?: string; passkey?: unknown; issuerReauth?: true }) => {
    setBusy(true);
    setRefusal(null);
    try {
      await apiFetch("/tenant/removal", token, { method: "POST", body: JSON.stringify({ ...proof, confirmSlug: typed.trim() }) });
      reset();
      // Refresh the banner and this screen from the server.
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["tenant", "removal"] }),
        qc.invalidateQueries({ queryKey: ["tenant", "removal-notice"] }),
      ]);
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      if (proof.issuerReauth) issuer.clear(); // single-use: the next attempt needs a new round trip
      if (code === "confirm_mismatch") { setStage("confirm"); setRefusal(t("adminWorkspace.confirmMismatch")); }
      else if (code === "removal_needs_operator") { reset(); setRefusal(t("adminWorkspace.needsOperator")); }
      else if (code === "removal_already_scheduled") { reset(); void state.refetch(); }
      else if (code === "reauth_required" || code === "factor_locked") notify.error(t("adminWorkspace.reauthFailed"));
      else notify.error(t("adminWorkspace.requestFailed"));
    } finally {
      setBusy(false);
    }
  };
  const submitProof = () => void send(method === "totp" ? { code: proving.code.trim() }
    : method === "issuer" ? { issuerReauth: true } : { password: proving.password });
  const proveWithPasskey = async () => {
    try {
      const started = await challenge.mutateAsync();
      if (!started?.options) return notify.error(t("adminWorkspace.reauthFailed"));
      const assertion = await startAuthentication({ optionsJSON: started.options as never });
      await send({ passkey: assertion });
    } catch {
      notify.error(t("adminWorkspace.reauthFailed")); // a dismissed key prompt: the user cancelled
    }
  };
  // After a restore that could not keep the paid plan, say so, link to upgrade, and allow dismissing.
  const dismissPlanNotice = async () => {
    try {
      await apiFetch("/tenant/removal/plan-notice", token, { method: "DELETE" });
      await qc.invalidateQueries({ queryKey: ["tenant", "removal"] });
    } catch {
      notify.error(t("adminWorkspace.requestFailed"));
    }
  };
  const doRestore = () => restore.mutate(undefined, {
    onSuccess: (state) => notify.success(t(restoredKey(state))),
    onError: (e) => notify.error(t(restoreFailureKey(e))),
  });

  const day = (iso: string) => new Intl.DateTimeFormat(i18n.language, { dateStyle: "long" }).format(new Date(iso));
  const data = state.data;
  const grace = data?.graceDays ?? 30;
  const backups = data?.backupRetentionDays ?? 14;

  return (
    <SettingsPane width="page" testId="admin-workspace" title={t("adminWorkspace.title")}
      description={<>{t("adminWorkspace.body")} <Link to="/admin/branding" className="underline" data-testid="workspace-branding-link">{t("adminWorkspace.brandingLink")}</Link></>}>
      <WorkspaceNameSection />
      {/* The delete zone stays the last section of the tab. */}
      <SettingsSection icon={Trash2} tone="danger" heading={t("adminWorkspace.dangerTitle")} testId="workspace-danger-zone"
        description={<span data-testid="workspace-danger-hint">{t("adminWorkspace.dangerHint", { days: grace })}</span>}>
        {state.isError || factors.isError || recovery.isError ? (
          <LoadFailed testId="workspace-danger-failed" onRetry={() => { void state.refetch(); void factors.refetch(); void recovery.refetch(); }} />
        ) : data?.scheduled ? (
          <div className="flex flex-col gap-2" data-testid="workspace-removal-scheduled">
            <p className="m-0 text-sm font-semibold">{t("adminWorkspace.scheduledTitle")}</p>
            <p className="m-0 text-sm" role="status">{t("adminWorkspace.scheduledBody", { date: day(data.purgeAfter) })}</p>
            <Button variant="primary" className="self-start" onClick={doRestore} disabled={restore.isPending} data-testid="workspace-removal-restore-tab">
              {t("workspaceRemoval.restore")}
            </Button>
          </div>
        ) : data ? (
          <div className="flex flex-col gap-3">
            {data.paidPlanEnded && (
              <div className="flex flex-col gap-2 rounded-md border border-border p-3" role="status" data-testid="workspace-plan-ended">
                <p className="m-0 text-sm font-semibold">{t("adminWorkspace.planEndedTitle")}</p>
                <p className="m-0 text-sm">{t("adminWorkspace.planEndedBody")}</p>
                <div className="flex flex-wrap gap-2">
                  <Link to="/admin/billing" className="text-sm underline" data-testid="workspace-plan-ended-upgrade">
                    {t("adminWorkspace.planEndedUpgrade")}
                  </Link>
                  <Button variant="ghost" size="sm" onClick={() => void dismissPlanNotice()} data-testid="workspace-plan-ended-dismiss">
                    {t("adminWorkspace.planEndedDismiss")}
                  </Button>
                </div>
              </div>
            )}
            {refusal && <p role="alert" className="m-0 text-sm text-destructive" data-testid="workspace-removal-refusal">{refusal}</p>}
            {stage === "idle" && (
              <Button variant="dangerGhost" className="self-start" onClick={begin} data-testid="workspace-removal-open">
                <Trash2 size={14} aria-hidden="true" /> {t("adminWorkspace.button")}
              </Button>
            )}
            {stage === "confirm" && (
              <form className="flex flex-col gap-2" data-testid="workspace-removal-confirm"
                onSubmit={(e) => { e.preventDefault(); if (typed.trim()) toProof(); }}>
                {/* Consequences are shown at the confirm step, so the resting tab stays quiet. */}
                <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm" data-testid="workspace-removal-consequences">
                  <li>{t("adminWorkspace.pointReadOnly", { days: grace })}</li>
                  <li>{t("adminWorkspace.pointBilling")}</li>
                  <li>{t("adminWorkspace.pointDelete", { days: grace })}</li>
                  <li>{t("adminWorkspace.pointBackups", { days: backups })}</li>
                  <li>{t(mail.key("adminWorkspace.pointMail"))}</li>
                </ul>
                <Link to="/settings/account" className="self-start text-sm underline" data-testid="workspace-removal-export">
                  {t("adminWorkspace.exportLink")}
                </Link>
                <label className="flex flex-col gap-1 text-xs text-fg-dim">
                  {t("adminWorkspace.slugLabel", { slug: data.slug ?? "" })}
                  <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus autoComplete="off" data-testid="workspace-removal-slug" />
                </label>
                <div className="flex flex-wrap gap-2">
                  <Button variant="danger" type="submit" disabled={!typed.trim() || busy} data-testid="workspace-removal-slug-continue">
                    {t("adminWorkspace.button")}
                  </Button>
                  <Button variant="ghost" type="button" onClick={reset}>{t("common.cancel")}</Button>
                </div>
              </form>
            )}
            {stage === "proving" && (
              <RecoveryReauthForm method={method} methods={methods} proving={proving} onChange={setProving}
                onPick={(m) => pickReauthMethod(m, {
                  setMethod, resetProof: () => setProving({ code: "", password: "" }), present: () => void proveWithPasskey(),
                })}
                busy={busy} passkeyBusy={challenge.isPending}
                onSubmit={submitProof} onPasskey={() => void proveWithPasskey()}
                onCancel={reset}
                issuer={{ proved: issuer.proved, starting: issuer.starting,
                  onStart: () => void issuer.start(typed.trim()).then((ok) => { if (!ok) notify.error(t("adminWorkspace.reauthFailed")); }) }}
                prompt={t("adminWorkspace.proofPrompt")} passkeyLabel={t("adminWorkspace.proofPasskey")}
                submitLabel={t("adminWorkspace.submit")} />
            )}
          </div>
        ) : null}
      </SettingsSection>
    </SettingsPane>
  );
}

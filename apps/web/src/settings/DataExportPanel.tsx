import { useMail } from "../data/mail-delivery";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, Loader2 } from "lucide-react";
import { startAuthentication } from "@simplewebauthn/browser";
import { SettingsSection } from "../ui/SettingsSection";
import { Button } from "../ui/Button";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { ApiError } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";
import { downloadMyDataExport } from "../data/exportApi";
import {
  useMyDataExport, useRequestDataExport, useMyFactors, useMyRecoveryCodes, useRecoveryReauthChallenge,
} from "../data/queries";
import { browserCanUseFactorKind } from "./factor-kind";
import { RecoveryReauthForm, proofsHeld, initialMethod, pickReauthMethod, type ReauthMethod } from "./RecoveryCodesPanel";
import { useIssuerReauth } from "./issuer-reauth";
import { ACTION_ICONS } from "../components/ui/action-icons";

// "Download my data". Requesting needs fresh re-authentication so a stolen session cannot take the data.
// The archive is built in the background and can be downloaded until it expires.
export function DataExportPanel() {
  const { t, i18n } = useTranslation();
  const { token } = useSession();
  const mail = useMail();
  const current = useMyDataExport();
  const request = useRequestDataExport();
  const factors = useMyFactors();
  const recovery = useMyRecoveryCodes(); // shares its cache with RecoveryCodesPanel
  const challenge = useRecoveryReauthChallenge();

  const [proving, setProving] = useState<null | { code: string; password: string }>(null);
  const [method, setMethod] = useState<ReauthMethod | null>(null);
  const [downloading, setDownloading] = useState(false);
  const issuer = useIssuerReauth("data-export"); // the issuer trip returns here with the proof

  const methods = proofsHeld({
    factors: factors.data?.factors ?? [],
    hasPassword: recovery.data?.hasPassword === true,
    webauthn: browserCanUseFactorKind("passkey"),
    issuerReauth: recovery.data?.issuerReauth === true,
  });
  const onlyMethod = initialMethod(methods);

  useEffect(() => {
    if (issuer.proved) { setProving({ code: "", password: "" }); setMethod("issuer"); }
    else if (issuer.failed) { notify.error(t("dataExport.reauthFailed")); issuer.clear(); }
  }, [issuer.proved, issuer.failed]);

  const cancel = () => { setProving(null); setMethod(null); issuer.clear(); };
  const begin = () => {
    // With nothing to prove with, say so instead of opening an empty chooser.
    if (methods.length === 0) return notify.error(t("dataExport.proofUnavailable"));
    setProving({ code: "", password: "" });
    setMethod(onlyMethod);
  };

  const requested = () => { cancel(); notify.success(t(mail.key("dataExport.requested"))); };
  const failed = (e: unknown) => {
    if (e instanceof ApiError && (e.code === "reauth_required" || e.code === "factor_locked")) return notify.error(t("dataExport.reauthFailed"));
    notify.error(t("dataExport.requestFailed"));
  };

  const submitProof = async () => {
    if (!proving) return;
    try {
      await request.mutateAsync(method === "totp" ? { code: proving.code.trim() } : method === "password" ? { password: proving.password }
        : method === "issuer" ? { issuerReauth: true } : {});
      requested();
    } catch (e) {
      if (method === "issuer") issuer.clear();
      failed(e);
    }
  };
  const proveWithPasskey = async () => {
    try {
      const started = await challenge.mutateAsync();
      if (!started?.options) return notify.error(t("dataExport.reauthFailed"));
      const assertion = await startAuthentication({ optionsJSON: started.options as never });
      await request.mutateAsync({ passkey: assertion });
      requested();
    } catch (e) {
      if (e instanceof ApiError) return failed(e);
      notify.error(t("dataExport.reauthFailed")); // e.g. the key prompt was dismissed
    }
  };

  const download = () => {
    if (downloading) return;
    setDownloading(true);
    void downloadMyDataExport(token).then((status) => {
      setDownloading(false);
      if (status >= 200 && status < 300) return notify.success(t("dataExport.downloaded"));
      notify.error(t("dataExport.downloadFailed"));
      void current.refetch(); // it expired while the screen was open
    });
  };

  const state = current.data ?? null;
  const when = state?.expiresAt ? new Date(state.expiresAt).toLocaleString(i18n.language) : "";

  return (
    <SettingsSection icon={Download} heading={t("dataExport.title")} testId="data-export-panel"
      description={<span data-testid="data-export-hint">{t(mail.key("dataExport.hint"))}</span>}>
      {/* Available proofs come from two other reads. Wait for both so a partial result is not shown as none. */}
      {current.isError || factors.isError || recovery.isError ? (
        <LoadFailed testId="data-export-failed" onRetry={() => { void current.refetch(); void factors.refetch(); void recovery.refetch(); }} />
      ) : proving ? (
        <RecoveryReauthForm method={method} methods={methods} proving={proving} onChange={setProving}
          onPick={(m) => pickReauthMethod(m, {
            setMethod, resetProof: () => setProving({ code: "", password: "" }), present: () => void proveWithPasskey(),
          })}
          busy={request.isPending} passkeyBusy={challenge.isPending}
          onSubmit={() => void submitProof()} onPasskey={() => void proveWithPasskey()}
          onCancel={cancel}
          issuer={{ proved: issuer.proved, starting: issuer.starting,
            onStart: () => void issuer.start().then((ok) => { if (!ok) notify.error(t("dataExport.reauthFailed")); }) }}
          prompt={t("dataExport.reauthPrompt")} passkeyLabel={t("dataExport.reauthPasskey")} submitLabel={t("dataExport.reauthSubmit")} />
      ) : state?.status === "pending" ? (
        <p className="m-0 flex items-center gap-2 text-sm" data-testid="data-export-pending" role="status">
          <Loader2 size={14} className="animate-spin" aria-hidden="true" /> {t(mail.key("dataExport.pending"))}
        </p>
      ) : state?.status === "ready" ? (
        <div className="flex flex-col gap-2" data-testid="data-export-ready">
          <p className="m-0 text-sm">{t("dataExport.ready", { date: when })}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={download} disabled={downloading} data-testid="data-export-download">
              {downloading && <Loader2 size={14} className="animate-spin" />} {t("dataExport.download")}
            </Button>
            <Button variant="ghost" onClick={begin} data-testid="data-export-again">{t("dataExport.requestAgain")}</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {state?.status === "failed" && (
            <p className="m-0 text-sm text-fg-dim" data-testid="data-export-failure">
              {t(state.failure === "too_large" ? "dataExport.failedTooLarge" : "dataExport.failedError")}
            </p>
          )}
          <Button variant="default" className="self-start" onClick={begin} data-testid="data-export-request">
            <ACTION_ICONS.download size={14} aria-hidden /> {t("dataExport.button")}
          </Button>
        </div>
      )}
    </SettingsSection>
  );
}

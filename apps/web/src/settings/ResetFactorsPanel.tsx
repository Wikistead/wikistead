import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShieldOff } from "lucide-react";
import { startAuthentication } from "@simplewebauthn/browser";
import { SettingsSection } from "../ui/SettingsSection";
import { Button } from "../ui/Button";
import { notify } from "../ui/toast";
import { ApiError } from "../data/apiClient";
import { useMyFactors, useMyRecoveryCodes, useRecoveryReauthChallenge, useResetFactors } from "../data/queries";
import { useIssuerReauth } from "./issuer-reauth";
import { browserCanUseFactorKind } from "./factor-kind";
import {
  RecoveryReauthForm, initialMethod, pickReauthMethod, proofsHeld, type ReauthMethod,
} from "./RecoveryCodesPanel";

// Remove all two-factor methods, e.g. after losing a device (recovery codes do not remove them, and
// removing one needs proof of possession). Reuses the recovery re-auth form with its own labels.
export function ResetFactorsPanel() {
  const { t } = useTranslation();
  const factors = useMyFactors();
  const set = useMyRecoveryCodes();
  const reset = useResetFactors();
  const challenge = useRecoveryReauthChallenge();
  const [proving, setProving] = useState<null | { code: string; password: string }>(null);
  const [method, setMethod] = useState<ReauthMethod | null>(null);
  const issuer = useIssuerReauth("factors-reset");

  const hasFactor = (factors.data?.factors ?? []).some((f) => f.confirmedAt);
  const methods = proofsHeld({
    factors: factors.data?.factors ?? [],
    hasPassword: set.data?.hasPassword === true,
    webauthn: browserCanUseFactorKind("passkey"),
    issuerReauth: set.data?.issuerReauth === true,
  });

  useEffect(() => {
    if (issuer.proved) { setProving({ code: "", password: "" }); setMethod("issuer"); }
    else if (issuer.failed) { notify.error(t("account.recoveryReauthIssuerFailed")); issuer.clear(); }
  }, [issuer.proved, issuer.failed]);

  // The panels above already report these failures. Do not offer a destructive action on a failed read.
  if (factors.isError || set.isError) return null;
  // Nothing to reset, or no available proof (the recovery panel explains why).
  if (!hasFactor || methods.length === 0) return null;

  const close = () => { setProving(null); setMethod(null); issuer.clear(); };

  const failed = (e: unknown) => {
    if (e instanceof ApiError && e.code === "reauth_required") return notify.error(t("account.recoveryReauthFailed"));
    if (e instanceof ApiError && e.code === "last_admin_factor") return notify.error(t("account.factorsResetLastAdmin"));
    notify.error(t("account.factorsResetFailed"));
  };

  const done = () => { close(); notify.success(t("account.factorsResetDone")); };

  const submitProof = async () => {
    if (!proving) return;
    try {
      // Send only the chosen proof.
      await reset.mutateAsync(
        method === "totp" ? { code: proving.code.trim() }
        : method === "password" ? { password: proving.password }
        : method === "issuer" ? { issuerReauth: true }
        : {},
      );
      done();
    } catch (e) {
      if (method === "issuer") issuer.clear();
      failed(e);
    }
  };

  const proveWithPasskey = async () => {
    try {
      const started = await challenge.mutateAsync();
      if (!started?.options) return notify.error(t("account.recoveryReauthFailed"));
      const assertion = await startAuthentication({ optionsJSON: started.options as never });
      await reset.mutateAsync({ passkey: assertion });
      done();
    } catch (e) {
      if (e instanceof ApiError) return failed(e);
      notify.error(t("account.recoveryReauthFailed"));
    }
  };

  return (
    <SettingsSection icon={ShieldOff} heading={t("account.factorsResetTitle")} testId="factors-reset-panel"
      description={<span data-testid="factors-reset-explainer">{t("account.factorsResetExplainer")}</span>}>
      {proving ? (
        <RecoveryReauthForm method={method} methods={methods} proving={proving} onChange={setProving}
          onPick={(m) => pickReauthMethod(m, {
            setMethod, resetProof: () => setProving({ code: "", password: "" }), present: () => void proveWithPasskey(),
          })}
          busy={reset.isPending} passkeyBusy={challenge.isPending}
          onSubmit={() => void submitProof()} onPasskey={() => void proveWithPasskey()} onCancel={close}
          issuer={{ proved: issuer.proved, starting: issuer.starting,
            onStart: () => void issuer.start().then((ok) => { if (!ok) notify.error(t("account.recoveryReauthIssuerFailed")); }) }}
          prompt={t("account.factorsResetPrompt")}
          passkeyLabel={t("account.factorsResetPasskey")}
          submitLabel={t("account.factorsResetSubmit")} />
      ) : (
        <Button variant="danger" className="self-start" data-testid="factors-reset-open"
          onClick={() => { setProving({ code: "", password: "" }); setMethod(initialMethod(methods)); }}>
          {t("account.factorsResetButton")}
        </Button>
      )}
    </SettingsSection>
  );
}

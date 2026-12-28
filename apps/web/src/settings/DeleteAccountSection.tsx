import { useMail } from "../data/mail-delivery";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Trash2 } from "lucide-react";
import { startAuthentication } from "@simplewebauthn/browser";
import { SettingsSection } from "../ui/SettingsSection";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { ApiError, apiFetch } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";
import {
  useMyDeletion, useCancelMyDeletion, useMyFactors, useMyRecoveryCodes, useRecoveryReauthChallenge,
} from "../data/queries";
import { browserCanUseFactorKind } from "./factor-kind";
import { RecoveryReauthForm, proofsHeld, initialMethod, pickReauthMethod, type ReauthMethod } from "./RecoveryCodesPanel";
import { useIssuerReauth } from "./issuer-reauth";
import { problemToast } from "../data/problem-message";

// "Delete my account". After the proof the server may answer 409 sole_admin or sole_member (confirm with
// the workspace name). Proofs are single-use, so the sole-member branch asks for the name, then a new
// proof. Users with no password or factor prove it by an emailed link, consumed only once checks pass.
type Stage = "idle" | "workspace" | "proving" | "email" | "emailSent" | "emailConfirm";

/** Query parameter of the emailed link (matches ACCOUNT_DELETION_LINK_PARAM on the server). */
export const DELETION_LINK_PARAM = "deletion_token";

/** Reads the emailed token once and removes it from the address bar and history. */
function takeLinkToken(): string | null {
  if (typeof window === "undefined") return null;
  const url = new URL(window.location.href);
  const token = url.searchParams.get(DELETION_LINK_PARAM);
  if (!token) return null;
  url.searchParams.delete(DELETION_LINK_PARAM);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return token;
}

export function DeleteAccountSection() {
  const { t, i18n } = useTranslation();
  const { logout, token } = useSession();
  const state = useMyDeletion();
  const cancelDeletion = useCancelMyDeletion();
  const factors = useMyFactors();
  const recovery = useMyRecoveryCodes(); // shares its cache with RecoveryCodesPanel
  const challenge = useRecoveryReauthChallenge();

  const [emailToken, setEmailToken] = useState<string | null>(takeLinkToken);
  const [stage, setStage] = useState<Stage>(() => (emailToken ? "emailConfirm" : "idle"));
  const [proving, setProving] = useState({ code: "", password: "" });
  const [method, setMethod] = useState<ReauthMethod | null>(null);
  const [soleMember, setSoleMember] = useState(false);
  const [confirmSlug, setConfirmSlug] = useState("");
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [linkMinutes, setLinkMinutes] = useState(30);
  const issuer = useIssuerReauth("account-deletion");
  const mail = useMail();

  const methods = proofsHeld({
    factors: factors.data?.factors ?? [],
    hasPassword: recovery.data?.hasPassword === true,
    webauthn: browserCanUseFactorKind("passkey"),
    issuerReauth: recovery.data?.issuerReauth === true,
  });
  const onlyMethod = initialMethod(methods);

  // Returning from the issuer: restore the sole-member workspace confirmation made before leaving.
  useEffect(() => {
    if (issuer.failed) { notify.error(t("accountDeletionSettings.reauthFailed")); issuer.clear(); return; }
    if (!issuer.proved) return;
    let back: { soleMember?: unknown; confirmSlug?: unknown } = {};
    try { back = JSON.parse(issuer.saved) as typeof back; } catch { /* a plain deletion */ }
    if (back.soleMember === true && typeof back.confirmSlug === "string") { setSoleMember(true); setConfirmSlug(back.confirmSlug); }
    setProving({ code: "", password: "" }); setMethod("issuer"); setStage("proving");
  }, [issuer.proved, issuer.failed]);

  const reset = () => {
    setStage("idle"); setProving({ code: "", password: "" }); setMethod(null);
    setSoleMember(false); setConfirmSlug(""); setEmailToken(null); issuer.clear();
  };
  const toProof = () => {
    // The emailed link is itself the proof.
    if (emailToken) return void send({ emailToken });
    setProving({ code: "", password: "" }); setMethod(onlyMethod); setStage("proving");
  };
  const begin = () => {
    setRefusal(null);
    if (methods.length === 0) {
      if (state.data?.proofByEmail) return setStage("email");
      return notify.error(t("accountDeletionSettings.proofUnavailable"));
    }
    toProof();
  };

  const askForLink = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      const sent = await apiFetch<{ expiresInMinutes?: number }>("/me/deletion/link", token, { method: "POST" });
      if (typeof sent?.expiresInMinutes === "number") setLinkMinutes(sent.expiresInMinutes);
      setStage("emailSent");
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === "too_many_links" || code === "factor_locked") notify.error(t("accountDeletionSettings.emailTooMany"));
      else if (code === "deletion_already_scheduled") { reset(); void state.refetch(); }
      else notify.error(t("accountDeletionSettings.emailFailed"));
    } finally {
      setBusy(false);
    }
  };

  const send = async (proof: { password?: string; code?: string; passkey?: unknown; emailToken?: string; issuerReauth?: true }) => {
    setBusy(true);
    setRefusal(null);
    try {
      await apiFetch("/me/deletion", token, {
        method: "POST",
        body: JSON.stringify(soleMember ? { ...proof, deleteWorkspace: true, confirmSlug: confirmSlug.trim() } : proof),
      });
      await logout(); // the server ended every session
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      // The issuer's grant is single-use.
      if (proof.issuerReauth) issuer.clear();
      if (code === "sole_admin") { reset(); setRefusal(t("accountDeletionSettings.soleAdmin")); }
      else if (code === "sole_member") { setSoleMember(true); setConfirmSlug(""); setStage("workspace"); }
      else if (code === "confirm_mismatch") { setStage("workspace"); setRefusal(t("accountDeletionSettings.confirmMismatch")); }
      else if (code === "deletion_already_scheduled") { reset(); void state.refetch(); }
      // Expired, used or superseded link: ask for a new one.
      else if (proof.emailToken && (code === "reauth_required" || code === "factor_locked")) { reset(); setRefusal(t("accountDeletionSettings.emailLinkExpired")); }
      else if (code === "reauth_required" || code === "factor_locked") notify.error(t("accountDeletionSettings.reauthFailed"));
      else notify.error(t("accountDeletionSettings.requestFailed"));
    } finally {
      setBusy(false);
    }
  };

  const submitProof = () => void send(method === "totp" ? { code: proving.code.trim() }
    : method === "issuer" ? { issuerReauth: true } : { password: proving.password });
  const proveWithPasskey = async () => {
    try {
      const started = await challenge.mutateAsync();
      if (!started?.options) return notify.error(t("accountDeletionSettings.reauthFailed"));
      const assertion = await startAuthentication({ optionsJSON: started.options as never });
      await send({ passkey: assertion });
    } catch {
      notify.error(t("accountDeletionSettings.reauthFailed")); // includes a dismissed passkey prompt
    }
  };

  const keep = () => {
    cancelDeletion.mutate(undefined, {
      onSuccess: () => notify.success(t("accountDeletionSettings.kept")),
      onError: problemToast(t, "accountDeletionSettings.keepFailed"),
    });
  };

  const day = (iso: string | null) => (iso ? new Intl.DateTimeFormat(i18n.language, { dateStyle: "long" }).format(new Date(iso)) : "");
  const grace = state.data?.graceDays ?? 30;
  const backups = state.data?.backupRetentionDays ?? 14;

  return (
    <SettingsSection icon={Trash2} tone="danger" heading={t("accountDeletionSettings.title")} testId="delete-account"
      description={<span data-testid="delete-account-hint">{t("accountDeletionSettings.hint")}</span>}>
      {state.isError || factors.isError || recovery.isError ? (
        <LoadFailed testId="delete-account-failed" onRetry={() => { void state.refetch(); void factors.refetch(); void recovery.refetch(); }} />
      ) : state.data?.scheduled ? (
        <div className="flex flex-col gap-2" data-testid="delete-account-scheduled">
          <p className="m-0 text-sm" role="status">{t("accountDeletionSettings.scheduled", { date: day(state.data.purgeAfter) })}</p>
          <Button variant="primary" className="self-start" onClick={keep} disabled={cancelDeletion.isPending} data-testid="delete-account-keep">
            {t("accountDeletionSettings.keep")}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {/* Consequences are listed only after the button is pressed. */}
          {stage !== "idle" && (
            <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm" data-testid="delete-account-consequences">
              <li>{t("accountDeletionSettings.pointGrace", { days: grace })}</li>
              <li>{t("accountDeletionSettings.pointKeep")}</li>
              <li>{t("accountDeletionSettings.pointContent")}</li>
              <li>{t("accountDeletionSettings.pointKeys")}</li>
              <li>{t("accountDeletionSettings.pointBackups", { days: backups })}</li>
            </ul>
          )}
          {refusal && <p role="alert" className="m-0 text-sm text-destructive" data-testid="delete-account-refusal">{refusal}</p>}
          {stage === "idle" && (
            <Button variant="dangerGhost" className="self-start" onClick={begin} data-testid="delete-account-open">
              <Trash2 size={14} aria-hidden="true" /> {t("accountDeletionSettings.button")}
            </Button>
          )}
          {stage === "workspace" && (
            <form className="flex flex-col gap-2" data-testid="delete-account-workspace"
              onSubmit={(e) => { e.preventDefault(); if (confirmSlug.trim()) toProof(); }}>
              <p className="m-0 text-sm">{t("accountDeletionSettings.soleMember")}</p>
              <label className="flex flex-col gap-1 text-xs text-fg-dim">
                {t("accountDeletionSettings.slugLabel")}
                <Input value={confirmSlug} onChange={(e) => setConfirmSlug(e.target.value)} autoFocus
                  autoComplete="off" data-testid="delete-account-slug" />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button variant="danger" type="submit" disabled={!confirmSlug.trim()} data-testid="delete-account-slug-continue">
                  {t("accountDeletionSettings.deleteBoth")}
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
                onStart: () => void issuer.start(JSON.stringify({ soleMember, confirmSlug: confirmSlug.trim() }))
                  .then((ok) => { if (!ok) notify.error(t("accountDeletionSettings.reauthFailed")); }) }}
              prompt={t("accountDeletionSettings.reauthPrompt")} passkeyLabel={t("accountDeletionSettings.reauthPasskey")}
              submitLabel={soleMember ? t("accountDeletionSettings.deleteBoth") : t("accountDeletionSettings.reauthSubmit")} />
          )}
          {stage === "email" && (
            <div className="flex flex-col gap-2" data-testid="delete-account-email">
              <p className="m-0 text-sm">{t(mail.key("accountDeletionSettings.emailOffer"))}</p>
              <div className="flex flex-wrap gap-2">
                {mail.pick(
                  <Button variant="danger" onClick={() => void askForLink()} disabled={busy} data-testid="delete-account-email-send">
                    {t(mail.key("accountDeletionSettings.emailSend"))}
                  </Button>,
                null,
                )}
                <Button variant="ghost" type="button" onClick={reset}>{t("common.cancel")}</Button>
              </div>
            </div>
          )}
          {stage === "emailSent" && (
            <p className="m-0 text-sm" role="status" data-testid="delete-account-email-sent">
              {t(mail.key("accountDeletionSettings.emailSent"), { minutes: linkMinutes })}
            </p>
          )}
          {stage === "emailConfirm" && (
            <div className="flex flex-col gap-2" data-testid="delete-account-email-confirm">
              <p className="m-0 text-sm">{t("accountDeletionSettings.emailConfirmPrompt")}</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="danger" onClick={() => void send({ emailToken: emailToken ?? "" })} disabled={busy} data-testid="delete-account-email-submit">
                  {t("accountDeletionSettings.reauthSubmit")}
                </Button>
                <Button variant="ghost" type="button" onClick={reset}>{t("common.cancel")}</Button>
              </div>
            </div>
          )}
        </div>
      )}
    </SettingsSection>
  );
}

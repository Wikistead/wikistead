import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { PasswordInput } from "../ui/PasswordInput";
import { NoticeBand } from "../ui/NoticeBand";
import { assetUrl } from "../data/apiClient";
import { isServerFault } from "./serverFault";

// Sets a password for a password invite or a reset (only the endpoint differs). Input errors are
// specific, but every invalid-link cause shares one message so a dead link reveals nothing.
//
// An emailed invite also requires a one-time code sent to the invited address, since the link itself can
// be copied or forwarded (server: auth/invite-address-proof.ts). A workspace invite link carries no
// address, so `askEmail` adds an address field and the code is always required.
export const PASSWORD_MIN = 12;

type CodeState = "idle" | "sending" | "sent";

export function SetPasswordForm({ token, mode, onDone, needsCode: needsCodeProp = false, email = null, askEmail = false }: {
  token: string; mode: "accept" | "reset";
  /** `pending`: an invite link with approval on filed a join request (202), and nobody is signed in yet. */
  onDone: (result?: { pending: boolean }) => void; needsCode?: boolean; email?: string | null; askEmail?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const fieldId = useId();
  // Asked on accept only: a password invite has no other source for a name.
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<
    "weak" | "breached" | "mismatch" | "link" | "unavailable" | "seatPurchaseFailed" | "seatFull" | "codeRequired" | "codeInvalid" | "codeRateLimited" | "codeSendFailed" | "codeLocked" | "proofUnavailable"
    | "emailInvalid" | "linkDomain" | "identifierTaken" | null
  >(null);
  const [needsCode, setNeedsCode] = useState(mode === "accept" && (needsCodeProp || askEmail));
  const [typedEmail, setTypedEmail] = useState("");
  const codeAddress = askEmail ? typedEmail.trim() : email;
  const [code, setCode] = useState("");
  const [codeState, setCodeState] = useState<CodeState>("idle");

  const sendCode = async () => {
    if (codeState === "sending") return;
    setCodeState("sending");
    setError(null);
    try {
      // Send the code email in this page's language.
      const payload = JSON.stringify({ token, language: i18n.language, ...(askEmail ? { email: typedEmail.trim() } : {}) });
      const res = await fetch(assetUrl("/auth/local/accept/code"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: payload,
      });
      if (res.status === 204) { setCodeState("sent"); return; }
      if (res.status === 200) { setNeedsCode(false); setCodeState("idle"); return; } // no code needed
      setCodeState("idle");
      const body = (await res.json().catch(() => null)) as { code?: string } | null;
      if (body?.code === "code_rate_limited") { setError("codeRateLimited"); return; }
      if (body?.code === "code_locked") { setError("codeLocked"); return; }
      if (body?.code === "address_proof_unavailable") { setError("proofUnavailable"); return; }
      if (body?.code === "invalid_email") { setError("emailInvalid"); return; }
      if (body?.code === "invite_link_domain") { setError("linkDomain"); return; }
      // 503 means the email was not sent. Any other 5xx is a server fault and says nothing about the link.
      if (body?.code === "code_send_failed") { setError("codeSendFailed"); return; }
      setError(isServerFault(res) ? "unavailable" : "link");
    } catch {
      setCodeState("idle");
      setError("unavailable");
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if ([...password].length < PASSWORD_MIN) return setError("weak");
    if (password !== confirm) return setError("mismatch");
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(assetUrl(mode === "accept" ? "/auth/local/accept" : "/auth/local/reset"), {
        method: "POST",
        credentials: "include", // the response sets the session cookie
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token, password,
          ...(mode === "accept" ? { displayName: displayName.trim() } : {}),
          ...(mode === "accept" && needsCode ? { code: code.trim() } : {}),
          ...(mode === "accept" && askEmail ? { email: typedEmail.trim() } : {}),
        }),
      });
      if (res.status === 202) { onDone({ pending: true }); return; }
      if (res.ok) { onDone(); return; }
      // The server's password policy is authoritative. The client check only saves a round trip.
      const body = (await res.json().catch(() => null)) as { code?: string } | null;
      // A server fault is not reported as an invalid link.
      if (isServerFault(res)) { setError("unavailable"); setBusy(false); return; }
      // Valid token, but the address is not proven yet.
      if (body?.code === "address_verification_required") { setNeedsCode(true); setError("codeRequired"); setBusy(false); return; }
      if (body?.code === "invalid_code") { setError("codeInvalid"); setBusy(false); return; }
      // Too many wrong codes for this link: only a resent invitation reopens it (NIST SP 800-63B §5.2.2).
      if (body?.code === "code_locked") { setError("codeLocked"); setBusy(false); return; }
      // The code cannot be emailed for this tenant, so password acceptance is unavailable.
      if (body?.code === "address_proof_unavailable") { setError("proofUnavailable"); setBusy(false); return; }
      // Invite-link refusals: bad address, domain not allowed, or address already in use.
      if (body?.code === "invalid_email") { setError("emailInvalid"); setBusy(false); return; }
      if (body?.code === "invite_link_domain") { setError("linkDomain"); setBusy(false); return; }
      if (body?.code === "identifier_taken") { setError("identifierTaken"); setBusy(false); return; }
      // A failed seat purchase or a full workspace (402 seat_limit) leaves the invite valid, so they get
      // their own messages instead of the invalid-link one.
      setError(body?.code === "weak_password" ? "weak" : body?.code === "breached_password" ? "breached" : body?.code === "seat_purchase_failed" ? "seatPurchaseFailed" : body?.code === "seat_limit" ? "seatFull" : "link");
    } catch {
      setError("unavailable");
    }
    setBusy(false);
  };

  // Only `weak` and `mismatch` are about the password fields, so only they set `aria-invalid`.
  const errorId = "set-password-error-band";
  const describedBy = error ? errorId : undefined;
  const passwordInvalid = error === "weak" || error === "breached" || error === "mismatch";
  const confirmInvalid = error === "mismatch";
  const codeInvalid = error === "codeRequired" || error === "codeInvalid";
  const errorKey: Record<NonNullable<typeof error>, string> = {
    weak: "auth.passwordTooShort",
    breached: "auth.passwordBreached",
    mismatch: "auth.passwordMismatch",
    unavailable: "auth.temporarilyUnavailable",
    seatPurchaseFailed: "auth.seatPurchaseFailedLink",
    seatFull: "auth.errorSeatFull",
    link: "auth.linkDead",
    codeRequired: "auth.inviteCodeRequired",
    codeInvalid: "auth.inviteCodeInvalid",
    codeRateLimited: "auth.inviteCodeRateLimited",
    codeSendFailed: "auth.inviteCodeSendFailed",
    codeLocked: "auth.inviteCodeLocked",
    proofUnavailable: "auth.inviteAddressProofUnavailable",
    emailInvalid: "auth.inviteLinkEmailInvalid",
    linkDomain: "auth.errorInviteLinkDomain",
    identifierTaken: "auth.inviteLinkIdentifierTaken",
  };
  const emailInvalid = error === "emailInvalid" || error === "linkDomain" || error === "identifierTaken";

  return (
    <form className="flex flex-col gap-3" onSubmit={submit} data-testid="set-password">
      {error && (
        <NoticeBand id={errorId} kind="danger" title={t("auth.setPasswordErrorTitle")} testId="set-password-error" role="alert">
          {t(errorKey[error])}
        </NoticeBand>
      )}
      {/* Visible labels instead of placeholders (WCAG 3.3.2). */}
      {mode === "accept" && askEmail && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${fieldId}-email`} className="text-sm font-medium">{t("auth.inviteLinkEmail")}</label>
          <Input id={`${fieldId}-email`} type="email" value={typedEmail} disabled={busy} autoComplete="email"
            aria-describedby={[`${fieldId}-email-hint`, describedBy].filter(Boolean).join(" ")} aria-invalid={emailInvalid}
            data-testid="set-password-email" onChange={(e) => { setTypedEmail(e.target.value); setCodeState("idle"); }} />
          <p id={`${fieldId}-email-hint`} className="m-0 text-xs text-fg-dim">{t("auth.inviteLinkEmailHint")}</p>
        </div>
      )}
      {mode === "accept" && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${fieldId}-name`} className="text-sm font-medium">{t("auth.displayName")}</label>
          <Input id={`${fieldId}-name`} value={displayName} disabled={busy} autoComplete="name"
            aria-describedby={`${fieldId}-name-hint`}
            data-testid="set-password-display-name" onChange={(e) => setDisplayName(e.target.value)} />
          {/* Each hint sits under its own field. */}
          <p id={`${fieldId}-name-hint`} className="m-0 text-xs text-fg-dim">{t("auth.displayNameHint")}</p>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${fieldId}-pw`} className="text-sm font-medium">{t("auth.newPassword")}</label>
        <PasswordInput id={`${fieldId}-pw`} autoComplete="new-password" value={password} disabled={busy}
          aria-describedby={[`${fieldId}-pw-hint`, describedBy].filter(Boolean).join(" ")} aria-invalid={passwordInvalid}
          data-testid="set-password-input" toggleTestId="set-password-input-toggle" onChange={(e) => setPassword(e.target.value)} />
        <p id={`${fieldId}-pw-hint`} className="m-0 text-xs text-fg-dim">{t("auth.passwordHint", { min: PASSWORD_MIN })}</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${fieldId}-confirm`} className="text-sm font-medium">{t("auth.confirmPassword")}</label>
        <PasswordInput id={`${fieldId}-confirm`} autoComplete="new-password" value={confirm} disabled={busy}
          aria-describedby={describedBy} aria-invalid={confirmInvalid}
          data-testid="set-password-confirm" toggleTestId="set-password-confirm-toggle" onChange={(e) => setConfirm(e.target.value)} />
      </div>
      {needsCode && (
        <div className="flex flex-col gap-1.5" data-testid="set-password-code-step">
          <label htmlFor={`${fieldId}-code`} className="text-sm font-medium">{t("auth.inviteCodeLabel")}</label>
          <p id={`${fieldId}-code-hint`} className="m-0 text-xs text-fg-dim">{t("auth.inviteCodeHint", { email: codeAddress ?? "" })}</p>
          <div className="flex gap-2">
            <Input id={`${fieldId}-code`} value={code} disabled={busy} inputMode="numeric" autoComplete="one-time-code" maxLength={12}
              aria-describedby={[`${fieldId}-code-hint`, describedBy].filter(Boolean).join(" ")} aria-invalid={codeInvalid}
              data-testid="set-password-code" onChange={(e) => setCode(e.target.value)} />
            <Button variant="default" type="button" disabled={busy || codeState === "sending" || (askEmail && !typedEmail.trim())} data-testid="set-password-send-code"
              onClick={() => void sendCode()}>
              {codeState === "sending" && <Loader2 size={16} className="animate-spin" />}
              {t(codeState === "sent" ? "auth.inviteCodeResend" : "auth.inviteCodeSend")}
            </Button>
          </div>
          {codeState === "sent" && <p className="m-0 text-xs text-fg-dim" role="status" data-testid="set-password-code-sent">{t("auth.inviteCodeSent")}</p>}
        </div>
      )}
      <Button variant="primary" type="submit" className="mt-1 w-full" data-testid="set-password-submit" disabled={busy || !password || !confirm || (mode === "accept" && !displayName.trim()) || (needsCode && !code.trim()) || (askEmail && !typedEmail.trim())}>
        {busy && <Loader2 size={16} className="animate-spin" />}
        {t("auth.setPassword")}
      </Button>
    </form>
  );
}

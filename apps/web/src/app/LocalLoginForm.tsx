import { mailFor } from "../data/mail-claims";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { PasswordInput } from "../ui/PasswordInput";
import { NoticeBand } from "../ui/NoticeBand";
import { assetUrl } from "../data/apiClient";
import { FactorStep } from "./FactorStep";
import { isServerFault } from "./serverFault";

// The password sign-in form. Every credential failure shows one message, matching the server, so the
// form cannot be used to find out which accounts exist.
// `onStage` notifies the surrounding screen when the form moves to another step (second factor, or the
// `forgot` reset request) so it can hide its own title and other sign-in options.
export type LocalStage = "required" | "enrolment-required" | "forgot";

export function LocalLoginForm({ returnTo, disabled, onStage, onEngage, mailOff }: {
  returnTo: string; disabled?: boolean; onStage?: (stage: LocalStage | null) => void;
  // Called on the first keystroke, so the screen stops any pending move to the canonical host.
  onEngage?: () => void;
  // The server cannot send mail, so no reset link can be offered. From the sign-in options.
  mailOff?: boolean;
}) {
  const { t } = useTranslation();
  const fieldId = useId();
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"credentials" | "unavailable" | "tooMany" | null>(null);
  const [forgot, setForgot] = useState(false);
  // The second-factor step on screen, if any: present an existing factor, or enrol one first.
  const [stage, setStage] = useState<"required" | "enrolment-required" | null>(null);
  // The factor kinds accepted. There is no session yet, so this can only come from the sign-in response.
  const [kinds, setKinds] = useState<string[]>([]);
  // Whether the member has live recovery codes, also from the sign-in response. Absent means false.
  const [recovery, setRecovery] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !identifier.trim() || !password) return;
    setBusy(true);
    setFailed(null);
    try {
      const res = await fetch(assetUrl("/auth/local/login"), {
        method: "POST",
        credentials: "include", // the response sets the session cookie
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identifier, password, returnTo }),
      });
      // A server fault is not reported as wrong credentials. A 429 (rate limit) gets its own message too.
      // It is counted whether or not the account exists, so it reveals nothing.
      if (!res.ok) {
        setFailed(isServerFault(res) ? "unavailable" : res.status === 429 ? "tooMany" : "credentials");
        setBusy(false); return;
      }
      const body = (await res.json().catch(() => null)) as
        { returnTo?: string; factor?: "required" | "enrolment-required"; kinds?: string[]; recovery?: boolean } | null;
      // Password accepted but a second factor is required. Only a receipt cookie is set, so stay here.
      if (body?.factor) {
        setStage(body.factor); setKinds(body.kinds ?? []); setRecovery(body.recovery === true);
        onStage?.(body.factor);
        setBusy(false); return;
      }
      // Full navigation (a router push would keep stale cached queries from before this session).
      window.location.href = body?.returnTo || returnTo || "/";
    } catch {
      // The request never completed.
      setFailed("unavailable");
      setBusy(false);
    }
  };

  if (stage) return <FactorStep stage={stage} kinds={kinds} recovery={recovery} returnTo={returnTo} />;
  if (forgot) {
    return (
      <ResetRequestStep
        initialAddress={identifier}
        mailOff={mailOff === true}
        onBack={() => { setForgot(false); onStage?.(null); }}
      />
    );
  }

  // Both fields reference the error band. `unavailable` sets `aria-describedby` but not `aria-invalid`,
  // since nothing typed was wrong.
  const errorId = "login-local-error-band";
  const describedBy = failed ? errorId : undefined;
  const invalid = failed === "credentials";

  // Visible labels instead of placeholders (WCAG 3.3.2).
  return (
    <form className="flex flex-col gap-3" onSubmit={submit} data-testid="login-local">
      {failed && (
        <NoticeBand id={errorId} kind="danger" title={t("auth.errorTitle")} testId="login-local-error" role="alert">
          {t(failed === "unavailable" ? "auth.temporarilyUnavailable" : failed === "tooMany" ? "auth.localTooMany" : "auth.localFailed")}
        </NoticeBand>
      )}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${fieldId}-id`} className="text-sm font-medium">{t("auth.localIdentifier")}</label>
        <Input
          id={`${fieldId}-id`} type="email" autoComplete="username" value={identifier} disabled={disabled || busy}
          aria-describedby={describedBy} aria-invalid={invalid}
          data-testid="login-local-identifier" onChange={(e) => { onEngage?.(); setIdentifier(e.target.value); }}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={`${fieldId}-pw`} className="text-sm font-medium">{t("auth.localPassword")}</label>
          {/* Opens a confirmation step first, so a misclick sends no email. */}
          <button type="button" className="bg-transparent p-0 text-xs text-fg-dim underline hover:text-foreground"
            data-testid="login-local-forgot" disabled={busy}
            onClick={() => { setFailed(null); setForgot(true); onStage?.("forgot"); }}>
            {t("auth.forgotPassword")}
          </button>
        </div>
        <PasswordInput
          id={`${fieldId}-pw`} autoComplete="current-password" value={password} disabled={disabled || busy}
          aria-describedby={describedBy} aria-invalid={invalid}
          data-testid="login-local-password" toggleTestId="login-local-password-toggle"
          onChange={(e) => { onEngage?.(); setPassword(e.target.value); }}
        />
      </div>
      <Button variant="primary" type="submit" className="mt-1 w-full" data-testid="login-local-submit"
        disabled={disabled || busy || !identifier.trim() || !password}>
        {busy && <Loader2 size={16} className="animate-spin" data-testid="login-spinner" />}
        {/* "Sign in with password". "With email" would read as a magic link. */}
        {t("auth.signInLocal")}
      </Button>
    </form>
  );
}

// The password-reset request step: confirm the address, then send. The confirmation is the same whether
// or not an account exists, so it reveals nothing. Only a server fault is reported differently.
function ResetRequestStep({ initialAddress, mailOff, onBack }: { initialAddress: string; mailOff: boolean; onBack: () => void }) {
  const { t } = useTranslation();
  const fieldId = useId();
  const [address, setAddress] = useState(initialAddress);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const mail = mailFor(mailOff);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const identifier = address.trim();
    if (busy || !identifier) return;
    setBusy(true);
    setUnavailable(false);
    const res = await fetch(assetUrl("/auth/local/reset-request"), {
      method: "POST", credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier }),
    }).catch(() => null);
    setBusy(false);
    if (isServerFault(res)) { setUnavailable(true); return; }
    setSentTo(identifier);
  };

  const back = (
    <button type="button" className="self-start bg-transparent p-0 text-sm text-fg-dim underline hover:text-foreground"
      data-testid="login-forgot-back" onClick={onBack}>
      {t("auth.backToSignIn")}
    </button>
  );

  if (sentTo !== null) {
    return (
      <div className="flex flex-col gap-4" data-testid="login-forgot">
        <h1 className="text-xl font-semibold">{t("auth.resetRequestTitle")}</h1>
        <p className="text-sm text-fg-dim" role="status" data-testid="login-local-reset-sent">{t(mail.key("auth.resetSent"), { email: sentTo })}</p>
        {back}
      </div>
    );
  }
  // Without mail, the step says so before anything is typed. The answer is the same for every address.
  return mail.pick(
    <form className="flex flex-col gap-3" onSubmit={send} data-testid="login-forgot">
      <h1 className="text-xl font-semibold">{t("auth.resetRequestTitle")}</h1>
      <p className="text-sm text-fg-dim">{t(mail.key("auth.resetRequestBody"))}</p>
      {unavailable && (
        <NoticeBand id={`${fieldId}-err`} kind="danger" title={t("auth.errorTitle")} testId="login-forgot-error" role="alert">
          {t("auth.temporarilyUnavailable")}
        </NoticeBand>
      )}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${fieldId}-id`} className="text-sm font-medium">{t("auth.localIdentifier")}</label>
        <Input id={`${fieldId}-id`} type="email" autoComplete="username" value={address} disabled={busy}
          aria-describedby={unavailable ? `${fieldId}-err` : undefined}
          data-testid="login-forgot-identifier" onChange={(e) => setAddress(e.target.value)} />
      </div>
      <Button variant="primary" type="submit" className="mt-1 w-full" data-testid="login-forgot-submit" disabled={busy || !address.trim()}>
        {busy && <Loader2 size={16} className="animate-spin" />}
        {t(mail.key("auth.resetRequestSubmit"))}
      </Button>
      {back}
    </form>,
    <div className="flex flex-col gap-4" data-testid="login-forgot">
      <h1 className="text-xl font-semibold">{t("auth.resetRequestTitle")}</h1>
      <p className="text-sm text-fg-dim" role="status" data-testid="login-local-reset-no-mail">{t(mail.key("auth.resetRequestBody"))}</p>
      {back}
    </div>,
  );
}

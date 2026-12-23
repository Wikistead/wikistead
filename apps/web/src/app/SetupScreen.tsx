import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Navigate } from "react-router-dom";
import { Loader2, ShieldCheck } from "lucide-react";
import { AuthCard } from "./AuthCard";
import { assetUrl } from "../data/apiClient";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { PasswordInput } from "../ui/PasswordInput";
import { NoticeBand } from "../ui/NoticeBand";
import { isServerFault } from "./serverFault";
import { PASSWORD_MIN } from "./SetPasswordForm";

// First-run setup of a single-workspace self-host:
//   1. the setup token from the server log, and the workspace name;
//   2. the first administrator's name, email and password;
//   3. done (already signed in): open the workspace or set up two-factor.
// The server enforces every rule, and this screen only checks lengths early.

/** Whether setup is open. `null` while loading, and a failed request counts as closed. */
export function useSetupOpen(enabled = true): boolean | null {
  const q = useQuery({
    queryKey: ["setup-status"],
    enabled,
    queryFn: async () => {
      const r = await fetch(assetUrl("/setup/status"));
      return r.ok;
    },
    staleTime: 60_000,
    retry: false,
  });
  if (!enabled) return false;
  if (q.isPending) return null;
  return q.isError ? false : q.data === true;
}

/** Redirects signed-out visitors to /setup until the instance is set up. Otherwise renders children. */
export function SetupGate({ children }: { children: React.ReactNode }) {
  const open = useSetupOpen();
  if (open === null) return null;
  if (open) return <Navigate to="/setup" replace />;
  return <>{children}</>;
}

type Step = "workspace" | "admin" | "done";
type SetupError =
  | "badToken" | "inProgress" | "closed" | "rateLimited" | "weak" | "breached" | "mismatch"
  | "workspaceName" | "displayName" | "email" | "unavailable";

const ERROR_KEY: Record<SetupError, string> = {
  badToken: "setup.errorBadToken",
  inProgress: "setup.errorInProgress",
  closed: "setup.errorClosed",
  rateLimited: "setup.errorRateLimited",
  weak: "auth.passwordTooShort",
  breached: "auth.passwordBreached",
  mismatch: "auth.passwordMismatch",
  workspaceName: "setup.errorWorkspaceName",
  displayName: "setup.errorDisplayName",
  email: "setup.errorEmail",
  unavailable: "auth.temporarilyUnavailable",
};

export function SetupScreen() {
  const { t } = useTranslation();
  const fieldId = useId();
  const open = useSetupOpen();
  const [step, setStep] = useState<Step>("workspace");
  const [token, setToken] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SetupError | null>(null);

  // Setup closed: nothing to show, except the final step right after finishing.
  if (open === null && step !== "done") return null;
  if (open === false && step !== "done") return <Navigate to="/" replace />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if ([...password].length < PASSWORD_MIN) return setError("weak");
    if (password !== confirm) return setError("mismatch");
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(assetUrl("/setup"), {
        method: "POST",
        credentials: "include", // signs the new administrator in
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: token.trim(), workspaceName: workspaceName.trim(), displayName: displayName.trim(), email: email.trim(), password }),
      });
      if (res.ok) { setStep("done"); setBusy(false); return; }
      const body = (await res.json().catch(() => null)) as { code?: string; field?: string } | null;
      if (isServerFault(res)) setError("unavailable");
      else if (body?.code === "bad_setup_token") { setError("badToken"); setStep("workspace"); }
      else if (body?.code === "setup_in_progress") setError("inProgress");
      else if (body?.code === "rate_limited") setError("rateLimited");
      else if (body?.code === "weak_password") setError("weak");
      else if (body?.code === "breached_password") setError("breached");
      else if (body?.code === "invalid_field" && body.field === "workspaceName") { setError("workspaceName"); setStep("workspace"); }
      else if (body?.code === "invalid_field" && body.field === "displayName") setError("displayName");
      else if (body?.code === "invalid_field") setError("email");
      else if (res.status === 404) setError("closed");
      else setError("unavailable");
    } catch {
      setError("unavailable");
    }
    setBusy(false);
  };

  const errorBand = error && (
    <NoticeBand id={`${fieldId}-error`} kind="danger" title={t("setup.errorTitle")} testId="setup-error" role="alert">
      {t(ERROR_KEY[error], { min: PASSWORD_MIN })}
    </NoticeBand>
  );
  const stepLabel = (n: number) => (
    <p className="mb-1 text-xs font-medium uppercase tracking-wide text-fg-dim" data-testid="setup-step">
      {t("setup.stepOf", { step: n, total: 3 })}
    </p>
  );

  if (step === "done") {
    return (
      <AuthCard testId="setup-card">
        {stepLabel(3)}
        <h1 className="mb-1 text-xl font-semibold">{t("setup.doneTitle")}</h1>
        <p className="mb-4 text-sm text-fg-dim" data-testid="setup-done">{t("setup.doneBody")}</p>
        <div className="flex flex-col gap-2">
          <Button variant="primary" className="w-full" data-testid="setup-open-workspace" onClick={() => { window.location.href = "/"; }}>
            {t("setup.openWorkspace")}
          </Button>
          <Button variant="default" className="w-full" data-testid="setup-two-factor" onClick={() => { window.location.href = "/settings/account/security"; }}>
            <ShieldCheck size={16} aria-hidden="true" />
            {t("setup.setUpTwoFactor")}
          </Button>
        </div>
        <p className="m-0 mt-3 text-xs text-fg-dim">{t("setup.twoFactorHint")}</p>
      </AuthCard>
    );
  }

  if (step === "workspace") {
    return (
      <AuthCard testId="setup-card">
        {stepLabel(1)}
        <h1 className="mb-1 text-xl font-semibold">{t("setup.title")}</h1>
        <p className="mb-4 text-sm text-fg-dim">{t("setup.intro")}</p>
        <form className="flex flex-col gap-3" data-testid="setup-workspace-step"
          onSubmit={(e) => { e.preventDefault(); if (token.trim() && workspaceName.trim()) { setError(null); setStep("admin"); } }}>
          {errorBand}
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${fieldId}-token`} className="text-sm font-medium">{t("setup.tokenLabel")}</label>
            <Input id={`${fieldId}-token`} value={token} autoComplete="off" spellCheck={false} autoFocus
              aria-describedby={`${fieldId}-token-hint`} aria-invalid={error === "badToken"}
              className="font-mono" data-testid="setup-token" onChange={(e) => setToken(e.target.value)} />
            <p id={`${fieldId}-token-hint`} className="m-0 text-xs text-fg-dim">{t("setup.tokenHint")}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${fieldId}-ws`} className="text-sm font-medium">{t("setup.workspaceName")}</label>
            <Input id={`${fieldId}-ws`} value={workspaceName} maxLength={80} autoComplete="organization"
              aria-describedby={`${fieldId}-ws-hint`} aria-invalid={error === "workspaceName"}
              data-testid="setup-workspace-name" onChange={(e) => setWorkspaceName(e.target.value)} />
            <p id={`${fieldId}-ws-hint`} className="m-0 text-xs text-fg-dim">{t("setup.workspaceNameHint")}</p>
          </div>
          <Button variant="primary" type="submit" className="mt-1 w-full" data-testid="setup-next" disabled={!token.trim() || !workspaceName.trim()}>
            {t("setup.next")}
          </Button>
        </form>
      </AuthCard>
    );
  }

  const describedBy = error ? `${fieldId}-error` : undefined;
  return (
    <AuthCard testId="setup-card">
      {stepLabel(2)}
      <h1 className="mb-1 text-xl font-semibold">{t("setup.adminTitle")}</h1>
      <p className="mb-4 text-sm text-fg-dim">{t("setup.adminIntro")}</p>
      <form className="flex flex-col gap-3" onSubmit={submit} data-testid="setup-admin-step">
        {errorBand}
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${fieldId}-name`} className="text-sm font-medium">{t("auth.displayName")}</label>
          <Input id={`${fieldId}-name`} value={displayName} disabled={busy} autoComplete="name" maxLength={120} autoFocus
            aria-describedby={`${fieldId}-name-hint`} aria-invalid={error === "displayName"}
            data-testid="setup-display-name" onChange={(e) => setDisplayName(e.target.value)} />
          <p id={`${fieldId}-name-hint`} className="m-0 text-xs text-fg-dim">{t("auth.displayNameHint")}</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${fieldId}-email`} className="text-sm font-medium">{t("setup.email")}</label>
          <Input id={`${fieldId}-email`} type="email" value={email} disabled={busy} autoComplete="email"
            aria-describedby={`${fieldId}-email-hint`} aria-invalid={error === "email"}
            data-testid="setup-email" onChange={(e) => setEmail(e.target.value)} />
          <p id={`${fieldId}-email-hint`} className="m-0 text-xs text-fg-dim">{t("setup.emailHint")}</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${fieldId}-pw`} className="text-sm font-medium">{t("auth.newPassword")}</label>
          <PasswordInput id={`${fieldId}-pw`} autoComplete="new-password" value={password} disabled={busy}
            aria-describedby={[`${fieldId}-pw-hint`, describedBy].filter(Boolean).join(" ")} aria-invalid={error === "weak" || error === "breached" || error === "mismatch"}
            data-testid="setup-password" toggleTestId="setup-password-toggle" onChange={(e) => setPassword(e.target.value)} />
          <p id={`${fieldId}-pw-hint`} className="m-0 text-xs text-fg-dim">{t("auth.passwordHint", { min: PASSWORD_MIN })}</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${fieldId}-confirm`} className="text-sm font-medium">{t("auth.confirmPassword")}</label>
          <PasswordInput id={`${fieldId}-confirm`} autoComplete="new-password" value={confirm} disabled={busy}
            aria-describedby={describedBy} aria-invalid={error === "mismatch"}
            data-testid="setup-confirm" toggleTestId="setup-confirm-toggle" onChange={(e) => setConfirm(e.target.value)} />
        </div>
        <div className="mt-1 flex gap-2">
          <Button variant="default" type="button" disabled={busy} data-testid="setup-back" onClick={() => { setError(null); setStep("workspace"); }}>
            {t("setup.back")}
          </Button>
          <Button variant="primary" type="submit" className="flex-1" data-testid="setup-submit"
            disabled={busy || !displayName.trim() || !email.trim() || !password || !confirm}>
            {busy && <Loader2 size={16} className="animate-spin" />}
            {t("setup.create")}
          </Button>
        </div>
      </form>
    </AuthCard>
  );
}

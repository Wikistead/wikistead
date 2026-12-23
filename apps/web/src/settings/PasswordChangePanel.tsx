import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, LockKeyhole } from "lucide-react";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { SettingsSection } from "../ui/SettingsSection";
import { SettingsField } from "../ui/SettingsField";
import { notify } from "../ui/toast";
import { ApiError } from "../data/apiClient";
import { useChangePassword, type PasswordDoorInfo } from "../data/queries";

// Change your own password, shown when `/me/factors` reports `password.canChange`. The current password is
// required so a borrowed session cannot take over the account.

/** Error kinds, grouped by what the user can do about them. Exported for tests. */
export type PasswordChangeError = "current" | "short" | "long" | "breached" | "mismatch" | "throttled" | "unavailable" | "failed";

/** Client-side checks in field order. Length counts code points, like the server. */
export function validatePasswordChange(
  args: { current: string; next: string; confirm: string },
  rule: Pick<PasswordDoorInfo, "minLength" | "maxLength">,
): PasswordChangeError | null {
  if (!args.current) return "current";
  const length = [...args.next].length;
  if (length < rule.minLength) return "short";
  if (length > rule.maxLength) return "long";
  if (args.next !== args.confirm) return "mismatch";
  return null;
}

/** Maps the server's response to the same error kinds. Exported for tests. */
export function classifyPasswordChangeFailure(e: unknown): PasswordChangeError {
  if (!(e instanceof ApiError)) return "failed";
  if (e.status === 403) return "current";
  if (e.code === "weak_password") return "short";
  if (e.code === "breached_password") return "breached";
  if (e.status === 429) return "throttled";
  if (e.status >= 500) return "unavailable";
  // 404: password sign-in was disabled or the password removed after the screen loaded.
  return "failed";
}

export function PasswordChangePanel({ rule }: { rule: PasswordDoorInfo }) {
  const { t } = useTranslation();
  const change = useChangePassword();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState<PasswordChangeError | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (change.isPending) return;
    const invalid = validatePasswordChange({ current, next, confirm }, rule);
    if (invalid) { setError(invalid); return; }
    setError(null);
    try {
      await change.mutateAsync({ currentPassword: current, newPassword: next });
      setCurrent(""); setNext(""); setConfirm(""); setShow(false);
      notify.success(t("account.passwordChanged"));
    } catch (err) {
      const kind = classifyPasswordChangeFailure(err);
      // Field errors show under the field. Other errors go to a toast.
      if (kind === "current" || kind === "short") setError(kind);
      else notify.error(t(PASSWORD_TOAST[kind as keyof typeof PASSWORD_TOAST] ?? "account.passwordFailed"));
    }
  };

  const type = show ? "text" : "password";
  const message = (kind: PasswordChangeError) => t(PASSWORD_FIELD_ERROR[kind] ?? "account.passwordFailed", {
    min: rule.minLength, max: rule.maxLength,
  });

  return (
    <SettingsSection icon={LockKeyhole} heading={t("account.passwordTitle")}
      description={t("account.passwordDesc")} testId="password-change-panel">
      <form onSubmit={(e) => void submit(e)} noValidate data-testid="password-change-form">
        <SettingsField label={t("account.passwordCurrent")} error={error === "current" ? message("current") : undefined}>
          <Input type={type} autoComplete="current-password" value={current} disabled={change.isPending}
            data-testid="password-current" onChange={(e) => { setCurrent(e.target.value); if (error === "current") setError(null); }} />
        </SettingsField>
        <SettingsField label={t("auth.newPassword")}
          hint={t("auth.passwordHint", { min: rule.minLength })}
          error={error === "short" || error === "long" ? message(error) : undefined}>
          <Input type={type} autoComplete="new-password" value={next} disabled={change.isPending}
            data-testid="password-new" onChange={(e) => { setNext(e.target.value); if (error === "short" || error === "long") setError(null); }} />
        </SettingsField>
        <SettingsField label={t("account.passwordConfirm")} error={error === "mismatch" ? message("mismatch") : undefined}>
          <Input type={type} autoComplete="new-password" value={confirm} disabled={change.isPending}
            data-testid="password-confirm" onChange={(e) => { setConfirm(e.target.value); if (error === "mismatch") setError(null); }} />
        </SettingsField>
        <label className="mt-3 flex w-fit cursor-pointer items-center gap-2 text-sm text-fg-dim">
          <input type="checkbox" checked={show}
            onChange={(e) => setShow(e.target.checked)} data-testid="password-show" />
          {t("account.passwordShow")}
        </label>
        <Button type="submit" variant="primary" className="mt-4" data-testid="password-submit"
          disabled={change.isPending || !current || !next || !confirm}>
          {change.isPending && <Loader2 size={14} className="animate-spin" />}
          {t("account.passwordSubmit")}
        </Button>
      </form>
    </SettingsSection>
  );
}

const PASSWORD_FIELD_ERROR: Partial<Record<PasswordChangeError, string>> = {
  current: "account.passwordCurrentWrong",
  short: "account.passwordTooShort",
  breached: "account.passwordBreached",
  long: "account.passwordTooLong",
  mismatch: "auth.passwordMismatch",
};
const PASSWORD_TOAST = {
  throttled: "account.passwordThrottled",
  unavailable: "auth.temporarilyUnavailable",
  failed: "account.passwordFailed",
} as const;

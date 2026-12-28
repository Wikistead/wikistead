import { useState } from "react";
import { Toasts } from "../ui/toast";
import { useTranslation } from "react-i18next";
import { AuthCard } from "../app/AuthCard";
import { Button } from "../ui/Button";
import { NoticeBand } from "../ui/NoticeBand";
import { apiFetch } from "../data/apiClient";

// Shown when a user with a pending account deletion signs in. Signing in does not cancel it: the
// server returns 403 for everything until they keep the account or sign out.
export function AccountDeletionHold({ scheduledFor, onKept, onSignOut }: {
  scheduledFor: string;
  /** Called once the request is cancelled, and the caller re-runs the session bootstrap. */
  onKept: () => void;
  onSignOut: () => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: "long" }).format(new Date(scheduledFor));

  const keep = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await apiFetch("/me/deletion", "", { method: "DELETE" });
      onKept();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };

  return (
    <>
    <AuthCard testId="account-deletion-hold">
      <h1 className="mb-2 text-xl font-semibold">{t("accountDeletion.title")}</h1>
      <p className="mb-4 text-sm text-fg-dim" data-testid="account-deletion-date">{t("accountDeletion.body", { date })}</p>
      {failed && (
        <NoticeBand kind="danger" role="alert" className="mb-3" testId="account-deletion-keep-failed" title={t("accountDeletion.keepFailed")}>
          {null}
        </NoticeBand>
      )}
      <div className="flex flex-col gap-2">
        <Button variant="primary" disabled={busy} onClick={() => void keep()} data-testid="account-deletion-keep">
          {t("accountDeletion.keep")}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => void onSignOut()} data-testid="account-deletion-sign-out">
          {t("accountDeletion.signOut")}
        </Button>
      </div>
    </AuthCard>
      {/* The app's own toaster is not mounted here. A failed sign-out is reported through it. */}
      <Toasts />
    </>
  );
}

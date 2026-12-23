import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LogOut } from "lucide-react";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/dialogs";
import { apiFetch, ApiError } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";

// Leave the current workspace (POST /me/leave). The server refuses a last admin with colleagues (409
// sole_admin) and a sole member (409 sole_member). On success the session is gone, so sign out.
export function LeaveWorkspaceSection() {
  const { t } = useTranslation();
  const { logout } = useSession();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const leave = async () => {
    setPending(true);
    try {
      await apiFetch("/me/leave", "", { method: "POST" });
      setOpen(false);
      await logout();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      setOpen(false);
      setError(code === "sole_admin" ? t("leaveWorkspace.soleAdmin") : code === "sole_member" ? t("leaveWorkspace.soleMember") : t("leaveWorkspace.failed"));
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="mb-2" data-testid="leave-workspace">
      <label className="mb-1 block text-sm font-medium">{t("leaveWorkspace.title")}</label>
      <p className="mb-2 text-xs text-fg-dim">{t("leaveWorkspace.hint")}</p>
      {error && <p role="alert" className="mb-2 text-sm text-destructive" data-testid="leave-workspace-error">{error}</p>}
      <Button variant="dangerGhost" onClick={() => { setError(null); setOpen(true); }} data-testid="leave-workspace-open">
        <LogOut size={14} aria-hidden="true" />
        {t("leaveWorkspace.button")}
      </Button>
      <ConfirmDialog
        open={open}
        title={t("leaveWorkspace.confirmTitle")}
        message={t("leaveWorkspace.confirmMessage")}
        confirmLabel={t("leaveWorkspace.confirmButton")}
        confirmTestId="leave-workspace-confirm"
        pending={pending}
        onClose={() => setOpen(false)}
        onConfirm={() => void leave()}
      />
    </section>
  );
}

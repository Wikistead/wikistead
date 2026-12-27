import { useTranslation } from "react-i18next";
import { AuthCard } from "../app/AuthCard";
import { Button } from "../ui/Button";
import { Toasts } from "../ui/toast";
import { useBranding } from "../data/queries";
import { DataExportPanel } from "../settings/DataExportPanel";
import { LeaveWorkspaceSection } from "../settings/LeaveWorkspaceSection";
import { DeleteAccountSection } from "../settings/DeleteAccountSection";

// Shown instead of the app when the workspace's plan has fewer seats than members and this person's
// seat is paused. The server refuses everything except what this screen offers. Access returns by
// itself with the seat, in the same session.
export function SeatPaused({ onSignOut }: { onSignOut: () => Promise<void> }) {
  const { t } = useTranslation();
  const branding = useBranding();
  return (
    <>
      <AuthCard testId="seat-paused" footer={(
        <section className="mt-8 flex w-full max-w-xl flex-col gap-6" aria-labelledby="seat-paused-options" data-testid="seat-paused-options">
          <h2 id="seat-paused-options" className="m-0 text-base font-semibold">{t("seatPaused.stillTitle")}</h2>
          <DataExportPanel />
          <LeaveWorkspaceSection />
          <DeleteAccountSection />
        </section>
      )}>
        <h1 className="mb-2 text-xl font-semibold">
          {t("seatPaused.title", { workspace: branding.data?.displayName || window.location.hostname })}
        </h1>
        <p className="mb-4 text-sm text-fg-dim">{t("seatPaused.body")}</p>
        <Button variant="primary" className="w-full" onClick={() => void onSignOut()} data-testid="seat-paused-sign-out">
          {t("seatPaused.signOut")}
        </Button>
      </AuthCard>
      {/* The app's own toaster is not mounted here. */}
      <Toasts />
    </>
  );
}

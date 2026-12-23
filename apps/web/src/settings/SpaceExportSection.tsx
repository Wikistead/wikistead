import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { FolderDown, Loader2 } from "lucide-react";
import { SettingsSection } from "../ui/SettingsSection";
import { Button } from "../ui/Button";
import { notify } from "../ui/toast";
import { useSession } from "../session/SessionProvider";
import { downloadSpaceExport } from "../data/exportApi";

/**
 * Markdown ZIP export of the space. The archive only contains pages the user can view. Import lives on
 * its own tab.
 */
export function SpaceExportSection({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation();
  const { token } = useSession();
  const [exporting, setExporting] = useState(false);
  const run = () => {
    if (exporting) return;
    setExporting(true);
    void downloadSpaceExport(token, spaceId).then((status) => {
      setExporting(false);
      if (status >= 200 && status < 300) notify.success(t("export.done"));
      else notify.error(t(status === 413 ? "export.tooLarge" : "toast.actionFailed"));
    });
  };
  return (
    <SettingsSection heading={t("export.spaceTitle")} description={t("export.spaceHint")} testId="space-export-section">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="default" disabled={exporting} onClick={run} data-testid="space-export">
          {exporting ? <Loader2 size={14} className="animate-spin" /> : <FolderDown size={14} />} {t("export.spaceButton")}
        </Button>
        <Link to={`/spaces/${spaceId}/settings/import`} className="text-sm text-[var(--accent)] hover:underline" data-testid="space-export-import-link">
          {t("export.importLink")}
        </Link>
      </div>
    </SettingsSection>
  );
}

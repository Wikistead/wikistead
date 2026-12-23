import { useTranslation } from "react-i18next";
import { RightPanel } from "../ui/RightPanel";
import { PageAnalyticsPanel } from "./PageAnalyticsPanel";

// Page analytics in the shared RightPanel, like comments and history. Access is checked by the endpoint
// and the toggle is shown only to managers.
export function AnalyticsRightPanel({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <RightPanel testId="analytics-panel" title={t("pageAnalytics.title")} onClose={onClose}>
      <PageAnalyticsPanel pageId={pageId} />
    </RightPanel>
  );
}

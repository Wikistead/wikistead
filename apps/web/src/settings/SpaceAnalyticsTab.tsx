import { useState } from "react";
import { useOutletContext } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useSpaceAnalytics, type SpaceAnalyticsParams } from "../data/queries";
import { AnalyticsDashboard } from "./AnalyticsDashboard";

// The space analytics tab (managers only). Shows the /spaces/:id/analytics roll-up, which covers only
// pages the caller manages, through the dashboard shared with the tenant tab.
export function SpaceAnalyticsTab() {
  const { t } = useTranslation();
  const { spaceId } = useOutletContext<{ spaceId: string }>();
  const [params, setParams] = useState<SpaceAnalyticsParams>({});
  const { data, isLoading, isError, refetch } = useSpaceAnalytics(spaceId, params);
  return (
    <AnalyticsDashboard
      testId="space-analytics"
      title={t("spaceAnalytics.title")}
      hint={t("spaceAnalytics.hint")}
      data={data}
      isLoading={isLoading}
      isError={isError}
      onRetry={() => { void refetch(); }}
      params={params}
      onParams={(patch) => setParams((p) => ({ ...p, ...patch }))}
    />
  );
}

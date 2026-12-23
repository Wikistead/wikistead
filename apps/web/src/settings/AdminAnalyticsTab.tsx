import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useTenantAnalytics, type SpaceAnalyticsParams } from "../data/queries";
import { AnalyticsDashboard } from "./AnalyticsDashboard";

// Tenant analytics tab. Admins only see pages they manage, so private pages of others are left out. The
// hint says so.
export function AdminAnalyticsTab() {
  const { t } = useTranslation();
  const [params, setParams] = useState<SpaceAnalyticsParams>({});
  const { data, isLoading, isError, refetch } = useTenantAnalytics(params);
  return (
    <AnalyticsDashboard
      testId="tenant-analytics"
      title={t("tenantAnalytics.title")}
      hint={t("tenantAnalytics.hint")}
      data={data}
      isLoading={isLoading}
      isError={isError}
      onRetry={() => { void refetch(); }}
      params={params}
      onParams={(patch) => setParams((p) => ({ ...p, ...patch }))}
    />
  );
}

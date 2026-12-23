import { useTranslation } from "react-i18next";
import { useEntitlements } from "../data/queries";
import { PANEL } from "./panel";
import { UpgradeAction } from "./UpgradeAction";
import { planLabelKey } from "./upgrade-path";

// The page-analytics upsell, shared by the page panel and the dashboard. Analytics is Business-only, so
// "a paid plan" would mislead Pro workspaces. The plan name comes from the server's requiredPlans.
const LEVER = "analytics";

export function AnalyticsUpsell({ testId, className = "" }: { testId: string; className?: string }) {
  const { t } = useTranslation();
  const ent = useEntitlements();
  const planKey = planLabelKey(ent.data?.requiredPlans?.[LEVER]);
  return (
    <div className={`${className} ${PANEL} text-sm text-fg-dim`} data-testid={testId}>
      <p className="m-0">{planKey ? t("pageAnalytics.upsellPlan", { plan: t(planKey) }) : t("pageAnalytics.upsell")}</p>
      <p className="m-0 mt-1"><UpgradeAction testId={`${testId}-action`} /></p>
    </div>
  );
}

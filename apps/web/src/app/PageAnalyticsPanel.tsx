import { useTranslation } from "react-i18next";
import { usePageAnalytics } from "../data/queries";
import { AuthorChip } from "../comments/AuthorChip";
import { PageViewsChart } from "./PageViewsChart";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { AnalyticsUpsell } from "../ui/AnalyticsUpsell";

// Page analytics for page managers (the server enforces this): members who viewed, plus guest and
// anonymous counts kept separate. `entitled:false` shows an upgrade hint instead.
export function PageAnalyticsPanel({ pageId }: { pageId: string }) {
  const { t } = useTranslation();
  const { data, isLoading } = usePageAnalytics(pageId);
  const showAnalyticsSkeleton = useDelayedFlag(isLoading);
  // Skeleton while loading, and nothing when there is no data.
  if (isLoading) return showAnalyticsSkeleton ? <PanelRowsSkeleton testid="analytics-skeleton" /> : null;
  if (!data) return null;
  if (!data.entitled) {
    return <AnalyticsUpsell className="mt-4" testId="analytics-upsell" />;
  }

  const totals = { member: 0, guest: 0, anon: 0 };
  for (const d of data.daily) totals[d.viewerClass] += d.views;
  const members = [...new Set(data.roster.map((r) => r.memberSub))];

  // Content only. AnalyticsRightPanel supplies the panel frame and title.
  return (
    <div data-testid="page-analytics">
      <PageViewsChart daily={data.daily} />
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-fg-dim" data-testid="analytics-totals">
        <span>{t("pageAnalytics.members")}: <b className="text-foreground">{totals.member}</b></span>
        <span>{t("pageAnalytics.guests")}: <b className="text-foreground">{totals.guest}</b></span>
        <span>{t("pageAnalytics.anon")}: <b className="text-foreground">{totals.anon}</b></span>
      </div>
      {members.length > 0 && (
        <div className="mt-2">
          <div className="text-xs text-fg-dim">{t("pageAnalytics.readers")}</div>
          <div className="mt-1 flex flex-wrap gap-2" data-testid="analytics-roster">
            {members.map((sub) => <AuthorChip key={sub} sub={sub} />)}
          </div>
        </div>
      )}
    </div>
  );
}

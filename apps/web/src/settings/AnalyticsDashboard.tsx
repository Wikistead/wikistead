import { useTranslation } from "react-i18next";
import { AnalyticsUpsell } from "../ui/AnalyticsUpsell";
import type { SpaceAnalytics, SpaceAnalyticsParams } from "../data/queries";
import { PageViewsChart } from "../app/PageViewsChart";
import { Input } from "../ui/Input";
import { DateRangePicker } from "../ui/DateRangePicker";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { LoadFailed } from "../ui/LoadFailed";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { SettingsPane } from "./SettingsShell";

// Page-view dashboard shared by the space and tenant analytics tabs. Presentation only: the server
// filters every figure to pages the caller manages.

// Totals per viewer class. In unique mode daily member counts are per-day distincts and do not add up,
// so the member total uses the server's period-wide `memberUnique` when present. Guests and anonymous
// viewers have no durable id, so they are always summed.
export function analyticsTotals(data: Pick<SpaceAnalytics, "daily" | "memberUnique"> | null | undefined) {
  const totals = { member: 0, guest: 0, anon: 0 };
  for (const d of data?.daily ?? []) totals[d.viewerClass] += d.views;
  return { ...totals, member: data?.memberUnique ?? totals.member };
}

export function AnalyticsDashboard({
  title, hint, data, isLoading, isError, onRetry, params, onParams, testId,
}: {
  title: string;
  hint: string;
  data: SpaceAnalytics | null | undefined;
  isLoading: boolean;
  isError?: boolean;
  onRetry?: () => void;
  params: SpaceAnalyticsParams;
  onParams: (patch: Partial<SpaceAnalyticsParams>) => void;
  testId: string;
}) {
  const { t } = useTranslation();
  const totals = analyticsTotals(data);
  const showAnalyticsSkeleton = useDelayedFlag(!data);

  return (
    <SettingsPane width="page" testId={testId} title={title} description={hint}>

      {/* Only the first load shows a skeleton. Later loads keep the controls mounted, or a date change
          would unmount the calendar mid-selection. isError comes first because `data` stays undefined
          after a failed fetch. */}
      {isError ? (
        <LoadFailed testId={`${testId}-failed`} variant="page" onRetry={onRetry} />
      ) : !data ? (
        showAnalyticsSkeleton && <PanelRowsSkeleton testid={`${testId}-skeleton`} />
      ) : !data.entitled ? (
        <AnalyticsUpsell testId={`${testId}-upsell`} />
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-end gap-3" data-testid={`${testId}-controls`}>
            <DateRangePicker
              from={params.from}
              to={params.to}
              onChange={(r) => onParams(r)}
              testId={testId}
            />
            <label className="flex flex-col gap-1 text-xs text-fg-dim">
              {t("spaceAnalytics.viewerClass")}
              <Select size="sm" value={params.viewerClass ?? "all"} testId={`${testId}-class`} ariaLabel={t("spaceAnalytics.viewerClass")}
                options={[
                  { value: "all", label: t("spaceAnalytics.all") },
                  { value: "member", label: t("pageAnalytics.members") },
                  { value: "guest", label: t("pageAnalytics.guests") },
                  { value: "anon", label: t("pageAnalytics.anon") },
                ]}
                onChange={(v) => onParams({ viewerClass: v === "all" ? undefined : v })} />
            </label>
            {/* No sort control: a time series is always ordered by day. */}
            <label className="flex items-center gap-2 text-xs text-fg-dim">
              <Switch checked={!!params.unique} onChange={(v) => onParams({ unique: v })} testId={`${testId}-unique`} ariaLabel={t("spaceAnalytics.unique")} />
              {t("spaceAnalytics.unique")}
            </label>
          </div>

          {/* While refetching, the body fades instead of disappearing. */}
          <div className={isLoading ? "opacity-60 transition-opacity" : "transition-opacity"} data-testid={`${testId}-body`} aria-busy={isLoading}>
          <div className="text-xs text-fg-dim" data-testid={`${testId}-pages`}>{t("spaceAnalytics.pages", { n: data.pages })}</div>
          <div className="mt-2">
            <PageViewsChart daily={data.daily} />
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-fg-dim" data-testid={`${testId}-totals`}>
            <span>{t("pageAnalytics.members")}: <b className="text-foreground">{totals.member}</b></span>
            <span>{t("pageAnalytics.guests")}: <b className="text-foreground">{totals.guest}</b></span>
            <span>{t("pageAnalytics.anon")}: <b className="text-foreground">{totals.anon}</b></span>
          </div>
          {/* Unique mode de-duplicates members, but guest and anonymous counts are per session/day. */}
          {params.unique && (
            <p className="mt-2 text-xs text-fg-dim" data-testid={`${testId}-unique-caveat`}>{t("spaceAnalytics.uniqueCaveat")}</p>
          )}
          </div>
        </>
      )}
    </SettingsPane>
  );
}

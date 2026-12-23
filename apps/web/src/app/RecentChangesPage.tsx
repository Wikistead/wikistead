import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { Link, useNavigate } from "react-router-dom";
import { Activity, History } from "lucide-react";
import { useFeed, type FeedItem } from "../notifications/useNotifications";
import { actorLabel, eventLabel } from "../notifications/feedLabels";
import { Avatar } from "../ui/Avatar";
import { EmptyState } from "../ui/EmptyState";
import { relTime } from "../ui/relative-time";
import { isReviewSupply } from "../review/useReviewQueue";
import { MemberPageLayout } from "./MemberPageLayout";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";

// Recent changes across spaces. The server returns only events on pages the user can view. `patrolled`
// is sent only for spaces the user moderates, and links to the review queue.
export function isUnreviewedForModerator(e: FeedItem): boolean {
  return e.patrolled === false && isReviewSupply(e);
}

export function RecentChangesRoute() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { data, isLoading, isError, refetch } = useFeed();
  const showFeedSkeleton = useDelayedFlag(isLoading);
  const items = data ?? [];

  const open = (e: FeedItem) => { if (e.pageId) navigate(`/p/${e.pageId}`); };

  return (
    <MemberPageLayout title={t("recentChanges.title")} icon={Activity} testId="recent-changes-page">
      {isLoading ? (
        showFeedSkeleton && <PanelRowsSkeleton testid="recent-changes-skeleton" />
      ) : isError ? (
        // Checked before the empty state, so a failed fetch is not shown as "no changes".
        <LoadFailed testId="recent-changes-failed" variant="page" onRetry={() => { void refetch(); }} />
      ) : items.length === 0 ? (
        <EmptyState icon={History} message={t("recentChanges.empty")} data-testid="recent-changes-empty" />
      ) : (
        <ul className="flex flex-col divide-y divide-border rounded-md border border-border" data-testid="recent-changes-list">
          {items.map((e) => (
            <li key={e.id} data-testid="recent-changes-item" className="flex items-center gap-3 px-3 py-2.5">
              {/* The actor's initials chip, seeded by actor id so it survives renames. */}
              <Avatar name={e.actorName ?? actorLabel(e.actor, t)} seed={e.actor} size={28} className="flex-none" />
              <button
                type="button"
                onClick={() => open(e)}
                data-testid={`recent-changes-open-${e.id}`}
                className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-left hover:text-[var(--link)]"
              >
                <span className="line-clamp-2">{eventLabel(e, t)}</span>
                {/* Relative time, absolute on hover. */}
                <time className="text-[length:var(--text-xs)] text-fg-dim" dateTime={e.createdAt} data-tip={relTime(e.createdAt, i18n.language).abs}>
                  {relTime(e.createdAt, i18n.language).rel}
                </time>
              </button>
              {isUnreviewedForModerator(e) && (
                <Link
                  to="/review-queue"
                  data-testid={`recent-changes-unreviewed-${e.id}`}
                  data-tip={t("recentChanges.openQueue")}
                  className="flex-none rounded-full border border-border px-2 py-px text-[length:var(--text-xs)] text-fg-dim no-underline hover:border-[color-mix(in_srgb,var(--border)_70%,var(--fg))] hover:text-foreground"
                >
                  {t("recentChanges.unreviewed")}
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </MemberPageLayout>
  );
}

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { useNavigate } from "react-router-dom";
import { Bell, Inbox, Settings } from "lucide-react";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuLabel, DropdownMenuSeparator } from "../components/ui/dropdown-menu";
import { useUnreadCount, useNotifications, useMarkNotificationRead, useMarkAllRead, type FeedItem } from "./useNotifications";
import { useReviewQueueCount, bellReviewCount } from "../review/useReviewQueue";
import { eventLabel } from "./feedLabels";
import { relTime } from "../ui/relative-time";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { problemToast } from "../data/problem-message";

// Header notification bell. The server filters the list to pages the member can still view.

export function NotificationBell() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const unread = useUnreadCount();
  const list = useNotifications(open); // fetch the inbox only while the popover is open
  const showNotificationsSkeleton = useDelayedFlag(list.isLoading);
  const markRead = useMarkNotificationRead();
  const markAll = useMarkAllRead(); // badge self-service reset
  const count = unread.data ?? 0;
  // The moderator review queue count also lives in the bell. A zero count or a non-moderator draws nothing.
  const review = useReviewQueueCount();
  const reviewCount = bellReviewCount(review.data, review.isError);
  const badgeCount = count + reviewCount;

  const openItem = (e: FeedItem) => {
    if (e.notificationId && !e.read) markRead.mutate(e.notificationId, { onError: problemToast(t) });
    setOpen(false);
    if (e.pageId) navigate(`/p/${e.pageId}`);
  };

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="relative inline-flex h-8 w-8 items-center justify-center rounded-md text-fg-dim hover:bg-panel-2 hover:text-fg"
          aria-label={t("notifications.title")}
          data-testid="notification-bell"
        >
          <Bell size={16} />
          {/* On a failed read, show a warning dot instead of hiding the badge. */}
          {unread.isError ? (
            <span
              className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-[var(--warning)] ring-2 ring-background"
              data-testid="notification-badge-unknown"
              data-tip={t("notifications.unreadCheckFailed")}
              aria-label={t("notifications.unreadCheckFailed")}
            />
          ) : badgeCount > 0 && (
            <span
              className="absolute -right-0.5 -top-0.5 min-w-[15px] rounded-full bg-[var(--accent)] px-[3px] text-[10px] font-semibold leading-[15px] text-white"
              data-testid="notification-badge"
            >
              {badgeCount > 99 ? "99+" : badgeCount}
            </span>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80 max-w-[calc(100vw-1rem)]">
        {/* Watch settings as a gear beside the title, so the footer keeps a single action. */}
        <div className="flex items-center justify-between pr-1">
          <DropdownMenuLabel>{t("notifications.title")}</DropdownMenuLabel>
          <button
            type="button"
            onClick={() => { setOpen(false); navigate("/watches"); }}
            data-testid="notification-watching"
            aria-label={t("notifications.watchSettings")}
            data-tip={t("notifications.watchSettings")}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-dim hover:bg-panel-2 hover:text-foreground"
          >
            <Settings size={14} />
          </button>
        </div>
        <DropdownMenuSeparator />
        {reviewCount > 0 && (
          <>
            <button
              type="button"
              onClick={() => { setOpen(false); navigate("/review-queue"); }}
              data-testid="notification-review-queue"
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-panel-2"
            >
              <Inbox size={14} aria-hidden className="shrink-0 text-fg-dim" />
              <span className="min-w-0 flex-1">{t("notifications.reviewPending", { count: reviewCount })}</span>
            </button>
            <DropdownMenuSeparator />
          </>
        )}
        <div className="max-h-[min(60dvh,24rem)] overflow-y-auto" data-testid="notification-list">
          {list.isLoading && showNotificationsSkeleton && <div className="px-3 py-2"><PanelRowsSkeleton rows={3} testid="notifications-skeleton" /></div>}
          {/* Distinguish a failed load from "nothing new". */}
          {list.isError && <LoadFailed testId="notifications-failed" onRetry={() => { void list.refetch(); }} />}
          {!list.isLoading && !list.isError && (list.data?.length ?? 0) === 0 && (
            <div className="px-3 py-6 text-center text-sm text-fg-dim" data-testid="notification-empty">{t("notifications.empty")}</div>
          )}
          {list.data?.map((e) => (
            <button
              key={e.notificationId ?? e.id}
              type="button"
              onClick={() => openItem(e)}
              data-testid="notification-item"
              className={`flex w-full items-start gap-2 px-3 py-2 text-left text-sm hover:bg-panel-2 ${e.read ? "opacity-60" : ""}`}
            >
              {/* The unread dot sits inline at the right, aligned to the first text line. */}
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="line-clamp-2">{eventLabel(e, t)}</span>
                {/* Relative time, absolute on hover. */}
                {(() => {
                  const { rel, abs } = relTime(e.createdAt, i18n.language);
                  return (
                    <time className="text-[length:var(--text-xs)] text-fg-dim" dateTime={e.createdAt} data-tip={abs} data-testid="notification-time">
                      {rel}
                    </time>
                  );
                })()}
              </span>
              {!e.read && <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" aria-hidden data-testid="notification-unread-dot" />}
            </button>
          ))}
        </div>
        <DropdownMenuSeparator />
        {/* Mark all read, which also clears notifications for pages no longer visible. */}
        <button
          type="button"
          onClick={() => markAll.mutate(undefined, { onError: problemToast(t) })}
          disabled={count === 0 || markAll.isPending}
          data-testid="notification-read-all"
          className="w-full px-3 py-2 text-center text-sm text-[var(--link)] hover:bg-panel-2 disabled:opacity-40"
        >
          {t("notifications.markAllRead")}
        </button>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

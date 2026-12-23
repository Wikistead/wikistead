import { useState } from "react";
import { ListBox } from "../ui/list-rows";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { useNavigate } from "react-router-dom";
import { Eye, BellOff, Bell, X, SlidersHorizontal } from "lucide-react";
import { useWatchList, useUpdateWatch, useUnwatch, WATCH_EVENT_TYPES, type WatchRow } from "./useNotifications";
import { MemberPageLayout } from "../app/MemberPageLayout";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { problemToast } from "../data/problem-message";

// The watch list. Targets the member can no longer view come back with title:null and can still be
// unwatched.

const SCOPE_LABEL: Record<WatchRow["resourceType"], string> = {
  page: "watches.scopePage",
  subtree: "watches.scopeSubtree",
  space: "watches.scopeSpace",
};

function MaskEditor({ row }: { row: WatchRow }) {
  const { t } = useTranslation();
  const update = useUpdateWatch();
  const mask = row.eventMask;
  const all = mask.length === 0;
  const toggleType = (type: string) => {
    // An empty mask means all types. Unchecking one from "all" stores the rest. A mask that grows back
    // to every type collapses to [].
    const current = all ? [...WATCH_EVENT_TYPES] : mask;
    const next = current.includes(type) ? current.filter((x) => x !== type) : [...current, type];
    update.mutate({ id: row.id, eventMask: next.length === WATCH_EVENT_TYPES.length ? [] : next }, { onError: problemToast(t) });
  };
  return (
    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1" data-testid="watch-mask-editor">
      {WATCH_EVENT_TYPES.map((type) => (
        <label key={type} className="inline-flex cursor-pointer items-center gap-1 text-[length:var(--text-xs)] text-fg-dim">
          <input
            type="checkbox"
            checked={all || mask.includes(type)}
            disabled={update.isPending}
            onChange={() => toggleType(type)}
            data-testid={`watch-mask-${type}`}
          />
          {t(`eventTypes.${type}`)}
        </label>
      ))}
    </div>
  );
}

export function WatchListRoute() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data, isLoading, isError, refetch } = useWatchList();
  const showWatchSkeleton = useDelayedFlag(isLoading);
  const update = useUpdateWatch();
  const unwatch = useUnwatch();
  const [editing, setEditing] = useState<string | null>(null); // row id whose mask editor is open
  const rows = data ?? [];

  return (
    <MemberPageLayout title={t("watches.title")} icon={Eye} testId="watch-list-page">
      {isLoading && showWatchSkeleton && <PanelRowsSkeleton testid="watch-list-skeleton" />}
      {isError && <LoadFailed testId="watch-list-failed" variant="page" onRetry={() => { void refetch(); }} />}
      {!isLoading && !isError && rows.length === 0 && (
        <div className="py-10 text-center text-fg-dim" data-testid="watch-list-empty">{t("watches.empty")}</div>
      )}
      <ListBox>
          {/* The shared bounded list box, so a long list scrolls inside it. */}
        <ul className="divide-y divide-border" data-testid="watch-list">
          {rows.map((w) => (
            <li key={w.id} className={`py-2 ${w.muted ? "opacity-60" : ""}`} data-testid="watch-row">
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  {w.title && w.resourceType !== "space" ? (
                    <button type="button" onClick={() => navigate(`/p/${w.resourceId}`)} className="block max-w-full truncate text-left text-[var(--link)] hover:underline" data-testid="watch-row-title">
                      {w.title}
                    </button>
                  ) : (
                    // A space row (no page route) or a target the member cannot view (title null).
                    <span className={`block truncate ${w.title ? "" : "italic text-fg-dim"}`} data-testid="watch-row-title">
                      {w.title ?? t("watches.untitled")}
                    </span>
                  )}
                  <span className="text-[length:var(--text-xs)] text-fg-dim">{t(SCOPE_LABEL[w.resourceType])}{w.muted ? ` · ${t("watches.muted")}` : ""}</span>
                </div>
                <button
                  type="button"
                  data-tip={t("watches.maskEdit")}
                  aria-label={t("watches.maskEdit")}
                  onClick={() => setEditing((cur) => (cur === w.id ? null : w.id))}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-dim hover:bg-panel-2 hover:text-foreground"
                  data-testid="watch-mask-toggle"
                >
                  <SlidersHorizontal size={14} />
                </button>
                <button
                  type="button"
                  data-tip={w.muted ? t("watches.unmute") : t("watches.mute")}
                  aria-label={w.muted ? t("watches.unmute") : t("watches.mute")}
                  aria-pressed={w.muted}
                  disabled={update.isPending}
                  onClick={() => update.mutate({ id: w.id, muted: !w.muted }, { onError: problemToast(t) })}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-dim hover:bg-panel-2 hover:text-foreground"
                  data-testid="watch-mute-toggle"
                >
                  {w.muted ? <BellOff size={14} /> : <Bell size={14} />}
                </button>
                <button
                  type="button"
                  data-tip={t("watch.unwatch")}
                  aria-label={t("watch.unwatch")}
                  disabled={unwatch.isPending}
                  onClick={() => unwatch.mutate(w.id, { onError: problemToast(t) })}
                  // Danger-styled without a confirm: re-watching is one click on the page.
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-destructive hover:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)]"
                  data-testid="watch-unwatch"
                >
                  <X size={14} />
                </button>
              </div>
              {editing === w.id && <MaskEditor row={w} />}
            </li>
          ))}
        </ul>
      </ListBox>
    </MemberPageLayout>
  );
}

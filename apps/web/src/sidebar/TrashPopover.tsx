import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Loader2, RotateCcw } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover";
import { useRestorePage, useSpaceTrash } from "../data/queries";
import { LoadFailed } from "../ui/LoadFailed";
import { Skeleton } from "../ui/Skeleton";
import { notify } from "../ui/toast";
import { relTime } from "../ui/relative-time";
import { problemToast } from "../data/problem-message";

/** How many of the most recently trashed roots the popover lists. The trash tab holds the rest. */
export const TRASH_POPOVER_LIMIT = 5;

/** The space's recently trashed pages with one-click restore. Fetched only while open. */
export function TrashPopover({ spaceId, trashTabHref, trigger }: {
  spaceId: string;
  /** The space's trash tab, when the user can reach it (per the space-tabs resolver). */
  trashTabHref: string | null;
  trigger: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const trash = useSpaceTrash(spaceId, open);
  const restore = useRestorePage();
  const recent = (trash.data ?? []).slice(0, TRASH_POPOVER_LIMIT);

  const onRestore = (pageId: string) =>
    restore.mutate({ pageId, spaceId }, {
      // The restored page reappearing in the tree is confirmation enough. Only a restore to the space
      // root (its parent is gone) gets a toast.
      onSuccess: (r) => { if (r?.reparented) notify.info(t("spaceTrash.restoredReparented")); },
      onError: problemToast(t),
    });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-[min(18rem,calc(100vw-2rem))] p-1" data-testid="trash-popover">
        <div className="px-2 pb-1 pt-1.5 text-[length:var(--text-xs)] font-medium uppercase tracking-wide text-fg-dim">{t("sidebar.trashRecent")}</div>
        {trash.isLoading ? (
          <div className="flex flex-col gap-2 px-2 py-1.5" data-testid="trash-popover-loading">
            <Skeleton w="w-3/4" h="h-3" />
            <Skeleton w="w-1/2" h="h-3" />
          </div>
        ) : trash.isError ? (
          // An unreachable trash is not an empty one.
          <div className="px-2 py-1.5"><LoadFailed testId="trash-popover-failed" onRetry={() => { void trash.refetch(); }} /></div>
        ) : recent.length === 0 ? (
          <p className="m-0 px-2 py-2 text-sm text-fg-dim" data-testid="trash-popover-empty">{t("sidebar.trashEmpty")}</p>
        ) : (
          <ul className="m-0 list-none p-0" data-testid="trash-popover-list">
            {recent.map((e) => {
              const when = relTime(e.deletedAt, i18n.language);
              const restoring = restore.isPending && restore.variables?.pageId === e.id;
              return (
                <li key={e.id} className="flex h-8 min-w-0 items-center gap-2 rounded-md px-2 hover:bg-panel-2" data-testid="trash-popover-row">
                  <span className="min-w-0 flex-1 truncate text-sm" data-tip-if-truncated={e.title || t("common.untitled")}>{e.title || t("common.untitled")}</span>
                  <span className="flex-none text-xs text-fg-dim" data-tip={when.abs}>{when.rel}</span>
                  <button
                    type="button"
                    className="flex flex-none cursor-pointer items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-fg-dim outline-none transition-colors duration-[120ms] hover:bg-border hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                    disabled={restore.isPending}
                    aria-label={t("sidebar.trashRestoreNamed", { name: e.title || t("common.untitled") })}
                    data-testid="trash-popover-restore"
                    onClick={() => onRestore(e.id)}
                  >
                    {restoring ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />} {t("sidebar.trashRestore")}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {trashTabHref && (
          <div className="mt-1 border-t border-border px-1 pt-1">
            <Link
              to={trashTabHref}
              onClick={() => setOpen(false)}
              className="flex h-7 items-center rounded-md px-1 text-sm text-[var(--accent)] outline-none hover:bg-panel-2 focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="trash-popover-open-tab"
            >
              {t("sidebar.trashOpenTab")}
            </Link>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

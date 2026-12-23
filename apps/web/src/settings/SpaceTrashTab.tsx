import { useState } from "react";
import { ListBox } from "../ui/list-rows";
import { useOutletContext } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { useSpaceTrash, useRestorePage, usePurgePage, type TrashEntry } from "../data/queries";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/dialogs";
import { notify } from "../ui/toast";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { SettingsPane } from "./SettingsShell";
import { problemToast } from "../data/problem-message";
import { ACTION_ICONS } from "../components/ui/action-icons";

interface SpaceCtx { spaceId: string; name: string }

// The space trash: trashed subtree roots, restorable for 30 days before retention purges them. The
// server lists only entries the caller can manage and re-checks on restore and purge.
export function SpaceTrashTab() {
  const { t } = useTranslation();
  const { spaceId } = useOutletContext<SpaceCtx>();
  const trash = useSpaceTrash(spaceId);
  const showTrashSkeleton = useDelayedFlag(trash.isLoading);
  const restore = useRestorePage();
  const purge = usePurgePage();
  const [purging, setPurging] = useState<TrashEntry | null>(null);

  const onRestore = (e: TrashEntry) =>
    restore.mutate({ pageId: e.id, spaceId }, {
      onSuccess: (r) => notify.success(t(r?.reparented ? "spaceTrash.restoredReparented" : "spaceTrash.restored")),
      onError: problemToast(t),
    });

  return (
    <SettingsPane width="page" testId="space-trash" title={t("spaceTrash.title")} description={t("spaceTrash.hint")}>
      {trash.isLoading && showTrashSkeleton && <PanelRowsSkeleton testid="space-trash-skeleton" />}
      {/* A failed load is shown as an error, never as an empty trash. */}
      {trash.isError && <LoadFailed testId="space-trash-failed" onRetry={() => { void trash.refetch(); }} />}
      {!trash.isLoading && !trash.isError && (trash.data?.length ?? 0) === 0 && (
        <p className="text-sm text-fg-dim" data-testid="space-trash-empty">{t("spaceTrash.empty")}</p>
      )}

      {(trash.data?.length ?? 0) > 0 && (
        <ListBox>
          {/* From `sm` up, min-w keeps the fixed columns from crushing the title, and ListBox scrolls sideways. */}
          <table className="w-full sm:min-w-[480px] border-collapse text-sm [&_td]:border-b [&_td]:border-border [&_td]:p-2 [&_th]:border-b [&_th]:border-border [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_th]:text-[length:var(--text-xs)] [&_th]:font-semibold [&_th]:uppercase [&_th]:tracking-[0.03em] [&_th]:text-fg-dim">
            <thead>
              <tr>
                <th>{t("spaceTrash.page")}</th>
                <th className="w-[160px] max-sm:hidden">{t("spaceTrash.deletedAt")}</th>
                <th className="w-[200px] max-sm:w-auto"></th>
              </tr>
            </thead>
            <tbody>
              {trash.data!.map((e) => (
                <tr key={e.id} data-testid="space-trash-row">
                  <td>
                    {e.title || t("common.untitled")}
                    {e.descendants > 0 && (
                      <span className="ml-2 text-xs text-fg-dim">{t("spaceTrash.withDescendants", { count: e.descendants })}</span>
                    )}
                    {/* On a phone the date column is hidden and the date shows under the title. */}
                    <div className="text-xs text-fg-dim sm:hidden" data-testid="space-trash-date">{new Date(e.deletedAt).toLocaleDateString()}</div>
                  </td>
                  <td className="text-fg-dim max-sm:hidden">{new Date(e.deletedAt).toLocaleDateString()}</td>
                  <td className="text-right">
                    <Button variant="default" size="sm" className="mr-2" disabled={restore.isPending} data-testid={`trash-restore-${e.id}`}
                      onClick={() => onRestore(e)}><ACTION_ICONS.restore size={14} aria-hidden /> {t("spaceTrash.restore")}</Button>
                    {/* Permanent delete is admin-only. Editors can only restore. */}
                    {e.canPurge !== false && (
                      <Button variant="dangerGhost" size="sm" disabled={purge.isPending} data-testid={`trash-purge-${e.id}`}
                        onClick={() => setPurging(e)}><ACTION_ICONS.delete size={14} aria-hidden /> {t("spaceTrash.purge")}</Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ListBox>
      )}

      <ConfirmDialog
        open={purging !== null}
        title={t("spaceTrash.purgeConfirmTitle")}
        message={t("spaceTrash.purgeConfirm", { name: purging?.title || t("common.untitled") })}
        confirmLabel={t("spaceTrash.purge")}
        tone="danger"
        // A purge destroys the whole trashed subtree, so it needs typed confirmation.
        typedConfirmText={purging?.title || t("common.untitled")}
        confirmTestId="trash-purge-confirm"
        onClose={() => setPurging(null)}
        onConfirm={() => {
          if (purging) {
            purge.mutate({ pageId: purging.id, spaceId }, {
              onSuccess: () => notify.success(t("toast.pageDeleted")),
              onError: problemToast(t),
            });
          }
          setPurging(null);
        }}
      />
    </SettingsPane>
  );
}

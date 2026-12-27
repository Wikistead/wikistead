import { useEffect, useState } from "react";
import { useNavigate, useOutletContext } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { Trash2, Upload, Lock, LockOpen, Download, FolderInput, Loader2 } from "lucide-react";
import { useSpacePagesOverview, useBulkDeletePages, useBulkPublishPages, useBulkSetPageVisibility, useBulkMovePages, useSpacesPage, useSpaceNameSearch } from "../data/queries";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/dialogs";
import { notify } from "../ui/toast";
import { downloadSelectionExport } from "../data/exportApi";
import { useSession } from "../session/SessionProvider";
import { SettingsPane } from "./SettingsShell";
import { Badge } from "../ui/Badge";
import { problemToast } from "../data/problem-message";
import { ScrollBox } from "../ui/ScrollBox";
import { LoadingRows } from "../ui/Skeleton";

interface SpaceCtx { spaceId: string; name: string; accentKey: string | null }

// Above this selection size, bulk delete requires typing "delete" to confirm.
const TYPE_CONFIRM_THRESHOLD = 20;

// Space → Pages overview for managers: publish state, grant and share-link counts, and bulk actions.
// The server gates the list on space#manage and re-authorizes each page in a bulk action.
export function SpacePagesTab() {
  const { t } = useTranslation();
  const { spaceId } = useOutletContext<SpaceCtx>();
  const navigate = useNavigate();
  // Server-side filter, debounced. The input keeps its own text so typing never waits on the network.
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const id = window.setTimeout(() => setQuery(search), 250);
    return () => window.clearTimeout(id);
  }, [search]);
  const pages = useSpacePagesOverview(spaceId, true, query);
  const bulkDelete = useBulkDeletePages();
  const bulkPublish = useBulkPublishPages();
  const bulkVisibility = useBulkSetPageVisibility();
  const bulkMove = useBulkMovePages();
  const spaces = useSpacesPage();
  const [moveFilter, setMoveFilter] = useState("");
  const moveSearch = useSpaceNameSearch(moveFilter); // searches all spaces, beyond the first page
  const { token } = useSession();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [privateConfirmOpen, setPrivateConfirmOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveTarget, setMoveTarget] = useState("");

  const rows = (pages.data?.pages ?? []).flatMap((p) => p.items);
  const allSelected = rows.length > 0 && rows.every((p) => selected.has(p.id));
  const toggle = (id: string) =>
    setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set(rows.map((p) => p.id)));
  const clearSelection = () => setSelected(new Set());

  const runBulkDelete = () => {
    const ids = [...selected];
    setConfirmOpen(false);
    bulkDelete.mutate({ spaceId, pageIds: ids }, {
      onSuccess: (r) => {
        clearSelection();
        // Partial success: report skipped pages too.
        if (r && r.skipped > 0) notify.info(t("spacePages.bulkDeletePartial", { deleted: r.deleted, skipped: r.skipped }));
        else notify.success(t("spacePages.bulkDeleteDone", { count: r?.deleted ?? 0 }));
      },
      onError: problemToast(t),
    });
  };

  // Publish is non-destructive, so it runs without a confirm. The server checks each page.
  const runBulkPublish = () => {
    const ids = [...selected];
    bulkPublish.mutate({ spaceId, pageIds: ids }, {
      onSuccess: (r) => {
        clearSelection();
        if (r && r.skipped > 0) notify.info(t("spacePages.bulkPublishPartial", { published: r.published, skipped: r.skipped }));
        else notify.success(t("spacePages.bulkPublishDone", { count: r?.published ?? 0 }));
      },
      onError: problemToast(t),
    });
  };

  // Privatising drops space-inherited `share`, so a manager cannot undo it on someone else's page. That
  // direction is confirmed, and clearing private is not.
  const runBulkVisibility = (makePrivate: boolean) => {
    const ids = [...selected];
    setPrivateConfirmOpen(false);
    bulkVisibility.mutate({ spaceId, pageIds: ids, makePrivate }, {
      onSuccess: (r) => {
        clearSelection();
        // Unchanged (already in that state) is reported separately from skipped (no `share` permission).
        if (r && r.skipped > 0) notify.info(t("spacePages.bulkVisibilityPartial", { changed: r.changed, skipped: r.skipped }));
        else if (r && r.unchanged > 0) notify.info(t("spacePages.bulkVisibilityUnchanged", { changed: r.changed, unchanged: r.unchanged }));
        else notify.success(t(makePrivate ? "spacePages.bulkPrivateDone" : "spacePages.bulkUnprivateDone", { count: r?.changed ?? 0 }));
      },
      onError: problemToast(t),
    });
  };

  // Move destinations: the first page of spaces, or the server's name search once the user types,
  // filtered to spaces the caller manages. The server re-checks the destination.
  const moveSource = moveFilter.trim() ? (moveSearch.data?.spaces ?? []) : (spaces.data?.spaces ?? []);
  const moveTargets = moveSource.filter((s) => s.id !== spaceId && s.capability === "manage");
  const moveHasMore = moveFilter.trim() ? (moveSearch.data?.hasMore ?? false) : (spaces.data?.hasMore ?? false);
  // A failed fetch must not render as "you manage no other spaces".
  const moveIsError = moveFilter.trim() ? moveSearch.isError : spaces.isError;
  const moveRefetch = moveFilter.trim() ? moveSearch.refetch : spaces.refetch;
  const runBulkMove = () => {
    const ids = [...selected];
    const targetSpaceId = moveTarget;
    setMoveOpen(false);
    if (!targetSpaceId) return;
    bulkMove.mutate({ spaceId, targetSpaceId, pageIds: ids }, {
      onSuccess: (r) => {
        clearSelection();
        // Pages selected along with their parent moved with it, so count them separately.
        const alongside = (r?.results ?? []).filter((x) => x.movedWithAncestor).length;
        if (r && r.skipped > 0) notify.info(t("spacePages.bulkMovePartial", { moved: r.moved, skipped: r.skipped }));
        else if (alongside > 0) notify.info(t("spacePages.bulkMoveNested", { moved: r?.moved ?? 0, nested: alongside }));
        else notify.success(t("spacePages.bulkMoveDone", { count: r?.moved ?? 0 }));
      },
      onError: problemToast(t),
    });
  };

  // Read-only, so no confirm. The server checks view access per page; 413 means the archive is too large.
  const [exporting, setExporting] = useState(false);
  const runBulkExport = async () => {
    const ids = [...selected];
    setExporting(true);
    const status = await downloadSelectionExport(token ?? "", spaceId, ids);
    setExporting(false);
    // No count: the archive may omit pages the caller cannot view, and reporting how many were dropped
    // would reveal which ids exist.
    if (status >= 200 && status < 300) { clearSelection(); notify.success(t("spacePages.bulkExportDone")); }
    else if (status === 413) notify.error(t("spacePages.exportTooLarge"));
    else notify.error(t("toast.actionFailed"));
  };

  const n = selected.size;

  return (
    // Wide pane with a fixed table layout, so long titles cannot squeeze the status column.
    <SettingsPane width="wide" testId="space-pages" title={t("spacePages.title")}>
      {pages.isLoading && <LoadingRows rows={3} />}
      {/* A failed load must not read as "no pages": an admin might then delete the space. */}
      {pages.isError && <LoadFailed testId="space-pages-failed" onRetry={() => { void pages.refetch(); }} />}
      {!pages.isLoading && !pages.isError && rows.length === 0 && <p className="text-sm text-fg-dim">{t("spacePages.empty")}</p>}

      {/* shrink-0 and wrapping, or Japanese text wraps one character per line. Delete sits apart. */}
      {n > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-border bg-panel p-2" data-testid="space-pages-bulkbar">
          <span className="shrink-0 whitespace-nowrap text-sm text-fg-dim" data-testid="bulk-selected-count">{t("spacePages.selectedCount", { count: n })}</span>
          <Button className="shrink-0" variant="default" size="sm" data-testid="bulk-publish" disabled={bulkPublish.isPending} onClick={runBulkPublish}>
            <Upload size={14} /> {t("spacePages.publish")}
          </Button>
          <Button className="shrink-0" variant="default" size="sm" data-testid="bulk-private" disabled={bulkVisibility.isPending} onClick={() => setPrivateConfirmOpen(true)}>
            <Lock size={14} /> {t("spacePages.makePrivate")}
          </Button>
          <Button className="shrink-0" variant="default" size="sm" data-testid="bulk-unprivate" disabled={bulkVisibility.isPending} onClick={() => runBulkVisibility(false)}>
            <LockOpen size={14} /> {t("spacePages.clearPrivate")}
          </Button>
          <Button className="shrink-0" variant="default" size="sm" data-testid="bulk-move" disabled={bulkMove.isPending} onClick={() => setMoveOpen(true)}>
            <FolderInput size={14} /> {t("spacePages.moveSelected")}
          </Button>
          {/* Spinner while exporting, so a slow archive does not look like a dead button. */}
          <Button className="shrink-0" variant="default" size="sm" data-testid="bulk-export" disabled={exporting} onClick={runBulkExport}>
            {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} {t("spacePages.exportSelected")}
          </Button>
          <Button className="ml-auto shrink-0" variant="danger" size="sm" data-testid="bulk-delete" onClick={() => setConfirmOpen(true)}>
            <Trash2 size={14} /> {t("common.delete")}
          </Button>
          <Button className="shrink-0" variant="ghost" size="sm" onClick={clearSelection}>{t("spacePages.clearSelection")}</Button>
        </div>
      )}

      {/* Shown even when the result is empty, so the filter can still be cleared. */}
      <div className="mb-2">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t("spacePages.filter")}
          aria-label={t("spacePages.filter")}
          data-testid="space-pages-filter"
          className="w-full max-w-[320px] rounded-md border border-border bg-background px-2 py-1.5 text-sm"
        />
      </div>
      {rows.length > 0 && (
        // A bounded scroll box like the other long settings lists. The next page loads at the bottom.
        <ScrollBox className="overflow-x-auto" data-testid="space-pages-scroller"
          onReachEnd={() => {
            if (pages.hasNextPage && !pages.isFetchingNextPage) void pages.fetchNextPage();
          }}>
        <table className="w-full sm:min-w-[500px] table-fixed border-collapse text-sm [&_td]:border-b [&_td]:border-border [&_td]:p-2 [&_th]:border-b [&_th]:border-border [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_th]:text-[length:var(--text-xs)] [&_th]:font-semibold [&_th]:uppercase [&_th]:tracking-[0.03em] [&_th]:text-fg-dim">
          <thead>
            <tr>
              <th className="w-[32px]">
                {/* Padding offset by negative margins enlarges the hit target without shifting layout. */}
                <label className="-m-2.5 inline-flex cursor-pointer p-2.5" data-testid="bulk-select-all-hit">
                  <input type="checkbox" checked={allSelected} onChange={toggleAll}
                    aria-label={t("spacePages.selectAll")} data-testid="bulk-select-all" className="cursor-pointer" />
                </label>
              </th>
              {/* The title column takes the remaining width, and the other columns are fixed. */}
              <th className="sm:min-w-[160px] whitespace-nowrap">{t("spacePages.title")}</th>
              <th className="w-[112px] whitespace-nowrap sm:w-[132px]">{t("spacePages.status")}</th>
              <th className="w-[88px] whitespace-nowrap !text-right max-sm:hidden">{t("spacePages.grants")}</th>
              <th className="w-[88px] whitespace-nowrap !text-right max-sm:hidden">{t("spacePages.links")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id} className="cursor-pointer" data-testid="space-page-row"
                data-selected={selected.has(p.id) ? "true" : undefined}>
                <td onClick={(e) => e.stopPropagation()}>
                  <label className="-m-2.5 inline-flex cursor-pointer p-2.5" data-testid="bulk-select-row-hit">
                    <input type="checkbox" checked={selected.has(p.id)} onChange={() => toggle(p.id)}
                      aria-label={t("spacePages.selectRow")} data-testid="bulk-select-row" className="cursor-pointer" />
                  </label>
                </td>
                <td onClick={() => navigate(`/p/${p.id}`)}><div className="truncate" data-tip={p.title || undefined}>{p.title || t("common.untitled")}</div>
                  {/* On phones the count columns are hidden and shown under the title instead. */}
                  <div className="truncate text-xs text-fg-dim sm:hidden" data-testid="space-page-counts">{t("spacePages.grants")} {p.grantCount} / {t("spacePages.links")} {p.linkCount}</div></td>
                <td className="whitespace-nowrap" onClick={() => navigate(`/p/${p.id}`)}>
                  {!p.published
                    ? <Badge>{t("spacePages.draft")}</Badge>
                    : p.hasUnpublishedChanges
                      ? <Badge tone="accent">{t("spacePages.unpublished")}</Badge>
                      : <span className="text-sm text-fg-dim">{t("spacePages.published")}</span>}
                </td>
                <td className="w-[72px] text-right max-sm:hidden" onClick={() => navigate(`/p/${p.id}`)}>{p.grantCount}</td>
                <td className="w-[72px] text-right max-sm:hidden" onClick={() => navigate(`/p/${p.id}`)}>{p.linkCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {pages.hasNextPage && (
          <button type="button" data-testid="space-pages-more" onClick={() => void pages.fetchNextPage()}
            disabled={pages.isFetchingNextPage}
            className="m-2 rounded-md border border-border px-2 py-1 text-xs text-fg-dim">
            {t("spacePages.more")}
          </button>
        )}
        </ScrollBox>
      )}

      {/* Names the count and that nested pages are deleted too. */}
      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={runBulkDelete}
        title={t("spacePages.bulkDeleteTitle")}
        message={t("spacePages.bulkDeleteConfirm", { count: n })}
        confirmLabel={t("sidebar.delete")}
        confirmTestId="bulk-delete-confirm"
        typedConfirmText={n > TYPE_CONFIRM_THRESHOLD ? "delete" : undefined}
      />

      {/* A move takes the whole subtree to another space, so it is confirmed. */}
      <ConfirmDialog
        open={moveOpen}
        onClose={() => setMoveOpen(false)}
        onConfirm={runBulkMove}
        title={t("spacePages.moveTitle")}
        message={t("spacePages.moveBody", { count: n })}
        confirmLabel={t("spacePages.moveSelected")}
        confirmTestId="bulk-move-confirm"
        tone="primary"
        warning={
          <div className="flex flex-col gap-2">
            {/* Searches the server for spaces beyond the first page. */}
            <input
              className="rounded-md border border-border bg-background p-1 text-sm"
              data-testid="bulk-move-filter"
              placeholder={t("spacePages.moveFilterPlaceholder")}
              value={moveFilter}
              onChange={(e) => setMoveFilter(e.target.value)}
            />
            {moveIsError
              ? <LoadFailed testId="bulk-move-failed" onRetry={() => { void moveRefetch(); }} />
              : moveTargets.length === 0
              ? <p className="text-sm text-fg-dim" data-testid="bulk-move-empty">{t("spacePages.moveNoTargets")}</p>
              : (
                <label className="flex flex-col gap-1 text-sm">
                  {t("spacePages.moveTarget")}
                  <select
                    className="rounded-md border border-border bg-background p-1"
                    data-testid="bulk-move-target"
                    value={moveTarget}
                    onChange={(e) => setMoveTarget(e.target.value)}
                  >
                    <option value="">{t("spacePages.movePlaceholder")}</option>
                    {moveTargets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
              )}
            {moveHasMore && <p className="text-xs text-fg-dim" data-testid="bulk-move-more">{t("spacePages.moveMore")}</p>}
          </div>
        }
      />

      {/* Names the consequence: the caller loses `share` on pages they do not own and cannot undo it. */}
      <ConfirmDialog
        open={privateConfirmOpen}
        onClose={() => setPrivateConfirmOpen(false)}
        onConfirm={() => runBulkVisibility(true)}
        title={t("spacePages.bulkPrivateTitle")}
        message={t("spacePages.bulkPrivateConfirm", { count: n })}
        confirmLabel={t("spacePages.makePrivate")}
        confirmTestId="bulk-private-confirm"
      />
    </SettingsPane>
  );
}

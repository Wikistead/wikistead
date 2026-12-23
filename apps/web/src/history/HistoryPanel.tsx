import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { RotateCcw, GitCompare, Undo2, Loader2 } from "lucide-react";
import { usePageRevisions, useRestoreRevision, useRevertActorRun, type Revision } from "../data/queries";
import { ConfirmDialog } from "../ui/dialogs";
import { RightPanel } from "../ui/RightPanel";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { notify } from "../ui/toast";
import { memberLabel } from "../ui/principal-label";
import { authorLabel, isGuestSub } from "../comments/AuthorChip";
import { latestRun, isRevertableRun } from "./revert-run";
import { problemToast } from "../data/problem-message";

// Page history, newest first. Restore is a CRDT delta plus a new revision, so the open editor updates
// in place. Moderators can revert an anonymous actor's newest run in one step (checkbox toggles may
// persist). The server re-checks and re-derives everything.

const rowBtn = "inline-flex flex-none items-center gap-1 rounded border border-border bg-panel-2 px-2 py-[3px] text-xs text-foreground hover:bg-border disabled:cursor-default disabled:opacity-50";
// Restore buttons overwrite the current content, so they use the destructive tint.
const rowBtnDanger = "inline-flex flex-none items-center gap-1 rounded border border-border bg-panel-2 px-2 py-[3px] text-xs text-destructive hover:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] hover:border-destructive disabled:cursor-default disabled:opacity-50";

function fmt(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
// created_by is "user:<sub>" or a guest actor ("guest:<id>" / "anon:<id>"). Members resolve to their
// display name and guests show a short pseudonym ("Guest 7f3a"). The raw id stays hidden. `unknown` covers
// every case that cannot produce a name.
export function revisionAuthorLabel(createdBy: string | null, unknown: string, guestWord: string, identities?: Record<string, { displayName: string | null }>, deletedWord?: string): string {
  if (!createdBy) return unknown;
  if (createdBy.startsWith("user:")) {
    const sub = createdBy.slice(5);
    return identities?.[sub]?.displayName ?? authorLabel(sub, guestWord, unknown, deletedWord); // a tombstone reads "Deleted user"
  }
  if (isGuestSub(createdBy)) return authorLabel(createdBy, guestWord, unknown);
  // Never print an unrecognised actor verbatim.
  return memberLabel(createdBy, null, unknown);
}


export function HistoryPanel({
  pageId,
  canRestore,
  canModerate = false,
  onCompare,
  onClose,
}: {
  pageId: string;
  canRestore: boolean;
  canModerate?: boolean;
  onCompare: (revId: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { data: history, isLoading, isError, refetch } = usePageRevisions(pageId);
  const revisions = history?.revisions;
  const restore = useRestoreRevision(pageId);
  const revertRun = useRevertActorRun(pageId);
  const [confirming, setConfirming] = useState<Revision | null>(null);
  const [confirmingRun, setConfirmingRun] = useState(false);

  // The server already resolves member authors (`createdByName`). `revisionAuthorLabel()` covers
  // guests and unknown or deleted authors.
  const rawRun = canModerate ? latestRun(revisions ?? []) : null;
  // Bulk revert exists only for an anonymous run of 2+ revisions.
  const run = isRevertableRun(rawRun) ? rawRun : null;
  // The run is always a guest or anonymous actor, so this is the guest label plus the short id.
  const runAuthor = run ? revisionAuthorLabel(run.actor, t("history.unknown"), t("common.guest"), undefined, t("common.deletedUser")) : "";

  // Delay-gated row skeletons, so loading and empty look different.
  const showSkeleton = useDelayedFlag(isLoading);

  return (
    <RightPanel testId="history-panel" title={t("history.title")} onClose={onClose}>
      {isLoading && showSkeleton && <PanelRowsSkeleton testid="history-skeleton" />}
      {/* A failed fetch must not read as "no earlier versions". */}
      {isError && <LoadFailed testId="history-failed" onRetry={() => { void refetch(); }} />}
      {!isLoading && !isError && (revisions?.length ?? 0) === 0 && <p className="m-0 text-sm text-fg-dim">{t("history.empty")}</p>}
      {/* Set from X-Retention-Limited when the plan hides older revisions. */}
      {history?.retentionLimited && <p className="m-0 mb-2 text-xs text-fg-dim" data-testid="history-retention-notice">{t("history.retentionLimited")}</p>}

      {/* Offered only when the newest revisions are one actor's run and a baseline exists. */}
      {run && run.hasBaseline && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-border bg-panel-2 p-2" data-testid="revert-run-row">
          <span className="min-w-0 text-xs text-fg-dim">{t("history.revertRunLabel", { author: runAuthor, count: run.count })}</span>
          {/* Disabled while pending to prevent a double submit. */}
          <button type="button" className={rowBtnDanger} data-testid="revert-run" disabled={revertRun.isPending} onClick={() => setConfirmingRun(true)}>
            {revertRun.isPending ? <Loader2 size={13} aria-hidden className="animate-spin" /> : <Undo2 size={13} aria-hidden />} {t("history.revertRun")}
          </button>
        </div>
      )}
      {run && !run.hasBaseline && (
        <p className="mb-2 mt-0 text-xs text-fg-dim" data-testid="revert-run-no-baseline">{t("history.revertRunNoBaseline", { author: runAuthor })}</p>
      )}

      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {(revisions ?? []).map((rev) => (
          <li
            key={rev.id}
            className="flex items-center justify-between gap-2 rounded-md border border-border p-2"
            data-testid="revision-item"
          >
            <div className="flex min-w-0 flex-col">
              <span className="text-[0.85em]">{fmt(rev.createdAt)}</span>
              {/* Prefer the server-resolved name, else use client formatting for guests and unknown authors. */}
              <span className="text-[0.75em] text-fg-dim">{rev.createdByName ?? revisionAuthorLabel(rev.createdBy, t("history.unknown"), t("common.guest"), undefined, t("common.deletedUser"))}</span>
            </div>
            <div className="flex flex-none gap-1.5">
              <button type="button" className={rowBtn} data-testid="revision-diff" onClick={() => onCompare(rev.id)}>
                <GitCompare size={13} aria-hidden /> {t("history.diff")}
              </button>
              {canRestore && (
                <button type="button" className={rowBtnDanger} data-testid="revision-restore" disabled={restore.isPending} onClick={() => setConfirming(rev)}>
                  {restore.isPending ? <Loader2 size={13} aria-hidden className="animate-spin" /> : <RotateCcw size={13} aria-hidden />} {t("history.restore")}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>

      {/* Both dialogs stay open with a spinner until the mutation settles. */}
      <ConfirmDialog
        open={confirming !== null}
        title={t("history.restoreConfirmTitle")}
        message={confirming ? t("history.restoreConfirm", { when: fmt(confirming.createdAt) }) : ""}
        confirmLabel={t("history.restore")}
        tone="primary"
        confirmTestId="confirm-restore"
        pending={restore.isPending}
        onClose={() => setConfirming(null)}
        onConfirm={() => {
          if (!confirming) return;
          restore.mutate(confirming.id, {
            onSuccess: () => notify.success(t("toast.restored")),
            onError: problemToast(t, "toast.restoreFailed"),
            onSettled: () => setConfirming(null),
          });
        }}
      />

      <ConfirmDialog
        open={confirmingRun}
        title={t("history.revertRunConfirmTitle")}
        message={run ? t("history.revertRunConfirm", { author: runAuthor, count: run.count }) : ""}
        confirmLabel={t("history.revertRun")}
        tone="primary"
        confirmTestId="confirm-revert-run"
        pending={revertRun.isPending}
        onClose={() => setConfirmingRun(false)}
        onConfirm={() => {
          if (!run) return;
          revertRun.mutate(run.actor, {
            onSuccess: () => notify.success(t("toast.restored")),
            // A 409 means the list changed meanwhile, and problemToast shows the server's reason.
            onError: problemToast(t, "toast.restoreFailed"),
            onSettled: () => setConfirmingRun(false),
          });
        }}
      />
    </RightPanel>
  );
}

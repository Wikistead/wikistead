import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Link } from "react-router-dom";
import { Check, ChevronDown, ChevronRight, Link2Off, RotateCcw, Snowflake, Undo2 } from "lucide-react";
import { Checkbox } from "../components/ui/checkbox";
import { Button } from "../ui/Button";
import { Badge, type BadgeTone } from "../ui/Badge";
import { Select } from "../ui/Select";
import { LoadFailed } from "../ui/LoadFailed";
import { ConfirmDialog } from "../ui/dialogs";
import { notify } from "../ui/toast";
import { relTime } from "../ui/relative-time";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { eventLabel, actorLabel } from "../notifications/feedLabels";
import { isGuestSub } from "../comments/AuthorChip";
import { useRevisionContent } from "../data/queries";
import { lineDiff } from "../history/diff";
import {
  useReviewQueue, useSetReviewed, useRevertFromQueue, useRevokeLinkFromQueue, useFreezeFromQueue,
  type ReviewItem, type ReviewStatus, type ReviewType,
} from "./useReviewQueue";
import { problemToast } from "../data/problem-message";

// The moderator review queue, used on /review-queue and in a space's Moderation tab. The server gates
// every action.

const TYPE_TONE: Record<ReviewType, BadgeTone> = { refused: "danger", rate_limited: "accent", anonymous: "neutral" };

function typeLabel(type: ReviewType, t: TFunction): string {
  if (type === "refused") return t("reviewQueue.badgeRefused");
  if (type === "rate_limited") return t("reviewQueue.badgeRateLimited");
  return t("reviewQueue.badgeAnonymous");
}

function reasonFor(item: ReviewItem, t: TFunction): string | null {
  switch (item.eventType) {
    case "abuse.publish_rejected_mass_delete": return t("reviewQueue.reasonMassDelete");
    case "abuse.publish_rejected_banned": return t("reviewQueue.reasonBanned");
    case "abuse.rate_capped_publish": return t("reviewQueue.reasonRatePublish");
    case "abuse.rate_capped_create": return t("reviewQueue.reasonRateCreate");
    default: return null;
  }
}

// The revert-actor contract: one forward restore of a guest's latest contiguous run,
// offered only for an anonymous actor whose event changed the page.
export function canOfferRevert(item: ReviewItem): boolean {
  return !!item.pageId && isGuestSub(item.actor) && item.eventType === "page.published";
}

const DIFF_LINES = 8;

function ShortDiff({ pageId, revisionId, previousRevisionId }: { pageId: string; revisionId: string; previousRevisionId: string | null }) {
  const { t } = useTranslation();
  const next = useRevisionContent(pageId, revisionId);
  const prev = useRevisionContent(pageId, previousRevisionId);
  const changed = useMemo(() => {
    if (next.data === undefined || (previousRevisionId && prev.data === undefined)) return null;
    return lineDiff(prev.data ?? "", next.data).filter((l) => l.type !== "same");
  }, [next.data, prev.data, previousRevisionId]);
  if (next.isError || prev.isError) return <p className="m-0 text-xs text-fg-dim" data-testid="review-diff-failed">{t("reviewQueue.diffFailed")}</p>;
  if (!changed) return <p className="m-0 text-xs text-fg-dim">{t("reviewQueue.diffLoading")}</p>;
  if (!changed.length) return <p className="m-0 text-xs text-fg-dim" data-testid="review-diff-none">{t("reviewQueue.diffNone")}</p>;
  return (
    <div data-testid="review-diff" className="overflow-hidden rounded-md border border-border font-mono text-xs">
      {changed.slice(0, DIFF_LINES).map((l, i) => (
        <div key={i} className={`whitespace-pre-wrap break-words px-2 py-0.5 ${l.type === "add" ? "bg-[color-mix(in_srgb,var(--foreground)_6%,transparent)]" : "text-fg-dim line-through"}`}>
          <span aria-hidden className="mr-2 select-none">{l.type === "add" ? "+" : "−"}</span>{l.text || " "}
        </div>
      ))}
      {changed.length > DIFF_LINES && (
        <div className="px-2 py-0.5 text-fg-dim">{t("reviewQueue.diffMore", { count: changed.length - DIFF_LINES })}</div>
      )}
    </div>
  );
}

type Pending =
  | { kind: "revert"; item: ReviewItem }
  | { kind: "revoke"; item: ReviewItem }
  | { kind: "freeze"; item: ReviewItem };

export function ReviewQueue({ spaceId, spaces, settingsSpaceId }: {
  /** Fixed space (the Moderation tab). Omitted on the /review-queue page. */
  spaceId?: string;
  /** The spaces the caller moderates, for the space filter (page only). */
  spaces?: { id: string; name: string }[];
  /** Where the empty state's settings link goes. Omitted where the settings are on the same screen. */
  settingsSpaceId?: string | null;
}) {
  const { t, i18n } = useTranslation();
  const [type, setType] = useState<ReviewType | "">("");
  const [status, setStatus] = useState<ReviewStatus>("pending");
  const [spaceFilter, setSpaceFilter] = useState("");
  const effectiveSpace = spaceId ?? (spaceFilter || null);
  const { data, isLoading, isError, error, refetch } = useReviewQueue({ spaceId: effectiveSpace, type: type || null, status });
  const showSkeleton = useDelayedFlag(isLoading);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openDiff, setOpenDiff] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<Pending | null>(null);
  const setReviewed = useSetReviewed();
  const revert = useRevertFromQueue();
  const revoke = useRevokeLinkFromQueue();
  const freeze = useFreezeFromQueue();
  const items = data ?? [];
  const denied = (error as { status?: number } | null)?.status === 403;
  const visibleSelected = items.filter((i) => selected.has(i.id)).map((i) => i.id);
  const allSelected = items.length > 0 && visibleSelected.length === items.length;

  const toggle = (set: Set<string>, id: string) => { const n = new Set(set); if (n.has(id)) n.delete(id); else n.add(id); return n; };

  const mark = (eventIds: string[], reviewed: boolean) => {
    setReviewed.mutate({ eventIds, reviewed }, {
      onSuccess: ({ failed }) => {
        if (failed) notify.error(t("reviewQueue.reviewedPartial", { count: failed }));
        else if (reviewed) notify.success(t("reviewQueue.reviewedDone", { count: eventIds.length }));
        setSelected(new Set());
      },
      onError: problemToast(t),
    });
  };

  const confirmPending = () => {
    const p = pending;
    setPending(null);
    if (!p) return;
    if (p.kind === "revert" && p.item.pageId) {
      revert.mutate({ pageId: p.item.pageId, actor: p.item.actor }, {
        onSuccess: (r) => notify.success(t("reviewQueue.revertDone", { count: r?.revertedCount ?? 0 })),
        onError: (e) => {
          const reason = (e as { status?: number }).status === 409 ? revertReason(e) : null;
          notify.error(reason === "not-latest" ? t("reviewQueue.revertNotLatest")
            : reason === "not-a-run" ? t("reviewQueue.revertNotARun")
            : reason === "no-baseline" || reason === "no-revisions" ? t("reviewQueue.revertNoBaseline")
            : t("toast.actionFailed"));
        },
      });
    } else if (p.kind === "revoke" && p.item.shareLink) {
      revoke.mutate(p.item.shareLink.id, {
        onSuccess: () => notify.success(t("toast.linkRevoked")),
        onError: problemToast(t),
      });
    } else if (p.kind === "freeze" && p.item.pageId) {
      freeze.mutate(p.item.pageId, {
        onSuccess: () => notify.success(t("reviewQueue.frozenDone")),
        onError: problemToast(t),
      });
    }
  };

  if (denied) return <p className="text-sm text-fg-dim" data-testid="moderation-denied">{t("moderation.denied")}</p>;

  const typeOptions = [
    { value: "", label: t("reviewQueue.typeAll") },
    { value: "refused", label: t("reviewQueue.typeRefused") },
    { value: "rate_limited", label: t("reviewQueue.typeRateLimited") },
    { value: "anonymous", label: t("reviewQueue.typeAnonymous") },
  ];
  const statusOptions = [
    { value: "pending", label: t("reviewQueue.statusPending") },
    { value: "reviewed", label: t("reviewQueue.statusReviewed") },
    { value: "all", label: t("reviewQueue.statusAll") },
  ];

  return (
    <div data-testid="review-queue">
      <div className="mb-3 flex flex-wrap items-center gap-2" data-testid="review-filters">
        <Select size="sm" value={type} onChange={(v) => { setType(v as ReviewType | ""); setSelected(new Set()); }} options={typeOptions} ariaLabel={t("reviewQueue.filterType")} testId="review-filter-type" />
        {!spaceId && spaces && spaces.length > 1 && (
          <Select size="sm" value={spaceFilter} onChange={(v) => { setSpaceFilter(v); setSelected(new Set()); }}
            options={[{ value: "", label: t("reviewQueue.spaceAll") }, ...spaces.map(({ id, name }) => ({ value: id, label: name }))]}
            ariaLabel={t("reviewQueue.filterSpace")} testId="review-filter-space" />
        )}
        <Select size="sm" value={status} onChange={(v) => { setStatus(v as ReviewStatus); setSelected(new Set()); }} options={statusOptions} ariaLabel={t("reviewQueue.filterStatus")} testId="review-filter-status" />
      </div>

      {items.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-3 text-sm" data-testid="review-bulk">
          <label className="flex cursor-pointer items-center gap-2 text-fg-dim">
            <Checkbox checked={allSelected} onCheckedChange={(v) => setSelected(v === true ? new Set(items.map((i) => i.id)) : new Set())}
              aria-label={t("reviewQueue.selectAll")} data-testid="review-select-all" />
            {visibleSelected.length ? t("reviewQueue.selectedCount", { count: visibleSelected.length }) : t("reviewQueue.selectAll")}
          </label>
          {visibleSelected.length > 0 && (
            <Button size="sm" onClick={() => mark(visibleSelected, true)} disabled={setReviewed.isPending} data-testid="review-bulk-reviewed">
              <Check size={13} aria-hidden /> {t("reviewQueue.markSelected")}
            </Button>
          )}
        </div>
      )}

      {isLoading ? (
        showSkeleton && <PanelRowsSkeleton testid="review-skeleton" />
      ) : isError ? (
        <LoadFailed testId="review-failed" onRetry={() => { void refetch(); }} />
      ) : items.length === 0 ? (
        <div className="rounded-md border border-dashed border-border px-4 py-6 text-sm text-fg-dim" data-testid="review-empty">
          <p className="m-0">{status === "pending" ? t("reviewQueue.emptyPending") : t("reviewQueue.emptyFiltered")}</p>
          {settingsSpaceId && (
            <p className="mb-0 mt-2">
              <Link to={`/spaces/${encodeURIComponent(settingsSpaceId)}/settings/moderation`} data-testid="review-empty-settings" className="text-[var(--link)]">
                {t("reviewQueue.settingsLink")}
              </Link>
            </p>
          )}
        </div>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="review-list">
          {items.map((item) => {
            const who = item.actorName ?? actorLabel(item.actor, t);
            const reason = reasonFor(item, t);
            const time = relTime(item.createdAt, i18n.language);
            const reviewed = item.reviewedAt != null || item.patrolled === true;
            const diffOpen = openDiff.has(item.id);
            return (
              <li key={item.id} data-testid="review-item" data-review-type={item.reviewType} data-reviewed={reviewed || undefined}
                className="flex gap-3 rounded-md border border-border bg-panel px-3 py-3">
                <Checkbox className="mt-0.5" checked={selected.has(item.id)} onCheckedChange={() => setSelected((s) => toggle(s, item.id))}
                  aria-label={t("reviewQueue.selectItem", { title: item.title ?? t("notifications.untitled") })} data-testid={`review-select-${item.id}`} />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                    <Badge tone={TYPE_TONE[item.reviewType]} data-testid={`review-type-${item.id}`}>{typeLabel(item.reviewType, t)}</Badge>
                    <span className="font-medium text-foreground">{who}</span>
                    {item.pageId ? (
                      <Link to={`/p/${item.pageId}`} className="min-w-0 truncate text-[var(--link)]" data-testid={`review-page-${item.id}`}>{item.title ?? t("notifications.untitled")}</Link>
                    ) : (
                      <span className="min-w-0 truncate text-fg-dim">{item.title}</span>
                    )}
                    <time className="text-xs text-fg-dim" dateTime={item.createdAt} data-tip={time.abs}>{time.rel}</time>
                    {reviewed && <Badge tone="neutral" data-testid={`review-reviewed-${item.id}`}>{t("reviewQueue.statusReviewed")}</Badge>}
                  </div>
                  <p className="m-0 text-sm text-fg-dim">{reason ?? eventLabel(item, t)}</p>
                  {item.shareLink && (
                    <p className="m-0 text-xs text-fg-dim" data-testid={`review-link-${item.id}`}>
                      {item.shareLink.revoked ? t("reviewQueue.linkRevoked")
                        : t("reviewQueue.viaLink", { capability: item.shareLink.capability === "edit" ? t("shareDialog.edit") : t("shareDialog.view") })}
                    </p>
                  )}
                  {item.pageId && item.revisionId && (
                    <div>
                      <button type="button" className="inline-flex items-center gap-1 text-xs text-fg-dim hover:text-foreground"
                        aria-expanded={diffOpen} data-testid={`review-diff-toggle-${item.id}`} onClick={() => setOpenDiff((s) => toggle(s, item.id))}>
                        {diffOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                        {diffOpen ? t("reviewQueue.hideDiff") : t("reviewQueue.showDiff")}
                      </button>
                      {diffOpen && <div className="mt-1.5"><ShortDiff pageId={item.pageId} revisionId={item.revisionId} previousRevisionId={item.previousRevisionId} /></div>}
                    </div>
                  )}
                  <div className="mt-1 flex flex-wrap gap-2" data-testid={`review-actions-${item.id}`}>
                    {reviewed ? (
                      <Button size="sm" variant="ghost" disabled={setReviewed.isPending} onClick={() => mark([item.id], false)} data-testid={`review-unmark-${item.id}`}>
                        <RotateCcw size={13} aria-hidden /> {t("reviewQueue.unmarkReviewed")}
                      </Button>
                    ) : (
                      <Button size="sm" variant="primary" disabled={setReviewed.isPending} onClick={() => mark([item.id], true)} data-testid={`review-mark-${item.id}`}>
                        <Check size={13} aria-hidden /> {t("reviewQueue.markReviewed")}
                      </Button>
                    )}
                    {canOfferRevert(item) && (
                      <Button size="sm" disabled={revert.isPending} onClick={() => setPending({ kind: "revert", item })} data-testid={`review-revert-${item.id}`}>
                        <Undo2 size={13} aria-hidden /> {t("reviewQueue.revert")}
                      </Button>
                    )}
                    {item.shareLink?.canRevoke && !item.shareLink.revoked && (
                      <Button size="sm" variant="dangerGhost" disabled={revoke.isPending} onClick={() => setPending({ kind: "revoke", item })} data-testid={`review-revoke-${item.id}`}>
                        <Link2Off size={13} aria-hidden /> {t("reviewQueue.revokeLink")}
                      </Button>
                    )}
                    {item.pageId && (
                      <Button size="sm" variant="ghost" disabled={freeze.isPending} onClick={() => setPending({ kind: "freeze", item })} data-testid={`review-freeze-${item.id}`}>
                        <Snowflake size={13} aria-hidden /> {t("reviewQueue.freeze")}
                      </Button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmDialog
        open={pending?.kind === "revert"}
        title={t("reviewQueue.revertTitle")}
        message={pending?.kind === "revert" ? t("reviewQueue.revertConfirm", { who: pending.item.actorName ?? actorLabel(pending.item.actor, t), title: pending.item.title ?? t("notifications.untitled") }) : ""}
        confirmLabel={t("reviewQueue.revert")}
        confirmTestId="review-revert-confirm"
        onClose={() => setPending(null)}
        onConfirm={confirmPending}
      />
      {/* Same confirm as the share dialog's revoke. */}
      <ConfirmDialog
        open={pending?.kind === "revoke"}
        title={t("shareDialog.revokeTitle")}
        message={pending?.kind === "revoke" && pending.item.shareLink ? t("shareDialog.revokeConfirm", {
          capability: pending.item.shareLink.capability === "edit" ? t("shareDialog.edit") : t("shareDialog.view"),
          expiry: pending.item.shareLink.expiresAt
            ? t("shareDialog.expires", { when: new Date(pending.item.shareLink.expiresAt).toLocaleString() })
            : t("shareDialog.neverExpires"),
        }) : ""}
        confirmLabel={t("common.revokeAction")}
        confirmTestId="review-revoke-confirm"
        onClose={() => setPending(null)}
        onConfirm={confirmPending}
      />
      <ConfirmDialog
        open={pending?.kind === "freeze"}
        title={t("reviewQueue.freezeTitle")}
        message={pending?.kind === "freeze" ? t("reviewQueue.freezeConfirm", { title: pending.item.title ?? t("notifications.untitled") }) : ""}
        confirmLabel={t("reviewQueue.freezeAction")}
        confirmTestId="review-freeze-confirm"
        onClose={() => setPending(null)}
        onConfirm={confirmPending}
      />
    </div>
  );
}

// The 409 body's `reason` (not-latest / not-a-run / no-baseline / no-revisions), which the route also
// sends as `code` so ApiError carries it.
function revertReason(e: unknown): string | null {
  const code = (e as { code?: string }).code;
  return typeof code === "string" ? code : null;
}

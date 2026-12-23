import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMutation } from "../data/mutation";
import { apiFetch } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";
import type { FeedItem } from "../notifications/useNotifications";

// Client hooks for the moderator review queue. The server scopes reads to the caller's moderated
// spaces and gates every action, so these hooks only decide what to offer.

export type ReviewType = "refused" | "rate_limited" | "anonymous";
export type ReviewStatus = "pending" | "reviewed" | "all";

export interface ReviewShareLink {
  id: string;
  capability: string;
  expiresAt: string | null;
  revoked: boolean;
  canRevoke: boolean;
}

export interface ReviewItem extends FeedItem {
  reviewType: ReviewType;
  reviewedAt: string | null;
  shareLink: ReviewShareLink | null;
  revisionId: string | null;
  previousRevisionId: string | null;
}

export interface ReviewFilters { spaceId?: string | null; type?: ReviewType | null; status?: ReviewStatus }

/** Everything this module caches starts with one of these, so an action can refresh all of it. */
const QUEUE_KEY = "review-queue";
const COUNT_KEY = "review-queue-count";

export function reviewQueuePath(f: ReviewFilters): string {
  const qs = new URLSearchParams();
  if (f.spaceId) qs.set("spaceId", f.spaceId);
  if (f.type) qs.set("type", f.type);
  qs.set("status", f.status ?? "pending");
  return `/review-queue?${qs}`;
}

export function useReviewQueue(filters: ReviewFilters, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: [QUEUE_KEY, filters.spaceId ?? null, filters.type ?? null, filters.status ?? "pending"],
    queryFn: () => apiFetch<{ items: ReviewItem[]; nextCursor: string | null }>(reviewQueuePath(filters), token).then((r) => r?.items ?? []),
    enabled,
    // A 403 is an answer ("you do not moderate this space"), so do not retry it.
    retry: false,
  });
}

/**
 * The review-queue count for the notification bell. Empty `spaces` hides it. Polled more slowly
 * than the bell.
 */
export function useReviewQueueCount(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: [COUNT_KEY],
    queryFn: () => apiFetch<{ count: number; spaces: { id: string; name: string }[] }>("/review-queue/count", token)
      .then((r) => r ?? { count: 0, spaces: [] }),
    enabled,
    refetchInterval: 120_000,
    staleTime: 30_000,
  });
}

/**
 * The pending review count for the bell, or 0 for non-moderators and on a failed read.
 */
export function bellReviewCount(data: { count: number; spaces: unknown[] } | undefined, isError: boolean): number {
  if (isError || !data || data.spaces.length === 0) return 0;
  return data.count > 0 ? data.count : 0;
}

function useRefreshQueue() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: [QUEUE_KEY] });
    void qc.invalidateQueries({ queryKey: [COUNT_KEY] });
    void qc.invalidateQueries({ queryKey: ["feed"] }); // /changes shows the same marks to moderators
    void qc.invalidateQueries({ queryKey: ["patrol"] });
  };
}

/**
 * Mark (or unmark) items reviewed via the per-event patrol endpoint, one call per item so each is
 * gated on its own. The result counts failures instead of failing the batch.
 */
export function useSetReviewed() {
  const { token } = useSession();
  const refresh = useRefreshQueue();
  return useMutation({
    mutationFn: async ({ eventIds, reviewed }: { eventIds: string[]; reviewed: boolean }) => {
      const results = await Promise.allSettled(eventIds.map((id) =>
        apiFetch(`/feed/${encodeURIComponent(id)}/patrol`, token, { method: reviewed ? "POST" : "DELETE" })));
      return { failed: results.filter((r) => r.status === "rejected").length };
    },
    onSettled: refresh,
  });
}

/** Revert: the per-actor bulk revert. A 409 carries the reason the one-click path refused. */
export function useRevertFromQueue() {
  const { token } = useSession();
  const refresh = useRefreshQueue();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ pageId, actor }: { pageId: string; actor: string }) =>
      apiFetch<{ restoredToRevisionId: string; revertedCount: number }>(
        `/pages/${encodeURIComponent(pageId)}/revisions/revert-actor`, token,
        { method: "POST", body: JSON.stringify({ actor }) },
      ),
    onSuccess: (_r, v) => { void qc.invalidateQueries({ queryKey: ["revisions", v.pageId] }); refresh(); },
  });
}

/** Disable the link: the share-link revoke the share dialog uses. */
export function useRevokeLinkFromQueue() {
  const { token } = useSession();
  const refresh = useRefreshQueue();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (linkId: string) => apiFetch<null>(`/share-links/${encodeURIComponent(linkId)}`, token, { method: "DELETE" }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["share-links"] }); refresh(); },
  });
}

/** Freeze the page: the guests-level freeze (members keep editing and share-link guests lose edit). */
export function useFreezeFromQueue() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (pageId: string) =>
      apiFetch<null>(`/pages/${encodeURIComponent(pageId)}/freeze`, token, { method: "POST", body: JSON.stringify({ level: "guests" }) }),
    onSuccess: (_r, pageId) => { void qc.invalidateQueries({ queryKey: ["page", pageId] }); },
  });
}

/** Whether an event is patrol supply (the same predicate the server's queue applies). */
export function isReviewSupply(e: Pick<FeedItem, "eventType" | "actor">): boolean {
  return e.eventType.startsWith("abuse.") || e.actor.startsWith("guest:") || e.actor.startsWith("anon:");
}

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMutation } from "../data/mutation";
import { apiFetch } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";

// Client hooks for watches and notifications. Member-only. The server filters every read by view
// permission.

export interface FeedItem {
  id: string;
  eventType: string;
  pageId: string | null;
  spaceId: string | null;
  actor: string;
  actorName?: string | null; // server-resolved actor name (view-filtered feed)
  title: string | null;
  createdAt: string;
  notificationId?: string;
  read?: boolean;
  // Reviewed state, sent only for events in a space the user moderates.
  patrolled?: boolean;
  // Where the mention was written (`mention` items only).
  mentionSource?: "comment" | "body";
}

// The bell badge: a cheap unfiltered count that corrects itself when the filtered list opens. Polled.
export function useUnreadCount(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["notif-unread"],
    queryFn: () => apiFetch<{ count: number }>("/notifications/unread-count", token).then((r) => r?.count ?? 0),
    enabled,
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
}

export function useNotifications(enabled: boolean) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["notif-list"],
    queryFn: () => apiFetch<{ items: FeedItem[]; nextCursor: string | null }>("/notifications", token).then((r) => r?.items ?? []),
    enabled,
  });
}

// The cross-space Recent Changes feed (/feed). Member-only. The server filters out events on pages
// the member can't see. `unpatrolled` keeps events no moderator has marked reviewed.
export function useFeed(opts: { spaceId?: string; unpatrolled?: boolean; enabled?: boolean } = {}) {
  const { token } = useSession();
  const { spaceId, unpatrolled, enabled = true } = opts;
  return useQuery({
    queryKey: ["feed", spaceId ?? null, !!unpatrolled],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (spaceId) qs.set("spaceId", spaceId);
      if (unpatrolled) qs.set("unpatrolled", "true");
      const suffix = qs.toString() ? `?${qs}` : "";
      return apiFetch<{ items: FeedItem[]; nextCursor: string | null }>(`/feed${suffix}`, token).then((r) => r?.items ?? []);
    },
    enabled,
  });
}

// The patrol queue and toggle live in ../review/useReviewQueue (same /feed/:id/patrol endpoint).

export function useMarkNotificationRead() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch(`/notifications/${id}/read`, token, { method: "POST" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["notif-unread"] });
      void qc.invalidateQueries({ queryKey: ["notif-list"] });
    },
  });
}

export interface WatchState { watching: boolean; id: string | null }

// Watch scopes: page, page and descendants, or whole space. Scope narrows emission only, and the
// server's display checks still decide visibility.
export type WatchScope = "page" | "subtree" | "space";

// Event types a watch mask can select. `mention` appears only in the account-level default mask.
// Keep in sync with the server emitters.
export const WATCH_EVENT_TYPES = [
  "page.published",
  "page.restored",
  "comment.created",
  "attachment.confirmed",
  "page.made_public",
  "page.made_non_public",
] as const;

export function useWatchState(pageId: string | undefined, scope: WatchScope = "page") {
  const { token } = useSession();
  return useQuery({
    queryKey: ["watch", scope, pageId],
    queryFn: () => apiFetch<WatchState>(`/watches?resourceType=${scope}&resourceId=${encodeURIComponent(pageId!)}`, token),
    enabled: !!pageId,
  });
}

// Toggle a watch at a scope (no optimistic update) and invalidates the scope's state and the list.
export function useToggleWatch(resourceId: string | undefined, scope: WatchScope = "page") {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (current: WatchState | null | undefined) => {
      if (current?.watching && current.id) {
        await apiFetch(`/watches/${current.id}`, token, { method: "DELETE" });
      } else if (resourceId) {
        await apiFetch("/watches", token, { method: "POST", body: JSON.stringify({ resourceType: scope, resourceId }) });
      }
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["watch", scope, resourceId] });
      void qc.invalidateQueries({ queryKey: ["watches"] });
    },
  });
}

// The member's watch list. A target no longer viewable comes back with `title: null`.
export interface WatchRow { id: string; resourceType: WatchScope; resourceId: string; eventMask: string[]; muted: boolean; title: string | null }
export function useWatchList(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["watches"],
    queryFn: () => apiFetch<WatchRow[]>("/watches", token).then((r) => r ?? []),
    enabled,
  });
}

// Per-watch preferences (mute / event mask), member-scoped server-side.
export function useUpdateWatch() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, muted, eventMask }: { id: string; muted?: boolean; eventMask?: string[] }) =>
      apiFetch(`/watches/${encodeURIComponent(id)}`, token, { method: "PATCH", body: JSON.stringify({ muted, eventMask }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["watches"] }),
  });
}

export function useUnwatch() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch(`/watches/${encodeURIComponent(id)}`, token, { method: "DELETE" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["watches"] });
      void qc.invalidateQueries({ queryKey: ["watch"] });
    },
  });
}

// Badge self-service reset (server touches only the caller's rows).
export function useMarkAllRead() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch("/notifications/read-all", token, { method: "POST" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["notif-unread"] });
      void qc.invalidateQueries({ queryKey: ["notif-list"] });
    },
  });
}

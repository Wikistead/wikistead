import { codeOf } from "./problem-message";
import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient, keepPreviousData, type QueryClient } from "@tanstack/react-query";
import { useMutation } from "./mutation";
import { apiFetch, assetUrl, ApiError } from "./apiClient";
import { saveTaskToggle, type TaskFlip } from "../editor/task-save";
import type { ImportStatusRow } from "./exportApi";
import { fetchPendingRemovalNotice } from "./membersApi";
import { useSession } from "../session/SessionProvider";
import { isServerFault, HttpStatusError } from "../lib/serverFault";
import type { Lang } from "@wikistead/i18n-shared";
import { auditFilterQuery, type AuditFilter } from "./audit-filter";
import type { TenantTheme } from "../app/theme";

// Shapes mirror the server DTOs (apps/server/src/routes/{spaces,pages}.ts). Lists are FGA-filtered
// server-side, so the tree never holds anything the user cannot view.
export interface Space {
  id: string;
  name: string;
  // The caller's capability on the space. It only decides which sidebar actions are shown.
  capability?: "view" | "edit" | "manage";
  // Separate from `capability`: a moderator is not a manager and must not get rename/delete.
  canModerate?: boolean;
  // space#access_manager. Like canModerate, it leaves `capability` as it is.
  canManageAccess?: boolean;
  // Accent preset key, or null to inherit from the tenant.
  accentKey?: string | null;
  // Absolute icon URL (prefixIcons adds the API base), or null for an initials chip.
  iconImageUrl?: string | null;
  // Null both when unset and when the caller cannot view the home page (indistinguishable).
  homePageId?: string | null;
  // Space override ?? tenant default. Only shapes the delete menu.
  deleteMode?: "trash_only" | "both" | "direct_only";
}
export interface Page {
  id: string;
  spaceId: string;
  parentId: string | null;
  // Whether the page has a child the viewer can see. It drives the tree chevron.
  hasChildren?: boolean;
  title: string;
  position: number;
  // Sidebar badge, over-approximated (true after any draft save). The open page uses usePublished().
  hasUnpublishedChanges?: boolean;
  // Ever published. With hasUnpublishedChanges this gives the 3-state badge.
  published?: boolean;
  // Allowlist-only page (lock badge). Pages with only `restrict` entries are not private.
  private?: boolean;
  // Freeze level, for the sidebar's snowflake badge.
  frozen?: "full" | "guests" | null;
  // Published :::todo checkbox counts. taskTotal > 0 shows a progress ring.
  taskDone?: number;
  taskTotal?: number;
  // Published frontmatter `icon:` (one emoji), or null.
  icon?: string | null;
  // Title-bar metadata, only on the single-page GET. createdBy/updatedBy are the subs of the creator
  // and the last publisher, and are null on older pages.
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string | null;
  updatedBy?: string | null;
  // Resolved server-side. AuthorChip prefers these over /members/identities, which only knows customized names.
  createdByName?: string | null;
  createdByHasAvatar?: boolean;
  updatedByName?: string | null;
  updatedByHasAvatar?: boolean;
}

const prefixIcons = (spaces: Space[]) =>
  spaces.map((s) => ({ ...s, iconImageUrl: s.iconImageUrl ? assetUrl(s.iconImageUrl) : null }));

/**
 * Every query family that caches a Space. `["spaces"]` does not prefix-match `["spaces-resolve", ids]`,
 * so mutations call `invalidateSpaces`. Add new space-shaped families here.
 */
export const SPACE_QUERY_FAMILIES = ["spaces", "spaces-resolve", "spaces-by-name", "spaces-search"] as const;

/** Use this instead of invalidating a single family. */
export function invalidateSpaces(qc: QueryClient) {
  for (const family of SPACE_QUERY_FAMILIES) qc.invalidateQueries({ queryKey: [family] });
}

// Only the first page of spaces. Walking them all on every app open costs too much on large tenants.
// `hasMore` is a boolean so the number of hidden spaces is not revealed.
export function useSpacesPage(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["spaces"],
    queryFn: async () => {
      const page = await apiFetch<{ spaces: Space[]; nextCursor: string | null }>(`/spaces`, token);
      return { spaces: prefixIcons(page?.spaces ?? []), hasMore: (page?.nextCursor ?? null) != null };
    },
    enabled,
  });
}

// Resolve spaces by id in one batch. The server answers every id, with null for missing or not visible.
export function useResolvedSpaces(ids: string[], enabled = true) {
  const { token } = useSession();
  const wanted = useMemo(() => [...new Set(ids.filter(Boolean))].sort(), [ids]);
  return useQuery({
    queryKey: ["spaces-resolve", wanted],
    queryFn: async () => {
      const res = await apiFetch<{ spaces: Record<string, Space | null> }>(`/spaces/resolve`, token, {
        method: "POST",
        body: JSON.stringify({ ids: wanted }),
      });
      const out: Record<string, Space | null> = {};
      for (const id of wanted) {
        const s = res?.spaces?.[id] ?? null;
        out[id] = s ? { ...s, iconImageUrl: s.iconImageUrl ? assetUrl(s.iconImageUrl) : null } : null;
      }
      return out;
    },
    enabled: enabled && wanted.length > 0,
  });
}

export interface ResolvedSpaceState {
  data: Space | null | undefined;
  isPending: boolean;
  isError: boolean;
  refetch: () => unknown;
}

// `data === undefined` cannot tell loading from a failed fetch, so callers that render an error
// state need isPending/isError too.
export function useResolvedSpaceState(id: string | undefined | null, enabled = true): ResolvedSpaceState {
  const q = useResolvedSpaces(id ? [id] : [], enabled);
  if (!id) return { data: null, isPending: false, isError: false, refetch: q.refetch };
  return {
    data: q.data === undefined ? undefined : (q.data[id] ?? null),
    isPending: q.isPending,
    isError: q.isError,
    refetch: q.refetch,
  };
}

/** undefined = resolving or failed, null = not visible or gone. Use useResolvedSpaceState for errors. */
export function useResolvedSpace(id: string | undefined | null, enabled = true): Space | null | undefined {
  return useResolvedSpaceState(id, enabled).data;
}

// One breadcrumb entry, root-first. Mirrors `AncestorTitle` in apps/server/src/routes/pages.ts.
export interface AncestorTitle { id: string; title: string; icon?: string }

// Breadcrumbs for the assistant's page cards, one request per space.
export function useAncestorTitles(items: { spaceId: string; pageId: string }[], enabled = true) {
  const { token } = useSession();
  const wanted = useMemo(() => {
    const byKey = new Map<string, { spaceId: string; pageId: string }>();
    for (const it of items) if (it.spaceId && it.pageId) byKey.set(`${it.spaceId}:${it.pageId}`, it);
    return [...byKey.values()].sort((a, b) => (a.spaceId + a.pageId).localeCompare(b.spaceId + b.pageId));
  }, [items]);
  return useQuery({
    queryKey: ["page-ancestors", wanted],
    queryFn: async () => {
      const bySpace = new Map<string, string[]>();
      for (const { spaceId, pageId } of wanted) {
        const ids = bySpace.get(spaceId);
        if (ids) ids.push(pageId); else bySpace.set(spaceId, [pageId]);
      }
      const out: Record<string, AncestorTitle[]> = {};
      await Promise.all([...bySpace.entries()].map(async ([spaceId, ids]) => {
        const res = await apiFetch<{ ancestors: Record<string, AncestorTitle[]> }>(`/spaces/${spaceId}/pages/ancestors`, token, {
          method: "POST",
          body: JSON.stringify({ ids }),
        });
        Object.assign(out, res?.ancestors ?? {});
      }));
      return out;
    },
    enabled: enabled && wanted.length > 0,
  });
}

// Name-ordered "show all" list, paged on demand.
export function useSpacesByName(enabled = true) {
  const { token } = useSession();
  return useInfiniteQuery({
    queryKey: ["spaces-by-name"],
    queryFn: async ({ pageParam }) => {
      const page = await apiFetch<{ spaces: Space[]; nextCursor: string | null }>(
        `/spaces?order=name${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, token,
      );
      return { spaces: prefixIcons(page?.spaces ?? []), nextCursor: page?.nextCursor ?? null };
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
  });
}

// Server-side name filter for pickers, so it matches spaces not loaded yet. First page only, and
// `hasMore` drives a "more matches" line without revealing a total.
export function useSpaceNameSearch(q: string) {
  const { token } = useSession();
  const trimmed = q.trim();
  return useQuery({
    queryKey: ["spaces-search", trimmed],
    queryFn: async ({ signal }) => {
      const page = await apiFetch<{ spaces: Space[]; nextCursor: string | null }>(
        `/spaces?q=${encodeURIComponent(trimmed)}`, token, { signal },
      );
      return {
        spaces: (page?.spaces ?? []).map((s) => ({ ...s, iconImageUrl: s.iconImageUrl ? assetUrl(s.iconImageUrl) : null })),
        hasMore: (page?.nextCursor ?? null) != null,
      };
    },
    enabled: trimmed.length > 0,
    placeholderData: (prev) => prev, // keep showing results while the next keystroke loads
  });
}

// Used only to hide actions the server would refuse. The server still enforces access.
export interface MyCapabilities { canCreateSpaces: boolean }
export function useMyCapabilities() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["me-capabilities"],
    queryFn: () => apiFetch<MyCapabilities>("/me/capabilities", token),
  });
}

export function useCreateSpace() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      apiFetch<Space>("/spaces", token, { method: "POST", body: JSON.stringify({ name }) }),
    onSuccess: () => invalidateSpaces(qc),
  });
}

export function useRenameSpace() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { spaceId: string; name: string }) =>
      apiFetch<Space>(`/spaces/${args.spaceId}`, token, { method: "PATCH", body: JSON.stringify({ name: args.name }) }),
    onSuccess: () => invalidateSpaces(qc),
  });
}

export function useCreatePage() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { spaceId: string; title?: string; parentId?: string | null; fromPageId?: string | null; templateId?: string | null }) =>
      apiFetch<Page>(`/spaces/${args.spaceId}/pages`, token, {
        method: "POST",
        // templateId and fromPageId (duplicate) are mutually exclusive.
        body: JSON.stringify({ title: args.title, parentId: args.parentId ?? null, fromPageId: args.fromPageId ?? null, templateId: args.templateId ?? null }),
      }),
    // Don't return the promise: react-query would await the tree refetch before the caller's onSuccess,
    // where the sidebar navigates to the new page.
    onSuccess: (_p, args) => { void qc.invalidateQueries({ queryKey: ["pages", args.spaceId] }); },
  });
}

// Save a page as a template. The scope sets the audience.
export type TemplateScope = "personal" | "space" | "tenant";
export function useSaveTemplate() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (args: { fromPageId: string; name: string; scope: TemplateScope; spaceId?: string | null }) =>
      apiFetch<{ id: string }>(`/templates`, token, {
        method: "POST",
        body: JSON.stringify({ fromPageId: args.fromPageId, name: args.name, scope: args.scope, spaceId: args.spaceId ?? null }),
      }),
  });
}

// The server filters the list through FGA and also checks rename and delete.
export interface TemplateSummary { id: string; name: string; scope: TemplateScope; spaceId: string | null; createdBy: string; createdAt: string; canManage: boolean }
export function useTemplates(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["templates"],
    queryFn: () => apiFetch<TemplateSummary[]>(`/templates`, token).then((r) => r ?? []),
    enabled,
  });
}
export function useTemplateBody(id: string | null) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["template", id],
    queryFn: () => apiFetch<{ id: string; name: string; scope: TemplateScope; body: string }>(`/templates/${encodeURIComponent(id!)}`, token),
    enabled: id != null,
  });
}
export function useRenameTemplate() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; name: string }) =>
      apiFetch<void>(`/templates/${encodeURIComponent(args.id)}`, token, { method: "PATCH", body: JSON.stringify({ name: args.name }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["templates"] }),
  });
}
export function useDeleteTemplate() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/templates/${encodeURIComponent(id)}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["templates"] }),
  });
}

// Reparent, reorder or move across spaces. parentId null = top level, afterId null = first child. When
// nesting under a page, the parent's space wins over toSpaceId.
export function useMovePage() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { pageId: string; fromSpaceId: string; toSpaceId: string; parentId: string | null; afterId: string | null }) =>
      apiFetch<Page>(`/pages/${args.pageId}/move`, token, {
        method: "PATCH",
        body: JSON.stringify({ parentId: args.parentId, afterId: args.afterId, spaceId: args.toSpaceId }),
      }),
    onSuccess: (_p, args) => {
      qc.invalidateQueries({ queryKey: ["pages", args.fromSpaceId] });
      if (args.toSpaceId !== args.fromSpaceId) qc.invalidateQueries({ queryKey: ["pages", args.toSpaceId] });
    },
  });
}

export function useRenamePage() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { pageId: string; spaceId: string; title: string }) =>
      apiFetch<Page>(`/pages/${args.pageId}`, token, {
        method: "PATCH",
        body: JSON.stringify({ title: args.title }),
      }),
    onSuccess: (_p, args) => {
      qc.invalidateQueries({ queryKey: ["pages", args.spaceId] }); // sidebar tree
      qc.invalidateQueries({ queryKey: ["page", args.pageId] });   // toolbar title
    },
  });
}

// DELETE moves to the trash (restorable for 30 days). Purge is the permanent path.
export function useDeletePage() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { pageId: string; spaceId: string }) =>
      apiFetch<null>(`/pages/${args.pageId}`, token, { method: "DELETE" }),
    onSuccess: (_p, args) => {
      qc.invalidateQueries({ queryKey: ["pages", args.spaceId] });
      qc.invalidateQueries({ queryKey: ["backlinks"] }); // its outbound links disappear
      qc.invalidateQueries({ queryKey: ["space-trash", args.spaceId] });
    },
  });
}

// Bulk delete with per-page authz. The result reports which pages succeeded and which were skipped.
export interface BulkDeleteResult { results: { id: string; ok: boolean; reason?: string }[]; deleted: number; skipped: number }
export function useBulkDeletePages() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { spaceId: string; pageIds: string[] }) =>
      apiFetch<BulkDeleteResult>(`/spaces/${encodeURIComponent(args.spaceId)}/pages/bulk-delete`, token, {
        method: "POST",
        body: JSON.stringify({ pageIds: args.pageIds }),
      }),
    onSuccess: (_r, args) => {
      qc.invalidateQueries({ queryKey: ["pages-overview", args.spaceId] });
      qc.invalidateQueries({ queryKey: ["pages", args.spaceId] });
      qc.invalidateQueries({ queryKey: ["backlinks"] });
      qc.invalidateQueries({ queryKey: ["space-trash", args.spaceId] });
    },
  });
}

// Bulk publish with the same per-page checks and partial-success result as bulk delete.

export interface BulkPublishResult { results: { id: string; ok: boolean; reason?: string }[]; published: number; skipped: number }
export function useBulkPublishPages() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { spaceId: string; pageIds: string[] }) =>
      apiFetch<BulkPublishResult>(`/spaces/${encodeURIComponent(args.spaceId)}/pages/bulk-publish`, token, {
        method: "POST",
        body: JSON.stringify({ pageIds: args.pageIds }),
      }),
    onSuccess: (_r, args) => {
      qc.invalidateQueries({ queryKey: ["pages-overview", args.spaceId] });
      qc.invalidateQueries({ queryKey: ["pages", args.spaceId] });
      qc.invalidateQueries({ queryKey: ["backlinks"] });
    },
  });
}

// Bulk move into another space, which requires manage on both spaces. `movedWithAncestor` marks a
// page that moved as part of a selected parent's subtree.
export interface BulkMoveResult { results: { id: string; ok: boolean; reason?: string; movedWithAncestor?: boolean }[]; moved: number; skipped: number }
export function useBulkMovePages() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { spaceId: string; targetSpaceId: string; pageIds: string[] }) =>
      apiFetch<BulkMoveResult>(`/spaces/${encodeURIComponent(args.spaceId)}/pages/bulk-move`, token, {
        method: "POST",
        body: JSON.stringify({ pageIds: args.pageIds, targetSpaceId: args.targetSpaceId }),
      }),
    onSuccess: (_r, args) => {
      for (const id of [args.spaceId, args.targetSpaceId]) {
        qc.invalidateQueries({ queryKey: ["pages-overview", id] });
        qc.invalidateQueries({ queryKey: ["pages", id] });
      }
    },
  });
}

// Bulk visibility change, checked per page against `share`. `unchanged` (already in that state) is counted
// apart from `skipped` (not permitted). Making a page private can cut the caller's own access, so the UI
// confirms that direction.
export interface BulkVisibilityResult { results: { id: string; ok: boolean; noop?: boolean; reason?: string }[]; changed: number; unchanged: number; skipped: number }
export function useBulkSetPageVisibility() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { spaceId: string; pageIds: string[]; makePrivate: boolean }) =>
      apiFetch<BulkVisibilityResult>(`/spaces/${encodeURIComponent(args.spaceId)}/pages/bulk-visibility`, token, {
        method: "POST",
        body: JSON.stringify({ pageIds: args.pageIds, private: args.makePrivate }),
      }),
    onSettled: (_r, _e, args) => {
      qc.invalidateQueries({ queryKey: ["pages-overview", args.spaceId] });
      qc.invalidateQueries({ queryKey: ["pages", args.spaceId] });
      // The change reaches sub-pages, so the sharing state of any page may have moved.
      for (const key of ["page", "page-private", "page-public", "page-access", "share-links"]) {
        qc.invalidateQueries({ queryKey: [key] });
      }
    },
  });
}

// Permanent delete without the trash, allowed only in 'both' and 'direct_only' modes.
export function useDirectDeletePage() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { pageId: string; spaceId: string }) =>
      apiFetch<null>(`/pages/${args.pageId}?permanent=true`, token, { method: "DELETE" }),
    onSuccess: (_p, args) => {
      qc.invalidateQueries({ queryKey: ["pages", args.spaceId] });
      qc.invalidateQueries({ queryKey: ["backlinks"] });
      qc.invalidateQueries({ queryKey: ["space-trash", args.spaceId] });
    },
  });
}

// The delete-mode knobs (tenant admin + per-space override).
export function useAdminDeleteMode(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-delete-mode"],
    queryFn: () => apiFetch<{ deleteMode: string }>(`/admin/delete-mode`, token),
    enabled,
  });
}
export function useSetAdminDeleteMode() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: string) => apiFetch<{ deleteMode: string }>(`/admin/delete-mode`, token, { method: "PUT", body: JSON.stringify({ deleteMode: v }) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-delete-mode"] });
      invalidateSpaces(qc); // the resolved mode is part of the spaces listing
    },
  });
}
export function useSpaceDeleteMode(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["space-delete-mode", spaceId],
    queryFn: () => apiFetch<{ deleteMode: string | null; tenantDefault: string; resolved: string }>(`/spaces/${encodeURIComponent(spaceId)}/delete-mode`, token),
    enabled: enabled && spaceId.length > 0,
  });
}
export function useSetSpaceDeleteMode() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { spaceId: string; deleteMode: string | null }) =>
      apiFetch<{ deleteMode: string | null }>(`/spaces/${encodeURIComponent(args.spaceId)}/delete-mode`, token, { method: "PUT", body: JSON.stringify({ deleteMode: args.deleteMode }) }),
    onSuccess: (_r, args) => {
      qc.invalidateQueries({ queryKey: ["space-delete-mode", args.spaceId] });
      invalidateSpaces(qc);
    },
  });
}

// Polls a background import (202) until it is done or failed.
export function useImportStatus(spaceId: string, importId: string | null) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["import-status", spaceId, importId],
    queryFn: () => apiFetch<ImportStatusRow>(`/spaces/${encodeURIComponent(spaceId)}/imports/${encodeURIComponent(importId!)}`, token),
    enabled: !!importId && spaceId.length > 0,
    refetchInterval: (q) => {
      const st = (q.state.data as ImportStatusRow | null | undefined)?.status;
      return st === "done" || st === "failed" ? false : 2000;
    },
  });
}

// The space trash (roots only, limited to entries the caller can manage).
export interface TrashEntry { id: string; title: string; deletedAt: string; deletedBy: string | null; descendants: number; canPurge?: boolean /* false for an editor (restore only) */ }

export function useSpaceTrash(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["space-trash", spaceId],
    queryFn: () => apiFetch<TrashEntry[]>(`/spaces/${encodeURIComponent(spaceId)}/trash`, token).then((r) => r ?? []),
    enabled: enabled && spaceId.length > 0,
  });
}

export function useRestorePage() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { pageId: string; spaceId: string }) =>
      apiFetch<{ reparented: boolean }>(`/pages/${args.pageId}/restore`, token, { method: "POST" }),
    onSuccess: (_r, args) => {
      qc.invalidateQueries({ queryKey: ["space-trash", args.spaceId] });
      qc.invalidateQueries({ queryKey: ["pages", args.spaceId] }); // the subtree reappears in the tree
      qc.invalidateQueries({ queryKey: ["backlinks"] });
    },
  });
}

export function usePurgePage() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { pageId: string; spaceId: string }) =>
      apiFetch<null>(`/pages/${args.pageId}?permanent=true`, token, { method: "DELETE" }),
    onSuccess: (_r, args) => {
      qc.invalidateQueries({ queryKey: ["space-trash", args.spaceId] });
    },
  });
}

export function useDeleteSpace() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (spaceId: string) =>
      apiFetch<null>(`/spaces/${spaceId}`, token, { method: "DELETE" }),
    onSuccess: () => invalidateSpaces(qc),
  });
}

// ── share links ────────────────────────────────────────────────────────────
export type ShareResource = { type: "page" | "space"; id: string };
export interface ShareLink {
  id: string;
  resource: ShareResource;
  capability: "view" | "comment" | "edit";
  expiresAt: string | null;
  createdAt: string;
}
const linksPath = (r: ShareResource) => `/${r.type}s/${r.id}/share-links`; // /pages/.. | /spaces/..
const linksKey = (r: ShareResource) => ["share-links", r.type, r.id];

// Pages that reference this page (server FGA-view-gates each result).
export interface Backlink { id: string; title: string; icon?: string }
export function useBacklinks(pageId: string | null, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["backlinks", pageId],
    queryFn: () => apiFetch<Backlink[]>(`/pages/${encodeURIComponent(pageId!)}/backlinks`, token).then((r) => r ?? []),
    enabled: enabled && pageId != null,
  });
}

// Pages that link to the same pages as this one, grouped by the shared link. The server
// view-filters both ends of every edge.
export interface RelatedGroup { intermediate: { id: string; title: string }; pages: { id: string; title: string }[] }
export interface RelatedResult { groups: RelatedGroup[]; truncated: boolean }
export function useRelated(pageId: string | null, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["related", pageId],
    queryFn: () => apiFetch<RelatedResult>(`/pages/${encodeURIComponent(pageId!)}/related`, token).then((r) => r ?? { groups: [], truncated: false }),
    enabled: enabled && pageId != null,
  });
}

// Tag suggestions. The server only offers tags used on at least one page the viewer can see,
// since tag names reveal what pages are about.
export interface TagSuggestion { tag: string; display: string }
export function useTagSuggestions(q: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["tag-suggest", q],
    queryFn: () => apiFetch<TagSuggestion[]>(`/tags/suggest?q=${encodeURIComponent(q)}`, token).then((r) => r ?? []),
    enabled,
    staleTime: 10_000,
  });
}

// Local link graph around a page. The server drops edges with an end the viewer cannot see.
// hiddenCount is the number of visible nodes cut by the node cap.
export interface LocalGraphNode { id: string; title: string; spaceId: string }
export interface LocalGraphEdge { from: string; to: string; type: "link" | "embed" }
export interface LocalGraphResult { center: string; nodes: LocalGraphNode[]; edges: LocalGraphEdge[]; hiddenCount: number }
// "Similar by meaning" edges between nodes of the local graph, shown behind a toggle.
export function useGraphSimilarEdges(pageId: string | null, depth: 1 | 2 | 3, enabled: boolean) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["local-graph-similar", pageId, depth],
    queryFn: () =>
      apiFetch<{ edges: { from: string; to: string }[] }>(`/pages/${encodeURIComponent(pageId!)}/graph/similar?depth=${depth}`, token)
        .then((r) => r?.edges ?? []),
    enabled: enabled && pageId != null,
  });
}

// Published pages grouped by meaning. Empty when no page embedder is configured.
export interface SpaceTopic { name: string; terms: string[]; pages: { id: string; title: string }[] }
export function useSpaceTopics(spaceId: string | undefined) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["space-topics", spaceId],
    queryFn: () =>
      apiFetch<{ topics: SpaceTopic[]; tooLarge: boolean }>(`/spaces/${encodeURIComponent(spaceId!)}/topics`, token)
        .then((r) => r ?? { topics: [], tooLarge: false }),
    enabled: spaceId != null,
  });
}

// Pages similar in meaning, for members, share-link guests or public readers. The viewer class is
// part of the query key so one class never gets another's cached list.
export interface SimilarPage { id: string; title: string; icon?: string }
export function useSimilarPages(pageId: string | null, opts: { guestToken?: () => string; publicReader?: boolean; enabled?: boolean } = {}) {
  const { token } = useSession();
  const viewerClass = opts.publicReader ? "public" : opts.guestToken ? "guest" : "member";
  return useQuery({
    queryKey: ["similar-pages", viewerClass, pageId],
    queryFn: async (): Promise<SimilarPage[]> => {
      if (opts.publicReader) {
        const res = await fetch(assetUrl(`/public/pages/${encodeURIComponent(pageId!)}/related`));
        if (!res.ok) throw new HttpStatusError(res.status);
        return ((await res.json()) as { pages?: SimilarPage[] }).pages ?? [];
      }
      const r = await apiFetch<{ pages: SimilarPage[] }>(`/pages/${encodeURIComponent(pageId!)}/similar`, opts.guestToken ?? token);
      return r?.pages ?? [];
    },
    enabled: (opts.enabled ?? true) && pageId != null,
  });
}
export function useLocalGraph(pageId: string | null, depth: 1 | 2 | 3, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["local-graph", pageId, depth],
    queryFn: () =>
      apiFetch<LocalGraphResult>(`/pages/${encodeURIComponent(pageId!)}/graph?depth=${depth}`, token)
        .then((r) => r ?? { center: pageId!, nodes: [], edges: [], hiddenCount: 0 }),
    enabled: enabled && pageId != null,
  });
}

// Spaces and pages the member has pinned. The server drops any the member can no longer view.
export type PinResourceType = "space" | "page";
export interface Pin { id: string; resourceType: PinResourceType; resourceId: string; title: string; position: number; space?: { id: string; name: string; iconImageUrl: string | null } }
export function usePins(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["pins"],
    queryFn: () => apiFetch<Pin[]>("/pins", token).then((r) => r ?? []),
    enabled,
  });
}

export function useCreatePin() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { resourceType: PinResourceType; resourceId: string }) =>
      apiFetch<Pin>("/pins", token, { method: "POST", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pins"] }),
  });
}

export function useDeletePin() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<null>(`/pins/${id}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pins"] }),
  });
}

export function useReorderPins() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { resourceType: PinResourceType; orderedIds: string[] }) =>
      apiFetch<null>("/pins/reorder", token, { method: "PATCH", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pins"] }),
  });
}

export interface ShareLinksPage { links: ShareLink[]; nextCursor: string | null }

export function useShareLinks(resource: ShareResource | null, enabled = true) {
  const { token } = useSession();
  return useQuery({
    ...SHARING_STATE,
    queryKey: ["share-links", resource?.type, resource?.id],
    // Fetch every page: this dialog is the only place to revoke a link.
    queryFn: () =>
      walkPages(
        (cursor: string | null) =>
          apiFetch<ShareLinksPage>(
            `${linksPath(resource!)}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, token),
        (p: ShareLinksPage) => p.links,
      ),
    enabled: enabled && resource != null,
  });
}

export function useCreateShareLink() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { resource: ShareResource; capability: "view" | "comment" | "edit"; expiresInSeconds: number | null; expiresAt?: string; password?: string | null }) =>
      apiFetch<ShareLink>("/share-links", token, {
        method: "POST",
        // The server requires expiresAt to be in the future and at most 365 days out.
        body: JSON.stringify({ resource: args.resource, capability: args.capability, expiresInSeconds: args.expiresInSeconds, ...(args.expiresAt ? { expiresAt: args.expiresAt } : {}), password: args.password ?? null }),
      }),
    onSuccess: (_l, args) => qc.invalidateQueries({ queryKey: linksKey(args.resource) }),
  });
}

export function useRevokeShareLink() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; resource: ShareResource }) =>
      apiFetch<null>(`/share-links/${args.id}`, token, { method: "DELETE" }),
    onSuccess: (_r, args) => qc.invalidateQueries({ queryKey: linksKey(args.resource) }),
  });
}

// ── revisions (page history) ───────────────────────────────────────────────
// Listing requires `view` and restore requires `edit`. The UI only decides whether to offer restore.
export interface Revision {
  id: string;
  pageId: string;
  title: string;
  createdBy: string | null;
  // Resolved server-side. Null for guests and authors from other tenants.
  createdByName?: string | null;
  createdByHasAvatar?: boolean;
  createdAt: string;
}

// Published content of a page. hasUnpublishedChanges here is exact, unlike the tree's flag.
export interface Published {
  publishedMd: string | null;
  publishedAt: string | null;
  hasUnpublishedChanges: boolean;
}
export function usePublished(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useQuery({
    queryKey: ["published", pageId],
    queryFn: () => apiFetch<Published>(`/pages/${encodeURIComponent(pageId)}/published`, token),
    enabled: pageId.length > 0,
    // Draft edits don't re-render React, so poll. Driving this from an editor signal would break presence.
    // Polling pauses while a checkbox toggle is in flight (it would undo the optimistic flip) and stops
    // on 404.
    refetchInterval: (query) => {
      if ((query.state.error as { status?: number } | null)?.status === 404) return false;
      return qc.isMutating({ mutationKey: ["toggle", pageId] }) > 0 ? false : 1500;
    },
  });
}

// Publish the current draft. Refreshes published content, revisions and the tree badge.
export function usePublish(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<{ publishedAt: string; revisionId: string; mentionsNotNotified?: number }>(`/pages/${encodeURIComponent(pageId)}/publish`, token, { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["published", pageId] });
      qc.invalidateQueries({ queryKey: ["revisions", pageId] });
      qc.invalidateQueries({ queryKey: ["pages"] });
    },
  });
}

// Personal account settings. null editor chrome = never set, all chrome shown.
export interface EditorChromeVisibility {
  vimToggleVisible: boolean;
  modesVisible: { live: boolean; source: boolean; reading: boolean; wysiwyg: boolean };
}
export interface AccountSettings {
  displayName: string | null;         // effective: override ?? OIDC ?? null
  oidcDisplayName: string | null;     // IdP value (for the "reset to IdP name" affordance)
  displayNameOverride: string | null; // null = using the OIDC name
  identitySource: string;             // informational, so gate the field on canOverrideDisplayName
  // False also for password accounts that have since linked a provider.
  canOverrideDisplayName: boolean;
  editorKeymap: "default" | "vim" | "local"; // startup-mode preference (keymap)
  editorDisplayMode: "live" | "source" | "local"; // startup display mode
  editorHideMarks: boolean; // hide Markdown marks in Live (replaces the former WYSIWYG mode)
  editorVimClipboard: "off" | "paste"; // vim ⇄ OS clipboard mode; 'off' = pure vim
  keybindings: Record<string, string>; // commandId → chord override; {} = defaults
  hasAvatar: boolean;
  editorChrome: EditorChromeVisibility | null; // visibility only, and only vimToggleVisible is still read
  notificationsEnabled: boolean; // global notification switch
  defaultEventMask: string[]; // default event mask for mask-less watches ([] = all types)
  emailImmediate: boolean; // mention email (default on)
  emailDigest: boolean; // daily watch digest email (default off)
  autoWatch?: boolean; // auto-watch pages the user creates or first edits (default on)
  // Email language. Null falls back to the workspace default, then uiLanguage, then English.
  language: Lang | null;
  uiLanguage: Lang | null; // last UI language reported by the app
}
// The member card a body mention links to. A 404 is an answer, so it is not retried.
export interface MemberCard { id: string; sub: string; displayName: string | null; hasAvatar: boolean }
export function useMemberCard(memberId: string) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["member-card", memberId],
    queryFn: () => apiFetch<MemberCard>(`/members/card/${encodeURIComponent(memberId)}`, token),
    retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2,
  });
}

export interface MemberIdentity { displayName: string | null; hasAvatar: boolean }
export function useMemberIdentity(sub: string | null | undefined) {
  const { token, status, sub: selfSub, displayName: selfName } = useSession();
  const memberSub = sub && !sub.startsWith("guest:") && !sub.startsWith("anon:") ? sub : null;
  const q = useQuery({
    queryKey: ["member-identity", memberSub],
    enabled: status === "authed" && !!memberSub,
    staleTime: 300_000,
    queryFn: () =>
      apiFetch<{ identities: Record<string, MemberIdentity> }>("/members/identities", token, {
        method: "POST",
        body: JSON.stringify({ subs: [memberSub] }),
      }).then((r) => r?.identities?.[memberSub!] ?? null),
  });
  // The endpoint only resolves customized identities, so the caller's own sub falls back to the session
  // name.
  const selfIdentity: MemberIdentity | null =
    memberSub != null && memberSub === selfSub && selfName ? { displayName: selfName, hasAvatar: false } : null;
  return { ...q, data: q.data ?? selfIdentity };
}


export function useAccountSettings() {
  const { token, status } = useSession();
  return useQuery({
    queryKey: ["account-settings"],
    queryFn: () => apiFetch<AccountSettings>("/me/settings", token),
    enabled: status === "authed",
    staleTime: 30_000,
  });
}
// The caller's daily activity for the contribution heatmap. `tz` sets the day boundary.
export interface ActivityDay { day: string; count: number; edits: number; comments: number } // per-kind split for the tooltip
export interface MyActivity { tz: string; days: ActivityDay[] }
export function useMyActivity(tz: string) {
  const { token, status } = useSession();
  return useQuery({
    queryKey: ["me-activity", tz],
    queryFn: () => apiFetch<MyActivity>(`/me/activity?tz=${encodeURIComponent(tz)}`, token),
    enabled: status === "authed",
    staleTime: 5 * 60_000,
  });
}
export function useUpdateAccountSettings() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { displayNameOverride?: string | null; editorKeymap?: "default" | "vim" | "local"; editorDisplayMode?: "live" | "source" | "local"; editorHideMarks?: boolean; editorVimClipboard?: "off" | "paste"; keybindings?: Record<string, string>; editorChrome?: EditorChromeVisibility | null; onboardingCompleted?: boolean; notificationsEnabled?: boolean; defaultEventMask?: string[]; emailImmediate?: boolean; emailDigest?: boolean; autoWatch?: boolean; language?: Lang | null; uiLanguage?: Lang }) =>
      apiFetch<AccountSettings>("/me/settings", token, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["account-settings"] }),
  });
}
export function useUploadAvatar() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (dataBase64: string) => apiFetch("/me/avatar", token, { method: "PUT", body: JSON.stringify({ data: dataBase64 }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["account-settings"] }),
  });
}
export function useRemoveAvatar() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch("/me/avatar", token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["account-settings"] }),
  });
}

// Toggle a task checkbox on the published page without a new revision (409 if the draft has other
// changes). Toggles are not serialized, so the animation starts on the click frame. An occasional 409
// in a burst is acceptable.
export function useToggleTask(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // Only the last in-flight toggle refetches. An earlier refetch would overwrite a later optimistic flip.
    mutationKey: ["toggle", pageId],
    mutationFn: ({ index, flip, checked }: { index: number; flip: TaskFlip; checked?: boolean }) => {
      // Send the target state (the negation of the pre-click `checked`) so the server can tell "already
      // applied" from "never reached the draft".
      return saveTaskToggle(flip, () => apiFetch<{ publishedAt: string | null }>(`/pages/${encodeURIComponent(pageId)}/tasks/toggle`, token, {
        method: "POST",
        body: JSON.stringify(checked === undefined ? { index } : { index, to: !checked }),
      }));
    },
    // The sidebar ring reads the server's aggregate, so patch it to animate with the other rings.
    onMutate: ({ checked }: { index: number; flip: TaskFlip; checked?: boolean }) => {
      if (checked === undefined) return;
      const delta = checked ? -1 : 1;
      const bump = (p: Page): Page => (
        p.id === pageId
          ? { ...p, taskDone: Math.max(0, Math.min(p.taskTotal ?? 0, (p.taskDone ?? 0) + delta)) }
          : p
      );
      for (const [key, data] of qc.getQueriesData<unknown>({ queryKey: ["pages"] })) {
        if (Array.isArray(data)) {
          const rows = data as Page[];
          if (!rows.some((p) => p.id === pageId)) continue;
          qc.setQueryData<Page[]>(key, rows.map(bump));
        } else if (data && typeof data === "object" && Array.isArray((data as { pages?: unknown }).pages)) {
          // Sidebar branch entries ({pages, nextCursor, …}).
          const branch = data as { pages: Page[] };
          if (!branch.pages.some((p) => p.id === pageId)) continue;
          qc.setQueryData(key, { ...branch, pages: branch.pages.map(bump) });
        }
      }
    },
    onSettled: () => {
      if (qc.isMutating({ mutationKey: ["toggle", pageId] }) <= 1) {
        qc.invalidateQueries({ queryKey: ["published", pageId] });
        qc.invalidateQueries({ queryKey: ["pages"] });
      }
    },
  });
}

export interface RevisionsPage { revisions: Revision[]; nextCursor: string | null }

/**
 * Fetch every row of a cursor-paged endpoint. Stop on a null cursor, never on an empty page: authz
 * filtering runs after the query, so a page can be empty with more rows behind it.
 */
export async function walkPages<T, P extends { nextCursor: string | null }>(
  fetchPage: (cursor: string | null) => Promise<P | null>,
  rowsOf: (page: P) => T[],
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  do {
    const page = await fetchPage(cursor);
    if (!page) break;
    all.push(...(rowsOf(page) ?? []));
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

/**
 * The whole page history. `latestRun` needs all of it: a run cut at a page boundary would understate the
 * edits a revert would undo.
 */
export const walkRevisions = (fetchPage: (cursor: string | null) => Promise<RevisionsPage | null>) =>
  walkPages(fetchPage, (p: RevisionsPage) => p.revisions);

export interface PageRevisions { revisions: Revision[]; retentionLimited: boolean }

export function usePageRevisions(pageId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["revisions", pageId],
    queryFn: async (): Promise<PageRevisions> => {
      // Any page may carry the header saying the plan hides older history.
      let retentionLimited = false;
      const revisions = await walkRevisions((cursor) =>
        apiFetch<RevisionsPage>(
          `/pages/${encodeURIComponent(pageId)}/revisions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
          token,
          {},
          (res) => { if (res.headers.get("x-retention-limited") === "true") retentionLimited = true; },
        ),
      );
      return { revisions, retentionLimited };
    },
    enabled: enabled && pageId.length > 0,
  });
}

// Markdown of one revision for the diff view. Revisions are immutable, so cache forever.
export function useRevisionContent(pageId: string, revId: string | null) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["revision-content", pageId, revId],
    queryFn: () => apiFetch<{ content: string }>(`/pages/${encodeURIComponent(pageId)}/revisions/${encodeURIComponent(revId!)}/content`, token).then((r) => r?.content ?? ""),
    enabled: pageId.length > 0 && !!revId,
    staleTime: Infinity,
  });
}

// Restore is non-destructive: the server applies it as a new edit and revision, and open
// editors update live.
export function useRestoreRevision(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (revId: string) =>
      apiFetch<null>(`/pages/${encodeURIComponent(pageId)}/revisions/${encodeURIComponent(revId)}/restore`, token, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["revisions", pageId] }),
  });
}

// Undo for the assistant's edit_body. It only changes the draft, so there is usually no revision to
// restore. The server writes the tool's `before` snapshot back through the collab channel.
export function useUndoAssistantEditBody() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (args: { pageId: string; content: string }) =>
      apiFetch<{ ok: boolean }>("/ai/assistant/undo/edit_body", token, {
        method: "POST",
        body: JSON.stringify({ pageId: args.pageId, content: args.content }),
      }),
  });
}

// Revert an actor's latest run of edits by restoring the revision before it. A 409 carries
// `reason`, and the panel falls back to the manual path.
export function useRevertActorRun(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (actor: string) =>
      apiFetch<{ restoredToRevisionId: string; revertedCount: number }>(
        `/pages/${encodeURIComponent(pageId)}/revisions/revert-actor`, token,
        { method: "POST", body: JSON.stringify({ actor }) },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["revisions", pageId] }),
  });
}

// ── search ───────────────────────────────────────────────────────────────
// The server confirms every hit with FGA `view`, so snippets only come from viewable pages.
// The snippet is plain user-authored text: render it as text, never as HTML.
export interface SearchHit {
  id: string;
  tenantId: string;
  spaceId: string;
  title: string;
  icon?: string | null;
  snippet?: string;
}

// The page plus the caller's capability. It only decides whether to offer editing, and the collab
// server enforces it.
export interface PageMeta {
  id: string;
  spaceId: string;
  title: string;
  icon?: string | null; // the published frontmatter emoji icon (null = none)
  capability: "view" | "edit";
  hasUnpublishedChanges?: boolean;
  canManage?: boolean; // gates the per-page permission UI (server re-checks)
  canModerate?: boolean; // freeze/patrol/revert for moderators who are not managers
  canComment?: boolean; // gates the comment composer
  canTrash?: boolean; // gates the page menu's trash entry
  canShareLinks?: boolean; // gates the Share button
  private?: boolean; // allowlist-only, shown with a lock badge
  privateInherited?: boolean; // a page above is allowlist-only, which closes this one too
  frozen?: "full" | "guests" | null; // freeze level, visible to any viewer
  // Title-bar metadata. createdBy/updatedBy are subs, null when unrecorded.
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string | null;
  updatedBy?: string | null;
  // Resolved server-side. AuthorChip prefers these.
  createdByName?: string | null;
  createdByHasAvatar?: boolean;
  updatedByName?: string | null;
  updatedByHasAvatar?: boolean;
  // Ever published (not whether it is public, which is manage-gated). Used for the draft badge.
  published?: boolean;
}

// ── per-page access ────────────────────────────────────────────────────────
export type PageRelation = "view" | "comment" | "edit" | "manage" | "moderate";
export interface PageGrant { grantee: string; relation: PageRelation; groupName?: string; displayName?: string | null }

// `stillCovered` lists what still grants a capability after a removal, so the UI can say "removed,
// but X still grants this". `via` is omitted when the caller may not read role definitions.
export interface RevokeOutcome { removed: boolean; stillCovered: { capability: string; via?: string }[] }

export function usePageAccess(pageId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["page-access", pageId],
    // Fetch every page: this dialog is the only place to revoke a grant.
    queryFn: () =>
      walkPages(
        (c: string | null) =>
          apiFetch<{ grants: PageGrant[]; nextCursor: string | null }>(
            `/pages/${encodeURIComponent(pageId)}/access${cursorQuery(c)}`, token),
        (p: { grants: PageGrant[] }) => p.grants,
      ),
    enabled: enabled && pageId.length > 0,
  });
}

// Pass either a raw grantee (user:<sub> or group:<id>#member) or a groupName for the server to resolve.
export function useGrantAccess(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { grantee?: string; groupName?: string; relation: PageRelation }) =>
      apiFetch<null>(`/pages/${encodeURIComponent(pageId)}/access`, token, { method: "POST", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["page-access", pageId] }),
  });
}

export function useRevokeAccess(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { grantee?: string; groupName?: string; relation: PageRelation }) =>
      apiFetch<RevokeOutcome>(`/pages/${encodeURIComponent(pageId)}/access`, token, { method: "DELETE", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["page-access", pageId] }),
  });
}

// Per-page deny list. A restricted principal gets 404 even as a space viewer.
export interface PageRestriction { principal: string; displayName?: string | null }
export function usePageRestrictions(pageId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["page-restrict", pageId],
    // Fetch every page: this dialog is the only place to lift a restriction.
    queryFn: () =>
      walkPages(
        (c: string | null) =>
          apiFetch<{ restrictions: PageRestriction[]; nextCursor: string | null }>(
            `/pages/${encodeURIComponent(pageId)}/restrict${cursorQuery(c)}`, token),
        (p: { restrictions: PageRestriction[] }) => p.restrictions,
      ),
    enabled: enabled && pageId.length > 0,
  });
}
export function useRestrict(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { principal?: string; groupName?: string }) =>
      apiFetch<null>(`/pages/${encodeURIComponent(pageId)}/restrict`, token, { method: "POST", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["page-restrict", pageId] }),
  });
}
export function useUnrestrict(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { principal?: string; groupName?: string }) =>
      apiFetch<null>(`/pages/${encodeURIComponent(pageId)}/restrict`, token, { method: "DELETE", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["page-restrict", pageId] }),
  });
}

// Who can open a page changes from other tabs, the API and bulk actions, so these reads are not held
// as fresh: they are read again when a dialog opens and when the window is focused.
const SHARING_STATE = { staleTime: 0, refetchOnWindowFocus: "always" } as const;

// Private pages drop space inheritance (direct grants only). Making a page private also removes public
// access.
export function usePagePrivate(pageId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    ...SHARING_STATE,
    queryKey: ["page-private", pageId],
    queryFn: () => apiFetch<{ private: boolean }>(`/pages/${encodeURIComponent(pageId)}/private`, token).then((r) => r?.private ?? false),
    enabled: enabled && pageId.length > 0,
  });
}
export function useSetPrivate(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (makePrivate: boolean) =>
      apiFetch<null>(`/pages/${encodeURIComponent(pageId)}/private`, token, { method: makePrivate ? "POST" : "DELETE" }),
    // The access list and the lock badges (tree and title) change with privacy. On failure too: the
    // server can apply part of the change before it reports an error.
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["page-private", pageId] });
      qc.invalidateQueries({ queryKey: ["page-access", pageId] });
      qc.invalidateQueries({ queryKey: ["page", pageId] });
      qc.invalidateQueries({ queryKey: ["pages"] });
      // Making a page private also removes its public access and guest links server-side.

      qc.invalidateQueries({ queryKey: ["page-public", pageId] });
      qc.invalidateQueries({ queryKey: ["share-links", "page", pageId] });
    },
  });
}

// Set or clear (null) the freeze level. The current level comes from usePage().frozen.
export function useSetFrozen(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (level: "full" | "guests" | null) =>
      level == null
        ? apiFetch<null>(`/pages/${encodeURIComponent(pageId)}/freeze`, token, { method: "DELETE" })
        : apiFetch<null>(`/pages/${encodeURIComponent(pageId)}/freeze`, token, { method: "POST", body: JSON.stringify({ level }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["page", pageId] }),
  });
}

// Anonymous public access for a published page. Enabling it also requires the workspace-wide
// public switch (403 otherwise).
export function usePagePublic(pageId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    ...SHARING_STATE,
    queryKey: ["page-public", pageId],
    // `public` is the page's own grant. `effectivePublic` also counts a public space.
    queryFn: () =>
      apiFetch<{ public: boolean; effectivePublic: boolean }>(`/pages/${encodeURIComponent(pageId)}/public`, token).then((r) => ({
        public: r?.public ?? false,
        effectivePublic: r?.effectivePublic ?? false,
      })),
    enabled: enabled && pageId.length > 0,
  });
}
export function useSetPublic(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (makePublic: boolean) =>
      apiFetch<null>(`/pages/${encodeURIComponent(pageId)}/public`, token, { method: makePublic ? "POST" : "DELETE" }),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["page-public", pageId] });
      qc.invalidateQueries({ queryKey: ["page", pageId] });
      qc.invalidateQueries({ queryKey: ["admin-public-pages"] }); // the admin console's public-pages list
    },
  });
}
// Anonymous public access for a whole space, which also requires the workspace-wide switch.
export function useSpacePublic(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["space-public", spaceId],
    queryFn: () =>
      apiFetch<{ public: boolean }>(`/spaces/${encodeURIComponent(spaceId)}/public-access`, token).then((r) => r?.public ?? false),
    enabled: enabled && spaceId.length > 0,
  });
}
export function useSetSpacePublic(spaceId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (makePublic: boolean) =>
      apiFetch<null>(`/spaces/${encodeURIComponent(spaceId)}/public-access`, token, { method: makePublic ? "POST" : "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["space-public", spaceId] });
      qc.invalidateQueries({ queryKey: ["page-public"] }); // effectivePublic of every page in it
      qc.invalidateQueries({ queryKey: ["admin-public-spaces"] });
    },
  });
}

// Access for everyone in the workspace at one level, where null means invited people only. `personal`
// spaces cannot be opened up. `memberCount` is how many members that would reach.
export type WorkspaceAccessLevel = "view" | "comment" | "edit";
export function useSpaceWorkspaceAccess(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["space-workspace-access", spaceId],
    queryFn: () => apiFetch<{ level: WorkspaceAccessLevel | null; personal: boolean; memberCount?: number }>(`/spaces/${encodeURIComponent(spaceId)}/workspace-access`, token)
      .then((r) => r ?? { level: null, personal: false }),
    enabled: enabled && spaceId.length > 0,
  });
}
export function useSetSpaceWorkspaceAccess(spaceId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (level: WorkspaceAccessLevel | null) =>
      apiFetch<null>(`/spaces/${encodeURIComponent(spaceId)}/workspace-access`, token, { method: "PUT", body: JSON.stringify({ level }) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["space-workspace-access", spaceId] });
      qc.invalidateQueries({ queryKey: ["space-access", spaceId] });
    },
  });
}

// Workspace-wide switch for anonymous public access (admin only).
export function usePublicSurface(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-public-settings"],
    queryFn: () => apiFetch<{ publicEnabled: boolean }>(`/admin/public-settings`, token).then((r) => r?.publicEnabled ?? false),
    enabled,
  });
}
// The same switch, readable by any member, so non-admins can be told why web publishing is off.
export function useWorkspacePublicSurface(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["public-surface"],
    queryFn: () => apiFetch<{ publicEnabled: boolean }>(`/public-surface`, token).then((r) => r?.publicEnabled ?? false),
    enabled,
  });
}
export function useSetPublicSurface() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) =>
      apiFetch<{ publicEnabled: boolean }>(`/admin/public-settings`, token, { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["admin-public-settings"] }); qc.invalidateQueries({ queryKey: ["public-surface"] }); },
  });
}

// Whether visitors may copy published pages into their own workspace. On unless turned off.
export function usePublicCopySetting(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-public-settings", "allowCopy"],
    queryFn: () => apiFetch<{ allowCopy?: boolean }>(`/admin/public-settings`, token).then((r) => r?.allowCopy !== false),
    enabled,
  });
}
export function useSetPublicCopy() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (allowCopy: boolean) =>
      apiFetch<{ allowCopy: boolean }>(`/admin/public-settings`, token, { method: "PUT", body: JSON.stringify({ allowCopy }) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["admin-public-settings"] }); },
  });
}

// "Copy to my workspace". The preview uses the same check as the copy (404 if not copyable).
export function usePublicCopyPreview(source: string) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["public-copy-preview", source],
    enabled: source !== "",
    retry: false,
    queryFn: () => apiFetch<{ title: string; address: string }>(`/public-copy/preview?source=${encodeURIComponent(source)}`, token),
  });
}
export function useCopyPublicPage() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (args: { source: string; spaceId: string; lang: string }) =>
      apiFetch<{ pageId: string }>(`/public-copy`, token, { method: "POST", body: JSON.stringify(args) }),
  });
}

// Spaces with public access on (admin only).
export interface AdminPublicSpace { id: string; name: string }
export function useAdminPublicSpaces(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-public-spaces"],
    // `truncated`: the list hit the server's cap of 200.
    queryFn: () => apiFetch<{ spaces: AdminPublicSpace[]; truncated?: boolean }>(`/admin/public-spaces`, token)
      .then((r) => ({ spaces: r?.spaces ?? [], truncated: r?.truncated === true })),
    enabled,
  });
}
// Pages with their own public grant, as opposed to one inherited from a public space (admin only).
export interface AdminPublicPage { id: string; title: string; spaceId: string; spaceName: string }
export function useAdminPublicPages(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-public-pages"],
    queryFn: () => apiFetch<{ pages: AdminPublicPage[]; truncated?: boolean }>(`/admin/public-pages`, token)
      .then((r) => ({ pages: r?.pages ?? [], truncated: r?.truncated === true })),
    enabled,
  });
}

// Page analytics (requires manage). `entitled: false` means the plan has no analytics.
export interface PageAnalytics {
  entitled: boolean;
  roster: { memberSub: string; day: string }[];
  daily: { day: string; viewerClass: "member" | "guest" | "anon"; views: number }[];
}
export function usePageAnalytics(pageId: string | null, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["page-analytics", pageId],
    queryFn: () => apiFetch<PageAnalytics>(`/pages/${encodeURIComponent(pageId!)}/analytics`, token),
    enabled: enabled && !!pageId,
    staleTime: 60_000,
  });
}

// Space page views, aggregated over the pages the caller manages. In unique mode members are
// counted once. Guest and anonymous counts stay per session per day.
export interface SpaceAnalytics {
  entitled: boolean;
  pages: number;
  unique?: boolean;
  daily: { day: string; viewerClass: "member" | "guest" | "anon"; views: number }[];
  // Distinct members over the whole period (unique mode only). Summing daily rows would overcount.
  memberUnique?: number;
}
export interface SpaceAnalyticsParams { from?: string; to?: string; viewerClass?: string; unique?: boolean }
// Query string with only the non-empty params.
export function spaceAnalyticsQuery(params: SpaceAnalyticsParams): string {
  const qs = new URLSearchParams();
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.viewerClass) qs.set("viewerClass", params.viewerClass);
  if (params.unique) qs.set("unique", "true");
  return qs.toString();
}
export function useSpaceAnalytics(spaceId: string | null, params: SpaceAnalyticsParams = {}, enabled = true) {
  const { token } = useSession();
  const q = spaceAnalyticsQuery(params);
  return useQuery({
    queryKey: ["space-analytics", spaceId, q],
    queryFn: () => apiFetch<SpaceAnalytics>(`/spaces/${encodeURIComponent(spaceId!)}/analytics${q ? `?${q}` : ""}`, token),
    enabled: enabled && !!spaceId,
    staleTime: 60_000,
    // Each date change is a new key. Keep the old data so the controls (and open calendar) stay mounted.
    placeholderData: keepPreviousData,
  });
}

// Workspace-wide analytics, same shape as the space version. Admins still only see pages they manage.
// The tab is shown only when the server lists the `analytics` admin surface.
export function useTenantAnalytics(params: SpaceAnalyticsParams = {}, enabled = true) {
  const { token } = useSession();
  const q = spaceAnalyticsQuery(params);
  return useQuery({
    queryKey: ["tenant-analytics", q],
    queryFn: () => apiFetch<SpaceAnalytics>(`/admin/analytics${q ? `?${q}` : ""}`, token),
    enabled,
    staleTime: 60_000,
    // Each date change is a new key. Keep the old data so the controls (and open calendar) stay mounted.
    placeholderData: keepPreviousData,
  });
}

// Workspace abuse filter (mass-delete ratio and banned words). Admin only, so don't load the word list
// on non-admin screens.
export interface AbuseFilterConfig { shrinkRatio: number | null; bannedWords: string[]; }
export function useAbuseFilterConfig(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-abuse-filter"],
    queryFn: () => apiFetch<AbuseFilterConfig>(`/admin/abuse-filter`, token).then((r) => r ?? { shrinkRatio: null, bannedWords: [] }),
    enabled,
  });
}
export function useUpdateAbuseFilterConfig() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // The server normalizes the input and returns the stored value.
    mutationFn: (cfg: AbuseFilterConfig) =>
      apiFetch<AbuseFilterConfig>(`/admin/abuse-filter`, token, { method: "PATCH", body: JSON.stringify(cfg) }),
    onSuccess: (data) => { if (data) qc.setQueryData(["admin-abuse-filter"], data); },
  });
}

// Per-space abuse filter on top of the workspace one (requires moderate). Returns the space's own
// settings, the workspace floor and the effective result. A null field inherits.
export interface SpaceAbuseLayer { shrinkRatio: number | null; bannedWords: string[] | null; }
export interface SpaceAbuseFilterResponse { space: SpaceAbuseLayer; tenantFloor: AbuseFilterConfig; effective: AbuseFilterConfig; }
export function useSpaceAbuseFilterConfig(spaceId: string | undefined, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["space-abuse-filter", spaceId],
    queryFn: () => apiFetch<SpaceAbuseFilterResponse>(`/spaces/${spaceId}/abuse-filter`, token),
    enabled: enabled && !!spaceId,
  });
}
export function useUpdateSpaceAbuseFilterConfig(spaceId: string | undefined) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // A null field clears the space's own setting.
    mutationFn: (layer: SpaceAbuseLayer) =>
      apiFetch<SpaceAbuseLayer>(`/spaces/${spaceId}/abuse-filter`, token, { method: "PATCH", body: JSON.stringify(layer) }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["space-abuse-filter", spaceId] }); },
  });
}

export interface GroupNamesPage { groups: string[]; nextCursor: string | null }

/** `?cursor=…`, or nothing on the first request. */
export const cursorQuery = (cursor: string | null) => (cursor ? `?cursor=${encodeURIComponent(cursor)}` : "");

/** Fetch every group name. */
export const walkGroupNames = (fetchPage: (cursor: string | null) => Promise<GroupNamesPage | null>) =>
  walkPages(fetchPage, (p: GroupNamesPage) => p.groups);

// Group names for the admin console (admin only).
export function useTenantGroupNames() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["tenant-group-names"],
    // Fetch every page, or some groups could not be granted.
    queryFn: () => walkGroupNames((c) => apiFetch<GroupNamesPage>(`/admin/groups${cursorQuery(c)}`, token)),
  });
}
// Group names for a space's grant picker. Requires manage on the space, since names can be sensitive.
export function useTenantGroups(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["tenant-groups", spaceId],
    queryFn: () =>
      walkGroupNames((c) =>
        apiFetch<GroupNamesPage>(`/spaces/${encodeURIComponent(spaceId)}/groups${cursorQuery(c)}`, token)),
    enabled: enabled && spaceId.length > 0,
  });
}
export function usePage(pageId: string, opts: { refetchOnMount?: "always" } = {}) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["page", pageId],
    queryFn: () => apiFetch<PageMeta>(`/pages/${encodeURIComponent(pageId)}`, token),
    enabled: pageId.length > 0,
    staleTime: 30_000,
    ...opts,
  });
}

// ── per-space access (same vocabulary as page access) ──────────────────────
// displayName is null for departed or cross-tenant users. `groupUnconfirmed`: the group name was typed
// before the directory synced it. A role change replaces everything a principal holds, so a `revocable`
// row may still not be `changeable`.
export interface SpaceGrant { grantee: string; capability: PageRelation | "manageAccess"; groupName?: string; groupUnconfirmed?: boolean; displayName?: string | null; managed?: boolean; revocable?: boolean; changeable?: boolean }
export interface MemberCandidate { sub: string; displayName: string | null }

export function useSpaceAccess(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["space-access", spaceId],
    // Fetch every page: this screen is the only place to revoke a grant.
    queryFn: () =>
      walkPages(
        (c: string | null) =>
          apiFetch<{ grants: SpaceGrant[]; nextCursor: string | null }>(
            `/spaces/${encodeURIComponent(spaceId)}/access${cursorQuery(c)}`, token),
        (p: { grants: SpaceGrant[] }) => p.grants,
      ),
    enabled: enabled && spaceId.length > 0,
  });
}
// Workspace admins who have access through their admin role, shown as read-only rows.
export interface SpaceWorkspaceAdmin { grantee: string; groupName?: string; displayName?: string | null; self?: boolean }
export function useSpaceWorkspaceAdmins(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["space-workspace-admins", spaceId],
    queryFn: async () =>
      (await apiFetch<{ admins: SpaceWorkspaceAdmin[] }>(`/spaces/${encodeURIComponent(spaceId)}/workspace-admins`, token))?.admins ?? [],
    enabled: enabled && spaceId.length > 0,
  });
}
export function useGrantSpaceAccess(spaceId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // `capabilities` grants a bundle atomically. `replace` confirms demoting a manager. Without it
    // the server returns 409 manager_replacement_requires_confirmation.
    mutationFn: (args: { grantee?: string; groupName?: string; capability?: PageRelation; capabilities?: string[]; replace?: boolean }) =>
      apiFetch<null>(`/spaces/${encodeURIComponent(spaceId)}/access`, token, {
        method: "POST",
        body: JSON.stringify(
          args.capabilities
            ? { grantee: args.grantee, groupName: args.groupName, relations: args.capabilities, replace: args.replace }
            : { grantee: args.grantee, groupName: args.groupName, relation: args.capability, replace: args.replace },
        ),
      }),
    // A grant replaces any custom-role assignment, so refresh that list too.
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["space-access", spaceId] });
      qc.invalidateQueries({ queryKey: ["role-assignments", "space", spaceId] });
    },
  });
}
export function useRevokeSpaceAccess(spaceId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // `capabilities` revokes a bundle in one transaction.
    mutationFn: (args: { grantee?: string; groupName?: string; capability?: PageRelation; capabilities?: string[] }) =>
      apiFetch<RevokeOutcome>(`/spaces/${encodeURIComponent(spaceId)}/access`, token, {
        method: "DELETE",
        body: JSON.stringify(
          args.capabilities
            ? { grantee: args.grantee, groupName: args.groupName, relations: args.capabilities }
            : { grantee: args.grantee, groupName: args.groupName, relation: args.capability },
        ),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["space-access", spaceId] }),
  });
}
// Whether guests and/or all members may comment on the space's pages. Off by default.
export interface CommentOpenDTO { guests: boolean; members: boolean }
export function useCommentOpen(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["comment-open", spaceId],
    queryFn: () => apiFetch<CommentOpenDTO>(`/spaces/${encodeURIComponent(spaceId)}/comment-open`, token),
    enabled: enabled && spaceId.length > 0,
  });
}
export function useSetCommentOpen(spaceId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { guests?: boolean; members?: boolean }) =>
      apiFetch<CommentOpenDTO>(`/spaces/${encodeURIComponent(spaceId)}/comment-open`, token, { method: "PATCH", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["comment-open", spaceId] }),
  });
}

// Workspace branding. Public (resolved from the Host), so it works signed out too.
export interface BrandingDTO {
  displayName: string | null; accentKey: string | null; logoUrl: string | null; whitelabel?: boolean; productName?: string // paid = white-label public pages
  // null when unset or not included in the plan.
  theme?: TenantTheme | null
}
// A sign-in connection as shown on the login screen and the invite page.
export interface LoginConnection { id: string; kind: string; label: string | null; brand: string | null }
// `passwordNeedsCode`: password sign-up first asks for a code sent to `email`.
// `inviter` is null when the inviter has no display name.
export interface InviteDoors {
  email: string | null; password: boolean; passwordNeedsCode?: boolean; connections: LoginConnection[];
  workspace?: string; role?: string; roleKind?: "builtin" | "custom"; inviter?: string | null;
  /** `link` = the workspace invite link. It has no address of its own, so the joiner brings a verified one. */
  kind?: "link";
  /** The link's domain list. Empty means any verified address. */
  allowedDomains?: string[];
  /** Joins through this link wait for an administrator's approval. */
  requireApproval?: boolean;
}
// The sign-in methods an invite can currently be accepted with (public). null means the link is
// invalid. A server error throws so the page can offer a retry.
export function useInviteDoors(token: string) {

  return useQuery({
    queryKey: ["invite-doors", token],
    queryFn: async (): Promise<InviteDoors | null> => {
      const r = await fetch(assetUrl(`/auth/invite-doors?token=${encodeURIComponent(token)}`));
      if (isServerFault(r)) throw new HttpStatusError(r.status);
      return r.ok ? ((await r.json()) as InviteDoors) : null;
    },
    enabled: token.length > 0,
    retry: false,
  });
}
export function useBranding() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["branding"],
    queryFn: () => apiFetch<BrandingDTO>("/branding", token),
    staleTime: 60_000,
  });
}
// Pending-removal banner. A one-minute stale time is enough, since the email is the immediate notice.
export function usePendingRemovalNotice() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["members", "pending-notice"],
    queryFn: () => fetchPendingRemovalNotice(token),
    staleTime: 60_000,
  });
}
// Whether the workspace has any source of groups. The Members screens hide group options otherwise.
export function useGroupSources() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["members", "group-sources"],
    queryFn: () => apiFetch<{ available: boolean }>("/members/group-sources", token),
    staleTime: 60_000,
  });
}
// Titles for automatic internal links, scoped to what the viewer can see. The collab "dict-invalidate" ping
// must use this: a bare invalidateQueries folds into an in-flight first fetch, which may be empty.
export async function refreshTitleDictionary(qc: QueryClient): Promise<void> {
  await qc.cancelQueries({ queryKey: ["title-dictionary"] });
  await qc.invalidateQueries({ queryKey: ["title-dictionary"] });
}
export function useTitleDictionary(pageId: string | undefined) {
  const { token } = useSession();
  // This is the most expensive authz check of a page load, so wait until the space list and page tree have
  // loaded (700 ms delay before those start, 8 s cap for screens without a tree). A plain cache
  // subscription (useIsFetching would re-render the editor on every query change).
  const qc = useQueryClient();
  const [yielded, setYielded] = useState(false);
  useEffect(() => {
    if (yielded) return;
    let floorPassed = false;
    const check = () => {
      if (!floorPassed) return;
      if (qc.isFetching({ queryKey: ["spaces"] }) + qc.isFetching({ queryKey: ["pages"] }) === 0) setYielded(true);
    };
    const floor = setTimeout(() => { floorPassed = true; check(); }, 700);
    const cap = setTimeout(() => setYielded(true), 8000);
    const unsub = qc.getQueryCache().subscribe(check);
    return () => { clearTimeout(floor); clearTimeout(cap); unsub(); };
  }, [yielded, qc]);
  return useQuery({
    // Not keyed by page: the dictionary depends only on the viewer, and refetching it per
    // navigation would be expensive.
    queryKey: ["title-dictionary"],
    enabled: !!pageId && yielded,
    queryFn: () => apiFetch<{ entries: { id: string; title: string }[]; capped: boolean; degraded?: boolean }>(`/pages/${encodeURIComponent(pageId!)}/title-dictionary`, token),
    staleTime: 30_000,
    refetchInterval: 120_000,
    // Best-effort: on failure links render as plain text until the next interval.
    retry: false,
  });
}

// Allowed hosts for external embeds (public). Empty means every external embed renders as a link.
export function useEmbedProviders() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["embed-providers"],
    queryFn: () => apiFetch<{ providers: string[] }>("/embed/providers", token),
    staleTime: 60_000,
  });
}
// Admin only. The server normalises entries to bare hostnames.
export function useUpdateEmbedProviders() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (providers: string[]) =>
      apiFetch<{ providers: string[] }>("/admin/embed-providers", token, { method: "PUT", body: JSON.stringify({ providers }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["embed-providers"] }),
  });
}
export function useUpdateTenantBranding() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { accentKey: string | null; displayName: string | null }) =>
      apiFetch<null>("/admin/branding", token, { method: "PATCH", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["branding"] }),
  });
}
// JSON Merge Patch: an absent key is kept, null resets it to the default.
export function useUpdateTenantTheme() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: { [A in keyof TenantTheme]?: TenantTheme[A] | null }) =>
      apiFetch<{ theme: TenantTheme | null }>("/admin/branding/theme", token, { method: "PATCH", body: JSON.stringify(patch) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["branding"] }),
  });
}
// The logo is sent as base64. The server checks magic bytes and size.
export function useUploadTenantLogo() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (dataBase64: string) =>
      apiFetch<null>("/admin/branding/logo", token, { method: "POST", body: JSON.stringify({ data: dataBase64 }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["branding"] }),
  });
}
export function useRemoveTenantLogo() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<null>("/admin/branding/logo", token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["branding"] }),
  });
}
// Workspace default email language. A member's own setting wins, and null means not set.
export function useAdminDefaultLang(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-default-lang"],
    queryFn: () => apiFetch<{ defaultLang: string | null }>(`/admin/default-lang`, token),
    enabled,
  });
}
export function useSetAdminDefaultLang() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: string | null) =>
      apiFetch<{ defaultLang: string | null }>(`/admin/default-lang`, token, { method: "PUT", body: JSON.stringify({ defaultLang: v }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-default-lang"] }),
  });
}

// Plan feature flags, for UI gating only.
export interface EntitlementsDTO {
  branding: boolean; spaceEditLink?: boolean; customRoles?: boolean; selfHosted?: boolean;
  apiAccess?: boolean; webhooks?: boolean; aiFeatures?: boolean; mailDelivery?: boolean;
  // null = unlimited.
  maxSeats?: number | null;
  // Whether this plan sells seats. If it does not, a full workspace gets no purchase path.
  seatsPurchasable?: boolean;
  // For each missing feature, the lowest plan that has it. Empty on self-host.
  requiredPlans?: Partial<Record<string, string>>;
}
export function useEntitlements() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["entitlements"],
    queryFn: () => apiFetch<EntitlementsDTO>("/entitlements", token),
    staleTime: 60_000,
  });
}


// Space icon image, sent as base64. The server checks magic bytes and size.
export function useUploadSpaceIcon(spaceId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (dataBase64: string) =>
      apiFetch<null>(`/spaces/${encodeURIComponent(spaceId)}/icon-image`, token, { method: "POST", body: JSON.stringify({ data: dataBase64 }) }),
    onSuccess: () => invalidateSpaces(qc),
  });
}
export function useRemoveSpaceIcon(spaceId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<null>(`/spaces/${encodeURIComponent(spaceId)}/icon-image`, token, { method: "DELETE" }),
    onSuccess: () => invalidateSpaces(qc),
  });
}

// Billing. billingEnabled is false on self-host. `checkout` lists the intervals with a price and
// any trial length. The UI shows only what is listed and never computes prices itself.
export interface BillingCheckoutOptions { intervals: Array<"month" | "year">; trialDays: number | null }
// A plan granted outside Stripe (voucher or operator). `endsAt: null` = no end, and `lapsesAt` adds
// the downgrade grace period. `billingCustomer` says whether there is a billing portal customer to open.
export interface BillingGrant { plan: string; seats: number | null; endsAt: string | null; lapsesAt: string | null; source: "voucher" | "operator"; paidPlan?: string }
export interface BillingStatus { plan: string; billingEnabled: boolean; checkout?: BillingCheckoutOptions | null; billingCustomer?: boolean | null; grant?: BillingGrant | null }
export function useBillingStatus() {
  const { token } = useSession();
  return useQuery({ queryKey: ["billing-status"], queryFn: () => apiFetch<BillingStatus>("/billing/status", token), staleTime: 30_000 });
}
// Metered usage this period (admin only). `allowance: null` means unlimited.
export interface UsageResource { resource: string; used: number; allowance: number | null }
// Bytes currently stored (not per period). `limit` is the plan figure shown to the user.
// `allowance` is what is enforced (null = not enforced).
export interface StorageUsage { used: number; allowance: number | null; limit?: number | null }
// Documents open right now. The field is null when TENANT_MAX_OPEN_DOCS is unset. `used: null`
// means it could not be measured, which the UI shows as unavailable. Showing 0 would be wrong.
export interface OpenDocumentsUsage { used: number | null; allowance: number }
// null when billing is off. A null count inside means unknown, which is different from zero.
// `seatLimitSource` tells a plan without a subscription quantity apart from an unknown one.
export interface SeatsUsage { billableMemberCount: number | null; seatQuantity: number | null; seatLimit?: number | null; seatLimitSource?: "subscription" | "plan" | "unlimited" }
export interface UsageDTO {
  periodStart: string;
  plan: string;
  resources: UsageResource[];
  storage: StorageUsage;
  openDocuments: OpenDocumentsUsage | null;
  seats: SeatsUsage | null;
}
export function useBillingUsage() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["billing-usage"],
    queryFn: () => apiFetch<UsageDTO>("/billing/usage", token),
    staleTime: 30_000,
    retry: false, // non-admins get 403
  });
}
// Checkout, portal and seat changes. The billing tab offers them only when `GET /billing/status`
// reports `billingEnabled`.
export function useCheckout() {
  const { token } = useSession();
  return useMutation({ mutationFn: (arg: { plan: string; interval?: "month" | "year" }) => apiFetch<{ url: string }>("/billing/checkout", token, { method: "POST", body: JSON.stringify(arg) }) });
}
// Errors come back as problem+json codes such as voucher_not_found or grant_active.
export function useRedeemVoucher() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (code: string) => apiFetch<{ plan: string; seats: number | null; endsAt: string | null }>("/billing/voucher", token, { method: "POST", body: JSON.stringify({ code }) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["billing-status"] });
      void qc.invalidateQueries({ queryKey: ["billing-usage"] });
      void qc.invalidateQueries({ queryKey: ["entitlements"] });
    },
  });
}
export function usePortal() {
  const { token } = useSession();
  return useMutation({ mutationFn: () => apiFetch<{ url: string }>("/billing/portal", token, { method: "POST" }) });
}

// Seat change amounts. Both routes may refuse with a `SeatFloorRefusal` body (read from the error's `.body`).
export interface SeatFloorRefusal { error: "seat_floor"; activeMemberCount: number; mustRemove: number }
export interface SeatChangeAmounts {
  quantity: number;
  previousQuantity: number;
  activeMemberCount: number;
  trial: boolean;
  immediateAmount: number;
  currency: string;
  newRecurringAmount: number;
  interval: "month" | "year";
  // Set when the invoice was not paid at once (3D Secure or a decline). The seat count changes
  // only once it is paid on the hosted invoice page.
  payment?: { status: "requires_action" | "requires_payment_method"; hostedInvoiceUrl: string | null; amountDue: number };
}
export function useSeatsPreview() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (arg: { quantity: number }) =>
      apiFetch<SeatChangeAmounts>(`/billing/seats/preview?quantity=${arg.quantity}`, token),
  });
}
export function useChangeSeats() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (arg: { quantity: number }) =>
      apiFetch<SeatChangeAmounts>("/billing/seats", token, { method: "POST", body: JSON.stringify(arg) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["billing-usage"] });
      qc.invalidateQueries({ queryKey: ["billing-status"] });
      qc.invalidateQueries({ queryKey: ["entitlements"] });
    },
  });
}

// API keys belong to a member. A key's scope can only narrow the owner's own access.
export type ApiScope = "read" | "write";
export interface ApiKeySummary { id: string; name: string; keyPrefix: string; scope: ApiScope; createdAt: string; lastUsedAt: string | null;
  expiresAt?: string | null; // null = never expires
  // Admin list only.
  ownerUserId?: string; ownerName?: string | null;
  // Restrictions, absent when the key is not restricted that way. `spaces.named` only lists
  // spaces the caller can view, so it may be shorter than `count`.
  capabilities?: string[];
  spaces?: { count: number; named: { id: string; name: string }[] };
  // 1 = legacy verb-based permissions, 2 = per-resource-type permissions.
  permissionModel?: 1 | 2;
  permissions?: Record<string, string> }
export interface ApiKeyCreated extends ApiKeySummary { plaintext: string }
// `useApiKeys` is the admin view of every key, and `useMyApiKeys` is the caller's own.
export function useApiKeys() {
  const { token } = useSession();
  return useQuery({ queryKey: ["api-keys"], queryFn: () => apiFetch<ApiKeySummary[]>("/api-keys", token).then((r) => r ?? []) });
}
export function useMyApiKeys(enabled = true) {
  const { token } = useSession();
  return useQuery({ queryKey: ["api-keys", "mine"], queryFn: () => apiFetch<ApiKeySummary[]>("/api-keys/mine", token).then((r) => r ?? []), enabled });
}
// What the caller may issue, for the UI only. `canIssue` comes from the same check the server enforces.
export interface ApiKeyPolicy { canIssue: boolean; maxScope: ApiScope; maxAgeDays?: number | null }
export function useMyApiKeyPolicy() {
  const { token } = useSession();
  return useQuery({ queryKey: ["api-keys", "policy"], queryFn: () => apiFetch<ApiKeyPolicy>("/api-keys/policy", token) });
}
export function useCreateApiKey() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { name: string; scope: ApiScope; expiresInDays?: number | null }) => apiFetch<ApiKeyCreated>("/api-keys", token, { method: "POST", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["api-keys"] }), // refreshes both lists (shared key prefix)
  });
}
// Narrowed keys go to their own route, so a server that cannot enforce narrowing answers 404
// instead of silently issuing an unrestricted key.
export function useCreateNarrowedApiKey() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { name: string; scope: ApiScope; expiresInDays?: number | null; capabilities?: string[] | null; spaces?: string[] | null; permissions?: Record<string, string> | null }) =>
      apiFetch<ApiKeyCreated>("/admin/api-keys/narrowed", token, { method: "POST", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["api-keys"] }),
  });
}

export function useRevokeApiKey() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<null>(`/api-keys/${encodeURIComponent(id)}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["api-keys"] }),
  });
}
// Admin revoke of any member's key.
export function useAdminRevokeApiKey() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<null>(`/admin/api-keys/${encodeURIComponent(id)}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["api-keys"] }),
  });
}

// Outbound webhooks. The secret is returned only on creation. `disabledReason` is "manual" or
// "failing" (about a day of failures). `lastFailure` is a status or error class, never a body.
export interface WebhookSummary {
  id: string; url: string; eventFilter: string[] | null; active: boolean; failureCount: number; createdAt: string
  disabledReason: "manual" | "failing" | null; disabledAt: string | null
  lastSuccessAt: string | null; lastFailureAt: string | null; lastFailure: string | null
}
export interface WebhookCreated { id: string; secret: string }
// Audit log rows (admin and auditLog entitlement).
export interface AuditRow {
  seq: number; at: string; actor: string; action: string; target: string
  /** Old and new values, for actions whose name does not say which way a setting moved. */
  changes?: Record<string, { from: unknown; to: unknown }>
  /**
   * The actor's current name and email, shown beside `actor` (which stays the recorded value).
   * Absent for non-member actors such as scim, system or API keys.
   */
  actorProfile?: { name?: string; email?: string }
}
export interface AuditVerdict { valid: boolean; count: number; brokenAt?: number; brokenSeq?: number; reason?: string }

// Custom roles. `holderCount` is only set on the admin `/admin/roles` list.
export interface RoleDef { id: string; name: string; capabilities: string[]; scope: "resource" | "tenant"; holderCount?: number }
export interface RoleListPage {
  builtIn: { name: string; capabilities: string[] }[];
  custom: RoleDef[];
  nextCursor: string | null;
}

/**
 * Fetch every page of a role list (pickers need the whole set). `builtIn` is repeated on every
 * page, so only the first copy is kept.
 */
async function walkRoleList(
  fetchPage: (cursor: string | null) => Promise<RoleListPage | null>,
): Promise<{ builtIn: RoleListPage["builtIn"]; custom: RoleDef[] }> {
  const custom: RoleDef[] = [];
  let builtIn: RoleListPage["builtIn"] = [];
  let cursor: string | null = null;
  let first = true;
  do {
    const page: RoleListPage | null = await fetchPage(cursor);
    if (!page) break;
    if (first) { builtIn = page.builtIn ?? []; first = false; }
    custom.push(...(page.custom ?? []));
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return { builtIn, custom };
}

export function useRoles(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["roles"],
    queryFn: () => walkRoleList((c) => apiFetch<RoleListPage>(`/admin/roles${cursorQuery(c)}`, token)),
    enabled,
  });
}
export function useCreateRole() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string; capabilities: string[]; scope?: "resource" | "tenant" }) =>
      apiFetch<RoleDef>("/admin/roles", token, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["roles"] }),
  });
}
export function useUpdateRole() {
  const { token } = useSession();
  const qc = useQueryClient();
  type Roles = { builtIn: { name: string; capabilities: string[] }[]; custom: RoleDef[] };
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string; name: string; capabilities: string[] }) =>
      apiFetch<RoleDef>(`/admin/roles/${encodeURIComponent(id)}`, token, { method: "PUT", body: JSON.stringify(body) }),
    // Optimistic update so the checkbox moves on click, rolled back on error.
    onMutate: (vars) => {
      // Patch before any await so the checkbox flips in the click's frame.

      const prev = qc.getQueryData<Roles>(["roles"]);
      qc.setQueryData<Roles>(["roles"], (cur) =>
        cur ? { ...cur, custom: cur.custom.map((r) => (r.id === vars.id ? { ...r, name: vars.name, capabilities: vars.capabilities } : r)) } : cur,
      );
      void qc.cancelQueries({ queryKey: ["roles"] });
      return { prev };
    },
    onError: (_e, _v, ctx) => { if (ctx?.prev) qc.setQueryData(["roles"], ctx.prev); },
    onSettled: () => qc.invalidateQueries({ queryKey: ["roles"] }),
  });
}
export function useDeleteRole() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // A role with holders needs `holders=remove` or `moveTo`, otherwise the server returns 409
    // `role_has_holders`.
    mutationFn: ({ id, holders, moveTo }: { id: string; holders?: "remove"; moveTo?: string }) => {
      const q = holders ? `?holders=${holders}` : moveTo ? `?moveTo=${encodeURIComponent(moveTo)}` : "";
      return apiFetch<void>(`/admin/roles/${encodeURIComponent(id)}${q}`, token, { method: "DELETE" });
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["roles"] });
      void qc.invalidateQueries({ queryKey: ["role-assignments"] });
    },
  });
}
// `displayName` is set for user principals (null if departed). Group principals are one-way hashes,
// so `groupName` carries the name, and it is absent when the group no longer exists. Built-in grants
// have a null `roleId` and set `builtin`, which tells them apart from a custom role of the same name.
export interface RoleAssignment { id: string; roleId: string | null; roleName: string; builtin?: string; principal: string; displayName?: string | null; groupName?: string; groupUnconfirmed?: boolean; managed?: boolean }
export function useRoleAssignments(resourceType: string, resourceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["role-assignments", resourceType, resourceId],
    queryFn: () => apiFetch<RoleAssignment[]>(`/admin/roles/assignments?resourceType=${encodeURIComponent(resourceType)}&resourceId=${encodeURIComponent(resourceId)}`, token).then((r) => r ?? []),
    enabled: enabled && resourceId.length > 0,
  });
}
export function useAssignRole() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // Send `groupName` for groups. The server derives the salted FGA id.
    mutationFn: ({ roleId, ...body }: { roleId: string; resourceType: string; resourceId: string; principal?: string; groupName?: string; replace?: boolean }) =>
      apiFetch<RoleAssignment>(`/admin/roles/${encodeURIComponent(roleId)}/assignments`, token, { method: "POST", body: JSON.stringify(body) }),
    // A principal holds one role, so assigning removes any built-in space grant too.
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ["role-assignments"] });
      if (vars.resourceType === "space") qc.invalidateQueries({ queryKey: ["space-access", vars.resourceId] });
    },
  });
}
// Grant the admin or member tier to a group, by name or by a principal from the assignments list.
export function useAssignTenantTier() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { capability: "admin" | "member"; groupName?: string; principal?: string }) =>
      apiFetch<RoleAssignment>(`/admin/roles/tenant-tier-assignments`, token, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["role-assignments"] }),
  });
}
export function useUnassignRole() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (assignmentId: string) => apiFetch<RevokeOutcome>(`/admin/roles/assignments/${encodeURIComponent(assignmentId)}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["role-assignments"] }),
  });
}
// Roles a space manager may assign in the space (built-in and resource-scoped custom roles).
export function useAssignableRoles(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["assignable-roles", spaceId],
    queryFn: () =>
      walkRoleList((c) => apiFetch<RoleListPage>(`/spaces/${encodeURIComponent(spaceId)}/assignable-roles${cursorQuery(c)}`, token)),
    enabled: enabled && spaceId.length > 0,
  });
}

// The same for a page. It is separate because a page manager may not manage the space.
export function usePageAssignableRoles(pageId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["page-assignable-roles", pageId],
    queryFn: () =>
      walkRoleList((c) => apiFetch<RoleListPage>(`/pages/${encodeURIComponent(pageId)}/assignable-roles${cursorQuery(c)}`, token)),
    enabled: enabled && pageId.length > 0,
  });
}

// Custom domains.
export interface CustomDomain {
  domain: string;
  status: string;
  verifiedAt: string | null;
  challengeRecord: string;
  challengeValue: string;
  passkeysStranded?: number;
  // `dns` (verified by the workspace) or `shell` (added by an operator with `local-admin --domain`,
  // which the workspace cannot release).
  source?: string;
}

// Shared by the hooks below.
interface CustomDomainsResponse { domains: CustomDomain[]; fallbackOrigin?: string | null; comingSoon?: boolean }
const customDomainsQuery = (token: string) => ({
  queryKey: ["custom-domains"],
  queryFn: () => apiFetch<CustomDomainsResponse>("/admin/custom-domains", token),
  staleTime: 5_000,
});

export function useCustomDomains() {
  const { token } = useSession();
  return useQuery({ ...customDomainsQuery(token), select: (r) => r?.domains ?? [] });
}

/** The CNAME target for a verified custom domain, or null when this deployment names none (self-host). */
export function useCustomDomainFallbackOrigin() {
  const { token } = useSession();
  return useQuery({ ...customDomainsQuery(token), select: (r) => r?.fallbackOrigin ?? null });
}

/** True while the server marks custom domains as coming soon. */
export function useCustomDomainsComingSoon() {
  const { token } = useSession();
  return useQuery({ ...customDomainsQuery(token), select: (r) => r?.comingSoon === true });
}

export function useAddCustomDomain() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (domain: string) => apiFetch<CustomDomain>("/admin/custom-domains", token, { method: "POST", body: JSON.stringify({ domain }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["custom-domains"] }),
  });
}

export function useVerifyCustomDomain() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // Passkeys are bound to their host, so verifying a domain breaks existing ones. The user must
    // confirm that with `acknowledgePasskeyLoss`.
    mutationFn: ({ domain, acknowledgePasskeyLoss }: { domain: string; acknowledgePasskeyLoss?: boolean }) =>
      apiFetch<CustomDomain>(`/admin/custom-domains/${encodeURIComponent(domain)}/verify`, token, {
        method: "POST",
        body: JSON.stringify(acknowledgePasskeyLoss ? { acknowledgePasskeyLoss } : {}),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["custom-domains"] }),
  });
}

export function useReleaseCustomDomain() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (domain: string) => apiFetch<void>(`/admin/custom-domains/${encodeURIComponent(domain)}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["custom-domains"] }),
  });
}

// Directory tokens. The tab is shown only when the server lists the `scim` admin surface.
// Without the plan, the list returns `scim_not_entitled`.
export interface ScimToken { id: string; name: string; tokenPrefix: string; createdAt: string; lastUsedAt: string | null }
export interface ScimTokenCreated extends ScimToken { plaintext: string }

export function useScimTokens() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["scim-tokens"],
    queryFn: () => apiFetch<ScimToken[]>("/admin/scim-tokens", token).then((r) => r ?? []),
    staleTime: 5_000,
  });
}

export function useCreateScimToken() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => apiFetch<ScimTokenCreated>("/admin/scim-tokens", token, { method: "POST", body: JSON.stringify({ name }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scim-tokens"] }),
  });
}

export function useRevokeScimToken() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // Idempotent: 204 even if the token was already revoked.
    mutationFn: (id: string) => apiFetch<void>(`/admin/scim-tokens/${id}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["scim-tokens"] }),
  });
}

// Audit log and its chain check. The tab is shown only when the server lists the `audit`
// admin surface.
export function useAuditLog(before: number | null, enabled = true, filter?: AuditFilter) {
  const { token } = useSession();
  const fq = auditFilterQuery(filter);
  return useQuery({
    queryKey: ["audit-log", before, fq],
    queryFn: () => apiFetch<AuditRow[]>(`/audit?limit=50${before != null ? `&before=${before}` : ""}${fq}`, token).then((r) => r ?? []),
    // Keep the previous rows while a new filter loads.
    placeholderData: keepPreviousData,
    enabled,
    staleTime: 5_000,
  });
}

export function useAuditVerify() {
  const { token } = useSession();
  return useMutation({ mutationFn: () => apiFetch<AuditVerdict>(`/audit/verify`, token) });
}

// Permission policy settings.
export function usePageCommentAudience(pageId: string | null, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["page-comment-audience", pageId],
    queryFn: () => apiFetch<{ guests: boolean; members: boolean }>(`/pages/${encodeURIComponent(pageId!)}/comment-audience`, token),
    enabled: enabled && pageId != null && pageId.length > 0,
  });
}
export function useSetPageCommentAudience(pageId: string | null) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { guests?: boolean; members?: boolean }) =>
      apiFetch<{ guests: boolean; members: boolean }>(`/pages/${encodeURIComponent(pageId!)}/comment-audience`, token, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["page-comment-audience", pageId] }),
  });
}
// What every member may do by default (create spaces, issue API keys). Always on for admins.
export interface TenantRoleDefaults {
  member: { createSpaces: boolean; issueApiKeys: boolean }
  admin: { createSpaces: boolean; issueApiKeys: boolean; locked: boolean }
}
export function useTenantRoleDefaults(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["tenant-role-defaults"],
    queryFn: () => apiFetch<TenantRoleDefaults>(`/admin/roles/tenant-defaults`, token),
    enabled,
  });
}
export function useSetTenantRoleDefaults() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // Only the fields present are changed.
    mutationFn: (patch: { memberCreateSpaces?: boolean; memberIssueApiKeys?: boolean }) =>
      apiFetch<TenantRoleDefaults>(`/admin/roles/tenant-defaults`, token, { method: "PATCH", body: JSON.stringify(patch) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tenant-role-defaults"] }),
  });
}
export function usePageCreationPolicy(spaceId: string, enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["page-creation-policy", spaceId],
    queryFn: () => apiFetch<{ pageCreationPolicy: string }>(`/spaces/${encodeURIComponent(spaceId)}/page-creation-policy`, token),
    enabled: enabled && spaceId.length > 0,
  });
}
export function useSetPageCreationPolicy(spaceId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: string) => apiFetch<{ pageCreationPolicy: string }>(`/spaces/${encodeURIComponent(spaceId)}/page-creation-policy`, token, { method: "PUT", body: JSON.stringify({ pageCreationPolicy: v }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["page-creation-policy", spaceId] }),
  });
}

export function useWebhooks() {
  const { token } = useSession();
  // The route returns one bounded page. Unwrap it to a plain list.
  return useQuery({
    queryKey: ["webhooks"],
    queryFn: () => apiFetch<{ webhooks: WebhookSummary[]; nextCursor: string | null }>("/webhooks", token)
      .then((r) => r?.webhooks ?? []),
  });
}
export function useCreateWebhook() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { url: string; eventFilter?: string[] | null }) => apiFetch<WebhookCreated>("/webhooks", token, { method: "POST", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["webhooks"] }),
  });
}
// Turning a webhook off drops its queued deliveries, and turning it back on replays nothing.
export function useSetWebhookActive() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; active: boolean }) =>
      apiFetch<WebhookSummary>(`/webhooks/${encodeURIComponent(args.id)}`, token, { method: "PATCH", body: JSON.stringify({ active: args.active }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["webhooks"] }),
  });
}
export function useDeleteWebhook() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<null>(`/webhooks/${encodeURIComponent(id)}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["webhooks"] }),
  });
}
export function useApiPolicy() {
  const { token } = useSession();
  return useQuery({ queryKey: ["api-policy"], queryFn: () => apiFetch<{ maxScope: ApiScope; maxAgeDays: number | null }>("/admin/api-policy", token) });
}
// Only the scope cap is set here, while "who may issue" lives on the Roles tab.
export function useUpdateApiPolicy() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: { maxScope?: ApiScope; maxAgeDays?: number | null }) =>
      apiFetch<null>("/admin/api-policy", token, { method: "PATCH", body: JSON.stringify(patch) }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["api-policy"] }); void qc.invalidateQueries({ queryKey: ["api-keys"] }); },
  });
}

// BYOK AI provider config (admin). The API key is never returned, and a non-null response means one is
// saved. `baseUrl` applies only to `openai-compatible`, which the operator must allow.
export type AiProvider = "anthropic" | "openai" | "gemini" | "openai-compatible";
export interface AiProviderConfig { provider: AiProvider; model: string; baseUrl?: string }
export function useAiProviderConfig() {
  const { token } = useSession();
  return useQuery({ queryKey: ["ai-provider"], queryFn: () => apiFetch<AiProviderConfig | null>("/admin/ai-provider", token) });
}
export function useUpdateAiProviderConfig() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { provider: AiProvider; model: string; apiKey?: string; baseUrl?: string }) =>
      apiFetch<AiProviderConfig>("/admin/ai-provider", token, { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["ai-provider"] });
      void qc.invalidateQueries({ queryKey: ["ai-capability"] });
    },
  });
}
export function useDeleteAiProviderConfig() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<null>("/admin/ai-provider", token, { method: "DELETE" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["ai-provider"] });
      void qc.invalidateQueries({ queryKey: ["ai-capability"] });
    },
  });
}
// Revision retention. A null ceiling means no limit, and a null setting adds no restriction.
// `deleteCutoffDays` (setting plus grace period) comes from the server and is shown as is.
export interface RevisionRetentionDTO {
  days: number | null;
  maxVersions: number | null;
  daysAxisAvailable: boolean;
  daysCeiling: number | null;
  maxVersionsCeiling: number;
  deleteCutoffDays: number | null;
}
export function useRevisionRetention() {
  const { token } = useSession();
  return useQuery({ queryKey: ["revision-retention"], queryFn: () => apiFetch<RevisionRetentionDTO>("/admin/revision-retention", token) });
}
export function useUpdateRevisionRetention() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { days?: number | null; maxVersions?: number | null }) =>
      apiFetch<RevisionRetentionDTO>("/admin/revision-retention", token, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: (data) => { qc.setQueryData(["revision-retention"], data); },
  });
}
export function useAdminAiSettings() {
  const { token } = useSession();
  return useQuery({ queryKey: ["ai-settings"], queryFn: () => apiFetch<{ aiEnabled: boolean }>("/admin/ai-settings", token) });
}
export function useUpdateAdminAiSettings() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => apiFetch<{ aiEnabled: boolean }>("/admin/ai-settings", token, { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["ai-settings"] });
      void qc.invalidateQueries({ queryKey: ["ai-capability"] });
    },
  });
}
// Whether AI is available (entitled, configured and enabled), with each condition for the admin tab.
// `customEndpointAllowed` reflects AI_ALLOW_CUSTOM_ENDPOINT and only matters when self-hosted.
export interface AiCapability { available: boolean; entitled: boolean; configured: boolean; tenantEnabled: boolean; customEndpointAllowed: boolean }
export function useAiCapability() {
  const { token } = useSession();
  return useQuery({ queryKey: ["ai-capability"], queryFn: () => apiFetch<AiCapability>("/ai/capability", token) });
}

// Orphaned private drafts (admin only): claim for temporary access, then reassign to a member.
// `claimed`: claimed by the caller but not reassigned yet.
export interface OrphanDraftDTO { id: string; title: string; createdAt: string; claimed?: boolean }
/** The list reveals titles and is audited, so only fetch it when shown. */
export function useOrphanDrafts(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["orphan-drafts", "list"],
    queryFn: () => apiFetch<OrphanDraftDTO[]>("/admin/orphan-drafts", token).then((r) => r ?? []),
    enabled,
  });
}

export function useClaimOrphanDraft() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (pageId: string) => apiFetch<{ pageId: string; expiresAt: string }>(`/admin/orphan-drafts/${encodeURIComponent(pageId)}/claim`, token, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["orphan-drafts"] }),
  });
}
export function useReassignOrphanDraft() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { pageId: string; to: string }) => apiFetch<null>(`/admin/orphan-drafts/${encodeURIComponent(args.pageId)}/reassign`, token, { method: "POST", body: JSON.stringify({ to: args.to }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["orphan-drafts"] }),
  });
}

// Test an OIDC issuer. Editing goes through PATCH /admin/connections/:id.
export function useTestTenantOidc() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (issuer: string) => apiFetch<{ ok: boolean; error: string | null }>("/admin/oidc/test", token, { method: "POST", body: JSON.stringify({ issuer }) }),
  });
}

// SAML sign-in settings. The cert is write-only. 403 shows an upgrade notice; 404 means this server
// has no SAML routes and the section is hidden.
export interface TenantSamlDTO {
  idpEntityId: string; ssoUrl: string; spEntityId: string; acsUrl: string
  attrEmail: string | null; attrName: string | null; attrGroups: string | null
  enabled: boolean; hasCert: boolean
  // Treat IdP email addresses as verified when accepting invites.
  trustEmail?: boolean
  // Last successful test sign-in, or null if there was never one.
  lastTestSucceededAt?: string | null
}
// Partial update. `confirm` repeats a disable after the server returned confirm_required.
export interface TenantSamlInput {
  idpEntityId?: string; ssoUrl?: string; idpCert?: string | null
  spEntityId?: string; acsUrl?: string
  attrEmail?: string | null; attrName?: string | null; attrGroups?: string | null; enabled?: boolean
  trustEmail?: boolean
  confirm?: boolean
}
// Parse IdP metadata from a URL (fetched with SSRF protection) or pasted XML. Saves nothing.

export interface SamlMetadataImportDTO { idpEntityId: string; ssoUrl: string; idpCert: string }
export function useImportSamlMetadata() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (body: { url: string } | { xml: string }) =>
      apiFetch<SamlMetadataImportDTO>("/admin/saml/metadata-import", token, { method: "POST", body: JSON.stringify(body) }),
  });
}
// Pass enabled=false when the caller is known not to be an admin (e.g. a connection manager).
export function useTenantSaml(enabled = true) {
  const { token } = useSession();
  return useQuery({
    enabled,
    queryKey: ["tenant-saml"],
    queryFn: () => apiFetch<TenantSamlDTO | null>("/admin/saml", token),
    staleTime: 30_000,
    retry: false, // 403/404 are not transient
  });
}
// Admin surfaces the caller may open, decided by the server. Empty means no admin console.
// Shared by the two hooks below, each selecting its own field.
function adminSurfacesQuery(token: string) {
  return {
    queryKey: ["admin-surfaces"],
    queryFn: () => apiFetch<{ surfaces: string[]; memberIdentitiesEnabled: boolean }>("/admin/surfaces", token)
      .then((r) => r ?? { surfaces: [], memberIdentitiesEnabled: false }),
    staleTime: 60_000,
    retry: false,
  } as const;
}

export function useAdminSurfaces() {
  const { token, status } = useSession();
  return useQuery({
    ...adminSurfacesQuery(token),
    enabled: status === "authed",
    select: (r) => r.surfaces,
  });
}

// Same query as useAdminSurfaces (no extra request). Whether the member identity-links section is
// available: false when the server does not list it, and for non-admins.
export function useMemberIdentitiesEnabled() {
  const { token, status } = useSession();
  return useQuery({
    ...adminSurfacesQuery(token),
    enabled: status === "authed",
    select: (r) => r.memberIdentitiesEnabled,
  });
}

// A member's linked sign-in identities, fetched when the row is expanded. `primaryIdentitySource`
// is included so an empty list is not read as "no way to sign in".
export interface MemberIdentityLink {
  linkId: string; // the stable list key, since connectionId alone can collide
  connectionId: string;
  connectionName: { kind: "oidc" | "platform"; label: string | null; brand: string | null } | null;
  linkedAt: string;
  // Whether the connection is enabled for sign-in now. It does not say whether this member can use it.
  connectionEffective: boolean;
}
export interface MemberIdentityLinksDTO { primaryIdentitySource: string; links: MemberIdentityLink[] }

export function useMemberIdentityLinks(sub: string, enabled: boolean) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-member-identities", sub],
    queryFn: () => apiFetch<MemberIdentityLinksDTO>(`/admin/members/${encodeURIComponent(sub)}/identities`, token),
    enabled,
    staleTime: 30_000,
  });
}

// Remove one linked identity. 409 `last_way_in`: it is the member's only sign-in method.
// 409 `reset_self`: admins cannot do this to their own account here.
export function useAdminUnlinkMemberIdentity(sub: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (linkId: string) =>
      apiFetch<void>(`/admin/members/${encodeURIComponent(sub)}/identities/${encodeURIComponent(linkId)}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-member-identities", sub] }),
  });
}

// Sign-in methods settings.
export interface LoginMethodState { inCeiling: boolean; configured: boolean; selected: boolean; effective: boolean; blockedByStance?: boolean }
export interface LoginMethodsDTO {
  // `local` is password sign-in, and `configured` is always true for it.
  methods: {
    "tenant-oidc": LoginMethodState
    // The operator's display name for the platform connection, when set.
    "platform-oidc": LoginMethodState & { label?: string | null }
    saml: LoginMethodState & { entitled: boolean }; local: LoginMethodState
  }
  // selected && !biting means SSO is required but not currently enforced, and the UI shows this.
  ssoRequired: {
    selected: boolean; biting: boolean
    // Test sign-in results for the connections that would enforce it.
    testEvidence?: { connections: number; tested: number; lastTestSucceededAt: string | null }
  }
  // `canEnable` (an admin has a factor enrolled) and `entitled` (plan) are separate so the UI can
  // tell "enrol a factor first" from "upgrade". `stance` is the accepted kinds, and `stanceRefusals`
  // gives the reason each stance would currently be refused.
  secondFactorRequired?: {
    selected: boolean; canEnable: boolean; entitled: boolean; stance?: FactorStance
    stanceRefusals?: Partial<Record<"any" | "passkey" | "totp", string | null>>
    // How many admin factors each stance needs.
    stanceFloors?: Partial<Record<"any" | "passkey" | "totp", number>>
  }
  // Connection managers can read this, but only admins may change these settings and exemptions.
  canManageStance?: boolean
  // Maximum number of OIDC connections.
  oidcConnectionCap?: number
}
export function useLoginMethods() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["login-methods-admin"],
    queryFn: () => apiFetch<LoginMethodsDTO>("/admin/login-methods", token),
    staleTime: 30_000,
    retry: false,
  });
}
export function useUpdatePlatformLogin() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (platformLoginEnabled: boolean) =>
      apiFetch<null>("/admin/login-methods", token, { method: "PATCH", body: JSON.stringify({ platformLoginEnabled }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["login-methods-admin"] }),
  });
}

export type FactorStance = "off" | "any" | "passkey" | "totp";

/** How many members a stance would affect, asked before saving it. */
export function useStanceImpact(kinds: FactorStance | null) {
  const { token } = useSession();
  return useQuery({
    enabled: kinds !== null && kinds !== "off",
    queryKey: ["login-methods-impact", kinds],
    queryFn: () => apiFetch<{ unsatisfied: number; signedOut: number }>(
      `/admin/login-methods/impact?kinds=${encodeURIComponent(kinds!)}`, token),
    staleTime: 0,
    retry: false,
  });
}
export function useUpdateSecondFactorStance() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (secondFactorKinds: FactorStance) =>
      apiFetch<null>("/admin/login-methods", token, { method: "PATCH", body: JSON.stringify({ secondFactorKinds }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["login-methods-admin"] }),
  });
}
export interface SsoExemptionDTO { memberSub: string; createdAt: string; hasCredential: boolean; isAdmin: boolean }
export function useUpdateSsoRequired() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ssoRequired: boolean) =>
      apiFetch<null>("/admin/login-methods", token, { method: "PATCH", body: JSON.stringify({ ssoRequired }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["login-methods-admin"] }),
  });
}
// May fail with `admin_factor_required` or `mfa_policy_not_entitled`.
export function useUpdateSecondFactorRequired() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (secondFactorRequired: boolean) =>
      apiFetch<null>("/admin/login-methods", token, { method: "PATCH", body: JSON.stringify({ secondFactorRequired }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["login-methods-admin"] }),
  });
}
export function useSsoExemptions(enabled = true) {
  const { token } = useSession();
  return useQuery({
    enabled,
    queryKey: ["sso-exemptions"],
    // Fetch every page: this is the only place to remove an exemption.
    queryFn: () =>
      walkPages(
        (c: string | null) =>
          apiFetch<{ exemptions: SsoExemptionDTO[]; nextCursor: string | null }>(
            `/admin/sso-exemptions${cursorQuery(c)}`, token),
        (p: { exemptions: SsoExemptionDTO[] }) => p.exemptions,
      ),
  });
}
export function useGrantSsoExemption() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sub: string) => apiFetch<null>(`/admin/sso-exemptions/${encodeURIComponent(sub)}`, token, { method: "PUT" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["sso-exemptions"] }),
  });
}
export function useRevokeSsoExemption() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sub: string) => apiFetch<null>(`/admin/sso-exemptions/${encodeURIComponent(sub)}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["sso-exemptions"] }),
  });
}
// Password sign-in. The server refuses to disable the last sign-in method.
export function useUpdateLocalLogin() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (localLoginEnabled: boolean) =>
      apiFetch<null>("/admin/login-methods", token, { method: "PATCH", body: JSON.stringify({ localLoginEnabled }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["login-methods-admin"] }),
  });
}

export function useUpdateTenantSaml() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: TenantSamlInput) => apiFetch<null>("/admin/saml", token, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tenant-saml"] }),
  });
}

// Automatic enrolment on sign-in: policy, allowed groups and DNS-verified domains (admin only).
export interface EnrollDomainDTO { domain: string; verified: boolean; challengeRecord: string; challengeValue: string }
export interface EnrollmentDTO { policy: string; policies: string[]; allowedGroups: string[]; verifiedDomains: string[]; domains: EnrollDomainDTO[] }
export function useEnrollment() {
  const { token } = useSession();
  return useQuery({ queryKey: ["enrollment"], queryFn: () => apiFetch<EnrollmentDTO>("/admin/enrollment", token), staleTime: 30_000 });
}
export function useSetEnrollPolicy() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { policy: string; allowedGroups: string[] }) => apiFetch<null>("/admin/enrollment", token, { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["enrollment"] }),
  });
}
export function useAddEnrollDomain() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (domain: string) => apiFetch<EnrollDomainDTO>("/admin/enrollment/domains", token, { method: "POST", body: JSON.stringify({ domain }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["enrollment"] }),
  });
}
export function useVerifyEnrollDomain() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (domain: string) => apiFetch<null>(`/admin/enrollment/domains/${encodeURIComponent(domain)}/verify`, token, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["enrollment"] }),
  });
}
export function useRemoveEnrollDomain() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (domain: string) => apiFetch<null>(`/admin/enrollment/domains/${encodeURIComponent(domain)}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["enrollment"] }),
  });
}

// Pages overview for a space, for space#manage only.
export interface PageOverview { id: string; title: string; published: boolean; hasUnpublishedChanges: boolean; grantCount: number; linkCount: number }
export interface PageOverviewPage { items: PageOverview[]; nextCursor: string | null }
/** Paged overview of a space's pages. Search runs server-side, since results are paged. */
export function useSpacePagesOverview(spaceId: string, enabled = true, q = "") {
  const { token } = useSession();
  return useInfiniteQuery({
    queryKey: ["pages-overview", spaceId, q],
    initialPageParam: null as string | null,
    getNextPageParam: (last: PageOverviewPage) => last.nextCursor,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      if (pageParam) params.set("cursor", pageParam as string);
      if (q.trim()) params.set("q", q.trim());
      const qs = params.toString();
      return apiFetch<PageOverviewPage>(
        `/spaces/${encodeURIComponent(spaceId)}/pages-overview${qs ? `?${qs}` : ""}`, token,
      ).then((r) => r ?? { items: [], nextCursor: null });
    },
    enabled: enabled && spaceId.length > 0,
  });
}

// Tenant-wide spaces overview, for tenant#admin only.
export interface AdminSpace { id: string; name: string; pageCount: number; grantCount: number }
export function useAdminSpaces(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-spaces"],
    queryFn: () => apiFetch<AdminSpace[]>("/admin/spaces", token).then((r) => r ?? []),
    enabled,
  });
}

// Member typeahead for the admin roles console, filtered client-side from /members (admin only).
export function useTenantMemberCandidates(q: string, enabled = true) {
  const { token } = useSession();
  const all = useQuery({
    enabled,
    queryKey: ["tenant-members"],
    queryFn: () => apiFetch<{ members: { sub: string; displayName: string | null; email: string | null }[] }>("/members", token).then((r) => r?.members ?? []),
    staleTime: 30_000,
    retry: false,
  });
  const needle = q.trim().toLowerCase();
  const matches = !needle ? [] : (all.data ?? [])
    .filter((m) => (m.displayName ?? "").toLowerCase().includes(needle) || m.sub.toLowerCase().includes(needle) || (m.email ?? "").toLowerCase().includes(needle))
    .slice(0, 10)
    .map((m) => ({ sub: m.sub, displayName: m.displayName }));
  return { candidates: matches, isError: all.isError };
}

// Sub → display name for admin screens. Shares the typeahead's query.
export function useTenantMemberNames(enabled = true): Map<string, string> {
  const { token } = useSession();
  const all = useQuery({
    enabled,
    queryKey: ["tenant-members"],
    queryFn: () => apiFetch<{ members: { sub: string; displayName: string | null; email: string | null }[] }>("/members", token).then((r) => r?.members ?? []),
    staleTime: 30_000,
    retry: false,
  });
  // Fall back to email for invited members who have not signed in yet.
  return new Map((all.data ?? []).map((m) => [m.sub, m.displayName || m.email || ""]).filter(([, n]) => n !== "") as [string, string][]);
}

export function useMemberCandidates(spaceId: string, q: string) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["member-candidates", spaceId, q],
    queryFn: () => apiFetch<MemberCandidate[]>(`/spaces/${encodeURIComponent(spaceId)}/member-candidates?q=${encodeURIComponent(q)}`, token).then((r) => r ?? []),
    enabled: spaceId.length > 0 && q.trim().length > 0,
    staleTime: 10_000,
  });
}

// Member typeahead for the page permissions dialog.
export function usePageMemberCandidates(pageId: string | null, q: string) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["page-member-candidates", pageId, q],
    queryFn: () => apiFetch<MemberCandidate[]>(`/pages/${encodeURIComponent(pageId!)}/member-candidates?q=${encodeURIComponent(q)}`, token).then((r) => r ?? []),
    enabled: pageId != null && pageId.length > 0 && q.trim().length > 0,
    staleTime: 10_000,
  });
}

// Published page for a share-link guest's search preview. Cached separately from the member cache
// and per token, so two links open in one browser never share entries.
export function useGuestPublished(pageId: string, guestToken: string) {
  return useQuery({
    queryKey: ["guest-published", guestToken, pageId],
    queryFn: () => apiFetch<{ title: string; publishedMd: string | null }>(`/pages/${encodeURIComponent(pageId)}/published`, guestToken),
    enabled: pageId.length > 0 && guestToken.length > 0,
    staleTime: 30_000,
  });
}

// Guests pass their share token, and the server limits results to what the link can see. Member and
// guest results are cached separately.
export function useSearch(q: string, tokenOverride?: string) {
  const { token: sessionToken } = useSession();
  const token = tokenOverride ?? sessionToken;
  const query = q.trim();
  return useQuery({
    queryKey: ["search", tokenOverride ? "guest" : "member", query],
    queryFn: () => apiFetch<{ results: SearchHit[]; nextCursor: string | null }>(`/search?q=${encodeURIComponent(query)}`, token).then((r) => r?.results ?? []),
    enabled: query.length > 0,
    staleTime: 10_000,
    // The server already waited for the search engine, so an outage is shown at once.
    retry: (failures, err) => failures < 1 && codeOf(err) !== "search_unavailable",
    // Keep previous hits while loading. An empty frame would reset the picker's selection.
    placeholderData: keepPreviousData,
  });
}

// OIDC connections (admin). Secrets are write-only, and subjectPrefix is fixed at creation.
export interface AdminConnectionDTO {
  id: string; kind: "oidc"; issuer: string; clientId: string; hasSecret: boolean; scopes: string
  redirectUri: string; enabled: boolean; sort: number; label: string | null; preset: string | null
  trustGroups: boolean; subjectPrefix: string | null; groupsClaim: string | null
  // Treat a missing `email_verified` claim as verified when accepting invites (not for domain enrolment).
  trustEmail: boolean
  // Whether members from this connection may use MCP. `mcpEnforceable` is false for legacy
  // connections without a subject prefix, where the server cannot enforce it.
  mcpEnabled: boolean; mcpEnforceable: boolean
  // Last successful test sign-in, or null if there was never one.
  lastTestSucceededAt?: string | null
}
export interface AdminConnectionInput {
  preset?: string; issuer?: string; clientId?: string; clientSecret?: string | null; redirectUri?: string
  scopes?: string; label?: string; entraTenantId?: string; enabled?: boolean
  trustGroups?: boolean; trustEmail?: boolean; groupsClaim?: string | null; mcpEnabled?: boolean
  // Repeats a write after the server returned `confirm_required` and the user confirmed.
  confirm?: boolean
}
export function useAdminConnections() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-connections"],
    queryFn: () => apiFetch<AdminConnectionDTO[]>("/admin/connections", token).then((r) => r ?? []),
    staleTime: 30_000,
  });
}
export function useCreateConnection() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AdminConnectionInput) => apiFetch<{ id: string }>("/admin/connections", token, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-connections"] }),
  });
}
export function useUpdateConnection() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: AdminConnectionInput & { id: string }) =>
      apiFetch<null>(`/admin/connections/${encodeURIComponent(id)}`, token, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-connections"] }),
  });
}
export function useDeleteConnection() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // DELETE has no body, so confirmation goes in the query string.
    mutationFn: ({ id, confirm }: { id: string; confirm?: boolean }) =>
      apiFetch<null>(`/admin/connections/${encodeURIComponent(id)}${confirm ? "?confirm=1" : ""}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-connections"] }),
  });
}
export function useReorderConnections() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => apiFetch<null>("/admin/connections/reorder", token, { method: "POST", body: JSON.stringify({ ids }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-connections"] }),
  });
}

// ── second factors ───────────────────────────────────────────────────────────────────────────────
// Scoped to the caller, like the rest of /me.
type PublicKeyCredentialRequestOptionsJSON = Record<string, unknown>;

export interface MemberFactor {
  id: string;
  kind: "totp" | "passkey";
  label: string;
  createdAt: string;
  confirmedAt: string | null;
  lastUsedAt: string | null;
  /** Whether this factor meets the workspace requirement (e.g. a passkey from an old domain does not). */
  counts?: boolean;
}
export function useMyFactors() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["me", "factors"],
    // `appliesToMe` defaults to true when absent, so enrolment is never hidden from someone it applies to.
    queryFn: () => apiFetch<{ factors: MemberFactor[]; stance?: string; appliesToMe?: boolean; password?: PasswordDoorInfo }>("/me/factors", token)
      .then((r) => ({
        factors: r?.factors ?? [],
        stance: r?.stance ?? null,
        appliesToMe: r?.appliesToMe !== false,
        password: r?.password ?? null,
      })),
  });
}
/** Start TOTP enrolment. The secret is only returned in this response. */
export function useStartTotpEnrolment() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (args: { label?: string }) =>
      apiFetch<{ factorId: string; secret: string; uri: string }>("/me/factors/totp", token, {
        method: "POST", body: JSON.stringify(args),
      }),
  });
}
export function useConfirmFactor() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { factorId: string; code: string }) =>
      apiFetch<{ confirmed: boolean }>(`/me/factors/${encodeURIComponent(args.factorId)}/confirm`, token, {
        method: "POST", body: JSON.stringify({ code: args.code }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "factors"] }),
  });
}
/** Start passkey enrolment: get WebAuthn options, then send the browser's response to useConfirmPasskey. */
export function useStartPasskeyEnrolment() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (args: { label?: string }) =>
      apiFetch<{ factorId: string; options: Record<string, unknown> }>("/me/factors/passkey", token, {
        method: "POST", body: JSON.stringify(args),
      }),
  });
}
export function useConfirmPasskey() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { factorId: string; response: unknown }) =>
      apiFetch<{ confirmed: boolean }>(`/me/factors/${encodeURIComponent(args.factorId)}/passkey`, token, {
        method: "POST", body: JSON.stringify({ response: args.response }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "factors"] }),
  });
}
/** Challenge proving possession of the passkey being removed. */
export function useRemovePasskeyChallenge() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (factorId: string) =>
      apiFetch<{ options: PublicKeyCredentialRequestOptionsJSON }>(
        `/me/factors/${encodeURIComponent(factorId)}/remove-challenge`, token, { method: "POST", body: "{}" }),
  });
}

/** Rename a factor. It needs no proof of possession (removal does), because a label grants nothing. */
export function useRenameFactor() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { factorId: string; label: string }) =>
      apiFetch<void>(`/me/factors/${encodeURIComponent(args.factorId)}`, token, {
        method: "PATCH", body: JSON.stringify({ label: args.label }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "factors"] }),
  });
}

// ── recovery codes ──────────────────────────────────────────────────────────────────────────────

/** Recovery code status (count, creation date, enabled). The codes themselves are only shown at creation. */
export function useMyRecoveryCodes() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["me", "recovery-codes"],
    // `hasPassword` and `issuerReauth` decide which re-authentication options to offer. Both default
    // to false so the form never offers a proof the member cannot give.
    queryFn: () => apiFetch<{ remaining: number; low?: boolean; mintedAt: string | null; enabled: boolean; hasPassword: boolean; issuerReauth?: boolean }>("/me/recovery-codes", token)
      .then((r) => ({
        remaining: r?.remaining ?? 0, low: r?.low === true, mintedAt: r?.mintedAt ?? null,
        enabled: r?.enabled !== false, hasPassword: r?.hasPassword === true, issuerReauth: r?.issuerReauth === true,
      })),
  });
}

/** A challenge for re-authenticating with a passkey before minting. */
export function useRecoveryReauthChallenge() {
  const { token } = useSession();
  return useMutation({
    mutationFn: () =>
      apiFetch<{ options: PublicKeyCredentialRequestOptionsJSON }>(
        "/me/recovery-codes/challenge", token, { method: "POST", body: "{}" }),
  });
}

/**
 * Create new recovery codes, revoking the old set. Kept out of the query cache so they are shown once.
 */
export function useMintRecoveryCodes() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (proof: { password?: string; code?: string; passkey?: unknown; issuerReauth?: true }) =>
      apiFetch<{ codes: string[] }>("/me/recovery-codes", token, {
        method: "POST", body: JSON.stringify(proof),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "recovery-codes"] }),
  });
}

/**
 * Remove all of the member's second factors, e.g. after losing a device. Also revokes recovery
 * codes and signs out other sessions.
 */
export function useResetFactors() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (proof: { password?: string; code?: string; passkey?: unknown; issuerReauth?: true }) =>
      apiFetch<{ factorsRemoved: number; recoveryCodesRevoked: number }>("/me/factors/reset", token, {
        method: "POST", body: JSON.stringify(proof),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["me", "factors"] });
      void qc.invalidateQueries({ queryKey: ["me", "recovery-codes"] });
      void qc.invalidateQueries({ queryKey: ["me", "sessions"] });
    },
  });
}

// ── linking a connection from account settings ──────────────────────────────────────────────────

export interface AccountConnection { id: string; kind: string; label: string | null; brand: string | null; linked: boolean }

/** The workspace's sign-in connections, marked with whether the caller has linked each. */
export function useMyConnections() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["me", "connections"],
    queryFn: () => apiFetch<{ connections: AccountConnection[] }>("/me/connections", token).then((r) => r?.connections ?? []),
  });
}

/**
 * Start linking a connection after re-authentication. Returns the IdP's authorize URL. The flow
 * finishes at `/auth/link-callback`.
 */
export function useStartConnectionLink() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (args: { connectionId: string; proof: { password?: string; code?: string; passkey?: unknown; issuerReauth?: true } }) =>
      apiFetch<{ url: string }>(`/me/connections/${encodeURIComponent(args.connectionId)}/link/start`, token, {
        method: "POST", body: JSON.stringify(args.proof),
      }),
  });
}

/**
 * Unlink a connection, with the same proof as {@link useStartConnectionLink}. 409 `last_way_in`
 * means it is the member's only sign-in method.
 */
export function useUnlinkConnection() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { connectionId: string; proof: { password?: string; code?: string; passkey?: unknown; issuerReauth?: true } }) =>
      apiFetch<void>(`/me/connections/${encodeURIComponent(args.connectionId)}/link`, token, {
        method: "DELETE", body: JSON.stringify(args.proof),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "connections"] }),
  });
}

/** Removing a factor needs proof of possession of that factor. A password is not enough. */
export function useRemoveFactor() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // The proof must come from the factor being removed, so one stolen factor cannot remove the other.
    mutationFn: (args: { factorId: string; code?: string; passkey?: unknown }) =>
      apiFetch<void>(
        `/me/factors/${encodeURIComponent(args.factorId)}${
          args.passkey ? `?passkey=${encodeURIComponent(JSON.stringify(args.passkey))}`
          : args.code ? `?code=${encodeURIComponent(args.code)}` : ""}`,
        token, { method: "DELETE" },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "factors"] }),
  });
}

// Guest rate limits (admin only), in requests per `windowSeconds`. Null = unlimited.
export interface GuestLimits {
  publishPerLink: number | null;
  publishPerSession: number | null;
  searchPerLink: number | null;
  searchPerSession: number | null;
  createPagePerLink: number | null;
  createPagePerSession: number | null;
  attachPerLink: number | null;
  attachPerSession: number | null;
  connectPerLink: number | null;
  connectPerSession: number | null;
  /** Maximum attachment size in bytes. */
  attachMaxBytes: number | null;
}
export interface GuestLimitsResponse { limits: GuestLimits; windowSeconds: number }
export function useGuestLimits(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["admin-guest-limits"],
    queryFn: () => apiFetch<GuestLimitsResponse>(`/admin/guest-limits`, token),
    enabled,
  });
}
export function useUpdateGuestLimits() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    // Invalid caps are stored as unlimited, and the server returns the stored values.
    mutationFn: (limits: Partial<GuestLimits>) =>
      apiFetch<GuestLimitsResponse>(`/admin/guest-limits`, token, { method: "PATCH", body: JSON.stringify(limits) }),
    onSuccess: (data) => { if (data) qc.setQueryData(["admin-guest-limits"], data); },
  });
}

// `hasEditShareLink`: whether any edit share link reaches the space, or null if the server can't tell.
export type SpaceAbuseFilterResponseWithLinks = SpaceAbuseFilterResponse & { hasEditShareLink?: boolean | null };

/** The member's password settings, from `/me/factors`. */
export interface PasswordDoorInfo {
  canChange: boolean;
  minLength: number;
  maxLength: number;
}

/** Change password. Requires the current one and signs out all other sessions. */
export function useChangePassword() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { currentPassword: string; newPassword: string }) =>
      apiFetch<void>("/auth/local/password", token, { method: "POST", body: JSON.stringify(args) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "sessions"] }),
  });
}

/** One of the member's own browser sessions. `id` is an opaque handle, never the cookie value. */
export interface MemberSession {
  id: string;
  current: boolean;
  door: "local" | "local+factor" | "federated" | "operator" | "account" | "account+factor";
  /** Coarse browser + OS ("Chrome · macOS"), or null for an older or unrecognised session. */
  device: string | null;
  createdAt: number;
  lastActiveAt: number;
}

/** `listable: false` means this kind of sign-in has no session list. It is not an error. */
export interface MySessionsResult {
  sessions: MemberSession[];
  more: number;
  listable: boolean;
}

/** Only cookie sessions are listed. Other credentials get 404, which maps to `listable: false`. */
export async function fetchMySessions(token: string): Promise<MySessionsResult> {
  try {
    const r = await apiFetch<{ sessions: MemberSession[]; more?: number }>("/me/sessions", token);
    return { sessions: r?.sessions ?? [], more: r?.more ?? 0, listable: true };
  } catch (e) {
    if ((e as { status?: number } | null)?.status === 404) return { sessions: [], more: 0, listable: false };
    throw e;
  }
}

export function useMySessions() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["me", "sessions"],
    queryFn: () => fetchMySessions(token),
  });
}

export function useRevokeSession() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/me/sessions/${encodeURIComponent(id)}`, token, { method: "DELETE" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["me", "sessions"] }),
  });
}

export function useSignOutOtherSessions() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>("/me/sessions/sign-out-others", token, { method: "POST", body: "{}" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["me", "sessions"] }),
  });
}

/** An app the member connected through MCP. `name` is free text the app chose, null when it gave none. */
export interface ConnectedApp {
  clientId: string;
  name: string | null;
  hosts: string[];
  access: "read" | "write";
  connectedAt: string;
  lastUsedAt: string;
}

/** `null` when this kind of sign-in has no such list (404, as for sessions). */
export function useConnectedApps() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["me", "connected-apps"],
    queryFn: async (): Promise<ConnectedApp[] | null> => {
      try {
        return (await apiFetch<{ apps: ConnectedApp[] }>("/me/connected-apps", token))?.apps ?? [];
      } catch (e) {
        if ((e as { status?: number } | null)?.status === 404) return null;
        throw e;
      }
    },
  });
}

export function useDisconnectApp() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (clientId: string) =>
      apiFetch<void>(`/me/connected-apps/${encodeURIComponent(clientId)}`, token, { method: "DELETE" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["me", "connected-apps"] }),
  });
}

// ── "Download my data" ──────────────────────────────────────────────────────────────────────────

export interface MyDataExport {
  status: "pending" | "ready" | "failed";
  requestedAt: string;
  readyAt: string | null;
  expiresAt: string | null;
  sizeBytes: number | null;
  /** "too_large" | "error", only when status is "failed" */
  failure: string | null;
}

/** The caller's data export, polled while pending. */
export function useMyDataExport() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["me", "data-export"],
    queryFn: () => apiFetch<{ export: MyDataExport | null }>("/me/data-export", token).then((r) => r?.export ?? null),
    refetchInterval: (q) => (q.state.data?.status === "pending" ? 5000 : false),
  });
}

/** Request an export. Requires re-authentication. */
export function useRequestDataExport() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (proof: { password?: string; code?: string; passkey?: unknown; issuerReauth?: true }) =>
      apiFetch<{ export: MyDataExport }>("/me/data-export", token, { method: "POST", body: JSON.stringify(proof) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "data-export"] }),
  });
}

// ── "Delete my account" ─────────────────────────────────────────────────────────────────────────

export interface MyDeletionState {
  scheduled: boolean;
  requestedAt: string | null;
  purgeAfter: string | null;
  graceDays: number;
  backupRetentionDays: number;
  /** No password or second factor, so confirmation is by emailed link. */
  proofByEmail?: boolean;
}

/** The caller's pending account deletion, if any. */
export function useMyDeletion() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["me", "deletion"],
    queryFn: () => apiFetch<MyDeletionState>("/me/deletion", token),
  });
}

/** "Keep my account": cancel the pending request. */
export function useCancelMyDeletion() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<MyDeletionState>("/me/deletion", token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me", "deletion"] }),
  });
}

// Workspace deletion: a short notice for every member's banner, and the full state for admins.
export type WorkspaceRemovalNotice = { scheduled: false } | { scheduled: true; purgeAfter: string };
export type WorkspaceRemovalState = { slug?: string } & (
  // `paidPlanEnded`: restored, but the paid plan could not be kept.
  | { scheduled: false; graceDays: number; backupRetentionDays: number; paidPlanEnded?: { at: string } | null }
  | { scheduled: true; requestedAt: string; requestedBy: string | null; purgeAfter: string; graceDays: number; backupRetentionDays: number });

/** Read by the banner on every page. */
export function useWorkspaceRemovalNotice() {
  const { token } = useSession();
  return useQuery({
    queryKey: ["tenant", "removal-notice"],
    queryFn: () => apiFetch<WorkspaceRemovalNotice>("/tenant/removal-notice", token),
    staleTime: 60_000,
  });
}

/** Admins only. */

export function useWorkspaceRemoval(enabled = true) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["tenant", "removal"],
    queryFn: () => apiFetch<WorkspaceRemovalState>("/tenant/removal", token),
    enabled,
  });
}

/** Cancel a scheduled deletion. 410 = the window has passed, 409 = nothing scheduled. */
export function useRestoreWorkspaceRemoval() {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<WorkspaceRemovalState>("/tenant/removal", token, { method: "DELETE" }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["tenant", "removal"] });
      void qc.invalidateQueries({ queryKey: ["tenant", "removal-notice"] });
    },
  });
}
// Re-exported so screens import every query hook from this module.
export {
  useWorkspaceExtensions, useAdminExtensions, useApproveExtensionUpdate, useInstallExtension, usePreviewExtension, useSetExtensionEnabled, useUninstallExtension,
} from "./extensions";

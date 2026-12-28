// Comments API wrappers. Authorization is server-side (read needs view, write needs comment). A page the
// user cannot view returns 404 and the panel shows nothing.
import { apiFetch, ApiError, type Bearer } from "./apiClient";

export interface CommentItem {
  id: string;
  body: string;
  authorSub: string;
  // Author name and avatar resolved by the server, null for guests or authors without a profile.
  authorName?: string | null;
  authorHasAvatar?: boolean;
  createdAt: string;
  editedAt: string | null;
  // For each `@tag` in the body, the member's name as written. Sent to members only.
  mentionNames?: Record<string, string>;
  canModify: boolean; // server-computed: author or admin may delete/edit
}
export interface CommentThread {
  id: string;
  kind: "page" | "inline";
  status: "open" | "resolved";
  quotedText: string | null;
  anchorStart: string | null; // base64 encoded Yjs RelativePosition
  anchorEnd: string | null;
  createdBy: string;
  createdAt: string;
  resolvedBy: string | null;
  resolvedAt: string | null;
  lastActivity: string; // latest non-deleted comment, used as the sort key and paging cursor
  comments: CommentItem[];
}
// One page of threads, newest activity first. `nextCursor` fetches the next older page.
export interface CommentPage {
  threads: CommentThread[];
  hasMore: boolean;
  nextCursor: string | null;
}
export interface Mentionable {
  sub: string;
  /** The opaque members.id a body mention links to (never the sub). */
  memberId: string;
  displayName: string | null;
}

// `before` is the previous `nextCursor` (absent for the newest page). Returns null when not viewable.
export async function listCommentsPage(token: string, pageId: string, before?: string): Promise<CommentPage | null> {
  try {
    const qs = before ? `?cursor=${encodeURIComponent(before)}` : "";
    const r = await apiFetch<CommentPage>(`/pages/${encodeURIComponent(pageId)}/comments${qs}`, token);
    return r ?? { threads: [], hasMore: false, nextCursor: null };
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return null; // not viewable
    throw e;
  }
}

export interface NewThread {
  body: string;
  kind?: "page" | "inline";
  anchorStart?: string;
  anchorEnd?: string;
  quotedText?: string;
  mentions?: string[];
}
export async function createThread(token: string, pageId: string, t: NewThread): Promise<{ threadId: string }> {
  return (await apiFetch<{ threadId: string }>(`/pages/${encodeURIComponent(pageId)}/comments`, token, {
    method: "POST",
    body: JSON.stringify(t),
  }))!;
}
export async function replyToThread(token: string, threadId: string, body: string, mentions?: string[]): Promise<void> {
  await apiFetch(`/comments/threads/${encodeURIComponent(threadId)}/comments`, token, { method: "POST", body: JSON.stringify({ body, mentions }) });
}
export async function setThreadStatus(token: string, threadId: string, action: "resolve" | "reopen"): Promise<void> {
  await apiFetch(`/comments/threads/${encodeURIComponent(threadId)}/${action}`, token, { method: "POST" });
}
export async function deleteComment(token: string, commentId: string): Promise<void> {
  await apiFetch(`/comments/${encodeURIComponent(commentId)}`, token, { method: "DELETE" });
}
export async function fetchMentionable(token: Bearer, pageId: string, query?: string): Promise<Mentionable[]> {
  const q = query?.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
  const r = await apiFetch<{ members: Mentionable[] }>(`/pages/${encodeURIComponent(pageId)}/mentionable${q}`, token).catch(() => null);
  return r?.members ?? [];
}

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useMutation } from "./mutation";
import { useSession } from "../session/SessionProvider";
import * as api from "./commentsApi";

// Comment threads, newest activity first. Returns null when the page is not viewable. Guests pass
// `tokenOverride` so actions run as the guest, without the session's member token.
export function useComments(pageId: string, tokenOverride?: string) {
  const { token: sessionToken } = useSession();
  const token = tokenOverride ?? sessionToken;
  return useInfiniteQuery({
    queryKey: ["comments", pageId, token],
    queryFn: ({ pageParam }) => api.listCommentsPage(token, pageId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => (lastPage?.hasMore ? lastPage.nextCursor ?? undefined : undefined),
    enabled: pageId.length > 0,
    staleTime: 5_000,
  });
}

export function useCommentMutations(pageId: string, tokenOverride?: string) {
  const { token: sessionToken } = useSession();
  const token = tokenOverride ?? sessionToken;
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: ["comments", pageId] });
  return {
    createThread: useMutation({ mutationFn: (t: api.NewThread) => api.createThread(token, pageId, t), onSuccess: invalidate }),
    reply: useMutation({ mutationFn: (a: { threadId: string; body: string; mentions?: string[] }) => api.replyToThread(token, a.threadId, a.body, a.mentions), onSuccess: invalidate }),
    setStatus: useMutation({ mutationFn: (a: { threadId: string; action: "resolve" | "reopen" }) => api.setThreadStatus(token, a.threadId, a.action), onSuccess: invalidate }),
    remove: useMutation({ mutationFn: (commentId: string) => api.deleteComment(token, commentId), onSuccess: invalidate }),
  };
}

// Mention candidates, fetched on demand and limited by the server to members who can view the page.
export function fetchMentionable(token: string, pageId: string, query?: string) {
  return api.fetchMentionable(token, pageId, query);
}

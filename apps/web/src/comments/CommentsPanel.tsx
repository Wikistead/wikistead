import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { memberLabel } from "../ui/principal-label";
import { classifyMentionKey, nextMentionIndex, classifyComposerKey, insertMention, toStoredMentions, withMentionNames, type PickedMention } from "./mention-nav";
import { CommentBody } from "./CommentBody";
import { relTime } from "../ui/relative-time";
import { Button } from "../ui/Button";
import { RightPanel } from "../ui/RightPanel";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { ConfirmDialog } from "../ui/dialogs";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { AuthorChip } from "./AuthorChip";
import { useSession } from "../session/SessionProvider";
import { useComments, useCommentMutations, fetchMentionable } from "../data/comments";
import type { Mentionable } from "../data/commentsApi";
import type { AnchorGetter } from "../editor/Editor";

// The right-panel chrome (width, background, slide-in, header, close, Esc) is the shared RightPanel.
const hint = "m-0 text-sm text-fg-dim";
const textareaCls = "box-border min-h-[56px] w-full resize-y rounded-md border border-border bg-background p-2 text-[0.92em] text-foreground focus-visible:border-[var(--accent)] focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-[var(--accent)]";
const suggestCls = "absolute bottom-full left-0 right-0 z-20 m-0 mb-1 list-none rounded-md border border-border bg-panel p-1 shadow-[0_6px_20px_rgba(0,0,0,0.25)]";
const suggestBtn = "block w-full rounded px-2 py-[5px] text-left text-[0.9em] text-foreground hover:bg-panel-2";
// The highlighted row, styled like the other pickers.
const suggestBtnActive = `${suggestBtn} bg-panel-2`;

// The delete confirm quotes the comment body so the user can tell which comment it is.
const DELETE_SNIPPET_MAX = 60;
function commentSnippet(body: string): string {
  const collapsed = body.trim().replace(/\s+/g, " ");
  return collapsed.length > DELETE_SNIPPET_MAX ? `${collapsed.slice(0, DELETE_SNIPPET_MAX)}…` : collapsed;
}

// Composer with @mention autocomplete. The server only suggests members who can view the page.
function Composer({ pageId, token, onSubmit, placeholder, submitting = false }: { pageId: string; token: string; onSubmit: (body: string, mentions: string[]) => Promise<boolean>; placeholder: string; submitting?: boolean }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [suggest, setSuggest] = useState<Mentionable[]>([]);
  // Highlighted row. mention-nav.ts handles the keys.
  const [active, setActive] = useState(0);
  const suggestSeq = useRef(0);
  const picked = useRef<Map<string, PickedMention>>(new Map()); // keyed by "@Name" as shown

  const onChange = async (v: string) => {
    setText(v);
    // Unicode classes are used because `\w` is ASCII-only and would miss Japanese or accented display names.
    const m = /@([\p{L}\p{N}._-]*)$/u.exec(v);
    if (!m) return setSuggest([]);
    // Filtered server-side. The sequence number drops responses that arrive after a later keystroke.
    const q = m[1]!;
    const seq = ++suggestSeq.current;
    const found = await fetchMentionable(token, pageId, q);
    if (seq !== suggestSeq.current) return;
    setSuggest(found.slice(0, 5));
    setActive(0); // a new query starts at the top (the same rule the embed picker follows)
  };

  const pick = (mn: Mentionable) => {
    // The full @token is used because a shortened id could collide between two unnamed members.
    // a mention token, mapped back to the sub on the next line
    const name = (mn.displayName ?? mn.sub).replace(/\s+/g, " ").trim();
    setText((t) => insertMention(t, name));
    picked.current.set(`@${name}`, { tag: `@${name.replace(/ /g, "")}`, sub: mn.sub });
    setSuggest([]);
    setActive(0);
  };

  // Pointer movement moves the highlight (see mention-nav.ts).
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggest.length > 0) {
      // While the list is open it owns Enter: confirming a suggestion closes the list, so the next
      // Enter posts.
      const k = classifyMentionKey(e);
      if (k.action !== "pass") {
        e.preventDefault();
        if (k.action === "move") setActive((i) => nextMentionIndex(i, suggest.length, k.delta));
        else if (k.action === "confirm") pick(suggest[Math.min(active, suggest.length - 1)]!);
        else setSuggest([]);
        return;
      }
    }
    // See classifyComposerKey (Enter posts, Shift-Enter breaks, IME confirmation does neither).
    if (classifyComposerKey(e).action !== "submit") return;
    e.preventDefault();
    void submit();
  };

  // onSubmit resolves false on failure (already reported), and the draft is kept in that case.
  const submit = async () => {
    if (!text.trim() || submitting) return;
    const { body, mentions } = toStoredMentions(text.trim(), picked.current);
    const ok = await onSubmit(body, mentions);
    if (!ok) return; // the draft (and any picked mentions) stays exactly as typed
    setText("");
    picked.current = new Map();
    setSuggest([]);
  };

  return (
    <div className="relative flex flex-col gap-2">
      <textarea
        className={textareaCls}
        data-testid="comment-input"
        value={text}
        placeholder={placeholder}
        onChange={(e) => void onChange(e.target.value)}
        onKeyDown={onKeyDown}
        aria-controls={suggest.length > 0 ? "mention-suggest" : undefined}
        aria-activedescendant={suggest.length > 0 ? `mention-option-${active}` : undefined}
      />
      {suggest.length > 0 && (
        <ul className={suggestCls} id="mention-suggest" data-testid="mention-suggest" role="listbox">
          {suggest.map((s, i) => (
            <li key={s.sub}>
              <button
                type="button"
                id={`mention-option-${i}`}
                role="option"
                aria-selected={i === active}
                className={i === active ? suggestBtnActive : suggestBtn}
                data-testid="mention-option"
                data-active={i === active ? "true" : "false"}
                onMouseMove={() => setActive(i)}
                onMouseDown={(e) => { e.preventDefault(); pick(s); }}
              >
                {memberLabel(s.sub, s.displayName, t("spaceMembers.unknownMember"))}
              </button>
            </li>
          ))}
        </ul>
      )}
      <Button variant="primary" size="sm" style={{ alignSelf: "flex-start" }} data-testid="comment-submit" disabled={!text.trim() || submitting} onClick={() => void submit()}>
        {t("commentsPanel.submit")}
      </Button>
    </div>
  );
}

// Thread tuning values, kept in one place.
const THREAD_COLLAPSE_THRESHOLD = 5; // collapse a thread with more than this many comments
const THREAD_COLLAPSE_KEEP = 3; // ...keeping the parent + this many latest replies
const LOAD_OLDER_SCROLL_PX = 48; // fetch the next-older page when the list is scrolled within this of the top

export function CommentsPanel({ pageId, canComment, anchorGetterRef, onClose, token }: { pageId: string; canComment: boolean; anchorGetterRef: MutableRefObject<AnchorGetter | null>; onClose: () => void; token?: string }) {
  const { t: tr, i18n } = useTranslation();
  const { token: sessionToken } = useSession();
  void anchorGetterRef; // page comments only, so the anchor ref is unused here
  // In a guest view `token` is the share token, so requests run as the guest. Members use the session.
  const authToken = token ?? sessionToken;
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, isError: loadError, refetch } = useComments(pageId, authToken);
  const { createThread, reply, remove } = useCommentMutations(pageId, authToken);

  // Reply target for the composer. null posts a new page comment.
  const [replyTo, setReplyTo] = useState<{ threadId: string; sub: string; body: string } | null>(null);
  // The comment awaiting delete confirmation.
  const [deletingComment, setDeletingComment] = useState<{ id: string; snippet: string } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set()); // threads the user expanded
  const listRef = useRef<HTMLDivElement | null>(null);
  const anchorHeight = useRef<number | null>(null); // scrollHeight snapshot for prepend anchoring

  // Pages are newest-first (page 0 = newest activity), and so are threads within a page. Reverse both
  // to get chat order: oldest at top, newest just above the composer.
  const pages = data?.pages;
  // Skeletons while the first page loads. A failed first page is excluded so it does not spin forever.
  const commentsLoading = pages === undefined && !loadError;
  const showSkeleton = useDelayedFlag(commentsLoading);
  const notViewable = !!pages && pages[0] === null; // first page 404/403: not viewable (no leak)
  const threads = pages ? [...pages].reverse().flatMap((p) => (p ? [...p.threads].reverse() : [])) : [];
  // Skip threads whose last comment was deleted.
  const visibleThreads = threads.filter((t) => t.comments.length > 0);
  const count = visibleThreads.reduce((n, t) => n + t.comments.length, 0);

  // After older comments are prepended, keep the viewport on the same comment. Otherwise stick to the
  // newest. `anchorHeight` is only set when fetching older pages.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (anchorHeight.current != null) { el.scrollTop += el.scrollHeight - anchorHeight.current; anchorHeight.current = null; }
    else el.scrollTop = el.scrollHeight;
  }, [count, visibleThreads.length]);
  // A retargeted reply whose thread vanished (deleted) falls back to a new page comment.
  useEffect(() => { if (replyTo && !threads.some((t) => t.id === replyTo.threadId)) setReplyTo(null); }, [threads, replyTo]);

  const loadOlder = () => {
    const el = listRef.current;
    if (!el || !hasNextPage || isFetchingNextPage) return;
    anchorHeight.current = el.scrollHeight; // snapshot before the prepend, for the layout-effect compensation
    void fetchNextPage();
  };
  const onScroll = () => { const el = listRef.current; if (el && el.scrollTop <= LOAD_OLDER_SCROLL_PX) loadOlder(); };

  // Render nothing if the page is not viewable (server returned null).
  if (notViewable) return null;

  const Stamp = ({ iso }: { iso: string }) => {
    const { rel, abs } = relTime(iso, i18n.language);
    return <time className="text-[0.75em] text-fg-dim" dateTime={iso} data-tip={abs} data-testid="comment-time">{rel}</time>;
  };
  const CommentRow = ({ c }: { c: (typeof visibleThreads)[number]["comments"][number] }) => (
    <div className="flex flex-col gap-0.5" data-testid="comment-item">
      <div className="flex items-center gap-1.5">
        <AuthorChip sub={c.authorSub} name={c.authorName} hasAvatar={c.authorHasAvatar} />
        <Stamp iso={c.createdAt} />
        {c.canModify && (
          <button type="button" className="ml-auto cursor-pointer border-0 bg-transparent p-0 text-[0.8em] text-[var(--danger)] opacity-80 hover:underline hover:opacity-100" data-testid="comment-delete" onClick={() => setDeletingComment({ id: c.id, snippet: commentSnippet(withMentionNames(c.body, c.mentionNames)) })}>{tr("commentsPanel.delete")}</button>
        )}
      </div>
      <CommentBody body={c.body} mentionNames={c.mentionNames} />
    </div>
  );

  return (
    <RightPanel testId="comments-panel" title={tr("page.comments")} onClose={onClose}>
      {/* Scrolling thread list above a composer pinned to the panel bottom. */}
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <div ref={listRef} onScroll={onScroll} className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto" data-testid="comment-list">
          {/* Scrolling to the top also loads older comments. */}
          {hasNextPage && (
            <button type="button" className="shrink-0 cursor-pointer rounded border-0 bg-transparent py-1 text-center text-[0.8em] text-fg-dim hover:text-foreground hover:underline disabled:opacity-60" data-testid="comment-load-older" disabled={isFetchingNextPage} onClick={loadOlder}>
              {tr("commentsPanel.loadOlder")}
            </button>
          )}
          {commentsLoading && showSkeleton && <PanelRowsSkeleton testid="comments-skeleton" />}
          {loadError && pages === undefined && <LoadFailed testId="comments-failed" onRetry={() => { void refetch(); }} />}
          {!commentsLoading && !loadError && !hasNextPage && visibleThreads.length === 0 && <p className={hint}>{tr("commentsPanel.empty")}</p>}
          {visibleThreads.map((t) => {
            // Long threads fold the middle replies behind a "n replies" button.
            const cs = t.comments;
            const collapsed = cs.length > THREAD_COLLAPSE_THRESHOLD && !expanded.has(t.id);
            const tail = collapsed ? cs.slice(cs.length - THREAD_COLLAPSE_KEEP) : cs.slice(1);
            const hidden = collapsed ? cs.length - 1 - THREAD_COLLAPSE_KEEP : 0;
            return (
              <div key={t.id} className="flex flex-col gap-2 rounded-lg border border-border bg-background px-3 py-2" data-testid="comment-thread">
                <CommentRow c={cs[0]!} />
                {collapsed && (
                  <button type="button" className="self-start cursor-pointer border-0 bg-transparent p-0 text-[0.8em] text-fg-dim hover:text-foreground hover:underline" data-testid="show-replies" onClick={() => setExpanded((s) => new Set(s).add(t.id))}>
                    {tr("commentsPanel.showReplies", { count: hidden })}
                  </button>
                )}
                {tail.map((c) => <CommentRow key={c.id} c={c} />)}
                {canComment && (
                  <button type="button" className="self-start cursor-pointer border-0 bg-transparent p-0 text-[0.8em] text-[var(--accent)] opacity-90 hover:underline hover:opacity-100" data-testid="comment-reply" onClick={() => setReplyTo({ threadId: t.id, sub: cs[0]?.authorSub ?? "", body: withMentionNames(cs[0]?.body ?? "", cs[0]?.mentionNames) })}>
                    {tr("commentsPanel.reply")}
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {!canComment && (
          // Explain why the composer is missing, since edit access does not imply comment access.
          <div className="flex-none -mx-3 -mb-3 border-t border-border bg-panel px-3 pb-3 pt-2 text-[0.8em] text-fg-dim" data-testid="comment-composer-readonly">
            {tr("commentsPanel.readOnlyReason")}
          </div>
        )}
        {canComment && (
          // Negative margins cancel the RightPanel padding so the bar reaches the bottom edge.
          <div className="flex-none -mx-3 -mb-3 flex flex-col gap-2 border-t border-border bg-panel px-3 pb-3 pt-2" data-testid="comment-composer">
            {replyTo && (
              <div className="flex items-center gap-1.5 text-[0.8em] text-fg-dim" data-testid="reply-banner">
                <span>{tr("commentsPanel.replyingTo")}</span>
                <AuthorChip sub={replyTo.sub} />
                {/* Italic, because quote marks differ by locale. */}
                {replyTo.body && <span className="min-w-0 flex-1 truncate italic opacity-80" data-testid="reply-preview">{replyTo.body}</span>}
                <button type="button" className="ml-auto cursor-pointer border-0 bg-transparent p-0 text-[0.8em] text-fg-dim hover:text-foreground hover:underline" data-testid="reply-cancel" onClick={() => setReplyTo(null)}>{tr("common.cancel")}</button>
              </div>
            )}
            <Composer
              key={replyTo?.threadId ?? "new"}
              pageId={pageId}
              token={authToken}
              placeholder={replyTo ? tr("commentsPanel.reply") : tr("commentsPanel.pagePlaceholder")}
              submitting={replyTo ? reply.isPending : createThread.isPending}
              // Resolving false on a failed post tells Composer.submit to keep the draft.
              onSubmit={async (body, mentions) => {
                try {
                  if (replyTo) { await reply.mutateAsync({ threadId: replyTo.threadId, body, mentions }); setReplyTo(null); }
                  else await createThread.mutateAsync({ body, kind: "page", mentions });
                  return true;
                } catch {
                  notify.error(tr("toast.actionFailed"));
                  return false;
                }
              }}
            />
          </div>
        )}
      </div>
      <ConfirmDialog
        open={deletingComment !== null}
        title={tr("commentsPanel.deleteTitle")}
        message={deletingComment ? tr("commentsPanel.deleteConfirm", { snippet: deletingComment.snippet }) : ""}
        confirmLabel={tr("common.deleteAction")}
        confirmTestId="comment-delete-confirm"
        onClose={() => setDeletingComment(null)}
        onConfirm={() => {
          if (deletingComment) remove.mutate(deletingComment.id, { onError: () => notify.error(tr("toast.actionFailed")) });
          setDeletingComment(null);
        }}
      />
    </RightPanel>
  );
}

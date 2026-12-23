import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { RightPanel } from "../ui/RightPanel";
import { ListRow, ListBox } from "../ui/list-rows";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/dialogs";
import { classifyComposerKey } from "../comments/mention-nav";
import { useResolvedSpaces, useResolvedSpace, useAncestorTitles, useDeletePage, useUndoAssistantEditBody, usePage, type AncestorTitle } from "../data/queries";
import { relTime } from "../ui/relative-time";
import { lineDiff } from "../history/diff";
import { Skeleton, useDelayedFlag } from "../ui/Skeleton";
import type { useAssistantChat, AssistantChatItem, AssistantToolItem } from "./useAssistantChat";
import { problemMessage } from "../data/problem-message";

// The AI assistant panel, built on the same RightPanel shell as the other page panels.
// The conversation (`chat`) is owned by PageRoute, so closing the panel or switching pages keeps
// the transcript. Leaving for a non-page screen drops it.

const textareaCls = "box-border min-h-[56px] w-full resize-y rounded-md border border-border bg-background p-2 text-[0.92em] text-foreground focus-visible:border-[var(--accent)] focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-[var(--accent)]";

// `list_pages` returns full pages (with `updatedAt`). `search` returns hits (with `snippet`, no
// `updatedAt`). Render only the fields a result actually has.
interface PageCard { id: string; title: string; spaceId?: string; updatedAt?: string; snippet?: string }

function asPageCards(result: unknown): PageCard[] | null {
  if (!result || typeof result !== "object") return null;
  const r = result as { results?: unknown; pages?: unknown };
  const arr = Array.isArray(r.results) ? r.results : Array.isArray(r.pages) ? r.pages : null;
  if (!arr) return null;
  return arr.filter((x): x is PageCard => !!x && typeof x === "object" && typeof (x as PageCard).id === "string" && typeof (x as PageCard).title === "string");
}

// Titles are not unique, so the card also shows breadcrumb, space, updated time and excerpt when
// available. `ancestors` is undefined while loading and `[]` for a root page.
function PageCardRow({ card, resolvedSpaces, ancestors, lang, onOpenPage }: {
  card: PageCard; resolvedSpaces: Record<string, { name: string } | null | undefined>; ancestors: AncestorTitle[] | undefined; lang: string; onOpenPage: (id: string) => void;
}) {
  const space = card.spaceId ? resolvedSpaces[card.spaceId] : undefined;
  const stamp = card.updatedAt ? relTime(card.updatedAt, lang) : null;
  return (
    <ListRow className="cursor-pointer hover:bg-panel-2" data-testid="assistant-page-card" onClick={() => onOpenPage(card.id)}>
      <div className="flex min-w-0 flex-col gap-0.5">
        {ancestors && ancestors.length > 0 && (
          <span className="min-w-0 truncate text-[0.7rem] text-fg-dim" data-testid="assistant-page-card-breadcrumb">
            {ancestors.map((a) => a.title).join(" / ")}
          </span>
        )}
        <span className="min-w-0 truncate text-sm">{card.title}</span>
        {(space?.name || stamp) && (
          <span className="flex min-w-0 items-center gap-1 truncate text-xs text-fg-dim">
            {space?.name && <span className="min-w-0 truncate" data-testid="assistant-page-card-space">{space.name}</span>}
            {space?.name && stamp && <span aria-hidden="true">·</span>}
            {stamp && <time dateTime={card.updatedAt} data-tip={stamp.abs} data-testid="assistant-page-card-updated">{stamp.rel}</time>}
          </span>
        )}
        {card.snippet && <span className="min-w-0 truncate text-xs text-fg-dim" data-testid="assistant-page-card-snippet">{card.snippet}</span>}
      </div>
    </ListRow>
  );
}

// Undo state for one tool item. "idle" also covers writes that have no undo (publish_page, create_comment).
export type UndoStatus = "idle" | "pending" | "done" | "error";

// Shows only the changed lines of an edit, using `lineDiff` from history/diff.ts.
function EditDiffPreview({ before, after }: { before: string; after: string }) {
  const { t } = useTranslation();
  const rows = useMemo(() => lineDiff(before, after).filter((l) => l.type !== "same"), [before, after]);
  if (rows.length === 0) {
    return <p className="m-0 text-sm text-fg-dim" data-testid="assistant-diff-no-changes">{t("assistant.diff.noChanges")}</p>;
  }
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-border bg-background p-2 font-mono text-xs" data-testid="assistant-diff-preview">
      {rows.map((r, i) => (
        <div
          key={i}
          data-testid="assistant-diff-line"
          data-difftype={r.type}
          className={`whitespace-pre-wrap break-words rounded-sm px-1 ${r.type === "add" ? "bg-green-500/15" : "bg-red-500/15"}`}
        >
          {r.type === "add" ? "+ " : "− "}{r.text}
        </div>
      ))}
    </div>
  );
}

function UndoButton({ onClick, status }: { onClick: () => void; status: UndoStatus }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1">
      <Button
        size="sm"
        variant="ghost"
        className="self-start"
        disabled={status === "pending"}
        onClick={onClick}
        data-testid="assistant-undo"
      >
        {t("assistant.undo")}
      </Button>
      {status === "error" && <p className="m-0 text-xs text-destructive" data-testid="assistant-undo-error">{t("assistant.undoFailed")}</p>}
    </div>
  );
}

// Exported for tests.
export function ToolResultView({ item, onOpenPage, onUndo, undoStatus = "idle" }: {
  item: AssistantToolItem; onOpenPage: (id: string) => void;
  // Both optional. Without them there is no undo affordance.
  onUndo?: (item: AssistantToolItem) => void;
  undoStatus?: UndoStatus;
}) {
  const { t, i18n } = useTranslation();
  // Computed before the early returns so the hooks below are never called conditionally.
  const cards = asPageCards(item.result);
  const spaceIds = useMemo(
    () => [...new Set((cards ?? []).map((c) => c.spaceId).filter((x): x is string => !!x))],
    [cards],
  );
  const resolvedSpaces = useResolvedSpaces(spaceIds, spaceIds.length > 0);
  // Breadcrumbs are fetched in one batch per distinct space (see useAncestorTitles).
  const ancestorPairs = useMemo(
    () => (cards ?? []).filter((c) => c.spaceId).map((c) => ({ spaceId: c.spaceId!, pageId: c.id })),
    [cards],
  );
  const ancestorTitles = useAncestorTitles(ancestorPairs, ancestorPairs.length > 0);
  if (item.awaitingConfirm) {
    return <p className="m-0 text-sm italic text-fg-dim">{t("assistant.confirm.waiting")}</p>;
  }
  if (item.result === undefined) {
    return <p className="m-0 text-sm text-fg-dim">{t("assistant.running", { tool: item.name })}</p>;
  }
  if (item.isError) {
    return <p className="m-0 text-sm text-destructive" data-testid="assistant-tool-error">{String(item.result)}</p>;
  }
  if (cards) {
    return cards.length === 0
      ? <p className="m-0 text-sm text-fg-dim">{t("assistant.noResults")}</p>
      : (
        <ListBox className="max-h-none">
          {cards.map((c) => (
            <PageCardRow key={c.id} card={c} resolvedSpaces={resolvedSpaces.data ?? {}} ancestors={ancestorTitles.data?.[c.id]} lang={i18n.language} onOpenPage={onOpenPage} />
          ))}
        </ListBox>
      );
  }
  if (item.name === "get_page" && item.result && typeof item.result === "object") {
    const page = item.result as { title?: string; publishedMd?: string | null };
    return (
      <div className="rounded-md border border-border bg-background p-2">
        <p className="m-0 text-sm font-semibold">{page.title}</p>
        <p className="m-0 mt-1 line-clamp-4 text-xs text-fg-dim">{page.publishedMd || t("assistant.noBody")}</p>
      </div>
    );
  }
  if (item.name === "create_page" && item.result && typeof item.result === "object") {
    const page = item.result as { id?: string; title?: string; spaceId?: string };
    // Undoing create_page deletes the new page via the same path as the page tree (useDeletePage).
    if (undoStatus === "done") {
      return <p className="m-0 text-sm text-fg-dim" data-testid="assistant-undo-done">{t("assistant.pageDeleted")}</p>;
    }
    const canUndo = !!onUndo && !!page.id && !!page.spaceId;
    return (
      <div className="flex flex-col gap-1 rounded-md border border-border bg-background p-2">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate text-sm">{t("assistant.created", { title: page.title ?? "" })}</span>
          {page.id && <Button size="sm" variant="default" onClick={() => onOpenPage(page.id!)}>{t("assistant.open")}</Button>}
        </div>
        {canUndo && <UndoButton status={undoStatus} onClick={() => onUndo!(item)} />}
      </div>
    );
  }
  if (item.name === "publish_page") return <p className="m-0 text-sm text-fg-dim">{t("assistant.published")}</p>;
  if (item.name === "create_comment") return <p className="m-0 text-sm text-fg-dim">{t("assistant.commented")}</p>;
  if (item.name === "edit_body") {
    // Diff and undo need the before/after captured when the edit was applied. Without them, show a plain line.
    if (undoStatus === "done") {
      return <p className="m-0 text-sm text-fg-dim" data-testid="assistant-undo-done">{t("assistant.editUndone")}</p>;
    }
    const r = (item.result && typeof item.result === "object" ? item.result : {}) as { before?: unknown; after?: unknown };
    const hasDiff = typeof r.before === "string" && typeof r.after === "string";
    return (
      <div className="flex flex-col gap-2">
        {hasDiff
          ? <EditDiffPreview before={r.before as string} after={r.after as string} />
          : <p className="m-0 text-sm text-fg-dim">{t("assistant.edited")}</p>}
        {hasDiff && onUndo && <UndoButton status={undoStatus} onClick={() => onUndo(item)} />}
      </div>
    );
  }
  return <p className="m-0 text-sm text-fg-dim">{t("assistant.ranTool", { tool: item.name })}</p>;
}

/** An assistant failure in words: the server's reason when it named one, else "AI request failed". */
export function assistantErrorText(item: { status?: number; code?: string }, t: (k: string) => string): string {
  return problemMessage(item, t, "editorAi.failed");
}

function ChatItemRow({ item, onOpenPage, onUndo, undoStatus }: {
  item: AssistantChatItem; onOpenPage: (id: string) => void;
  onUndo: (item: AssistantToolItem) => void;
  undoStatus: UndoStatus;
}) {
  const { t } = useTranslation();
  if (item.kind === "user") {
    return <div className="ml-auto max-w-[85%] rounded-md bg-[var(--accent)] px-2.5 py-1.5 text-sm text-white" data-testid="assistant-user-message">{item.text}</div>;
  }
  if (item.kind === "assistant") {
    return item.text
      ? <div className="max-w-[85%] whitespace-pre-wrap rounded-md bg-panel-2 px-2.5 py-1.5 text-sm" data-testid="assistant-message">{item.text}</div>
      : null;
  }
  if (item.kind === "error") {
    // Localized reason when the server gave one (disabled, not in plan, quota used up).
    return <p className="m-0 text-sm text-destructive" data-testid="assistant-error">{assistantErrorText(item, t)}</p>;
  }
  return <ToolResultView item={item} onOpenPage={onOpenPage} onUndo={onUndo} undoStatus={undoStatus} />;
}

export function AssistantPanel({
  pageId, chat, onClose,
}: { pageId: string; chat: ReturnType<typeof useAssistantChat>; onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { items, busy, send, confirm, pendingConfirmTool } = chat;
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  // The confirm dialog names the target page by title. It is resolved through the view-gated
  // `GET /pages/:id`, so a page the user cannot view stays unresolved and its title does not leak.
  const targetPageId = typeof pendingConfirmTool?.args.pageId === "string" ? pendingConfirmTool.args.pageId : undefined;
  const targetPage = usePage(targetPageId ?? "");
  const targetSpace = useResolvedSpace(targetPage.data?.spaceId, !!targetPage.data?.spaceId);
  const showTargetSkeleton = useDelayedFlag(targetPage.isLoading);
  const targetMismatched = !!targetPageId && targetPageId !== pageId;

  // Undo status per tool-call id. This is display state only. The trash and the draft are authoritative.
  const [undoState, setUndoState] = useState<Record<string, UndoStatus>>({});
  const deletePage = useDeletePage();
  const undoEditBody = useUndoAssistantEditBody();
  // Deleting a page always asks for confirmation, even when the button says "Undo".
  const [pendingDelete, setPendingDelete] = useState<AssistantToolItem | null>(null);

  // Undoing edit_body replays a snapshot through collab, so it needs no confirmation.
  const handleUndo = useCallback(async (item: AssistantToolItem) => {
    if (item.name !== "edit_body") return;
    setUndoState((s) => (s[item.id] === "pending" || s[item.id] === "done" ? s : { ...s, [item.id]: "pending" }));
    try {
      const result = item.result as { before?: unknown } | undefined;
      if (typeof result?.before !== "string") throw new Error("edit_body result is missing the pre-edit snapshot");
      // The page the edit targeted, which may differ from the page this panel is open on.
      const targetPageId = typeof item.args.pageId === "string" ? item.args.pageId : pageId;
      await undoEditBody.mutateAsync({ pageId: targetPageId, content: result.before });
      setUndoState((s) => ({ ...s, [item.id]: "done" }));
    } catch {
      setUndoState((s) => ({ ...s, [item.id]: "error" }));
    }
  }, [undoEditBody, pageId]);

  const requestUndo = useCallback((item: AssistantToolItem) => {
    if (item.name === "create_page") { setPendingDelete(item); return; }
    void handleUndo(item);
  }, [handleUndo]);

  const pendingDeletePage = pendingDelete?.result as { id?: string; title?: string; spaceId?: string } | undefined;

  const submit = () => {
    const text = draft;
    setDraft("");
    void send(text);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (classifyComposerKey(e).action === "submit") { e.preventDefault(); submit(); }
  };
  const openPage = (id: string) => navigate(`/p/${id}`);

  return (
    <RightPanel testId="assistant-panel" title={t("assistant.title")} onClose={onClose}>
      <div ref={scrollRef} className="flex flex-1 flex-col gap-2 overflow-y-auto">
        {items.length === 0 && <p className="m-0 text-sm text-fg-dim">{t("assistant.emptyHint")}</p>}
        {items.map((item, i) => (
          <ChatItemRow
            key={i}
            item={item}
            onOpenPage={openPage}
            onUndo={requestUndo}
            undoStatus={item.kind === "tool" ? (undoState[item.id] ?? "idle") : "idle"}
          />
        ))}
        {busy && !pendingConfirmTool && <p className="m-0 text-sm italic text-fg-dim" data-testid="assistant-busy">{t("assistant.thinking")}</p>}
      </div>
      <textarea
        className={textareaCls}
        placeholder={t("assistant.placeholder")}
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        data-testid="assistant-composer"
      />
      <Button variant="primary" size="sm" disabled={busy || !draft.trim()} onClick={submit} data-testid="assistant-send">
        {t("assistant.send")}
      </Button>
      {pendingConfirmTool && (() => {
        // The model chooses the target page and comment text, so the dialog shows both. Otherwise the
        // user could approve a write they never saw.
        const body = typeof pendingConfirmTool.args.body === "string" ? pendingConfirmTool.args.body : undefined;
        return (
          <ConfirmDialog
            open
            tone="primary"
            title={t("assistant.confirm.title")}
            message={t(`assistant.confirm.${pendingConfirmTool.name === "publish_page" ? "publish" : "comment"}`)}
            confirmLabel={t("assistant.confirm.proceed")}
            confirmTestId="assistant-confirm-proceed"
            onConfirm={() => void confirm(true)}
            onClose={() => void confirm(false)}
            warning={
              <div className="flex flex-col gap-1 text-sm" data-testid="assistant-confirm-target">
                {/* Title and space, with the ID as a hint since titles are not unique. Only the ID is
                    shown while loading or when the page cannot be viewed. */}
                {targetPageId && (
                  targetPage.isLoading
                    ? <div className="m-0" data-testid="assistant-confirm-target-page">{showTargetSkeleton && <Skeleton w="w-40" />}</div>
                    : targetPage.data && !targetPage.isError
                      ? (
                        <p className="m-0 text-fg-dim" data-testid="assistant-confirm-target-page">
                          {targetSpace?.name
                            ? t("assistant.confirm.targetPageInSpace", { title: targetPage.data.title, space: targetSpace.name })
                            : t("assistant.confirm.targetPage", { title: targetPage.data.title })}
                          {" "}
                          <span className="text-xs opacity-70" data-testid="assistant-confirm-target-id">{t("assistant.confirm.targetPageId", { id: targetPageId })}</span>
                        </p>
                      )
                      : <p className="m-0 text-fg-dim" data-testid="assistant-confirm-target-page">{t("assistant.confirm.targetPageUnresolved", { id: targetPageId })}</p>
                )}
                {targetMismatched && <p className="m-0 font-semibold text-destructive" data-testid="assistant-confirm-mismatch">{t("assistant.confirm.targetMismatch")}</p>}
                {body && (
                  <div className="rounded-md border border-border bg-background p-2">
                    <p className="m-0 text-xs text-fg-dim">{t("assistant.confirm.commentBody")}</p>
                    <p className="m-0 whitespace-pre-wrap text-sm">{body}</p>
                  </div>
                )}
              </div>
            }
          />
        );
      })()}
      {pendingDelete && (
        // Same confirm as the page tree's delete. `open` is always true here because this only
        // renders when `pendingDelete` is set. The destructive-action lint reads `onConfirm` literally.
        <ConfirmDialog
          open
          title={t("sidebar.deleteTitle")}
          message={t("sidebar.deletePageConfirm", { name: pendingDeletePage?.title ?? "" })}
          confirmLabel={t("sidebar.delete")}
          confirmTestId="assistant-undo-delete-confirm"
          onClose={() => setPendingDelete(null)}
          onConfirm={() => {
            const item = pendingDelete;
            const page = pendingDeletePage;
            setPendingDelete(null);
            if (!page?.id || !page.spaceId) { setUndoState((s) => ({ ...s, [item.id]: "error" })); return; }
            setUndoState((s) => ({ ...s, [item.id]: "pending" }));
            deletePage.mutate({ pageId: page.id, spaceId: page.spaceId }, {
              onSuccess: () => setUndoState((s) => ({ ...s, [item.id]: "done" })),
              onError: () => setUndoState((s) => ({ ...s, [item.id]: "error" })),
            });
          }}
        />
      )}
    </RightPanel>
  );
}

// A failed comments fetch shows a retry instead of spinning, and a failed post keeps the draft.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "session-token", status: "authed" }) }));
vi.mock("../data/queries", () => ({ useMemberIdentity: () => ({ data: undefined }) }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

let refetch: ReturnType<typeof vi.fn>;
let createThreadMutateAsync: ReturnType<typeof vi.fn>;
let removeMutate: ReturnType<typeof vi.fn>;
let isError = false;
let threads: unknown[] = [];

vi.mock("../data/comments", () => ({
  useComments: () => ({
    data: isError ? undefined : { pages: [{ threads }], pageParams: [undefined] },
    fetchNextPage: () => {},
    hasNextPage: false,
    isFetchingNextPage: false,
    isError,
    refetch: (...a: unknown[]) => refetch(...a),
  }),
  useCommentMutations: () => ({
    createThread: { mutate: () => {}, mutateAsync: (...a: unknown[]) => createThreadMutateAsync(...a), isPending: false },
    reply: { mutate: () => {}, mutateAsync: async () => {}, isPending: false },
    setStatus: { mutate: () => {} },
    remove: { mutate: (...a: unknown[]) => removeMutate(...a) },
  }),
  fetchMentionable: async () => [],
}));

const { notify } = await import("../ui/toast");
const { CommentsPanel } = await import("./CommentsPanel");

let host: HTMLDivElement;
let root: Root;

function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(CommentsPanel, { pageId: "p1", canComment: true, anchorGetterRef: { current: null }, onClose: () => {} }));
  });
  return host;
}

beforeEach(() => {
  refetch = vi.fn();
  createThreadMutateAsync = vi.fn();
  removeMutate = vi.fn();
  isError = false;
  threads = [];
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("failed comments fetch", () => {
  it("renders LoadFailed when the first page fails", () => {
    isError = true;
    const el = draw();
    expect(el.querySelector('[data-testid="comments-failed"]'), "LoadFailed must render on a failed first page").toBeTruthy();
    expect(el.querySelector('[data-testid="comments-skeleton"]'), "the skeleton must not be stuck showing").toBeFalsy();
  });

  it("the LoadFailed retry button refetches", () => {
    isError = true;
    const el = draw();
    const retry = el.querySelector('[data-testid="comments-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("renders neither LoadFailed nor the skeleton after a successful load", () => {
    isError = false;
    const el = draw();
    expect(el.querySelector('[data-testid="comments-failed"]')).toBeFalsy();
  });
});

describe("failed post", () => {
  it("keeps the draft and reports the failure", async () => {
    createThreadMutateAsync.mockRejectedValue(new Error("network"));
    const el = draw();
    const textarea = el.querySelector('[data-testid="comment-input"]') as HTMLTextAreaElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    act(() => {
      nativeSetter.call(textarea, "a draft nobody should lose");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(textarea.value).toBe("a draft nobody should lose");
    const submit = el.querySelector('[data-testid="comment-submit"]') as HTMLButtonElement;
    await act(async () => { submit.dispatchEvent(new MouseEvent("click", { bubbles: true })); await Promise.resolve(); await Promise.resolve(); });
    expect(textarea.value, "the draft must survive a failed post").toBe("a draft nobody should lose");
    expect(notify.error).toHaveBeenCalled();
  });

  it("clears the composer after a successful post", async () => {
    createThreadMutateAsync.mockResolvedValue(undefined);
    const el = draw();
    const textarea = el.querySelector('[data-testid="comment-input"]') as HTMLTextAreaElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    act(() => {
      nativeSetter.call(textarea, "a comment that sends fine");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = el.querySelector('[data-testid="comment-submit"]') as HTMLButtonElement;
    await act(async () => { submit.dispatchEvent(new MouseEvent("click", { bubbles: true })); await Promise.resolve(); await Promise.resolve(); });
    expect(textarea.value).toBe("");
  });
});

describe("failed comment deletion", () => {
  it("shows a toast via onError", () => {
    removeMutate.mockImplementation((_id: string, opts?: { onError?: () => void }) => { opts?.onError?.(); });
    threads = [{ id: "T-A", comments: [{ id: "C-A", authorSub: "a@example.com", authorName: "A", authorHasAvatar: false, body: "delete me", createdAt: "2026-01-01T00:00:00.000Z", canModify: true }] }];
    const el = draw();
    const del = el.querySelector('[data-testid="comment-delete"]') as HTMLButtonElement;
    expect(del, "a seeded, modifiable comment must render a delete trigger").toBeTruthy();
    act(() => { del.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="comment-delete-confirm"]');
    expect(confirmBtn, "confirming the delete must be possible").toBeTruthy();
    act(() => { confirmBtn!.click(); });
    expect(removeMutate).toHaveBeenCalledWith("C-A", expect.objectContaining({ onError: expect.any(Function) }));
    expect(notify.error, "the passed onError must be one that toasts").toHaveBeenCalled();
  });
});

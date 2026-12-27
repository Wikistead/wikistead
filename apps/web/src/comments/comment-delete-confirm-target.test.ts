// @vitest-environment happy-dom
// The comment delete confirm quotes the clicked comment and deletes only that one.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import en from "../i18n/locales/en.json";

// Minimal interpolator over the shipped en.json.
type Tree = { [k: string]: string | Tree };
function lookup(key: string): string {
  const parts = key.split(".");
  let v: string | Tree = en as Tree;
  for (const p of parts) {
    if (typeof v === "string" || !(p in v)) return key;
    v = v[p];
  }
  return typeof v === "string" ? v : key;
}
function t(key: string, params?: Record<string, string>): string {
  const raw = lookup(key);
  if (!params) return raw;
  return raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) => params[k] ?? "");
}

vi.mock("react-i18next", () => ({ initReactI18next: { type: "3rdParty", init: () => {} }, useTranslation: () => ({ t, i18n: { language: "en" } }) }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "session-token", status: "authed" }) }));
vi.mock("../data/queries", () => ({ useMemberIdentity: () => ({ data: undefined }) })); // AuthorChip's resolver, unused (server-resolved names)
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const removeCalls: string[] = [];

const COMMENT_A = {
  id: "C-ALICE",
  authorSub: "alice@example.com",
  authorName: "Alice",
  authorHasAvatar: false,
  body: "Great write-up, thanks all",
  createdAt: "2026-01-01T00:00:00.000Z",
  canModify: true,
};
const COMMENT_B = {
  id: "C-BOB",
  authorSub: "bob@example.com",
  authorName: "Bob",
  authorHasAvatar: false,
  body: "I disagree with this approach",
  createdAt: "2026-01-02T00:00:00.000Z",
  canModify: true,
};

vi.mock("../data/comments", () => ({
  useComments: () => ({
    data: { pages: [{ threads: [{ id: "T-A", comments: [COMMENT_A] }, { id: "T-B", comments: [COMMENT_B] }] }], pageParams: [undefined] },
    fetchNextPage: () => {},
    hasNextPage: false,
    isFetchingNextPage: false,
    isError: false,
    refetch: () => {},
  }),
  useCommentMutations: () => ({
    createThread: { mutate: () => {}, mutateAsync: async () => {}, isPending: false },
    reply: { mutate: () => {}, mutateAsync: async () => {}, isPending: false },
    setStatus: { mutate: () => {} },
    remove: { mutate: (id: string) => { removeCalls.push(id); } },
  }),
  fetchMentionable: async () => [],
}));

const { CommentsPanel } = await import("./CommentsPanel");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  removeCalls.length = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
});

describe("the comment delete confirm names the specific comment", () => {
  it("names the clicked comment and deletes only that one", () => {
    act(() => {
      root = createRoot(host);
      root.render(createElement(CommentsPanel, {
        pageId: "p1",
        canComment: false,
        anchorGetterRef: { current: null },
        onClose: () => {},
      }));
    });

    // CommentRow is defined inside CommentsPanel, so rows remount on every render. Re-query before each use.
    const findDeleteButton = (needle: string): HTMLButtonElement => {
      const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="comment-delete"]'));
      const match = buttons.find((b) => b.closest('[data-testid="comment-item"]')?.textContent?.includes(needle));
      expect(match, `a delete button for a comment containing "${needle}"`).toBeDefined();
      return match!;
    };
    expect(host.querySelectorAll('[data-testid="comment-delete"]').length, "both comments must render a delete trigger").toBe(2);

    // ConfirmDialog portals into document.body.
    act(() => { findDeleteButton("Great write-up").click(); });
    let message = document.body.querySelector<HTMLElement>('[data-testid="confirm-message"]')?.textContent ?? "";
    expect(message, "must name Alice's comment body").toContain("Great write-up, thanks all");
    expect(message, "must not accidentally name Bob's comment").not.toContain("I disagree with this approach");

    // Clicking Bob's comment while Alice's confirm is open retargets it.
    act(() => { findDeleteButton("I disagree").click(); });
    message = document.body.querySelector<HTMLElement>('[data-testid="confirm-message"]')?.textContent ?? "";
    expect(message, "must name Bob's comment body once his delete button was clicked").toContain("I disagree with this approach");
    expect(message, "must no longer read as Alice's comment").not.toContain("Great write-up, thanks all");

    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="comment-delete-confirm"]');
    act(() => { confirmBtn!.click(); });
    expect(removeCalls, "the mutation must target the comment whose delete button was clicked, not the other one").toEqual(["C-BOB"]);
  });
});

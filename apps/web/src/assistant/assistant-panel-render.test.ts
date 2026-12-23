// @vitest-environment happy-dom
// Renders the whole AssistantPanel to check that undoing create_page asks for confirmation first.
// ConfirmDialog is real and portals into `document.body`, so dialog queries use the body.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { AssistantToolItem, useAssistantChat } from "./useAssistantChat";

vi.mock("react-router-dom", () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    // Generic interpolation, since the whole panel tree renders through this mock.
    t: (k: string, opts?: Record<string, unknown>) =>
      opts ? `${k}:${Object.values(opts).map(String).join(",")}` : k,
  }),
}));
const deletePageMutate = vi.fn();
vi.mock("../data/queries", () => ({
  useResolvedSpaces: () => ({ data: {} }),
  useAncestorTitles: () => ({ data: {} }),
  useDeletePage: () => ({ mutate: deletePageMutate }),
  useUndoAssistantEditBody: () => ({ mutateAsync: vi.fn() }),
  // Unused here (no pending confirm), but AssistantPanel always calls them.
  usePage: () => ({ data: undefined, isLoading: false, isError: false }),
  useResolvedSpace: () => undefined,
}));

const { AssistantPanel } = await import("./AssistantPanel");

function render<P extends object>(el: (props: P) => ReactElement, props: P): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(el, props)); });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}
function click(el: Element | null): void {
  act(() => { (el as HTMLButtonElement).click(); });
}

const createPageItem = (result: unknown): AssistantToolItem =>
  ({ kind: "tool", id: "t1", name: "create_page", args: { spaceId: "sp-1" }, awaitingConfirm: false, result });

function emptyChat(items: AssistantToolItem[]): ReturnType<typeof useAssistantChat> {
  return { items, busy: false, send: vi.fn(), confirm: vi.fn(), pendingConfirmTool: null };
}

afterEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("AssistantPanel create_page undo", () => {
  it("opens the confirm dialog without deleting yet", () => {
    const item = createPageItem({ id: "new-1", title: "New Page", spaceId: "sp-1" });
    const { unmount } = render(AssistantPanel, { pageId: "p1", chat: emptyChat([item]), onClose: vi.fn() });

    expect(document.body.querySelector('[data-testid="confirm-dialog"]'), "no dialog before Undo is clicked").toBeNull();
    click(document.body.querySelector('[data-testid="assistant-undo"]'));

    expect(document.body.querySelector('[data-testid="confirm-dialog"]'), "Undo must open the confirm dialog").not.toBeNull();
    expect(document.body.querySelector('[data-testid="assistant-undo-delete-confirm"]'), "the confirm button itself must be present").not.toBeNull();
    expect(deletePageMutate, "the delete must not fire before the user confirms").not.toHaveBeenCalled();
    unmount();
  });

  it("deletes the created page after confirmation", () => {
    const item = createPageItem({ id: "new-1", title: "New Page", spaceId: "sp-1" });
    const { unmount } = render(AssistantPanel, { pageId: "p1", chat: emptyChat([item]), onClose: vi.fn() });

    click(document.body.querySelector('[data-testid="assistant-undo"]'));
    click(document.body.querySelector('[data-testid="assistant-undo-delete-confirm"]'));

    expect(deletePageMutate).toHaveBeenCalledTimes(1);
    expect(deletePageMutate.mock.calls[0]?.[0]).toEqual({ pageId: "new-1", spaceId: "sp-1" });
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    unmount();
  });

  it("does not delete when the dialog is cancelled", () => {
    const item = createPageItem({ id: "new-1", title: "New Page", spaceId: "sp-1" });
    const { unmount } = render(AssistantPanel, { pageId: "p1", chat: emptyChat([item]), onClose: vi.fn() });

    click(document.body.querySelector('[data-testid="assistant-undo"]'));
    const cancelBtn = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "common.cancel");
    expect(cancelBtn, "a Cancel control must exist in the confirm dialog").toBeTruthy();
    click(cancelBtn ?? null);

    expect(deletePageMutate, "Cancel must never delete").not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]'), "Cancel must close the dialog").toBeNull();
    unmount();
  });

});

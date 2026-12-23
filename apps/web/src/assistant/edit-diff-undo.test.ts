// @vitest-environment happy-dom
// ToolResultView: the edit_body diff preview and undo for edit_body and create_page.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { AssistantToolItem } from "./useAssistantChat";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, opts?: Record<string, unknown>) => (opts?.title !== undefined ? `${k}:${opts.title as string}` : k),
    i18n: { language: "en" },
  }),
}));
vi.mock("../data/queries", () => ({
  useResolvedSpaces: () => ({ data: {} }),
  useAncestorTitles: () => ({ data: {} }),
}));

const { ToolResultView } = await import("./AssistantPanel");

function render<P extends object>(el: (props: P) => ReactElement, props: P): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(el, props)); });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

afterEach(() => vi.restoreAllMocks());

const editBodyItem = (result: unknown, args: Record<string, unknown> = {}): AssistantToolItem =>
  ({ kind: "tool", id: "t1", name: "edit_body", args, awaitingConfirm: false, result });
const createPageItem = (result: unknown): AssistantToolItem =>
  ({ kind: "tool", id: "t2", name: "create_page", args: { spaceId: "sp-1" }, awaitingConfirm: false, result });

describe("edit_body diff preview", () => {
  it("shows the removed and the added line", () => {
    const item = editBodyItem({ ok: true, before: "# Title\n\nold paragraph", after: "# Title\n\nnew paragraph" });
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {} });
    const lines = Array.from(host.querySelectorAll('[data-testid="assistant-diff-line"]'));
    expect(lines.length, "at least the changed line must render").toBeGreaterThan(0);
    const text = (host.firstChild as HTMLElement).innerText;
    expect(text, "the old line must be visible").toContain("old paragraph");
    expect(text, "the new line must be visible").toContain("new paragraph");
    expect(text, "the unchanged heading must not be duplicated into the changed-lines-only view").not.toContain("Title");
    unmount();
  });

  it("marks additions and deletions with data-difftype", () => {
    const item = editBodyItem({ ok: true, before: "old", after: "new" });
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {} });
    const types = Array.from(host.querySelectorAll('[data-testid="assistant-diff-line"]')).map((n) => n.getAttribute("data-difftype"));
    expect(types).toContain("del");
    expect(types).toContain("add");
    unmount();
  });

  it("shows 'no changes' when before equals after", () => {
    const item = editBodyItem({ ok: true, before: "same", after: "same" });
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {} });
    expect(host.querySelector('[data-testid="assistant-diff-preview"]')).toBeNull();
    expect(host.querySelector('[data-testid="assistant-diff-no-changes"]')).toBeTruthy();
    unmount();
  });

  it("falls back to the plain line without before/after", () => {
    const item = editBodyItem({ ok: true });
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {} });
    expect(host.querySelector('[data-testid="assistant-diff-preview"]')).toBeNull();
    expect(host.querySelector('[data-testid="assistant-diff-no-changes"]')).toBeNull();
    expect((host.firstChild as HTMLElement).innerText).toContain("assistant.edited");
    unmount();
  });
});

describe("edit_body undo", () => {
  it("calls onUndo with the item when Undo is clicked", () => {
    const item = editBodyItem({ ok: true, before: "old", after: "new" }, { pageId: "p1" });
    const onUndo = vi.fn();
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {}, onUndo, undoStatus: "idle" });
    const btn = host.querySelector('[data-testid="assistant-undo"]') as HTMLButtonElement;
    expect(btn, "an Undo control must be offered").toBeTruthy();
    btn.click();
    expect(onUndo).toHaveBeenCalledWith(item);
    unmount();
  });

  it("hides Undo when no onUndo is given", () => {
    const item = editBodyItem({ ok: true, before: "old", after: "new" });
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {} });
    expect(host.querySelector('[data-testid="assistant-undo"]')).toBeNull();
    unmount();
  });

  it('replaces the diff with a confirmation line when undo is done', () => {
    const item = editBodyItem({ ok: true, before: "old", after: "new" });
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {}, onUndo: () => {}, undoStatus: "done" });
    expect(host.querySelector('[data-testid="assistant-diff-preview"]')).toBeNull();
    expect(host.querySelector('[data-testid="assistant-undo"]')).toBeNull();
    expect(host.querySelector('[data-testid="assistant-undo-done"]')).toBeTruthy();
    unmount();
  });

  it('keeps the button and shows an error when undo fails', () => {
    const item = editBodyItem({ ok: true, before: "old", after: "new" });
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {}, onUndo: () => {}, undoStatus: "error" });
    expect(host.querySelector('[data-testid="assistant-undo"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="assistant-undo-error"]')).toBeTruthy();
    unmount();
  });

  it('disables the button while undo is pending', () => {
    const item = editBodyItem({ ok: true, before: "old", after: "new" });
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {}, onUndo: () => {}, undoStatus: "pending" });
    expect((host.querySelector('[data-testid="assistant-undo"]') as HTMLButtonElement).disabled).toBe(true);
    unmount();
  });
});

describe("create_page undo", () => {
  it("offers Open and Undo when the page has id and spaceId", () => {
    const item = createPageItem({ id: "new-1", title: "New Page", spaceId: "sp-1" });
    const onUndo = vi.fn();
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {}, onUndo, undoStatus: "idle" });
    expect(host.querySelector('[data-testid="assistant-undo"]')).toBeTruthy();
    (host.querySelector('[data-testid="assistant-undo"]') as HTMLButtonElement).click();
    expect(onUndo).toHaveBeenCalledWith(item);
    unmount();
  });

  it("hides Undo without a spaceId, which useDeletePage needs", () => {
    const item: AssistantToolItem = { kind: "tool", id: "t3", name: "create_page", args: {}, awaitingConfirm: false, result: { id: "new-1", title: "New Page" } };
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {}, onUndo: vi.fn(), undoStatus: "idle" });
    expect(host.querySelector('[data-testid="assistant-undo"]')).toBeNull();
    unmount();
  });

  it('shows a deletion confirmation once undo is done', () => {
    const item = createPageItem({ id: "new-1", title: "New Page", spaceId: "sp-1" });
    const { host, unmount } = render(ToolResultView, { item, onOpenPage: () => {}, onUndo: () => {}, undoStatus: "done" });
    expect(host.querySelector('[data-testid="assistant-undo-done"]')).toBeTruthy();
    expect(host.textContent).not.toContain("assistant.open");
    unmount();
  });
});

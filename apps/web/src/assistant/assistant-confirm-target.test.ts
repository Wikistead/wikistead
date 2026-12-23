// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { AssistantToolItem, useAssistantChat } from "./useAssistantChat";

vi.mock("react-router-dom", () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, opts?: Record<string, unknown>) =>
      opts ? `${k}:${Object.values(opts).map(String).join(",")}` : k,
  }),
}));

// AssistantPanel always calls both hooks, so every test needs a value.
const usePageImpl = vi.fn();
const useResolvedSpaceImpl = vi.fn();
vi.mock("../data/queries", () => ({
  useResolvedSpaces: () => ({ data: {} }),
  useAncestorTitles: () => ({ data: {} }),
  useDeletePage: () => ({ mutate: vi.fn() }),
  useUndoAssistantEditBody: () => ({ mutateAsync: vi.fn() }),
  usePage: (...args: unknown[]) => usePageImpl(...args),
  useResolvedSpace: (...args: unknown[]) => useResolvedSpaceImpl(...args),
}));

const { AssistantPanel } = await import("./AssistantPanel");

function render<P extends object>(el: (props: P) => ReactElement, props: P): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(el, props)); });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

const pendingTool = (name: string, args: Record<string, unknown>): AssistantToolItem =>
  ({ kind: "tool", id: "t1", name, args, awaitingConfirm: true });

function chatWithPending(item: AssistantToolItem): ReturnType<typeof useAssistantChat> {
  return { items: [item], busy: false, send: vi.fn(), confirm: vi.fn(), pendingConfirmTool: item };
}

afterEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("confirm dialog target", () => {
  it("shows title and space as the headline with the ID as a hint", () => {
    usePageImpl.mockReturnValue({ data: { id: "01JTARGET", title: "Q3 Roadmap", spaceId: "sp-9" }, isLoading: false, isError: false });
    useResolvedSpaceImpl.mockReturnValue({ name: "Engineering" });

    const item = pendingTool("publish_page", { pageId: "01JTARGET" });
    const { unmount } = render(AssistantPanel, { pageId: "01JTARGET", chat: chatWithPending(item), onClose: vi.fn() });

    const headline = document.body.querySelector('[data-testid="assistant-confirm-target-page"]');
    expect(headline, "the headline row must render").not.toBeNull();
    expect(headline!.textContent, "title + space are the primary claim").toContain("assistant.confirm.targetPageInSpace:Q3 Roadmap,Engineering");

    const idHint = document.body.querySelector('[data-testid="assistant-confirm-target-id"]');
    expect(idHint, "the ID stays, as a secondary hint").not.toBeNull();
    expect(idHint!.className, "the ID hint must be visually de-emphasized").toMatch(/text-xs/);
    unmount();
  });

  it("falls back to the ID when the title cannot be resolved", () => {
    usePageImpl.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    useResolvedSpaceImpl.mockReturnValue(undefined);

    const item = pendingTool("publish_page", { pageId: "01JHIDDEN" });
    const { unmount } = render(AssistantPanel, { pageId: "01JOPEN", chat: chatWithPending(item), onClose: vi.fn() });

    const headline = document.body.querySelector('[data-testid="assistant-confirm-target-page"]');
    expect(headline!.textContent, "an unresolved title falls back to the ID").toBe("assistant.confirm.targetPageUnresolved:01JHIDDEN");
    expect(document.body.querySelector('[data-testid="assistant-confirm-target-id"]')).toBeNull();
    unmount();
  });

  it("renders an empty row while the title is loading", () => {
    usePageImpl.mockReturnValue({ data: undefined, isLoading: true, isError: false });
    useResolvedSpaceImpl.mockReturnValue(undefined);

    const item = pendingTool("comment", { pageId: "01JSLOW" });
    const { unmount } = render(AssistantPanel, { pageId: "01JSLOW", chat: chatWithPending(item), onClose: vi.fn() });

    // The row renders immediately, and the skeleton appears only after the useDelayedFlag delay.
    const headline = document.body.querySelector('[data-testid="assistant-confirm-target-page"]');
    expect(headline, "the row must render immediately, even before the delay window elapses").not.toBeNull();
    expect(headline!.textContent, "no title and no loading text").toBe("");
    unmount();
  });

  it("shows a skeleton bar after the anti-flicker delay", () => {
    vi.useFakeTimers();
    usePageImpl.mockReturnValue({ data: undefined, isLoading: true, isError: false });
    useResolvedSpaceImpl.mockReturnValue(undefined);

    const item = pendingTool("comment", { pageId: "01JSLOW" });
    const { unmount } = render(AssistantPanel, { pageId: "01JSLOW", chat: chatWithPending(item), onClose: vi.fn() });
    act(() => { vi.advanceTimersByTime(200); });

    const headline = document.body.querySelector('[data-testid="assistant-confirm-target-page"]');
    expect(headline!.querySelector('[data-testid="skeleton-bar"]'), "past 150ms still loading must show the skeleton bar").not.toBeNull();
    unmount();
    vi.useRealTimers();
  });

  it("warns when the target differs from the open page", () => {
    usePageImpl.mockReturnValue({ data: { id: "01JOTHER", title: "Other Page", spaceId: "sp-1" }, isLoading: false, isError: false });
    useResolvedSpaceImpl.mockReturnValue({ name: "Design" });

    const item = pendingTool("publish_page", { pageId: "01JOTHER" });
    const { unmount } = render(AssistantPanel, { pageId: "01JOPEN", chat: chatWithPending(item), onClose: vi.fn() });

    expect(document.body.querySelector('[data-testid="assistant-confirm-mismatch"]'), "mismatch must still be flagged").not.toBeNull();
    unmount();
  });

  it("does not warn when the target matches the open page", () => {
    usePageImpl.mockReturnValue({ data: { id: "01JSAME", title: "This Page", spaceId: "sp-1" }, isLoading: false, isError: false });
    useResolvedSpaceImpl.mockReturnValue({ name: "Design" });

    const item = pendingTool("publish_page", { pageId: "01JSAME" });
    const { unmount } = render(AssistantPanel, { pageId: "01JSAME", chat: chatWithPending(item), onClose: vi.fn() });

    expect(document.body.querySelector('[data-testid="assistant-confirm-mismatch"]')).toBeNull();
    unmount();
  });

});

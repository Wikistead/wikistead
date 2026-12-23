// @vitest-environment happy-dom
// GuestSidebar's MoreRow is keyed by the cursor, so it remounts after each page and can load again.
// Mounted in a real DOM, since this is about remounting across a prop change.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { GuestSidebar } = await import("./GuestSidebar");

function page(id: string, title: string) {
  return { id, title, position: 0, spaceId: "s1", parentId: null, published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0 } as import("../data/queries").Page;
}

async function render(props: Partial<Parameters<typeof GuestSidebar>[0]>) {
  const container = document.createElement("div");
  const root = createRoot(container);
  const base: Parameters<typeof GuestSidebar>[0] = {
    pages: [page("p1", "Root")],
    openId: null,
    onOpen: () => {},
    error: false,
    ...props,
  };
  await act(async () => { root.render(createElement(GuestSidebar, base)); });
  const rerender = async (next: Partial<Parameters<typeof GuestSidebar>[0]>) => {
    await act(async () => { root.render(createElement(GuestSidebar, { ...base, ...next })); });
  };
  return { container, root, rerender };
}

function wheel(nav: Element) {
  act(() => { nav.dispatchEvent(new Event("wheel", { bubbles: true, cancelable: true })); });
}

describe("the guest tree's MoreRow remounts when the cursor advances", () => {
  it("does not fire again before the cursor changes", async () => {
    const onLoadMore = vi.fn(() => Promise.resolve());
    const { container } = await render({ onLoadMore, loadMoreCursor: "cursor-a" });
    const nav = container.querySelector('[data-testid="guest-sidebar"]')!;
    wheel(nav);
    wheel(nav);
    wheel(nav);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("loads again once the cursor advances", async () => {
    const onLoadMore = vi.fn(() => Promise.resolve());
    const { container, rerender } = await render({ onLoadMore, loadMoreCursor: "cursor-a" });
    const nav = container.querySelector('[data-testid="guest-sidebar"]')!;
    wheel(nav);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    // a second scroll while the fetch is in flight does nothing
    wheel(nav);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    // the fetch resolved and the caller advanced the cursor (routes.tsx's setPagesNextCursor(r.nextCursor))
    await rerender({ onLoadMore, loadMoreCursor: "cursor-b" });
    wheel(nav);
    expect(onLoadMore, "a new cursor must remount MoreRow and let it ask again").toHaveBeenCalledTimes(2);
    await rerender({ onLoadMore, loadMoreCursor: "cursor-c" });
    wheel(nav);
    expect(onLoadMore, "and again for a third page").toHaveBeenCalledTimes(3);
  });

  it("unmounts MoreRow when there is no more cursor", async () => {
    const onLoadMore = vi.fn(() => Promise.resolve());
    const { container, rerender } = await render({ onLoadMore, loadMoreCursor: "cursor-a" });
    expect(container.querySelector('[data-testid="tree-branch-more"]')).not.toBeNull();
    await rerender({ onLoadMore: undefined, loadMoreCursor: undefined });
    expect(container.querySelector('[data-testid="tree-branch-more"]')).toBeNull();
  });

  it("shows the loading skeleton while onLoadMore is pending", async () => {
    let resolveFetch!: () => void;
    const onLoadMore = vi.fn(() => new Promise<void>((resolve) => { resolveFetch = resolve; }));
    const { container } = await render({ onLoadMore, loadMoreCursor: "cursor-a" });
    const nav = container.querySelector('[data-testid="guest-sidebar"]')!;
    wheel(nav);
    expect(
      container.querySelector('[data-testid="tree-branch-more-loading"]'),
      "onLoadMore must be returned/awaited by MoreRow's caller for the skeleton to reflect an in-flight fetch",
    ).not.toBeNull();
    await act(async () => { resolveFetch(); await Promise.resolve(); });
    expect(container.querySelector('[data-testid="tree-branch-more-loading"]')).toBeNull();
  });
});

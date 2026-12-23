// @vitest-environment happy-dom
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
  return { container, root };
}

describe("GuestSidebar's fixed Home row is keyboard-reachable and activatable", () => {
  it("renders as a real <button> when a homePageId is present", async () => {
    const { container } = await render({ homePageId: "home-1" });
    const home = container.querySelector('[data-testid="guest-sidebar-home"]');
    expect(home, "the guest Home row must render when homePageId is set").not.toBeNull();
    expect(home!.tagName, "a real button carries Enter/Space activation for free, no role/tabIndex needed").toBe("BUTTON");
    expect(home!.getAttribute("type")).toBe("button");
  });

  it("calls onOpen with the home page id on click", async () => {
    const onOpen = vi.fn();
    const { container } = await render({ homePageId: "home-1", onOpen });
    const home = container.querySelector('[data-testid="guest-sidebar-home"]')!;
    act(() => { home.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onOpen).toHaveBeenCalledWith("home-1");
  });

  it("does not render without a homePageId", async () => {
    const { container } = await render({ homePageId: null });
    expect(container.querySelector('[data-testid="guest-sidebar-home"]')).toBeNull();
  });
});

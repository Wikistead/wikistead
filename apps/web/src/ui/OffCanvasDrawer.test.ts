// @vitest-environment happy-dom
// OffCanvasDrawer: its motion classes, staying mounted with `data-state="closed"` for the exit
// animation, and unmounting once the exit has finished.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, createRef, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OffCanvasDrawer } from "./OffCanvasDrawer";
import { DRAWER_EXIT_MS } from "./use-drawer-presence";

let host: HTMLDivElement;
let root: Root;

function render(open: boolean, onScrimClick = vi.fn()) {
  const ref = createRef<HTMLElement>();
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(
      createElement(OffCanvasDrawer, {
        ref,
        open,
        onScrimClick,
        scrimTestId: "test-scrim",
        drawerTestId: "test-drawer",
        widthClassName: "w-[260px]",
        children: createElement("div", { "data-testid": "test-drawer-body" }, "body"),
      }),
    );
  });
  return { ref, onScrimClick };
}

function rerender(open: boolean, onScrimClick: () => void) {
  act(() => {
    root.render(
      createElement(OffCanvasDrawer, {
        open,
        onScrimClick,
        scrimTestId: "test-scrim",
        drawerTestId: "test-drawer",
        widthClassName: "w-[260px]",
        children: createElement("div", { "data-testid": "test-drawer-body" }, "body"),
      }),
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("OffCanvasDrawer", () => {
  it("renders nothing when closed and never opened", () => {
    render(false);
    expect(host.querySelector('[data-testid="test-drawer"]')).toBeNull();
    expect(host.querySelector('[data-testid="test-scrim"]')).toBeNull();
  });

  it("open renders the scrim and panel with entrance classes and data-state=open", () => {
    render(true);
    const drawer = host.querySelector('[data-testid="test-drawer"]') as HTMLElement;
    const scrim = host.querySelector('[data-testid="test-scrim"]') as HTMLElement;
    expect(drawer, "the drawer must render while open").not.toBeNull();
    expect(scrim, "the scrim must render while open").not.toBeNull();
    expect(drawer.getAttribute("data-state")).toBe("open");
    expect(scrim.getAttribute("data-state")).toBe("open");
    // Slide-in and fade-in are keyed off data-state=open, as in DialogContent.
    expect(drawer.className).toContain("data-[state=open]:animate-in");
    expect(drawer.className).toContain("data-[state=open]:slide-in-from-left");
    expect(scrim.className).toContain("data-[state=open]:fade-in-0");
  });

  it("closing keeps the drawer mounted with data-state=closed and exit classes", () => {
    const onScrimClick = vi.fn();
    render(true, onScrimClick);
    rerender(false, onScrimClick);
    const drawer = host.querySelector('[data-testid="test-drawer"]') as HTMLElement;
    expect(drawer, "a drawer that unmounts on close cannot animate out, so it must stay mounted for the exit").not.toBeNull();
    expect(drawer.getAttribute("data-state")).toBe("closed");
    expect(drawer.className).toContain("data-[state=closed]:animate-out");
    expect(drawer.className).toContain("data-[state=closed]:slide-out-to-left");
    const scrim = host.querySelector('[data-testid="test-scrim"]') as HTMLElement;
    expect(scrim.getAttribute("data-state")).toBe("closed");
    expect(scrim.className).toContain("data-[state=closed]:fade-out-0");
  });

  it("unmounts once the exit animation has had time to finish", async () => {
    const onScrimClick = vi.fn();
    render(true, onScrimClick);
    rerender(false, onScrimClick);
    expect(host.querySelector('[data-testid="test-drawer"]')).not.toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, DRAWER_EXIT_MS + 20)); });
    expect(host.querySelector('[data-testid="test-drawer"]'), "the exit timer must eventually unmount it").toBeNull();
  });

  it("re-opening during the exit cancels it", () => {
    const onScrimClick = vi.fn();
    render(true, onScrimClick);
    rerender(false, onScrimClick); // begins closing
    rerender(true, onScrimClick); // re-opened before the exit timer fired
    const drawer = host.querySelector('[data-testid="test-drawer"]') as HTMLElement;
    expect(drawer.getAttribute("data-state"), "re-opening must cancel the pending close").toBe("open");
  });

  it("clicking the scrim invokes onScrimClick", () => {
    const onScrimClick = vi.fn();
    render(true, onScrimClick);
    const scrim = host.querySelector('[data-testid="test-scrim"]') as HTMLElement;
    act(() => { scrim.click(); });
    expect(onScrimClick).toHaveBeenCalledTimes(1);
  });

  it("forwards the ref to the <aside> DOM node", () => {
    const { ref } = render(true);
    expect(ref.current?.tagName).toBe("ASIDE");
    expect(ref.current?.getAttribute("data-testid")).toBe("test-drawer");
  });
});

// @vitest-environment happy-dom
// MoreRow never draws a blank band. Idle (`enabled={false}`, as GuestSidebar uses it) is the only
// state that can be held long enough to inspect, so it is rendered into a real DOM here.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { MoreRow } = await import("./PageTree");

describe("MoreRow never renders a bare blank slot while idle", () => {
  it("draws a skeleton child while idle with enabled=false", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(MoreRow, { enabled: false, onVisible: () => Promise.resolve() }));
    });

    const row = container.querySelector('[data-testid="tree-branch-more"]');
    expect(row, "the row itself must still mount (it is what makes the branch's chevron/height draw)").not.toBeNull();
    // A row with no children and no text would be an empty rowHeight-tall band.
    expect(row?.children.length, "MoreRow rendered nothing at all while idle").toBeGreaterThan(0);
    const status = row?.querySelector('[role="status"]');
    expect(status, "no [role=status] skeleton while idle").not.toBeNull();
    expect(row?.getAttribute("data-loading"), "idle must not read as an in-flight fetch").toBeNull();
  });

  it("keeps a non-blank status child while loading once enabled", async () => {

    let resolveFetch!: () => void;
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(MoreRow, {
        enabled: true,
        onVisible: () => new Promise<void>((resolve) => { resolveFetch = resolve; }),
      }));
    });
    const row = container.querySelector('[data-testid="tree-branch-more"]');
    expect(row?.getAttribute("data-loading")).toBe("true");
    expect(row?.querySelector('[role="status"]'), "no status child while actually loading").not.toBeNull();
    await act(async () => { resolveFetch(); await Promise.resolve(); });
    // Resolved, back to idle, still not blank.
    expect(row?.children.length, "MoreRow went blank again once the fetch resolved").toBeGreaterThan(0);
  });
});

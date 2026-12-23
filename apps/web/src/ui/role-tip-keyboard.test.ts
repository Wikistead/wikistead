// @vitest-environment happy-dom
// RoleTip's badge is reachable by Tab and toggles its tooltip with Enter or Space.
import { describe, it, expect } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { RoleTip } from "./RoleTip";
import { TooltipProvider } from "../components/ui/tooltip";

function renderBadge() {
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => {
    root.render(
      createElement(
        TooltipProvider,
        null,
        createElement(
          RoleTip,
          { origin: "role", scope: "space", builtinCapability: "edit", testId: "role-tip-editor", children: "editor" },
        ),
      ),
    );
  });
  return { host, root };
}

describe("RoleTip's badge is keyboard-reachable and activatable", () => {
  it("is a role=button, tabIndex=0 span", () => {
    const { host, root } = renderBadge();
    const badge = host.querySelector('[data-testid="role-tip-editor"]');
    expect(badge, "the badge must render").not.toBeNull();
    expect(badge!.getAttribute("role")).toBe("button");
    expect(badge!.getAttribute("tabindex")).toBe("0");
    act(() => root.unmount());
  });

  it("Enter toggles the tooltip open and closed, like a click", () => {
    const { host, root } = renderBadge();
    const badge = host.querySelector('[data-testid="role-tip-editor"]')!;
    expect(badge.getAttribute("data-state"), "closed before any activation").toBe("closed");
    act(() => { badge.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(badge.getAttribute("data-state"), "Enter must open it").not.toBe("closed");
    act(() => { badge.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(badge.getAttribute("data-state"), "Enter again must close it").toBe("closed");
    act(() => root.unmount());
  });

  it("Space also toggles it", () => {
    const { host, root } = renderBadge();
    const badge = host.querySelector('[data-testid="role-tip-editor"]')!;
    act(() => { badge.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })); });
    expect(badge.getAttribute("data-state")).not.toBe("closed");
    act(() => root.unmount());
  });

  it("an unrelated key (Tab) does not toggle it", () => {
    const { host, root } = renderBadge();
    const badge = host.querySelector('[data-testid="role-tip-editor"]')!;
    act(() => { badge.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(badge.getAttribute("data-state")).toBe("closed");
    act(() => root.unmount());
  });
});

// @vitest-environment happy-dom
// A disabled <button> fires no pointerover, so its tooltip would never show. HeaderButton uses
// `aria-disabled` and an onClick guard instead of `disabled`.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HeaderButton } from "./PageControls";

function render(props: Parameters<typeof HeaderButton>[0]): { container: HTMLDivElement; root: Root } {
  const container = document.createElement("div");
  let root!: Root;
  act(() => { root = createRoot(container); root.render(createElement(HeaderButton, props)); });
  return { container, root };
}

describe("HeaderButton when disabled", () => {
  it("uses aria-disabled rather than the disabled attribute", () => {
    const { container } = render({ label: "Publish", icon: null, testId: "publish-page", disabled: true });
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="publish-page"]')!;
    expect(btn.disabled, "native disabled would block pointerover").toBe(false);
    expect(btn.getAttribute("aria-disabled")).toBe("true");
  });

  it("has no aria-disabled when enabled", () => {
    const { container } = render({ label: "Publish", icon: null, testId: "publish-page" });
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="publish-page"]')!;
    expect(btn.disabled).toBe(false);
    expect(btn.hasAttribute("aria-disabled")).toBe(false);
  });

  it("does not call onClick while disabled", () => {
    const onClick = vi.fn();
    const { container } = render({ label: "Publish", icon: null, testId: "publish-page", disabled: true, onClick });
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="publish-page"]')!;
    act(() => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onClick).not.toHaveBeenCalled();
  });

  it("calls onClick when enabled", () => {
    const onClick = vi.fn();
    const { container } = render({ label: "Publish", icon: null, testId: "publish-page", onClick });
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="publish-page"]')!;
    act(() => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onClick).toHaveBeenCalledOnce();
  });
});

// @vitest-environment happy-dom
// Re-clicking a menu's trigger while its content is still mounted for the close animation must reopen
// the menu. The exiting layer would otherwise treat the click as outside and close it again.
// Uncontrolled on purpose: a controlled menu takes a different path in useControllableState.
// `forceMount` reproduces the still-mounted window without timing.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { createElement, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "./dropdown-menu";

function Harness(): ReactNode {
  // Uncontrolled, like every real call site.
  return createElement(
    DropdownMenu,
    { defaultOpen: false },
    createElement(
      DropdownMenuTrigger,
      { "data-testid": "trigger" } as React.ComponentProps<typeof DropdownMenuTrigger>,
      "⋯"
    ),
    // Keeps the content mounted while closed, like during the close animation.
    createElement(
      DropdownMenuContent,
      { forceMount: true, "data-testid": "content" } as React.ComponentProps<typeof DropdownMenuContent>,
      createElement(DropdownMenuItem, {}, "Item")
    )
  );
}

function dispatchRealClick(el: Element): void {
  const base = { bubbles: true, cancelable: true, composed: true, button: 0 } as const;
  el.dispatchEvent(new PointerEvent("pointerdown", base));
  el.dispatchEvent(new MouseEvent("mousedown", base));
  el.dispatchEvent(new PointerEvent("pointerup", base));
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
}

// Radix attaches its outside-pointerdown listener in a `setTimeout(0)`, so let a macrotask pass first.
function flushMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  // The container must be attached so the event bubbles to `document`.
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
});

describe("dropdown menu reopen during close animation", () => {
  it("reopens when the trigger is clicked again", async () => {
    await act(async () => { root = createRoot(container); root.render(createElement(Harness)); });
    await flushMacrotask();
    await flushMacrotask();

    const trigger = container.querySelector('[data-testid="trigger"]');
    expect(trigger, "trigger must render").not.toBeNull();
    expect(trigger!.getAttribute("data-state"), "starts closed").toBe("closed");

    await act(async () => { dispatchRealClick(trigger!); });

    expect(
      trigger!.getAttribute("data-state"),
      "the exiting layer must not close the reopened menu"
    ).toBe("open");
  });

  it("still closes on a click outside", async () => {
    await act(async () => { root = createRoot(container); root.render(createElement(Harness)); });
    await flushMacrotask();
    await flushMacrotask();

    const trigger = container.querySelector('[data-testid="trigger"]');
    await act(async () => { dispatchRealClick(trigger!); });
    expect(trigger!.getAttribute("data-state"), "opened by the first click").toBe("open");

    const outside = document.createElement("button");
    document.body.appendChild(outside);
    try {
      await act(async () => { dispatchRealClick(outside); });
      expect(trigger!.getAttribute("data-state"), "a real outside click still dismisses").toBe("closed");
    } finally {
      outside.remove();
    }
  });
});

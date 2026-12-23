// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { installTooltipHost } from "./tooltip-host";

// Focus that follows a pointer press does not re-show the tooltip (it would cover the panel the click
// opened). Keyboard focus still shows it.
const bubble = () => document.querySelector(".wks-tip") as HTMLElement | null;
const shown = () => { const b = bubble(); return !!b && !b.hidden && b.textContent !== ""; };

function button() {
  document.body.innerHTML = "";
  const b = document.createElement("button");
  b.dataset.tip = "Comments";
  document.body.appendChild(b);
  return b;
}

describe("tooltip after a click", () => {
  beforeEach(() => { vi.useFakeTimers(); installTooltipHost(); });

  it("a press followed by the button taking focus does not re-show the tooltip", () => {
    const b = button();
    b.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    b.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    vi.advanceTimersByTime(1000);
    expect(shown()).toBe(false);
  });

  it("keyboard focus after a key press still shows it", () => {
    const b = button();
    b.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    b.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    vi.advanceTimersByTime(1000);
    expect(shown()).toBe(true);
    expect(bubble()?.textContent).toBe("Comments");
  });
});

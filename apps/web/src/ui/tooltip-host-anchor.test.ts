// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { installTooltipHost } from "./tooltip-host";

// Hovering a sidebar row reveals buttons that shrink the name. The tooltip anchors on the row and
// measures the name (data-tip-measure), so it does not hide when the label moves from the cursor.
const widths = (el: HTMLElement, scrollW: number, clientW: number) => {
  Object.defineProperty(el, "scrollWidth", { value: scrollW, configurable: true });
  Object.defineProperty(el, "clientWidth", { value: clientW, configurable: true });
};
const bubble = () => document.querySelector(".wks-tip") as HTMLElement | null;

function buildRow(opts: { anchorOnRow: boolean }) {
  document.body.innerHTML = "";
  const row = document.createElement("div");
  const name = document.createElement("span");
  name.setAttribute("data-testid", "tree-page-name");
  name.textContent = "a long page name";
  widths(name, 250, 171); // clipped
  if (opts.anchorOnRow) {
    row.dataset.tipIfTruncated = "a long page name";
    row.dataset.tipMeasure = "[data-testid=tree-page-name]";
  } else {
    name.dataset.tipIfTruncated = "a long page name"; // anchored on the label itself
  }
  row.appendChild(name);
  document.body.appendChild(row);
  return { row, name };
}

describe("the tooltip anchor survives the label shrinking under the cursor", () => {
  beforeEach(() => { vi.useFakeTimers(); document.body.innerHTML = ""; });

  it("keeps the tooltip when the shrinking label leaves the pointer on the row", () => {
    installTooltipHost();
    const { row, name } = buildRow({ anchorOnRow: true });

    name.dispatchEvent(new Event("pointerover", { bubbles: true }));
    // the buttons shrink the name, so the next pointerover targets the row
    row.dispatchEvent(new Event("pointerover", { bubbles: true }));
    vi.advanceTimersByTime(1000);

    expect(bubble()?.textContent, "the row is still the anchor, so nothing 'left'").toBe("a long page name");
  });

  it("measures the inner label, not the anchor", () => {
    installTooltipHost();
    const { row, name } = buildRow({ anchorOnRow: true });
    widths(row, 400, 400); // the row itself fits perfectly and only the name is clipped
    widths(name, 250, 171);

    row.dispatchEvent(new Event("pointerover", { bubbles: true }));
    vi.advanceTimersByTime(1000);
    expect(bubble()?.textContent).toBe("a long page name");
  });

  it("shows nothing when the inner label is not clipped", () => {
    installTooltipHost();
    const { row, name } = buildRow({ anchorOnRow: true });
    widths(name, 171, 171); // fits

    row.dispatchEvent(new Event("pointerover", { bubbles: true }));
    vi.advanceTimersByTime(1000);
    expect(bubble()?.hidden ?? true).toBe(true);
  });
});

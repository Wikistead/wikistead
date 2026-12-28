// @vitest-environment happy-dom
// A block on the first line has no room above it: its toolbar must move down into view, even when it
// is the only one on the page.
import { describe, it, expect } from "vitest";
import type { EditorView } from "@codemirror/view";
import { resolveAffordanceLayout } from "./affordance-layout";

const rect = (top: number, height: number, left = 0, width = 400) =>
  () => ({ top, bottom: top + height, left, right: left + width, width, height }) as DOMRect;

function surface(rowTop: number) {
  const dom = document.createElement("div");
  dom.innerHTML = `<div class="cm-scroller"><div class="cm-lp-macro-wrap"><div class="cm-lp-macro-btnrow cm-aff-shown"></div></div></div>`;
  document.body.appendChild(dom);
  const [scroller, wrap, row] = [".cm-scroller", ".cm-lp-macro-wrap", ".cm-lp-macro-btnrow"].map((s) => dom.querySelector<HTMLElement>(s)!);
  scroller.getBoundingClientRect = rect(100, 600);
  wrap.getBoundingClientRect = rect(100, 200);
  row.getBoundingClientRect = rect(rowTop, 20, 340, 60);
  return { dom, scrollDOM: scroller } as unknown as EditorView;
}

describe("the toolbar of a block with no room above it", () => {
  it("moves down into the visible surface", () => {
    const [placed] = resolveAffordanceLayout(surface(80));
    expect(placed, "the only toolbar was placed").toBeDefined();
    expect(placed!.top).toBeGreaterThanOrEqual(100);
  });
  // The page header lies over the top of the scroller; --wks-band-h is its height.
  it("moves out from under the page header", () => {
    const view = surface(140);
    view.scrollDOM.style.setProperty("--wks-band-h", "60px");
    const [placed] = resolveAffordanceLayout(view);
    expect(placed!.top).toBeGreaterThanOrEqual(160);
  });
  it("stays where it is when it already fits", () => {
    const [placed] = resolveAffordanceLayout(surface(140));
    expect(placed!.dy).toBe(0);
  });
});

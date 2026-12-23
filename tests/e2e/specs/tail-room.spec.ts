import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// The large trailing space belongs to the exported file (see export-user-path.spec.ts). The editor
// keeps only a modest bottom padding.
test("the editor's bottom padding stays small", async ({ page }) => {
  await openScratch(page, "tail-room");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("one\n");
  await sleep(800);

  const room = await page.evaluate(() => {
    const content = document.querySelector("[data-pane=preview] .cm-content") as HTMLElement | null;
    if (!content) return null;
    return {
      padBottom: parseFloat(getComputedStyle(content).paddingBottom),
      viewport: window.innerHeight,
      // a page that fits on one screen must not scroll
      scrolls: (document.scrollingElement?.scrollHeight ?? 0) > (document.scrollingElement?.clientHeight ?? 0),
    };
  });

  expect(room, "the editor rendered").not.toBeNull();
  // enough to clear the floating controls, well short of a fraction of the window
  expect(room!.padBottom, `the editor pads ${room!.padBottom}px below the last line`).toBeGreaterThan(40);
  expect(room!.padBottom, `well under a fraction of the ${room!.viewport}px window`)
    .toBeLessThan(room!.viewport * 0.2);
  expect(room!.scrolls, "a page that fits on one screen does not scroll").toBe(false);
});

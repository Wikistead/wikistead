import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// The block drag grip must hide when scrolling moves its block away, and its hit area
// must be large enough to grab.
const LINES = Array.from({ length: 60 }, (_, i) => `paragraph number ${i + 1}`).join("\n\n");

test("the grip does not outlive the scroll that moved its block away", async ({ page }) => {
  test.setTimeout(120_000);
  await openScratch(page, `grip-scroll-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, LINES);
  await sleep(800);

  const line = page.locator("[data-pane=preview] .cm-content .cm-line").nth(6);
  await line.hover();
  const grip = page.getByTestId("block-grip");
  await expect(grip).toBeVisible({ timeout: 8000 });

  // the icon may be small, the hit target may not
  const box = (await grip.boundingBox())!;
  expect(Math.round(box.width), "the hit area is at least 24px wide").toBeGreaterThanOrEqual(24);
  expect(Math.round(box.height), "and at least 24px tall").toBeGreaterThanOrEqual(24);

  // a grip left behind would act on the wrong block
  await page.mouse.wheel(0, 400);
  await sleep(400);
  await expect(grip, "the grip hides on scroll").toBeHidden();
});

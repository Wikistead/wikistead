import { test, expect } from "@playwright/test";
import { openDemo, enterEdit, sleep } from "../helpers";

// The editor scroll host reserves a stable scrollbar gutter, so a document height that crosses the
// viewport on each keystroke cannot toggle a scrollbar and shift the content width. Headless uses overlay
// scrollbars, so this checks the reservation.
test("the editor scroll host reserves a stable scrollbar gutter", async ({ page }) => {
  await openDemo(page);
  await enterEdit(page);
  await sleep(200);
  const host = page.locator(".lp-editor-host").first();
  await expect(host).toBeVisible();
  const gutter = await host.evaluate((el) => getComputedStyle(el).scrollbarGutter);
  expect(gutter).toContain("stable");
});

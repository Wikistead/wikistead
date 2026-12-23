import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// At a mid width a wide picker dialog keeps a 2rem gutter on each side (checked on the search modal).
test("a wide picker keeps a comfortable side gutter at a mid width", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 700 });
  await openDemo(page);
  if ((await page.getByTestId("search-input").count()) === 0) await page.getByTestId("search-trigger").click();
  await page.waitForSelector("[data-slot=dialog-content]", { timeout: 5000 });
  await sleep(200); // let the open animation settle

  const content = page.locator("[data-slot=dialog-content]");
  const box = (await content.boundingBox())!;
  expect(box).not.toBeNull();
  // About 32px per side when centred; 24px rules out a 16px gutter.
  expect(box.x).toBeGreaterThanOrEqual(24);
  const rightGap = 800 - (box.x + box.width);
  expect(rightGap).toBeGreaterThanOrEqual(24);
});

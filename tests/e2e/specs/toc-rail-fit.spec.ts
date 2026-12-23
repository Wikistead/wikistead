import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// The non-floating TOC rail must fit inside the window or not appear. The sidebar takes width, so a
// viewport media query is not enough.

const HEADINGS = "# One\n\n## Two two two two\n\n### Three three three three three\n\n#### Four four four four\n";

test("the rail never hangs off the right edge, at any width", async ({ page }) => {
  await openScratch(page, "toc rail fit");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(HEADINGS);
  await sleep(400);

  for (const width of [1200, 1280, 1440, 1680]) {
    await page.setViewportSize({ width, height: 900 });
    await sleep(300);
    const rail = page.getByTestId("toc-rail");
    const shown = await rail.isVisible().catch(() => false);
    if (!shown) continue; // the overlay takes over
    const box = (await rail.boundingBox())!;
    expect(Math.round(box.x + box.width), `rail overruns the window at ${width}px`).toBeLessThanOrEqual(width);
    expect(box.width, `the rail is at least its minimum at ${width}px`).toBeGreaterThanOrEqual(209);
  }
});

test("when the gutter is too small the rail is absent, not clipped", async ({ page }) => {
  await openScratch(page, "toc rail fallback");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(HEADINGS);
  await sleep(400);

  // At 1200px with the sidebar open there is ~84px beside the column, under the rail's 210px minimum.
  await page.setViewportSize({ width: 1200, height: 900 });
  await sleep(300);
  await expect(page.getByTestId("toc-rail"), "no rail where it cannot fit").toHaveCount(0);

  await page.setViewportSize({ width: 1900, height: 900 });
  await sleep(400);
  const rail = page.getByTestId("toc-rail");
  await expect(rail, "the rail returns when there is room").toBeVisible({ timeout: 5000 });
  const box = (await rail.boundingBox())!;
  expect(Math.round(box.x + box.width)).toBeLessThanOrEqual(1900);
});

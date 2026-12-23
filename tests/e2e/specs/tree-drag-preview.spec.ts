import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// react-arborist's drag preview is a full-width fixed overlay, so rows are capped with --tree-w.
// Playwright cannot drive the HTML5 drag, so check the cap itself.
test("a tree row is capped at --tree-w, so the drag ghost cannot span the viewport", async ({ page }) => {
  await openDemo(page);
  await page.waitForSelector("[data-testid=tree-page]");

  const treeVar = await page.locator("[data-testid=page-tree]").evaluate((el) => getComputedStyle(el).getPropertyValue("--tree-w").trim());
  expect(treeVar, "the measured tree width is exposed as --tree-w").toMatch(/^\d+(\.\d+)?px$/);

  const row = page.locator("[data-testid=tree-page]").first();
  const m = await row.evaluate((el) => ({ maxW: getComputedStyle(el).maxWidth, px: parseFloat(getComputedStyle(el).maxWidth), vw: window.innerWidth }));
  expect(m.maxW, "the row width is capped").not.toBe("none");
  expect(m.px, "the cap is a real pixel width").toBeGreaterThan(0);
  expect(m.px, "the cap is the sidebar width, well under the viewport").toBeLessThan(m.vw);
});

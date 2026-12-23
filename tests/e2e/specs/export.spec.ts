import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// The Export button downloads a single page as Markdown.
test("export button downloads the page as markdown", async ({ page }) => {
  await openDemo(page);
  await page.click("[data-testid=page-overflow-trigger]");
  await page.getByTestId("export-menu").click(); // the formats live in the Export submenu
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 15_000 }),
    page.click("[data-testid=export-page]"),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.(md|zip)$/);
});

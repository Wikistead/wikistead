import { test, expect } from "@playwright/test";
import { openScratch } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The export overflow menu must offer both Markdown and HTML. This asserts both items render in the
// ⋯ menu on a member page.
test("the ⋯ menu offers both Markdown and HTML export", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "export-menu");

  await page.click("[data-testid=page-overflow-trigger]");
  await page.getByTestId("export-menu").click(); // Markdown / HTML / Print·PDF live in the Export submenu
  await expect(page.getByTestId("export-page")).toBeVisible(); // Export as Markdown
  await expect(page.getByTestId("export-page-html")).toBeVisible(); // Export as HTML
});

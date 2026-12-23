import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// Inline page-title rename for users who can edit: click the title, edit, commit through updatePage (as
// the sidebar Rename does). Restores the demo title for later specs.
test("editable title renames the page from the toolbar and updates the tree", async ({ page }) => {
  await openDemo(page);

  await page.getByTestId("page-title").click();
  await page.getByTestId("page-title-input").fill("Renamed Demo");
  await page.getByTestId("page-title-input").press("Enter");

  // The title and the sidebar tree show the new name.
  await expect(page.getByTestId("page-title")).toHaveText("Renamed Demo");
  await expect(page.locator("[data-testid=tree-page]", { hasText: "Renamed Demo" })).toBeVisible();

  // Restore the seed name for later specs.
  await page.getByTestId("page-title").click();
  await page.getByTestId("page-title-input").fill("Demo Page");
  await page.getByTestId("page-title-input").press("Enter");
  await expect(page.getByTestId("page-title")).toHaveText("Demo Page");
});

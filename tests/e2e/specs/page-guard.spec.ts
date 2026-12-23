import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// A page that does not exist or is not accessible shows a "not found" state. An empty editable
// surface would let someone type into a page with no space that can never be published.
test("a non-existent page is not an editable phantom", async ({ page }) => {
  await openDemo(page); // sets up the member session
  await page.goto("/p/does-not-exist-xyz-123");
  await sleep(600);

  // The same "not found" whether the page is missing or not viewable, so its existence is not revealed.
  await expect(page.getByTestId("page-not-found")).toBeVisible();
  expect(await page.getByTestId("page-forbidden").count()).toBe(0);
  // No edit control or editable surface.
  expect(await page.getByTestId("edit-toggle").count()).toBe(0);
  expect(await page.locator("[data-pane=preview] .cm-content").count()).toBe(0);
});

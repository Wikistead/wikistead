import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// Publish enables as soon as the draft diverges, driven by an external store written from a DOM `input`
// listener (not a Y.Text observer, and not React state, so the editor does not re-render and presence is
// unaffected). The 1.2s budget is shorter than the persist debounce plus poll could manage.
test("publish enables as soon as an edit diverges", async ({ page }) => {
  await openDemo(page);

  // A new page opens in edit mode with an empty draft: nothing to publish.
  await page.getByTestId("new-page").click();
  await page.waitForURL(/\/p\/.+edit=1/);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await expect(page.getByTestId("publish-page")).toBeDisabled();

  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("hello");
  await expect(page.getByTestId("publish-page")).toBeEnabled({ timeout: 1200 });
});

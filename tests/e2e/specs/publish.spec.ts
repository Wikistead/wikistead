import { test, expect } from "@playwright/test";
import { openDemo, sleep, API } from "../helpers";

// Draft and publish: a new page opens in the editor as a draft, the draft is hidden in view mode until
// published, publishing shows it, and a later edit shows the "unpublished changes" indicator and sidebar
// dot.
test("a draft stays hidden until publish, then shows, then gets the unpublished badge", async ({ page }) => {
  await openDemo(page);

  // (1) Create from the sidebar. The draft opens in the editor (?edit=1).
  await page.click("[data-testid=new-page]");
  await page.waitForURL(/\/p\/.*edit=1/);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await expect(page.locator("[data-testid=view-toggle]")).toBeVisible(); // in edit mode (Done button)

  // Type draft content and let it persist.
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("SECRETDRAFTXYZ visible only after publish");
  await sleep(2800);

  // (2) Before publishing: a "Draft" chip, and view shows the (empty) published snapshot.
  await expect(page.locator("[data-testid=draft-badge]")).toBeVisible();
  await page.click("[data-testid=view-toggle]"); // Done, back to view
  await sleep(500);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain("SECRETDRAFTXYZ");

  // (3) Publish from edit mode. It returns to view and the content appears.
  await page.click("[data-testid=edit-toggle]");
  await page.click("[data-testid=publish-page]"); // Playwright waits for it to be enabled
  await expect(page.locator("[data-testid=edit-toggle]")).toBeVisible({ timeout: 8000 }); // auto-view
  await expect
    .poll(async () => page.locator("[data-pane=preview] .cm-content").innerText(), { timeout: 8000 })
    .toContain("SECRETDRAFTXYZ");
  await expect(page.locator("[data-testid=draft-badge]")).toHaveCount(0);

  // (4) Edit again: the "unpublished changes" indicator appears.
  await page.click("[data-testid=edit-toggle]");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type(" MORE");
  await sleep(2800);
  await expect(page.locator("[data-testid=unpublished-badge]")).toBeVisible({ timeout: 8000 });

  // (5) The sidebar shows the unpublished dot without a reload: the published poll sees the dirty state
  // and invalidates the pages list. The dot overlays the page icon.
  await expect(page.locator("[data-testid=tree-page][data-selected] [data-testid=unpublished-dot]")).toBeVisible({ timeout: 10000 });
});

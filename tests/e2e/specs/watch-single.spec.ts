import { test, expect } from "@playwright/test";
import { openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The page ⋯ menu offers a single watch toggle. The server still supports subtree and space watches.
test("exactly one watch item in the ⋯ menu, and it toggles + persists", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const title = `watch-single-${Date.now()}`;
  await openScratch(page, title);

  await page.getByTestId("page-overflow-trigger").click();
  const toggle = page.getByTestId("watch-toggle");
  await expect(toggle).toBeVisible();
  // no subtree or space items
  await expect(page.getByTestId("watch-subtree-toggle")).toHaveCount(0);
  await expect(page.getByTestId("watch-space-toggle")).toHaveCount(0);

  const before = (await toggle.textContent())!;
  expect(before).toMatch(/Watch this page|このページをウォッチ/);
  await toggle.click();
  await sleep(500);

  // the same item now reads "unwatch" and survives a reload
  await page.getByTestId("page-overflow-trigger").click();
  await expect(page.getByTestId("watch-toggle")).toContainText(/Unwatch|ウォッチを解除/, { timeout: 5000 });
  await expect(page.getByTestId("watch-subtree-toggle")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.reload();
  await page.waitForSelector("[data-testid=page-overflow-trigger]");
  await page.getByTestId("page-overflow-trigger").click();
  await expect(page.getByTestId("watch-toggle"), "watching survives a reload").toContainText(/Unwatch|ウォッチを解除/, { timeout: 8000 });

  // unwatch to leave the shared dev tenant clean
  await page.getByTestId("watch-toggle").click();
  await sleep(400);
});

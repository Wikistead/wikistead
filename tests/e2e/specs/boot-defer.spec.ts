import { test, expect, type Page } from "@playwright/test";
import { openScratch, sleep } from "../helpers";

// The watch state is fetched only when the ⋯ menu opens.

const recordWatchGets = (page: Page, log: string[]) =>
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.endsWith("/watches") && r.method() === "GET") log.push(u.search);
  });

test("the watch state loads when the menu opens, not at page open", async ({ page }) => {
  const calls: string[] = [];
  recordWatchGets(page, calls);
  await openScratch(page, `watch-defer-${Date.now()}`);
  await sleep(1500);
  expect(calls, "no watch fetch on page open").toHaveLength(0);

  // opening the menu fetches the state
  await page.getByTestId("page-overflow-trigger").click();
  const toggle = page.getByTestId("watch-toggle");
  await expect(toggle).toBeVisible({ timeout: 8000 });
  await expect(toggle).toBeEnabled({ timeout: 8000 });
  expect(calls.length, "the menu open fetched the state").toBeGreaterThanOrEqual(1);

  // watch, verify, unwatch
  await toggle.click();
  await sleep(600);
  await page.getByTestId("page-overflow-trigger").click();
  await expect(toggle, "the toggle took effect").toContainText(/Unwatch|ウォッチを解除/, { timeout: 8000 });
  await toggle.click();
  await sleep(600);
});

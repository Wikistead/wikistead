import { test, expect } from "@playwright/test";
import { sleep } from "../helpers";

// The space Moderation tab and the header entry show the review queue with a proper empty state.
// Which items appear is tested server-side.
test("the space settings Moderation tab shows the review queue", async ({ page }) => {
  await page.goto("/spaces/demo_space/settings/general");
  const tab = page.getByTestId("settings-tab-moderation");
  await expect(tab, "space settings opened").toBeVisible({ timeout: 10_000 });
  await tab.click();
  await expect(page.getByTestId("space-moderation")).toBeVisible();
  await expect(page.getByTestId("moderation-queue").getByRole("heading")).toBeVisible();
  await expect(page.getByTestId("space-abuse-filter").getByRole("heading")).toBeVisible({ timeout: 10_000 });
  await sleep(500);
  const queue = page.getByTestId("moderation-queue").getByTestId("review-queue");
  await expect(queue).toBeVisible();
  // type + status filters, with no space filter inside one space
  await expect(queue.getByTestId("review-filter-type")).toBeVisible();
  await expect(queue.getByTestId("review-filter-status")).toBeVisible();
  await expect(queue.getByTestId("review-filter-space")).toHaveCount(0);
  // Cards or the empty state, never a blank panel.
  await expect(queue.getByTestId("review-list").or(queue.getByTestId("review-empty"))).toBeVisible({ timeout: 10_000 });
  // A denial must not look like an empty queue.
  await expect(page.getByTestId("moderation-denied")).toHaveCount(0);
});

test("a moderator reaches the review queue from the header", async ({ page }) => {
  await page.goto("/spaces/demo_space/settings/general");
  const entry = page.getByTestId("review-queue-button");
  await expect(entry, "the dev admin sees the entry").toBeVisible({ timeout: 10_000 });
  await entry.click();
  await expect(page).toHaveURL(/\/review-queue$/);
  await expect(page.getByTestId("review-queue-page")).toBeVisible();
  const queue = page.getByTestId("review-queue");
  await expect(queue.getByTestId("review-list").or(queue.getByTestId("review-empty"))).toBeVisible({ timeout: 10_000 });
});

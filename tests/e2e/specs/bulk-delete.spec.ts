import { test, expect, type Page } from "@playwright/test";
import { openDemo, PAGE_API, sleep } from "../helpers";

// Bulk delete from the space Pages tab, in a throwaway space. Per-page authorization and
// partial success are tested server-side.
const H = { Authorization: "Bearer dev-token" };

async function seedSpaceWithPages(page: Page, titles: string[]): Promise<string> {
  return page.evaluate(async ({ api, headers, titles }) => {
    const s = await (await fetch(`${api}/spaces`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ name: `bulk-del-e2e-${Date.now()}` }) })).json();
    for (const title of titles) {
      await fetch(`${api}/spaces/${s.id}/pages`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ title }) });
    }
    return s.id as string;
  }, { api: PAGE_API, headers: H, titles });
}

test("select pages, confirm, and they are bulk-deleted (partial-success report)", async ({ page }) => {
  await openDemo(page);
  const spaceId = await seedSpaceWithPages(page, ["Bulk A", "Bulk B", "Bulk C"]);
  await page.goto(`/spaces/${spaceId}/settings/pages`);
  await expect(page.getByTestId("space-pages")).toBeVisible({ timeout: 10000 });
  await page.waitForSelector("[data-testid=space-page-row]", { timeout: 10000 });
  await sleep(300);
  await expect(page.getByTestId("space-page-row")).toHaveCount(3);

  // no bulk bar until something is selected
  await expect(page.getByTestId("space-pages-bulkbar")).toHaveCount(0);

  // select two of the three via their row checkboxes
  const rowA = page.getByTestId("space-page-row").filter({ hasText: "Bulk A" });
  const rowB = page.getByTestId("space-page-row").filter({ hasText: "Bulk B" });
  await rowA.getByTestId("bulk-select-row").check();
  await rowB.getByTestId("bulk-select-row").check();

  await expect(page.getByTestId("space-pages-bulkbar")).toBeVisible();
  await expect(page.getByTestId("bulk-selected-count")).toContainText("2");

  // a small selection needs no typed confirmation
  await page.getByTestId("bulk-delete").click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await expect(page.getByTestId("typed-confirm-input")).toHaveCount(0);
  await page.getByTestId("bulk-delete-confirm").click();

  // only the unselected page remains
  await expect(page.getByTestId("space-page-row")).toHaveCount(1, { timeout: 10000 });
  await expect(page.getByTestId("space-page-row").filter({ hasText: "Bulk C" })).toBeVisible();
  await expect(page.getByTestId("space-pages-bulkbar")).toHaveCount(0);
});

import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";

// The bulk-select checkbox has a tap-sized hit area around the 13px input, and the title
// cell still navigates.
const H = { Authorization: "Bearer dev-token" };

async function seedSpaceWithPages(page: Page, titles: string[]): Promise<string> {
  return page.evaluate(async ({ api, headers, titles }) => {
    const s = await (await fetch(`${api}/spaces`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ name: `hit-e2e-${Date.now()}` }) })).json();
    for (const title of titles) {
      await fetch(`${api}/spaces/${s.id}/pages`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ title }) });
    }
    return s.id as string;
  }, { api: PAGE_API, headers: H, titles });
}

test("the row checkbox is hittable around itself, and the title still navigates", async ({ page }) => {
  await openDemo(page);
  const spaceId = await seedSpaceWithPages(page, ["Hit A", "Hit B"]);
  await page.goto(`/spaces/${spaceId}/settings/pages`);
  await page.waitForSelector("[data-testid=space-page-row]", { timeout: 10000 });
  await sleep(300);

  // at least 32px in both axes
  const hit = page.getByTestId("bulk-select-row-hit").first();
  const box = (await hit.boundingBox())!;
  expect(box.width, "hit area width").toBeGreaterThanOrEqual(32);
  expect(box.height, "hit area height").toBeGreaterThanOrEqual(32);

  // clicking the padding outside the input toggles it
  const input = page.getByTestId("bulk-select-row").first();
  await expect(input).not.toBeChecked();
  await page.mouse.click(box.x + 2, box.y + 2);
  await sleep(200);
  await expect(input, "a click on the padding toggles").toBeChecked();

  // same for select-all
  const allBox = (await page.getByTestId("bulk-select-all-hit").boundingBox())!;
  expect(allBox.width).toBeGreaterThanOrEqual(32);
  expect(allBox.height).toBeGreaterThanOrEqual(32);

  // clicking the title still navigates
  await page.getByTestId("space-page-row").filter({ hasText: "Hit B" }).getByText("Hit B").click();
  await sleep(800);
  await expect(page, "the title click still navigates").toHaveURL(/\/p\//);
});

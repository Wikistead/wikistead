import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";

// The sidebar expand toggle has a 24×24 hit box around its 14×14 icon, without shifting title indent.
async function mkPage(page: Page, title: string, parentId?: string): Promise<string> {
  return page.evaluate(async ({ api, title, parentId }) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title, ...(parentId ? { parentId } : {}) }),
    });
    return (await r.json()).id as string;
  }, { api: PAGE_API, title, parentId });
}

test("the expand toggle has a 24px hit box without breaking alignment or row clicks", async ({ page }) => {
  await openDemo(page);
  const stamp = Date.now();
  const parentId = await mkPage(page, `hitbox-parent-${stamp}`);
  await mkPage(page, `hitbox-child-${stamp}`, parentId);
  const leafId = await mkPage(page, `hitbox-leaf-${stamp}`);
  await page.reload();
  await page.waitForSelector("[data-testid=tree-page]");
  await sleep(600);

  const parentRow = page.locator("[data-testid=tree-page]", { hasText: `hitbox-parent-${stamp}` }).first();
  const leafRow = page.locator("[data-testid=tree-page]", { hasText: `hitbox-leaf-${stamp}` }).first();
  await parentRow.scrollIntoViewIfNeeded();

  const toggle = parentRow.getByTestId("tree-expand-toggle");
  const box = (await toggle.boundingBox())!;
  expect(box.width, "toggle hit width").toBeGreaterThanOrEqual(23);
  expect(box.height, "toggle hit height").toBeGreaterThanOrEqual(23);

  // A click in the corner, outside the icon, expands.
  const childRow = page.locator("[data-testid=tree-page]", { hasText: `hitbox-child-${stamp}` });
  await expect(childRow).toHaveCount(0);
  await page.mouse.click(box.x + 2, box.y + 2);
  await expect(childRow.first()).toBeVisible({ timeout: 5000 });
  // Collapse from the opposite corner.
  const box2 = (await toggle.boundingBox())!;
  await page.mouse.click(box2.x + box2.width - 2, box2.y + box2.height - 2);
  await expect(childRow).toHaveCount(0, { timeout: 5000 });

  // A childless row's title lines up with a parent's.
  const parentTitleX = (await parentRow.locator("[data-testid=tree-page-name]").boundingBox())!.x;
  const leafTitleX = (await leafRow.locator("[data-testid=tree-page-name]").boundingBox())!.x;
  expect(Math.abs(parentTitleX - leafTitleX), "title indent parity").toBeLessThanOrEqual(1);

  // Clicking the title still opens the page.
  await leafRow.locator("[data-testid=tree-page-name]").click();
  await expect(page).toHaveURL(new RegExp(`/p/${leafId}`), { timeout: 8000 });
});

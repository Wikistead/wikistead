import { test, expect } from "@playwright/test";
import { openScratch, sleep, PAGE_API } from "../helpers";
// Each test opens its own scratch page: `demo` is the space's home page, which is shown above the tree,
// outside its rows. Pinning is in the row menu. A pinned page shows an always-visible ★ (click to
// unpin) and the menu drops "pin page".
test("pin lives in the row menu and a pinned page shows an always-visible star", async ({ page }) => {
  await openScratch(page, `pin-row-${Date.now().toString(36)}`); // a fresh page: unpinned, and the selected row
  await page.waitForSelector("[data-testid=tree-page][data-selected]");
  const row = page.locator("[data-testid=tree-page][data-selected]").first();

  // Unpinned: no pin button on the row, only in the menu.
  await expect(row.locator("[data-testid=tree-pin-toggle]")).toHaveCount(0);
  await row.locator("[data-testid=page-actions]").click();
  const menu = page.locator("[data-testid=page-menu][data-state=open]");
  await menu.waitFor();
  await expect(menu.getByTestId("tree-pin-menu-item")).toBeVisible();
  await menu.getByTestId("tree-pin-menu-item").click();
  await sleep(700);

  // Pinned: the ★ is always visible and the menu no longer offers "pin page".
  await expect(row.locator("[data-testid=tree-pin-toggle]")).toBeVisible();
  await row.locator("[data-testid=page-actions]").click();
  const menu2 = page.locator("[data-testid=page-menu][data-state=open]");
  await menu2.waitFor();
  await expect(menu2.getByTestId("tree-pin-menu-item")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Unpin via the ★; it disappears.
  await row.locator("[data-testid=tree-pin-toggle]").click();
  await sleep(700);
  await expect(row.locator("[data-testid=tree-pin-toggle]")).toHaveCount(0);
});

// The row menu has zero width (opacity 0 alone would still take space) on an idle, non-selected row and grows on hover, so
// the title gets the full width.
test("the row menu is zero-width until hover on a non-selected row", async ({ page }) => {
  await openScratch(page, `row-menu-${Date.now().toString(36)}`); // the selected row is a different page
  await page.waitForSelector("[data-testid=tree-page][data-selected]");
  await page.evaluate(async (api) => {
    await fetch(`${api}/spaces/demo_space/pages`, { method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify({ title: "Sibling-row" }) });
  }, PAGE_API);
  await page.reload();
  await page.waitForSelector("[data-testid=tree-page]");

  const other = page.locator("[data-testid=tree-page]:not([data-selected])", { hasText: "Sibling-row" }).first();
  // The width animation is on the grid wrapper (tree-row-menu), collapsed to 0fr when idle.
  const menuWrap = other.locator("[data-testid=tree-row-menu]");
  const widthOf = () => menuWrap.evaluate((el) => (el as HTMLElement).getBoundingClientRect().width);

  expect(await widthOf(), "zero-width by default on an idle non-selected row").toBeLessThan(2);
  await other.hover();
  await sleep(250);
  expect(await widthOf(), "takes its real width on hover").toBeGreaterThan(10);
});

// The trailing icons sit flush right when idle and move left when the menu slides in. Uses a pinned,
// non-selected sibling so the ★ is always rendered and the row can go idle.
test("the pinned ★ is flush-right when idle and moves left when the menu reveals on hover", async ({ page }) => {
  await openScratch(page, `row-menu-${Date.now().toString(36)}`); // the selected row is a different page
  await page.waitForSelector("[data-testid=tree-page][data-selected]");
  await page.evaluate(async (api) => {
    await fetch(`${api}/spaces/demo_space/pages`, { method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify({ title: "Flush-row" }) });
  }, PAGE_API);
  await page.reload();
  await page.waitForSelector("[data-testid=tree-page]");
  const sib = page.locator("[data-testid=tree-page]:not([data-selected])", { hasText: "Flush-row" }).first();

  // Pin it (hover, menu, Pin) so the ★ is always rendered.
  await sib.hover();
  await sib.locator("[data-testid=page-actions]").click();
  await page.locator("[data-testid=page-menu][data-state=open]").waitFor();
  await page.getByTestId("tree-pin-menu-item").click();
  await sleep(700);
  await page.mouse.move(2, 2); // leave the row
  await page.keyboard.press("Escape");
  await sleep(250);

  const sibStar = sib.locator("[data-testid=tree-pin-toggle]");
  await expect(sibStar).toBeVisible();
  const starRight = () => sibStar.evaluate((el) => (el as HTMLElement).getBoundingClientRect().right);
  const rowRight = await sib.evaluate((el) => (el as HTMLElement).getBoundingClientRect().right);

  const idleStarRight = await starRight();
  // Idle: the ★ sits within the pr-2 padding (about 8px) of the right edge.
  expect(rowRight - idleStarRight, "★ flush at the right edge when the menu is collapsed").toBeLessThan(20);

  await sib.hover();
  await sleep(250);
  const hoverStarRight = await starRight();
  // Hover: the menu takes its width and pushes the ★ left.
  expect(hoverStarRight, "★ glides left as the menu slides in").toBeLessThan(idleStarRight - 4);
});

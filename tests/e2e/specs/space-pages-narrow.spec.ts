import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";

// On narrow viewports the space settings "Pages" table keeps a readable title column and scrolls inside
// its own box.

async function openPagesTab(page: import("@playwright/test").Page) {
  await openDemo(page);
  const spaceId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces`, { headers: { Authorization: "Bearer dev-token" } });
    const body = (await r.json()) as { spaces?: { id: string; name: string }[] } | { id: string; name: string }[];
    const spaces = Array.isArray(body) ? body : (body.spaces ?? []);
    return spaces[0]!.id;
  }, PAGE_API);
  await page.goto(`/spaces/${spaceId}/settings/pages`);
  await expect(page.getByTestId("space-pages")).toBeVisible({ timeout: 10000 });
  await page.waitForSelector("[data-testid=space-page-row]", { timeout: 10000 });
  await sleep(300);
}

test("at 520px the title column stays readable and the table scrolls in its own box", async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 900 });
  await openPagesTab(page);

  // the first column is a checkbox, so the title is the second cell
  const titleCell = page.locator("[data-testid=space-page-row] td").nth(1);
  const w = await titleCell.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  expect(w, "the title column keeps a usable width").toBeGreaterThan(120);

  // truncates instead of wrapping
  const inner = titleCell.locator("div").first();
  expect(await inner.evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");
  const h = await titleCell.evaluate((el) => Math.round(el.getBoundingClientRect().height));
  expect(h, "one line, not a wrapped block").toBeLessThan(60);

  // the status badge stays on one line
  const badgeH = await page.locator("[data-testid=space-page-row] td").nth(2).evaluate((el) => Math.round(el.getBoundingClientRect().height));
  expect(badgeH).toBeLessThan(60);

  // only the table's scroller overflows
  const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(docOverflow, "the page does not scroll horizontally").toBe(false);
  const scroller = page.getByTestId("space-pages-scroller");
  expect(await scroller.evaluate((el) => getComputedStyle(el).overflowX)).toBe("auto");
});

test("a wide viewport is unchanged (title takes the remaining width)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openPagesTab(page);
  const w = await page.locator("[data-testid=space-page-row] td").nth(1).evaluate((el) => Math.round(el.getBoundingClientRect().width));
  expect(w, "wide layout still gives the title the leftover width").toBeGreaterThan(300);
});

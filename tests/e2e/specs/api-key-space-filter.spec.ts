import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The target-space list in the API key form stays bounded and can be filtered. `/spaces` is stubbed
// with 40 spaces (GET only).
const N = 40;
const SPACES = Array.from({ length: N }, (_, i) => ({
  id: `spfilter-${i}`,
  tenantId: "tenant_dev",
  name: i === 7 ? "Marketing" : `Space ${String(i).padStart(2, "0")}`,
  createdAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
  capability: "manage",
}));

async function openNarrow(page: import("@playwright/test").Page) {
  // Match the path exactly: `**/api/spaces` would also catch `/api/spaces/<id>/pages`.
  await page.route((url) => url.pathname === "/api/spaces", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    // The route pages and typing searches with `?q=`, so answer both. A search returns a cursor, which
    // means the server has more matches.
    const q = new URL(route.request().url()).searchParams.get("q")?.trim() ?? "";
    const body = q
      ? { spaces: SPACES.filter((s) => s.name.toLowerCase().includes(q.toLowerCase())), nextCursor: "more-beyond-this-page" }
      : { spaces: SPACES, nextCursor: null };
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await openDemo(page);
  await page.goto("/admin/api");
  const toggle = page.getByTestId("api-key-narrow-toggle");
  await expect(toggle, "the create form is on screen").toBeVisible({ timeout: 20_000 });
  await toggle.click();
  await expect(page.getByTestId("api-key-space-list")).toBeVisible({ timeout: 10_000 });
  await sleep(300);
}

test("forty spaces do not stretch the form and the filter narrows them", async ({ page }) => {
  test.setTimeout(120_000);
  await openNarrow(page);

  const list = page.getByTestId("api-key-space-list");
  expect(await page.getByTestId("api-key-space-option").count(), "all stubbed spaces are listed").toBe(N);

  // the list scrolls instead of growing
  const box = await list.evaluate((el) => ({
    h: el.getBoundingClientRect().height, scroll: el.scrollHeight, overflow: getComputedStyle(el).overflowY,
  }));
  expect(box.scroll, "the rows overflow the list").toBeGreaterThan(box.h);
  expect(box.overflow, "the list scrolls").toMatch(/auto|scroll/);
  expect(box.h, "the list height is capped").toBeLessThan(500);

  // nothing is withheld yet, so no "more" notice
  await expect(page.getByTestId("api-key-space-more"), "no more-matches notice").toHaveCount(0);

  // the filter narrows
  await page.getByTestId("api-key-space-filter").fill("Marketing");
  await sleep(250);
  expect(await page.getByTestId("api-key-space-option").count(), "the filter narrows to one").toBe(1);
  // the server reports more matches, so the list must say it is not complete
  await expect(page.getByTestId("api-key-space-more"), "the more-matches notice shows").toBeVisible();
});

test("a ticked space stays visible while filtering", async ({ page }) => {
  test.setTimeout(120_000);
  await openNarrow(page);

  // tick one, then filter to something it cannot match
  await page.getByTestId("api-key-space-spfilter-0").check();
  await page.getByTestId("api-key-space-filter").fill("Marketing");
  await sleep(250);

  await expect(page.getByTestId("api-key-space-spfilter-0"),
    "the ticked space stays visible").toBeVisible();
  await expect(page.getByTestId("api-key-space-spfilter-0")).toBeChecked();
  await expect(page.getByTestId("api-key-space-spfilter-7"), "the match is shown").toBeVisible();
});

test("the filter and the list are reachable from the keyboard alone", async ({ page }) => {
  test.setTimeout(120_000);
  await openNarrow(page);

  const filter = page.getByTestId("api-key-space-filter");
  await filter.focus();
  await filter.type("Marketing", { delay: 20 });
  await sleep(250);
  // Tab from the filter lands on a checkbox in the narrowed list.
  await page.keyboard.press("Tab");
  const landed = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? "");
  expect(landed, `Tab from the filter reached ${landed || "nothing"}`).toMatch(/^api-key-space-/);
  await page.keyboard.press("Space");
  await sleep(150);
  expect(await page.getByTestId("api-key-space-spfilter-7").isChecked(), "Space ticked the focused option")
    .toBe(true);
});

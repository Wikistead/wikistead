import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// A page list whose box is the last thing on the screen reaches the bottom of the screen instead of
// stopping at its fixed cap (26rem) above empty space.
// Needs real layout (the arithmetic is covered in scroll-box-fill.test.ts).
const overview = (from: number, count: number, more: boolean) => ({
  items: Array.from({ length: count }, (_, i) => ({
    id: `p${from + i}`, title: `Page ${from + i}`, published: true, hasUnpublishedChanges: false, grantCount: 0, linkCount: 0,
  })),
  nextCursor: more ? `${from + count}|p${from + count}` : null,
});

test("the last list on screen reaches the bottom", async ({ page }) => {
  test.setTimeout(120_000);
  const asked: string[] = [];
  await page.route("**/api/spaces/*/pages-overview**", (route) => {
    const url = new URL(route.request().url());
    asked.push(url.search);
    const cursor = url.searchParams.get("cursor");
    const from = cursor ? Number(cursor.split("|")[0]) : 0;
    // A short page: a tall box is not full after the first page and must request the next itself.
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(overview(from, 10, from + 10 < 500)) });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await openDemo(page);
  await page.goto("/spaces/demo_space/settings/pages");
  const box = page.getByTestId("space-pages-scroller");
  await expect(box).toBeVisible({ timeout: 15_000 });
  await sleep(1500);

  const g = await box.evaluate((el) => {
    const scroller = document.querySelector("[data-testid=settings-content]")!;
    return {
      gap: Math.round(window.innerHeight - el.getBoundingClientRect().bottom),
      height: Math.round(el.getBoundingClientRect().height),
      pageScrolls: scroller.scrollHeight > scroller.clientHeight + 1,
    };
  });
  expect(g.height, `the box is ${g.height}px — still the 416px cap?`).toBeGreaterThan(416);
  expect(g.gap, `${g.gap}px of empty screen is left under the box`).toBeLessThanOrEqual(40);
  expect(g.gap, "the box runs past the bottom of the screen").toBeGreaterThanOrEqual(0);
  expect(g.pageScrolls, "the box gave the page a second scrollbar").toBe(false);
  expect(asked.length, `a box not yet full asked for the next page :: ${JSON.stringify(asked)}`).toBeGreaterThan(1);
});

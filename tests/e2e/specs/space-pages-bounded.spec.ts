import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The space's page list stays a bounded box and loads by cursor, and its filter queries the server.
// The list is stubbed because authoring 500 real pages is slow.
const PAGE_SIZE = 50;

const overviewPage = (from: number, count: number, more: boolean) => ({
  items: Array.from({ length: count }, (_, i) => ({
    id: `p${from + i}`, title: `Page ${from + i}`, published: i % 2 === 0,
    hasUnpublishedChanges: false, grantCount: 0, linkCount: 0,
  })),
  nextCursor: more ? `${from + count}|p${from + count}` : null,
});

test("five hundred pages do not make a five-hundred-row screen", async ({ page }) => {
  test.setTimeout(120_000);
  const asked: string[] = [];
  await page.route("**/api/spaces/*/pages-overview**", (route) => {
    const url = new URL(route.request().url());
    asked.push(url.search || "(none)");
    const cursor = url.searchParams.get("cursor");
    const from = cursor ? Number(cursor.split("|")[0]) : 0;
    return route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify(overviewPage(from, PAGE_SIZE, from + PAGE_SIZE < 500)),
    });
  });

  await openDemo(page);
  await page.goto("/spaces/demo_space/settings/pages");
  await expect(page.getByTestId("space-pages-scroller")).toBeVisible({ timeout: 15_000 });
  await sleep(600);

  // the first response renders one page of rows
  const firstCount = await page.getByTestId("space-page-row").count();
  expect(firstCount, `${firstCount} rows after the first request`).toBeLessThanOrEqual(PAGE_SIZE);

  // the list box is bounded however long the data is
  const geom = await page.evaluate(() => ({
    box: Math.round(document.querySelector("[data-testid=space-pages-scroller]")!.getBoundingClientRect().height),
    doc: Math.round(document.documentElement.scrollHeight),
    win: window.innerHeight,
  }));
  expect(geom.box, `the list box grew to ${geom.box}px`).toBeLessThanOrEqual(600);
  expect(geom.doc, `the page is ${geom.doc}px tall in a ${geom.win}px window`).toBeLessThan(geom.win * 2);

  // scrolling to the end requests the next page by cursor
  await page.getByTestId("space-pages-scroller").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await sleep(1200);
  expect(asked.length, `scrolling to the end requests more: ${JSON.stringify(asked)}`).toBeGreaterThan(1);
  expect(asked.some((s) => s.includes("cursor=")), `the next request carries a cursor: ${JSON.stringify(asked)}`).toBe(true);
  expect(asked.some((s) => /offset=/i.test(s)), `no offset is used: ${JSON.stringify(asked)}`).toBe(false);

  // the box stays bounded after loading more
  const after = await page.evaluate(() =>
    Math.round(document.querySelector("[data-testid=space-pages-scroller]")!.getBoundingClientRect().height));
  expect(after, `the box grew to ${after}px after loading more`).toBeLessThanOrEqual(600);
});

test("the filter asks the server, not the rows already fetched", async ({ page }) => {
  test.setTimeout(120_000);
  const asked: string[] = [];
  await page.route("**/api/spaces/*/pages-overview**", (route) => {
    const url = new URL(route.request().url());
    asked.push(url.search || "(none)");
    const q = url.searchParams.get("q") ?? "";
    // like the server, the stub matches against all pages
    const items = q
      ? [{ id: "deep", title: `Page 499 ${q}`, published: false, hasUnpublishedChanges: false, grantCount: 0, linkCount: 0 }]
      : overviewPage(0, PAGE_SIZE, true).items;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items, nextCursor: null }) });
  });

  await openDemo(page);
  await page.goto("/spaces/demo_space/settings/pages");
  await expect(page.getByTestId("space-pages-filter")).toBeVisible({ timeout: 15_000 });
  await sleep(600);

  await page.getByTestId("space-pages-filter").fill("needle");
  await sleep(1200);
  expect(asked.some((s) => s.includes("q=needle")), `the filter reaches the server: ${JSON.stringify(asked)}`).toBe(true);
  // the match was never in the first page, so filtering on the client would miss it
  await expect(page.getByTestId("space-page-row"), "the screen shows the server's result").toHaveCount(1);
  await expect(page.getByText("Page 499 needle")).toBeVisible();
});

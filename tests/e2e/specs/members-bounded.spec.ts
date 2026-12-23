import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The members screen does not grow with the tenant (people, invites and groups share one table). Stubbed
// with 500 rows, and the cursor and query are checked through the requests the screen makes.
const PAGE_SIZE = 50;

const members = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({
  sub: `m${from + i}`, email: `m${from + i}@x.test`, displayName: `Member ${from + i}`,
  pictureUrl: null, role: "member", groups: null, createdAt: new Date(2026, 0, 1, 0, 0, from + i).toISOString(),
  identitySource: "oidc", deactivatedAt: null, deactivationReason: null, hasPassword: false,
}));

test("five hundred members do not make a five-hundred-row screen", async ({ page }) => {
  test.setTimeout(120_000);
  const asked: string[] = [];
  await page.route("**/api/members**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/invites")) return route.fulfill({ status: 200, contentType: "application/json", body: '{"invites":[]}' });
    asked.push(url.search || "(none)");
    const cursor = url.searchParams.get("cursor");
    const from = cursor ? Number(cursor.split("|")[1]?.replace("m", "") ?? 0) + 1 : 0;
    const more = from + PAGE_SIZE < 500;
    const page1 = members(from, PAGE_SIZE);
    return route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({
        members: page1,
        nextCursor: more ? `${page1[page1.length - 1]!.createdAt}|${page1[page1.length - 1]!.sub}` : null,
      }),
    });
  });

  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-scroller")).toBeVisible({ timeout: 15_000 });
  await sleep(700);

  // One page of rows.
  const rows = await page.locator("[data-testid=member-row-group]").count();
  expect(rows, `the screen drew ${rows} rows for the first request`).toBeLessThanOrEqual(PAGE_SIZE + 5);

  // The screen height stays bounded however much data there is.
  const geom = await page.evaluate(() => ({
    box: Math.round(document.querySelector("[data-testid=members-scroller]")!.getBoundingClientRect().height),
    doc: Math.round(document.documentElement.scrollHeight),
    win: window.innerHeight,
  }));
  expect(geom.box, `the list box grew to ${geom.box}px`).toBeLessThanOrEqual(600);
  expect(geom.doc, `the page is ${geom.doc}px tall in a ${geom.win}px window`).toBeLessThan(geom.win * 2);

  // Scrolling to the end requests the next page with a cursor.
  await page.getByTestId("members-scroller").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await sleep(1200);
  expect(asked.length, `the box asked again :: ${JSON.stringify(asked)}`).toBeGreaterThan(1);
  expect(asked.some((s) => s.includes("cursor=")), `with a cursor :: ${JSON.stringify(asked)}`).toBe(true);
  expect(asked.some((s) => /offset=/i.test(s)), `and never an offset :: ${JSON.stringify(asked)}`).toBe(false);
});

test("the members filter asks the server", async ({ page }) => {
  test.setTimeout(120_000);
  const asked: string[] = [];
  await page.route("**/api/members**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/invites")) return route.fulfill({ status: 200, contentType: "application/json", body: '{"invites":[]}' });
    asked.push(url.search || "(none)");
    const q = url.searchParams.get("q") ?? "";
    // Answered over the full set, as a server would.
    const body = q
      ? { members: [{ ...members(499, 1)[0]!, displayName: `Member 499 ${q}` }], nextCursor: null }
      : { members: members(0, PAGE_SIZE), nextCursor: "x|m49" };
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });

  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });
  await sleep(700);

  await page.getByTestId("members-filter").fill("needle");
  await sleep(1200);
  expect(asked.some((s) => s.includes("q=needle")), `the filter reached the server :: ${JSON.stringify(asked)}`).toBe(true);
  // A member outside the first page is found, which client-side filtering of the first fifty would miss.
  await expect(page.getByText("Member 499 needle")).toBeVisible({ timeout: 5_000 });
});

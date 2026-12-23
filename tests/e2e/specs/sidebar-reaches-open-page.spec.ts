import { test, expect, request as pwRequest } from "@playwright/test";
import { API, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A link to a deep page opens with its row highlighted and in view. The paint fetches only the first
// window of each ancestor branch, so a page past row 30 must be fetched by the reach effect. The
// fixture is larger than PAINT_LIMIT (30) so the target is outside the first window.
const PAGES = 61;

async function makeSpace(name: string, pages = PAGES) {
  const api = await pwRequest.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: "Bearer dev-token", Host: "dev.localhost" } });
  const created = await api.post(`/spaces`, { data: { name: `${name}-${Date.now()}` } });
  expect(created.ok(), `space create: ${created.status()}`).toBe(true);
  const spaceId = ((await created.json()) as { id: string }).id;
  const pageIds: string[] = [];
  for (let i = 0; i < pages; i++) {
    const r = await api.post(`/spaces/${spaceId}/pages`, { data: { title: `Page ${String(i).padStart(3, "0")}` } });
    expect(r.ok(), `page ${i}: ${r.status()} ${await r.text()}`).toBe(true);
    pageIds.push(((await r.json()) as { id: string }).id);
  }
  return { spaceId, pageIds };
}

/** The scrollable element react-arborist virtualises inside, found by measurement (class names are unreliable). */
const SCROLLER = `(() => {
  const row = document.querySelector("[data-testid=sidebar] [data-testid=tree-page]");
  for (let el = row?.parentElement ?? null; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight + 4) return el;
  }
  return null;
})()`;

test("opening a link to a page past the first window shows its row, in view", async ({ browser }) => {
  test.setTimeout(240_000);
  const { spaceId, pageIds } = await makeSpace("sidebar-reach");
  const deep = pageIds[PAGES - 1]!; // rank 59 of 60, outside the first window

  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  // Count sidebar requests too, so an unbounded loop over `more:` rows fails.
  const branchCalls: string[] = [];
  const pathCalls: string[] = [];
  page.on("request", (r) => {
    const u = r.url();
    if (u.includes("/pages/branch")) branchCalls.push(u);
    if (/\/pages\/[^/]+\/path/.test(u)) pathCalls.push(u);
  });
  await page.addInitScript((v) => { try { localStorage.setItem("wks.activeSpace", v) } catch { /* private mode */ } }, spaceId);
  await page.goto(`/p/${deep}`);
  await page.waitForSelector("[data-testid=sidebar] [data-testid=tree-page]");

  const row = page.locator(`[data-testid=sidebar] [data-testid=tree-page][data-selected]`);
  await expect.poll(async () => await row.count(), { timeout: 20_000, message: "the open page's row never appeared in the sidebar" })
    .toBeGreaterThan(0);

  // Check it is in view. react-arborist also mounts rows near the viewport, which may be below the box.
  const inside = await page.evaluate(`(() => {
    const el = document.querySelector("[data-testid=sidebar] [data-testid=tree-page][data-selected]");
    const box = ${SCROLLER};
    if (!el || !box) return null;
    const a = el.getBoundingClientRect(), b = box.getBoundingClientRect();
    return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
  })()`);
  expect(inside, "the row is in the scroller's box, not just mounted below it").toBe(true);

  // The tree can rebuild after the first scroll, and the selected row must stay aligned once it settles.
  await sleep(1_500);
  const settledInside = await page.evaluate(`(() => {
    const el = document.querySelector("[data-testid=sidebar] [data-testid=tree-page][data-selected]");
    const box = ${SCROLLER};
    if (!el || !box) return null;
    const a = el.getBoundingClientRect(), b = box.getBoundingClientRect();
    return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
  })()`);
  expect(settledInside, "the selected row stays aligned after tree layout settles").toBe(true);

  // On reload, reach must add the deep window and keep the first one, so scroll to the top
  // and check that Page 000 is still there.
  await page.evaluate(`(() => { const box = ${SCROLLER}; if (box) box.scrollTop = 0 })()`);
  await expect(page.getByText("Page 000", { exact: true }), "the first window survives deep-page reach on reload")
    .toBeVisible();

  // One path request, and one branch request per level.
  expect(pathCalls.length, `path requests: ${pathCalls.length}`).toBeLessThanOrEqual(1);
  expect(branchCalls.length, `branch requests: ${branchCalls.length}`)
    .toBeLessThanOrEqual(4);
});

test("upward reading is not pulled back when the gap window lands", async ({ browser }) => {
  test.setTimeout(240_000);
  // The `more:` row fetches as soon as it mounts. Inserting the gap's rows must not pull a user who has
  // scrolled upward back toward the selection.
  const { spaceId, pageIds } = await makeSpace("sidebar-upward-anchor");
  const deep = pageIds[PAGES - 1]!;

  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  let held = false;
  let releaseGap!: () => void;
  let announceGap!: () => void;
  const gapStarted = new Promise<void>((resolve) => { announceGap = resolve; });
  const gapReleased = new Promise<void>((resolve) => { releaseGap = resolve; });
  await page.route("**/spaces/*/pages/branch?*", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    // The reach effect's fetch sends a `cursor` with an explicit `limit`. The eager `more:` loadMore
    // sends no `limit`, and that is the request held here.
    if (!params.get("cursor") || params.has("limit")) return route.continue();
    if (!held) {
      held = true;
      announceGap();
      await gapReleased;
    }
    await route.continue();
  });
  await page.addInitScript((value) => {
    try { localStorage.setItem("wks.activeSpace", value) } catch { /* private mode */ }
  }, spaceId);
  await page.goto(`/p/${deep}`);

  // The eager fetch fires without any input.
  await gapStarted;
  await expect(page.locator("[data-testid=tree-branch-more][data-loading=true] [role=status]"), "loading occupies the future page row")
    .toBeVisible();

  // Scroll upward while that fetch is in flight.
  const scrollerRect = await page.evaluate(`(() => {
    const box = ${SCROLLER};
    if (!box) return null;
    const r = box.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
  expect(scrollerRect, "the virtual tree scroller exists").toBeTruthy();
  await page.mouse.move(scrollerRect!.x + scrollerRect!.width / 2, scrollerRect!.y + scrollerRect!.height / 2);
  await page.mouse.wheel(0, -500);
  await sleep(150);
  const readerTop = await page.evaluate(`(() => ${SCROLLER}?.scrollTop ?? null)()`);
  expect(readerTop, "the wheel scrolled upward").not.toBeNull();

  releaseGap();
  await sleep(1_500);
  const afterInsert = await page.evaluate(`(() => ${SCROLLER}?.scrollTop ?? null)()`);
  expect(afterInsert, "the gap insertion did not snap back toward the selected row")
    .toBeLessThanOrEqual(readerTop! + 40);
});

test("a page nested under a row that is itself past the first window is reached", async ({ browser }) => {
  test.setTimeout(300_000);
  // Two levels outside the first window: the parent is row 39 of the root branch and the target row 39
  // of the parent's branch, so both levels must be positioned.
  const api = await pwRequest.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: "Bearer dev-token", Host: "dev.localhost" } });
  const created = await api.post(`/spaces`, { data: { name: `sidebar-reach-deep-${Date.now()}` } });
  expect(created.ok(), `space create: ${created.status()}`).toBe(true);
  const spaceId = ((await created.json()) as { id: string }).id;
  const roots: string[] = [];
  for (let i = 0; i < 40; i++) {
    const r = await api.post(`/spaces/${spaceId}/pages`, { data: { title: `Root ${String(i).padStart(3, "0")}` } });
    expect(r.ok(), `root ${i}: ${r.status()}`).toBe(true);
    roots.push(((await r.json()) as { id: string }).id);
  }
  const parent = roots[39]!;
  const kids: string[] = [];
  for (let i = 0; i < 40; i++) {
    const r = await api.post(`/spaces/${spaceId}/pages`, { data: { title: `Kid ${String(i).padStart(3, "0")}`, parentId: parent } });
    expect(r.ok(), `kid ${i}: ${r.status()}`).toBe(true);
    kids.push(((await r.json()) as { id: string }).id);
  }
  const deep = kids[39]!;

  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  const branchCalls: string[] = [];
  page.on("request", (r) => { if (r.url().includes("/pages/branch")) branchCalls.push(r.url()); });
  await page.addInitScript((v) => { try { localStorage.setItem("wks.activeSpace", v) } catch { /* private mode */ } }, spaceId);
  await page.goto(`/p/${deep}`);
  await page.waitForSelector("[data-testid=sidebar] [data-testid=tree-page]");

  const row = page.locator(`[data-testid=sidebar] [data-testid=tree-page][data-selected]`);
  await expect.poll(async () => await row.count(), { timeout: 20_000, message: "the nested open page's row never appeared" })
    .toBeGreaterThan(0);
  const inside = await page.evaluate(`(() => {
    const el = document.querySelector("[data-testid=sidebar] [data-testid=tree-page][data-selected]");
    const box = ${SCROLLER};
    if (!el || !box) return null;
    const a = el.getBoundingClientRect(), b = box.getBoundingClientRect();
    return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
  })()`);
  expect(inside, "the nested row is in the scroller's box").toBe(true);
  // At most one positioned fetch per level on top of the paint's own.
  expect(branchCalls.length, `branch requests: ${branchCalls.length}`).toBeLessThanOrEqual(6);
});

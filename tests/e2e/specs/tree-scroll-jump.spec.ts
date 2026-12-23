import { test, expect, request as pwRequest } from "@playwright/test";
import { API, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Loading the tree's next page must not scroll back to the open page, and a newly created page is
// still scrolled into view. The fixture exceeds PAINT_LIMIT (30) so there is a `more:` row.
const PAGES = 60;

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

/** react-arborist's virtualised scroller, found by its overflow. No class name identifies it. */
const SCROLLER = `(() => {
  const row = document.querySelector("[data-testid=sidebar] [data-testid=tree-page]");
  for (let el = row?.parentElement ?? null; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight + 4) return el;
  }
  return null;
})()`;

test("loading the next tree page keeps the scroll position", async ({ browser }) => {
  test.setTimeout(180_000);
  const { spaceId, pageIds } = await makeSpace("tree-scroll-jump");

  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await page.addInitScript((v) => { try { localStorage.setItem("wks.activeSpace", v) } catch { /* private mode */ } }, spaceId);
  // the open page is the first row
  await page.goto(`/p/${pageIds[0]}`);
  await page.waitForSelector("[data-testid=sidebar] [data-testid=tree-page]");
  await sleep(1200);

  // The tree is virtualised, so count rows by the scroller's height: a new page adds about 30 rows
  // to it.
  const scroller = `(() => {
    const row = document.querySelector("[data-testid=sidebar] [data-testid=tree-page]");
    for (let el = row?.parentElement ?? null; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 4) return el;
    }
    return null;
  })()`;
  const scrollTop = () => page.evaluate(`(${scroller})?.scrollTop ?? -1`) as Promise<number>;
  const scrollHeight = () => page.evaluate(`(${scroller})?.scrollHeight ?? -1`) as Promise<number>;

  const height0 = await scrollHeight();
  expect(height0, "the sidebar tree is scrollable").toBeGreaterThan(0);

  // Scroll to the bottom: mounting the `more:` row requests the next page.
  let lowest = 0;
  let paged = false;
  for (let i = 0; i < 40 && !paged; i++) {
    await page.evaluate(`(${scroller})?.scrollBy(0, 300)`);
    await sleep(300);
    lowest = Math.max(lowest, await scrollTop());
    paged = (await scrollHeight()) > height0 + 100;
  }
  expect(paged, "the `more:` row loaded the next page within the scroll budget").toBe(true);
  expect(lowest, "scrolled below the top before paging").toBeGreaterThan(100);

  // Read the position after the fetch and re-render have settled.
  await sleep(1500);
  const after = await scrollTop();
  expect(
    after,
    `paging must not move the viewport (${lowest}px before, ${after}px after)`,
  ).toBeGreaterThan(lowest - 40);

  await ctx.close();
});

test("a page you create is still scrolled into view", async ({ browser }) => {
  test.setTimeout(180_000);
  // Kept within one branch page: in a larger space the new page's row is on a page not yet fetched,
  // so there is nothing to scroll to.
  const { spaceId, pageIds } = await makeSpace("tree-create-scroll", 24);

  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await page.addInitScript((v) => { try { localStorage.setItem("wks.activeSpace", v) } catch { /* private mode */ } }, spaceId);
  await page.goto(`/p/${pageIds[0]}`);
  await page.waitForSelector("[data-testid=sidebar] [data-testid=tree-page]");
  await sleep(1200);

  // the row appears only after the tree refetch
  await page.getByTestId("new-page").click();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(2500);

  const selected = page.locator("[data-testid=sidebar] [data-testid=tree-page][data-selected]");
  await expect(selected, "the created page's row is in the tree").toHaveCount(1);
  const visible = await selected.first().evaluate((el) => {
    const scroller = (() => {
      for (let e = el.parentElement; e; e = e.parentElement) if (e.scrollHeight > e.clientHeight + 4) return e;
      return null;
    })();
    const r = el.getBoundingClientRect();
    const box = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    return r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
  });
  expect(visible, "the created page's row was scrolled into view").toBe(true);

  await ctx.close();
});

import { test, expect, request as pwRequest } from "@playwright/test";
import { API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Navigating within a space must not re-fetch the whole tree (`paint` is not keyed on the open page),
// and the ancestor path of a deep-linked page must still appear, possibly a round trip later.

async function makeSpace(name: string) {
  const api = await pwRequest.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: "Bearer dev-token", Host: "dev.localhost" } });
  const created = await api.post(`/spaces`, { data: { name: `${name}-${Date.now()}` } });
  expect(created.ok(), `space create: ${created.status()}`).toBe(true);
  return ((await created.json()) as { id: string }).id;
}
async function makePage(spaceId: string, title: string, parentId?: string) {
  const api = await pwRequest.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: "Bearer dev-token", Host: "dev.localhost" } });
  const r = await api.post(`/spaces/${spaceId}/pages`, { data: { title, ...(parentId ? { parentId } : {}) } });
  expect(r.ok(), `page ${title}: ${r.status()} ${await r.text()}`).toBe(true);
  return ((await r.json()) as { id: string }).id;
}

test("the tree body is not re-fetched when navigating to a different page in the same space", async ({ browser }) => {
  test.setTimeout(180_000);
  const spaceId = await makeSpace("tree-stable");
  const first = await makePage(spaceId, "Nav First Page");
  const second = await makePage(spaceId, "Nav Second Page");

  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  const paintCalls: string[] = [];
  page.on("request", (r) => { if (/\/pages\/paint\?/.test(r.url())) paintCalls.push(r.url()); });
  await page.addInitScript((v) => { try { localStorage.setItem("wks.activeSpace", v) } catch { /* private mode */ } }, spaceId);

  await page.goto(`/p/${first}`);
  await expect(page.getByTestId("tree-page").filter({ hasText: "Nav First Page" })).toBeVisible({ timeout: 20_000 });
  expect(paintCalls.length, `paint calls after the cold load: ${paintCalls.length}`).toBe(1);

  // Click a row (SPA navigation). page.goto would reload the app and reset every cache.
  const secondRow = page.getByTestId("tree-page").filter({ hasText: "Nav Second Page" });
  await secondRow.click();
  if (!new RegExp(second).test(page.url())) {
    // The first click after a navigation is sometimes swallowed, so retry once.
    await secondRow.click();
  }
  await expect(page, "the click navigated").toHaveURL(new RegExp(second), { timeout: 10_000 });
  await expect(page.locator('[data-testid=tree-page][data-selected] [data-testid=tree-page-name]'))
    .toHaveText("Nav Second Page", { timeout: 20_000 });

  expect(paintCalls.length, `paint calls after navigating within the space: ${JSON.stringify(paintCalls)}`).toBe(1);
});

test("a page whose ancestor chain is not yet expanded still reaches its row", async ({ browser }) => {
  test.setTimeout(180_000);
  const spaceId = await makeSpace("tree-ancestor-reveal");
  const folder = await makePage(spaceId, "Reveal Folder");
  const kid = await makePage(spaceId, "Reveal Kid", folder);

  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await page.addInitScript((v) => { try { localStorage.setItem("wks.activeSpace", v) } catch { /* private mode */ } }, spaceId);

  // Cold load: the folder was never expanded, so only the reach effect can put the child's row on screen.
  await page.goto(`/p/${kid}`);
  const row = page.locator("[data-testid=sidebar] [data-testid=tree-page][data-selected]");
  await expect.poll(async () => await row.count(), { timeout: 20_000, message: "the row never appeared" })
    .toBeGreaterThan(0);
  await expect(row.getByTestId("tree-page-name")).toHaveText("Reveal Kid");
});

import { test, expect, request as pwRequest } from "@playwright/test";
import { API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The reach effect in `lazy-tree.ts` (expanding a deep page's ancestor chain) is keyed on
// `reachedForKey(spaceId, openPageId)`, so it runs again after the active space is corrected. Keyed on
// the page id alone it would never rerun after its first attempt 404ed against the wrong space. Setup: a
// stale stored space plus a deeply nested page in another space (the no-preference case is in
// `sidebar-first-paint-corrects-network.spec.ts`).
test("after a stale-space correction, a deep page's ancestors expand and its row is selected", async ({ browser }) => {
  test.setTimeout(120_000);
  const api = await pwRequest.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: "Bearer dev-token", Host: "dev.localhost" } });

  // The stale stored space never holds the page, so the first reach run 404s and expands nothing.
  const decoy = await api.post(`/spaces`, { data: { name: `sidebar-correction-decoy-${Date.now()}` } });
  expect(decoy.ok(), `decoy space create: ${decoy.status()}`).toBe(true);
  const decoySpaceId = ((await decoy.json()) as { id: string }).id;

  // The page's real space, with a 3-level chain so the whole chain must expand.
  const target = await api.post(`/spaces`, { data: { name: `sidebar-correction-target-${Date.now()}` } });
  expect(target.ok(), `target space create: ${target.status()}`).toBe(true);
  const targetSpaceId = ((await target.json()) as { id: string }).id;

  const grandparent = await api.post(`/spaces/${targetSpaceId}/pages`, { data: { title: "Grandparent" } });
  expect(grandparent.ok(), `grandparent create: ${grandparent.status()}`).toBe(true);
  const grandparentId = ((await grandparent.json()) as { id: string }).id;

  const parent = await api.post(`/spaces/${targetSpaceId}/pages`, { data: { title: "Parent", parentId: grandparentId } });
  expect(parent.ok(), `parent create: ${parent.status()}`).toBe(true);
  const parentId = ((await parent.json()) as { id: string }).id;

  const child = await api.post(`/spaces/${targetSpaceId}/pages`, { data: { title: "Deep child", parentId } });
  expect(child.ok(), `child create: ${child.status()}`).toBe(true);
  const childId = ((await child.json()) as { id: string }).id;

  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  // The stale stored preference.
  await page.addInitScript((v) => { try { localStorage.setItem("wks.activeSpace", v) } catch { /* private mode */ } }, decoySpaceId);

  await page.goto(`/p/${childId}`);
  await page.waitForSelector("[data-testid=sidebar] [data-testid=tree-page]", { timeout: 20_000 });

  // The row becomes selected once the correction lands. react-arborist mounts it only when every
  // ancestor is expanded.
  const row = page.locator(`[data-testid=sidebar] [data-testid=tree-page][data-selected]`);
  await expect.poll(async () => await row.count(), {
    timeout: 20_000,
    message: "the deep page's row never became selected — the ancestor chain did not expand after the space correction",
  }).toBeGreaterThan(0);
  await expect(row).toHaveAttribute("data-testid", "tree-page");
  await expect(page.locator(`[data-testid=sidebar] [data-testid=tree-page][data-selected] [data-testid=tree-page-name]`))
    .toHaveText("Deep child");

  await ctx.close();
  await api.delete(`/spaces/${decoySpaceId}`).catch(() => undefined);
  await api.delete(`/spaces/${targetSpaceId}`).catch(() => undefined);
});

import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The sidebar tree fetches branch by branch. Stubbed at the network to test the client's requests and
// rendering. The server side is covered by `tree-placeholders` and `branch-paged`. An unexpanded row
// with children must be expandable. A row whose subtree is entirely hidden still opens and shows nothing.

const P = (id: string, title: string, parentId: string | null = null, hasChildren = false) => ({
  id, tenantId: "t", spaceId: "demo_space", parentId, title, position: 0,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  published: true, hasUnpublishedChanges: false, taskDone: 0, taskTotal: 0, hasChildren,
});

async function openLazySpace(page: Page, opts: { branchDelayMs?: number } = {}) {
  const requested: string[] = [];
  const placeholdersRequested: string[] = [];
  // Placeholders come from `/pages/tree-placeholders`, separately from the paint/branch response.
  await page.route((u) => u.pathname.match(/\/api\/spaces\/demo_space\/pages\/paint$/) !== null, (route) =>
    route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({
        branches: [{
          parentId: null,
          pages: [P("p-top", "Top page", null, true), P("p-plain", "Plain leaf")],
          nextCursor: null,
        }],
      }),
    }));
  await page.route((u) => u.pathname.match(/\/api\/spaces\/demo_space\/pages\/branch$/) !== null, async (route) => {
    const url = new URL(route.request().url());
    const parent = url.searchParams.get("parent") ?? "root";
    requested.push(parent);
    if (opts.branchDelayMs) await sleep(opts.branchDelayMs);
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify(
        parent === "p-top"
          ? { pages: [P("p-child", "A fetched child", "p-top")], nextCursor: null }
          // A refetch of the painted root branch returns the same rows, since an empty answer would empty the tree.
          : parent === "root"
            ? { pages: [P("p-top", "Top page", null, true), P("p-plain", "Plain leaf")], nextCursor: null }
            : { pages: [], nextCursor: null },
      ),
    });
  });
  // Placeholders arrive only through this route, so a client that never calls it fails.
  await page.route((u) => u.pathname.match(/\/api\/spaces\/demo_space\/pages\/tree-placeholders$/) !== null, async (route) => {
    const url = new URL(route.request().url());
    const parent = url.searchParams.get("parent") ?? "root";
    placeholdersRequested.push(parent);
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify(
        parent === "root"
          ? { placeholders: [{ token: "tok-1", under: null, parentToken: null, pages: [P("p-granted", "Granted child", null)] }], placeholdersExhausted: false }
          : { placeholders: [], placeholdersExhausted: false },
      ),
    });
  });
  // demo_space is the active space openDemo lands in. Only its tree reads are stubbed.
  await openDemo(page);
  await expect(page.getByTestId("page-tree")).toBeVisible({ timeout: 20_000 });
  await sleep(400);
  return { requested, placeholdersRequested };
}

test("a row with a visible child expands and a leaf draws no chevron at all", async ({ page }) => {
  test.setTimeout(120_000);
  const { requested } = await openLazySpace(page);

  // The paint returned the root only, so p-top's branch has not been requested.
  expect(requested.filter((r) => r === "p-top"), "a branch was fetched before its row was opened").toHaveLength(0);

  // The chevron follows hasChildren, and arborist draws the svg only for rows with children.
  const leaf = page.locator('[data-testid="tree-page"]', { hasText: "Plain leaf" }).first();
  await expect(leaf).toBeVisible();
  await expect(leaf.locator("[data-testid=tree-expand-toggle] svg"), "the childless row draws no expander").toHaveCount(0);

  // The row with a child is expandable although its children are not loaded.
  const row = page.locator('[data-testid="tree-page"]', { hasText: "Top page" }).first();
  await expect(row).toBeVisible();
  await expect(row.locator("[data-testid=tree-expand-toggle] svg"), "the parent row has a chevron").toHaveCount(1);
  await row.locator(".rotate-0, [class*=chevron], svg").first().click().catch(() => row.dblclick());
  await expect
    .poll(() => requested.filter((r) => r === "p-top").length, { timeout: 10_000 })
    .toBeGreaterThan(0);
  // The fetched child renders under it.
  await expect(page.locator('[data-testid="tree-page"]', { hasText: "A fetched child" }))
    .toBeVisible({ timeout: 10_000 });
});

test("a placeholder renders and expands without a server request", async ({ page }) => {
  test.setTimeout(120_000);
  const { requested, placeholdersRequested } = await openLazySpace(page);

  // A client that never calls `/pages/tree-placeholders` fails here.
  await expect.poll(() => placeholdersRequested, { timeout: 10_000 })
    .toContain("root");

  const ph = page.getByTestId("tree-placeholder").first();
  await expect(ph, "the placeholder row is shown").toBeVisible();
  // One fixed label, so it does not reveal why the page is hidden.
  await expect(ph).toContainText(/表示できないページ|can.t view/i);

  const before = requested.length;
  await page.getByTestId("tree-placeholder-chevron").first().click();
  await expect(page.locator('[data-testid="tree-page"]', { hasText: "Granted child" }))
    .toBeVisible({ timeout: 10_000 });
  await sleep(600);
  // Expanding a placeholder sends no request, so its identifier never reaches a route.
  expect(requested.length, "expanding the placeholder asked the server something").toBe(before);

  // A placeholder is not a page: clicking its row does not navigate.
  const url = page.url();
  await ph.click();
  await sleep(400);
  expect(page.url(), "clicking a placeholder navigated somewhere").toBe(url);
});

test("the placeholder's label is the same size as a page name, in a row of the same height", async ({ page }) => {
  test.setTimeout(120_000);
  await openLazySpace(page);
  const ph = page.getByTestId("tree-placeholder").first();
  await expect(ph).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("tree-placeholder-chevron").first().click();
  await expect(page.locator('[data-testid="tree-page"]', { hasText: "Granted child" }))
    .toBeVisible({ timeout: 10_000 });

  // Measured in the browser: italics and the dim colour distinguish the label, the size is shared.
  const m = await page.evaluate(() => {
    const label = document.querySelector("[data-testid=tree-placeholder] span:last-child");
    const name = document.querySelector("[data-testid=tree-page-name]");
    const slot = (el: Element | null) => el?.closest("[role=treeitem]") ?? null;
    const px = (el: Element | null) => (el ? getComputedStyle(el).fontSize : null);
    const h = (el: Element | null) => (el ? Math.round(el.getBoundingClientRect().height) : null);
    return { labelPx: px(label), namePx: px(name), phRow: h(slot(label)), pageRow: h(slot(name)) };
  });
  expect(m.labelPx, "the placeholder label matches the page name's font size").toBe(m.namePx);
  expect(m.phRow, "the placeholder row matches a page row's height").toBe(m.pageRow);
});

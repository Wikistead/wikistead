import { test, expect, type Page } from "@playwright/test";
import postgres from "postgres";
import { openDemo, openScratch, createScratchPage, pageList, sleep } from "../helpers";
import { LOCKED_SPACE_NAME, E2E } from "../fixtures";

// The sidebar tree of the active space: switching, sub-pages, rename, drag, links home and tooltips.
//
// Tests use scratch pages because the space's home page ("demo") is excluded from the tree. In-page
// fetches go through the same-origin `/api` proxy so CORS does not refuse them.
const pagesOf = async (page: Page, space: string) =>
  pageList<{ id: string; parentId: string | null }>(
    await page.evaluate(
      async (space) => (await (await fetch(`/api/spaces/${space}/pages`, { headers: { Authorization: "Bearer dev-token" } })).json()) as unknown,
      space,
    ),
  );

test("the sidebar's active space follows the open page and the switcher is FGA-filtered", async ({ page }) => {
  await openScratch(page, `tree-active-${Date.now().toString(36)}`); // opening a page in demo_space makes it active
  await page.waitForSelector("[data-testid=tree-page]");
  expect(await page.textContent("[data-testid=space-switcher]")).toContain("Demo Space");

  // the open page's row is marked selected
  expect(await page.locator("[data-testid=tree-page][data-selected]").count()).toBe(1);

  // Security: the locked space (visible to RLS, no FGA grant) must not be offered in the switcher.
  await page.click("[data-testid=space-switcher]");
  await page.waitForSelector("[data-testid=space-menu]");
  const menu = await page.$eval("[data-testid=space-menu]", (el) => el.innerText);
  expect(menu).toContain("Demo Space");
  expect(menu).not.toContain(LOCKED_SPACE_NAME);
  await page.keyboard.press("Escape");
});

test("the sub-page button creates a child under the page", async ({ page }) => {
  const parentTitle = `tree-nest-${Date.now().toString(36)}`;
  const parentId = await openScratch(page, parentTitle);
  await page.waitForSelector("[data-testid=tree-page]");
  const before = (await pagesOf(page, "demo_space")).filter((p) => p.parentId === parentId).length;

  const parentRow = page.locator("[data-testid=tree-page]", { hasText: parentTitle }).first();
  await parentRow.hover();
  // On a freshly selected row the first click on `page-actions` can leave the menu closed, so retry.
  const trigger = parentRow.locator("[data-testid=page-actions]");
  const menu = page.locator("[data-testid=page-menu][data-state=open]");
  for (let attempt = 1; ; attempt++) {
    await trigger.click();
    try {
      await menu.waitFor({ timeout: 1000 });
      break;
    } catch {
      if (attempt >= 5) throw new Error("page-actions menu never opened after 5 clicks");
    }
  }
  await menu.getByTestId("add-subpage").click();
  await sleep(800);

  const children = (await pagesOf(page, "demo_space")).filter((p) => p.parentId === parentId);
  expect(children.length).toBe(before + 1);
});

test("rename a space via the switcher menu (manage)", async ({ page }) => {
  await openDemo(page);
  // create a fresh space so we don't rename demo_space (other specs depend on it)
  await page.click("[data-testid=space-switcher]");
  await page.locator("[data-testid=space-menu]").getByText("New space").click();
  const create = page.locator("[data-testid=rename-dialog][data-state=open]");
  await create.waitFor();
  await create.locator("input").fill("E2E Space");
  await create.locator("button[type=submit]").click();
  await sleep(800);
  // the new space is now active
  await page.click("[data-testid=space-switcher]");
  await page.locator("[data-testid=space-menu]").getByText("Rename space").click();
  // page and space rename share the dialog testid, so target the open one
  const dlg = page.locator("[data-testid=rename-dialog][data-state=open]");
  await dlg.waitFor();
  await dlg.locator("input").fill("Renamed Space E2E");
  await dlg.locator("button[type=submit]").click();
  await sleep(600);
  expect(await page.textContent("[data-testid=space-switcher]")).toContain("Renamed Space E2E");
});

test("new-page button creates a page in the active space", async ({ page }) => {
  await openDemo(page);
  await page.waitForSelector("[data-testid=new-page]");
  const before = (await pagesOf(page, "demo_space")).length;
  await page.click("[data-testid=new-page]");
  await sleep(800);
  expect((await pagesOf(page, "demo_space")).length).toBe(before + 1);
});

test("the header toggle collapses the sidebar and the choice persists", async ({ page }) => {
  await openDemo(page);
  await expect(page.locator("[data-testid=sidebar]")).toBeVisible();

  // collapse via the header button
  await page.click("[data-testid=sidebar-toggle]");
  await expect(page.locator("[data-testid=sidebar]")).toBeHidden();

  // the choice is persisted in localStorage
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await expect(page.locator("[data-testid=sidebar]")).toBeHidden();

  // toggling again restores it
  await page.click("[data-testid=sidebar-toggle]");
  await expect(page.locator("[data-testid=sidebar]")).toBeVisible();
});

test("moving the open page via drag keeps the editor connected", async ({ page }) => {
  // Checks `__editorViewRemounts` (the CodeMirror view was rebuilt). The React render count would
  // also climb without a drag.
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const openId = await createScratchPage(page, `tree-drag-open-${Date.now().toString(36)}`);
  await createScratchPage(page, `tree-drag-sibling-${Date.now().toString(36)}`);
  await page.goto(`/p/${openId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.waitForSelector("[data-testid=tree-page]");
  // The sibling was created by a side fetch. Reload so the tree settles before the count is read.
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.waitForSelector("[data-testid=tree-page]");

  // Drag the open page onto a sibling. Both are at the top, inside the virtualized window. The move
  // reparents the page but must not rebuild its editor.
  const src = page.locator("[data-testid=tree-page][data-selected]").first();
  const dst = page.locator("[data-testid=tree-page]:not([data-selected])").first();
  await src.waitFor({ state: "visible", timeout: 15000 });
  await dst.waitFor({ state: "visible", timeout: 15000 });

  const remountsBefore = await page.evaluate(() => (window as any).__editorViewRemounts ?? 0);
  await src.dragTo(dst, { force: true }); // force: the drop indicator re-renders mid-drag
  await sleep(800);

  const remountsAfter = await page.evaluate(() => (window as any).__editorViewRemounts ?? 0);
  expect(page.url()).toMatch(new RegExp(`/p/${openId}$`));
  expect(await page.locator("[data-pane=preview] .cm-content").count()).toBe(1);
  expect(remountsAfter).toBe(remountsBefore);
});

test("the page-actions … trigger stays laid out when unhovered (menu positioning)", async ({ page }) => {
  await openScratch(page, `tree-actions-${Date.now().toString(36)}`);
  await page.waitForSelector("[data-testid=tree-page]");
  // Without hover the "…" is transparent but must keep its layout box, or Ark measures a zero rect once
  // focus leaves the row and places the menu at the top-left.
  const w = await page.locator("[data-testid=page-actions]").first().evaluate((el) => el.getBoundingClientRect().width);
  expect(w).toBeGreaterThan(0);
});

test("the sidebar has no horizontal scrollbar (overflow)", async ({ page }) => {
  await openScratch(page, `tree-scroll-${Date.now().toString(36)}`);
  await page.waitForSelector("[data-testid=tree-page]");
  const ok = await page.locator("aside").first().evaluate((el) => el.scrollWidth <= el.clientWidth);
  expect(ok).toBe(true);
});

// "/" goes to the first space's home page if it has one, and to the space root otherwise.
test("the brand links to the space root when the first space has no home", async ({ page }) => {
  await openDemo(page);
  await page.getByTestId("new-page").click();
  await page.waitForURL(/\/p\/.+edit=1/);
  await page.getByTestId("brand-home").click();
  await page.waitForURL(/\/spaces\/demo_space$/);

  // the settings layout has no sidebar, but the brand still links home
  await page.goto("/spaces/demo_space/settings/general");
  await page.waitForSelector("[data-testid=space-general]");
  await page.getByTestId("brand-home").click();
  await page.waitForURL(/\/spaces\/demo_space$/);
});

test("the brand links to the home page when the first space has one", async ({ page }) => {
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  // demo_space's home page "demo" is shared by other specs, so it must never be trashed. Repoint
  // `home_page_id` at a scratch page with SQL and restore it afterwards.
  const homeId = await createScratchPage(page, `tree-home-${Date.now().toString(36)}`);
  const sql = postgres(E2E.pgAdmin);
  try {
    await sql`UPDATE spaces SET home_page_id = ${homeId} WHERE id = 'demo_space'`;
    await page.goto("/settings/account"); // no sidebar here, so the brand is the only way back
    await page.waitForSelector("header");
    await page.getByTestId("brand-home").click();
    await page.waitForURL(new RegExp(`/p/${homeId}$`));
  } finally {
    await sql`UPDATE spaces SET home_page_id = 'demo' WHERE id = 'demo_space'`;
    await sql.end();
  }
});

// A sidebar title gets a tooltip only when truncated, measured at hover time so it follows resizes.
test("only truncated sidebar page titles get a hover tooltip", async ({ page }) => {
  await openDemo(page);
  const long = "A very very long page title that will certainly be truncated in the narrow sidebar column here indeed";
  await page.evaluate(async (long) => {
    for (const title of ["short", long]) {
      await fetch(`/api/spaces/demo_space/pages`, { method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify({ title }) });
    }
  }, long);
  await page.reload();
  await page.waitForSelector("[data-testid=tree-page-name]");

  const longSpan = page.locator("[data-testid=tree-page-name]", { hasText: "A very very long" });
  const shortSpan = page.locator("[data-testid=tree-page-name]", { hasText: /^short$/ });
  // `data-tip-if-truncated` is on every row, so check the tooltip that actually appears.
  const tip = page.locator(".wks-tip");
  await longSpan.hover();
  await expect(tip, "a truncated title shows its full text as a tooltip").toHaveText(long, { timeout: 3000 });
  // Check for hidden. The tooltip panel stays mounted to fade out.
  await page.mouse.move(4, 4);
  await expect(tip).toBeHidden({ timeout: 3000 });
  await shortSpan.hover();
  await sleep(600);
  await expect(tip, "a fully-visible title gets no tooltip").toBeHidden();
});

import { test, expect, type Page } from "@playwright/test";
import { PAGE_API, openDemo, sleep, openShareDialog } from "../helpers";

// Menus opened inside the share dialog must stay within the dialog's edges, which is stricter than the viewport's.
// Every combobox in the dialog is checked, so new pickers are covered automatically.

async function openPermissions(page: Page): Promise<string> {
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: `suggest-dialog ${Date.now().toString(36)}` }),
    });
    return ((await r.json()) as { id: string }).id;
  }, PAGE_API);
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(300);
  await openShareDialog(page); // the header's Share opens the one share dialog
  await expect(page.getByTestId("grant-relation")).toBeVisible({ timeout: 10_000 });
  return pageId;
}

/** The open menu's box and the box of the dialog whose control opened it. */
const boxes = () => {
  const round = (e: Element) => {
    const r = e.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
  };
  const dialog = document.querySelector("[role=dialog]");
  const menu = document.querySelector("[role=listbox]");
  return {
    dialog: dialog ? round(dialog) : null,
    menu: menu ? round(menu) : null,
  };
};

test("a menu opened inside the permissions dialog stays inside it", async ({ page }) => {
  await openDemo(page);
  const pageId = await openPermissions(page);
  try {
    const dialog = page.locator("[role=dialog]");
    const combos = dialog.locator("[role=combobox]");
    const n = await combos.count();
    expect(n, "the dialog has pickers to check").toBeGreaterThan(0);

    for (let i = 0; i < n; i++) {
      const combo = combos.nth(i);
      const name = (await combo.getAttribute("data-testid")) ?? `combobox ${i}`;
      await combo.click();
      await sleep(350);
      const m = await page.evaluate(boxes);
      expect(m.menu, `${name} opened a menu`).not.toBeNull();
      expect(m.dialog, "the dialog is measurable").not.toBeNull();
      expect(m.menu!.right, `${name}: right edge (menu ${JSON.stringify(m.menu)} vs dialog ${JSON.stringify(m.dialog)})`)
        .toBeLessThanOrEqual(m.dialog!.right);
      expect(m.menu!.left, `${name}: left edge`).toBeGreaterThanOrEqual(m.dialog!.left);
      // Staying inside must not come from shrinking the menu to nothing.
      expect(m.menu!.width, `${name}: the menu is still wide enough to read`).toBeGreaterThan(100);
      await page.keyboard.press("Escape");
      await sleep(200);
    }

    // The member typeahead is not portalled, so check it too.
    await page.getByTestId("grant-sub").fill("d");
    await expect(page.getByTestId("grant-candidates")).toBeVisible({ timeout: 8000 });
    const t = await page.evaluate(() => {
      const round = (e: Element) => {
        const r = e.getBoundingClientRect();
        return { left: Math.round(r.left), right: Math.round(r.right) };
      };
      const dialog = document.querySelector("[role=dialog]")!;
      const list = document.querySelector('[data-testid="grant-candidates"]')!;
      return { dialog: round(dialog), list: round(list), inDom: dialog.contains(list) };
    });
    expect(t.inDom, "the typeahead list belongs to the dialog").toBe(true);
    expect(t.list.right).toBeLessThanOrEqual(t.dialog.right);
    expect(t.list.left).toBeGreaterThanOrEqual(t.dialog.left);
  } finally {
    await page.evaluate(async ({ api, pageId }) => {
      await fetch(`${api}/pages/${pageId}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } }).catch(() => {});
    }, { api: PAGE_API, pageId });
  }
});

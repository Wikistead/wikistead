import { test, expect, type Page } from "@playwright/test";
import { openDemo, openScratch, sleep, PAGE_API } from "../helpers";

// Destructive actions are red at rest and confirmed by dialog, and cancel does nothing. Space delete and
// trash purge require typing the name.
async function dangerColor(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--danger)";
    document.body.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  });
}
const colorOf = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => getComputedStyle(el).color);

test("member remove and analytics erase are red and cancellable", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/members");
  // Actions live in the row overflow menu. Opened by pointer, nothing in it is hovered or focused.
  const trigger = page.getByTestId("member-actions-trigger");
  await expect(trigger.first()).toBeVisible({ timeout: 10_000 });
  const openMenu = page.locator('[data-testid="member-actions"][data-state="open"]');
  const showMenu = async () => {
    await trigger.first().click();
    await expect(openMenu).toBeVisible();
  };
  await showMenu();

  const danger = await dangerColor(page);
  expect(await openMenu.getByTestId("member-remove").evaluate((el) => getComputedStyle(el).color), "remove is red at rest").toBe(danger);
  expect(await openMenu.getByTestId("member-erase-analytics").evaluate((el) => getComputedStyle(el).color), "DSAR erase is red at rest").toBe(danger);

  const rows = await trigger.count();
  await openMenu.getByTestId("member-remove").click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await page.getByTestId("confirm-dialog").getByRole("button", { name: /cancel|キャンセル/i }).click();
  await expect(page.getByTestId("confirm-dialog")).toBeHidden();
  await expect(trigger).toHaveCount(rows);

  // Never confirm: that would erase the shared dev member's history.
  await showMenu();
  await openMenu.getByTestId("member-erase-analytics").click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await page.getByTestId("confirm-dialog").getByRole("button", { name: /cancel|キャンセル/i }).click();
  await expect(page.getByTestId("confirm-dialog")).toBeHidden();
  await expect(trigger).toHaveCount(rows);
});

test("custom role delete is red and needs confirmation", async ({ page }) => {
  const name = `destructive-role-${Date.now()}`;
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("role-create").click();
  await page.getByTestId("role-name-input").fill(name);
  await page.getByTestId("role-cap-view").check();
  await page.getByTestId("role-save").click();
  const row = page.getByTestId("custom-role-row").filter({ hasText: name });
  await expect(row).toBeVisible({ timeout: 8000 });

  const danger = await dangerColor(page);
  expect(await row.getByTestId("role-delete").evaluate((el) => getComputedStyle(el).color), "delete × is red at rest").toBe(danger);

  await row.getByTestId("role-delete").click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await expect(page.getByTestId("confirm-dialog"), "the confirm names the role").toContainText(name);
  await page.getByTestId("confirm-dialog").getByRole("button", { name: /cancel|キャンセル/i }).click();
  await expect(row, "cancel keeps the role").toBeVisible();
  // A click during the dialog's close fade is swallowed, so wait for it to go.
  await expect(page.getByTestId("confirm-dialog")).toBeHidden();

  await row.getByTestId("role-delete").click();
  await page.getByTestId("role-delete-confirm").click();
  await expect(row, "confirm really deletes").toHaveCount(0, { timeout: 8000 });
});

test("attachment delete is red and needs confirmation", async ({ page }) => {
  await openScratch(page, `destructive-attach-${Date.now()}`);
  await page.click("[data-testid=page-overflow-trigger]");
  await page.click("[data-testid=attachments-toggle]");
  await expect(page.getByTestId("attachments-panel")).toBeVisible();
  await sleep(200);
  await page.setInputFiles("[data-testid=attachments-panel] input[type=file]", {
    name: "delete-me.txt", mimeType: "text/plain", buffer: Buffer.from("x"),
  });
  const item = page.getByTestId("attach-item").filter({ hasText: "delete-me.txt" });
  await expect(item).toBeVisible({ timeout: 8000 });

  const danger = await dangerColor(page);
  expect(await item.getByTestId("attach-delete").evaluate((el) => getComputedStyle(el).color), "delete is red at rest").toBe(danger);

  await item.getByTestId("attach-delete").click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await expect(page.getByTestId("confirm-dialog"), "the confirm names the file").toContainText("delete-me.txt");
  await page.getByTestId("confirm-dialog").getByRole("button", { name: /cancel|キャンセル/i }).click();
  await expect(item, "cancel keeps the file").toBeVisible();
  await expect(page.getByTestId("confirm-dialog")).toBeHidden(); // close fade, as above

  await item.getByTestId("attach-delete").click();
  await page.getByTestId("attach-delete-confirm").click();
  await expect(item, "confirm really deletes").toHaveCount(0, { timeout: 8000 });
});

test("space delete requires typing the space name", async ({ page }) => {
  const name = `destructive-space-${Date.now().toString(36)}`;
  await openDemo(page);
  const spaceId = await page.evaluate(async ({ api, name }) => {
    const r = await fetch(`${api}/spaces`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    return ((await r.json()) as { id: string }).id;
  }, { api: PAGE_API, name });

  // Ask about this space by id, since GET /spaces is paged.
  const exists = () => page.evaluate(async ({ api, id }) => {
    const r = await fetch(`${api}/spaces/resolve`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ ids: [id] }),
    });
    return ((await r.json()) as { spaces: Record<string, unknown | null> }).spaces[id] != null;
  }, { api: PAGE_API, id: spaceId });
  expect(await exists(), "the space exists before the delete").toBe(true);

  await page.goto(`/spaces/${spaceId}/settings`);
  await expect(page.getByTestId("space-delete")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("space-delete").click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await expect(page.getByTestId("space-delete-confirm"), "disabled before typing").toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("wrong-name");
  await expect(page.getByTestId("space-delete-confirm"), "still disabled on a wrong name").toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill(name);
  await expect(page.getByTestId("space-delete-confirm")).toBeEnabled();
  await page.getByTestId("space-delete-confirm").click();
  await expect.poll(exists, { timeout: 8000 }).toBe(false);
});

test("trash purge requires typing the page title", async ({ page }) => {
  const title = `destructive-purge-${Date.now().toString(36)}`;
  const id = await openScratch(page, title);
  // Trash it through the API; only the purge confirmation is under test.
  await page.evaluate(async ({ api, id }) => {
    await fetch(`${api}/pages/${id}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, id });

  await page.goto(`/spaces/demo_space/settings/trash`);
  const row = page.getByTestId(`trash-purge-${id}`);
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await expect(page.getByTestId("trash-purge-confirm"), "disabled before typing").toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill(title);
  await expect(page.getByTestId("trash-purge-confirm")).toBeEnabled();
  await page.getByTestId("trash-purge-confirm").click();
  await expect(row, "purged").toHaveCount(0, { timeout: 8000 });
});

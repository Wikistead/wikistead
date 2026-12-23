import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";

// A long unbreakable string (a sub, token or URL) must wrap inside the confirm dialog. The
// check compares the two rects so it does not depend on a fixed width.
// 60 chars with no break opportunity (the server caps role names at 64)
const LONG = "wlocal" + "0123456789abcdef".repeat(3) + "0123";

test("a message with no break opportunity stays inside the dialog", async ({ page }) => {
  await openDemo(page);

  // a custom role with a long name
  const roleId = await page.evaluate(async ({ api, name }) => {
    const r = await fetch(`${api}/admin/roles`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name, capabilities: ["view"], scope: "resource" }),
    });
    return r.ok ? ((await r.json()) as { id: string }).id : null;
  }, { api: PAGE_API, name: LONG });
  expect(roleId, "the fixture role was created").toBeTruthy();

  try {
    await page.goto("/admin/roles");
    await expect(page.getByTestId("roles-list-resource")).toBeVisible({ timeout: 10_000 });
    await sleep(400);

    const row = page.locator("tr,li,div").filter({ hasText: LONG }).last();
    await row.getByTestId("role-delete").first().click();
    await expect(page.getByTestId("confirm-dialog")).toBeVisible({ timeout: 5_000 });
    await sleep(200);

    const geom = await page.evaluate(() => {
      const dialog = document.querySelector("[data-testid=confirm-dialog]")!.getBoundingClientRect();
      const msg = document.querySelector("[data-testid=confirm-message]")!.getBoundingClientRect();
      return { dialogRight: dialog.right, dialogLeft: dialog.left, msgRight: msg.right, msgLeft: msg.left };
    });

    // 1px tolerance for sub-pixel rounding
    expect(geom.msgRight, `the message runs ${Math.round(geom.msgRight - geom.dialogRight)}px past the dialog`)
      .toBeLessThanOrEqual(geom.dialogRight + 1);
    expect(geom.msgLeft, "the message stays inside on the left").toBeGreaterThanOrEqual(geom.dialogLeft - 1);
  } finally {
    await page.evaluate(async ({ api, id }) => {
      if (id) await fetch(`${api}/admin/roles/${id}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } });
    }, { api: PAGE_API, id: roleId });
  }
});

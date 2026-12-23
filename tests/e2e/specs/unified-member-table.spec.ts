import { test, expect } from "@playwright/test";
import { PAGE_API, openTenantGrant } from "../helpers";

// Members and groups share one table with the same role control, and a group nobody holds yet can
// still be given a role from the add form.
test("people and groups share one table and a new group can be given a role", async ({ page }) => {
  test.setTimeout(120_000);
  const stamp = Date.now().toString(36);
  const roleName = `unified-${stamp}`;
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });

  // A tenant-scope custom role to assign.
  await page.evaluate(async ({ api, name }) => {
    await fetch(`${api}/admin/roles`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name, capabilities: ["createSpaces"], scope: "tenant" }),
    });
  }, { api: PAGE_API, name: roleName });
  await page.reload();
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });

  await expect(page.getByTestId("tenant-group-roles"), "no separate group section").toHaveCount(0);

  // Add a role to a group nobody holds yet through the shared add form.
  const groupName = `Unified-${stamp}`;
  // The form opens on users, so switch it to groups.
  await openTenantGrant(page);
  await page.getByTestId("tenant-grant-type").click();
  await page.getByRole("option", { name: /group/i }).click();
  await page.getByTestId("tenant-grant-group-name").fill(groupName);
  await page.getByTestId("tenant-grant-role").click();
  await page.getByRole("option", { name: roleName }).click();
  await page.getByTestId("tenant-grant-add").click();

  // It comes back as a row in the same table, marked as a group by an icon.
  await page.getByTestId("members-filter").fill(groupName);
  const groupRow = page.getByTestId("member-row-group").filter({ hasText: groupName });
  await expect(groupRow, "the group is a row in the member table").toBeVisible({ timeout: 10_000 });
  await expect(groupRow.getByTestId("row-kind-group"), "its kind is shown as an icon").toBeVisible();
  await expect(groupRow.getByTestId("member-role-select"), "the same role control").toHaveCount(1);

  // One role control per row, for both kinds.
  await page.getByTestId("members-filter").fill("");
  const cells = page.getByTestId("member-roles");
  const n = await cells.count();
  expect(n, "the table has rows of both kinds").toBeGreaterThan(1);
  for (let i = 0; i < n; i++) {
    await expect(cells.nth(i).locator("[data-testid$='-role-select']"), `row ${i} has exactly one role control`).toHaveCount(1);
  }

  // Roles do not stack, so there is no "add a role" control.
  await expect(page.getByTestId("member-role-add"), "no add-role control").toHaveCount(0);
});

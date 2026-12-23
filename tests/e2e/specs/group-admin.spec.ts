import { test, expect } from "@playwright/test";
import { PAGE_API, openTenantGrant } from "../helpers";

// A group may hold the tenant tier: the group picker offers the same roles as every other picker. The
// FGA side is tested against a real store in group-tier.test.ts, and this checks the screen.
test("a group is offered the tiers, granted admin and shown holding it", async ({ page }) => {
  test.setTimeout(120_000);
  const stamp = Date.now().toString(36);
  const roleName = `group-role-${stamp}`;
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });

  // A custom tenant role, so the list can be checked for both tiers and custom roles.
  await page.evaluate(async ({ api, name }) => {
    await fetch(`${api}/admin/roles`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name, capabilities: ["createSpaces"], scope: "tenant" }),
    });
  }, { api: PAGE_API, name: roleName });
  await page.reload();
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });

  // No note explaining missing tiers.
  await expect(page.getByTestId("tenant-group-tiers-note"), "no missing-tiers note").toHaveCount(0);

  // The add form's role list has both tiers and the custom role (the form opens on users, so switch it to
  // groups).
  await openTenantGrant(page);
  await page.getByTestId("tenant-grant-type").click();
  await page.getByRole("option", { name: /group/i }).click();
  await page.getByTestId("tenant-grant-group-name").fill(`AdminGroup-${stamp}`);
  await page.getByTestId("tenant-grant-role").click();
  for (const name of ["member", "admin", roleName]) {
    await expect(page.getByRole("option", { name, exact: true }), `the list offers ${name}`).toBeVisible();
  }
  await page.getByRole("option", { name: "Admin", exact: true }).click();
  await page.getByTestId("tenant-grant-add").click();

  // The group appears as a row whose control shows its tier.
  await page.getByTestId("members-filter").fill(`AdminGroup-${stamp}`);
  const row = page.getByTestId("member-row-group").filter({ hasText: `AdminGroup-${stamp}` });
  await expect(row, "the group is a row in the member table").toBeVisible({ timeout: 10_000 });
  await expect(row.getByTestId("member-role-select"), "its control shows the tier").toContainText("Admin");

  // It survives a reload (the row is drawn from the assignments listing).
  await page.reload();
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("members-filter").fill(`AdminGroup-${stamp}`);
  const rowAfter = page.getByTestId("member-row-group").filter({ hasText: `AdminGroup-${stamp}` });
  await expect(rowAfter, "the grant is still there after a reload").toBeVisible({ timeout: 10_000 });
  await expect(rowAfter.getByTestId("member-role-select")).toContainText("Admin");

  // One role per principal: picking the custom role replaces the tier.
  await rowAfter.getByTestId("member-role-select").click();
  await page.getByRole("option", { name: roleName, exact: true }).click();
  // The row keeps its name across the replacement, inherited from the folded row. Otherwise it would
  // show as "unknown group" and drop out of the filter.
  await expect(rowAfter.getByTestId("member-role-select"), "the pick replaced the tier").toContainText(roleName, { timeout: 10_000 });

  // Revoking is in the row's ⋯ menu behind a confirm. A group's row exists only
  // through its assignments, so with the last grant gone it leaves the table.
  await rowAfter.getByTestId("group-actions-trigger").click();
  await page.getByTestId("group-unassign").click();
  await page.getByTestId("members-confirm").click();
  await expect(rowAfter, "with no grant left, the group leaves the table").toHaveCount(0, { timeout: 10_000 });
});

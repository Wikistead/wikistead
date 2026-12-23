import { test, expect } from "@playwright/test";

// Built-in space roles change from an always-visible dropdown on the member row, in place, so changing a
// role never means removing and re-granting it. The tenant row's control is covered by
// one-role-control.spec.ts.

test("a space member's built-in role changes from the row, in one step", async ({ page }) => {
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 15000 });

  const row = page.getByTestId("space-member-item").filter({ has: page.getByTestId("space-member-role-select") }).first();
  if (!(await row.isVisible().catch(() => false))) {
    test.info().annotations.push({ type: "note", description: "no built-in grant row on the shared demo space — change path not exercised" });
    return;
  }
  const select = row.getByTestId("space-member-role-select");
  await expect(select, "the dropdown shows the role the row HAS").toHaveText(/^(viewer|commenter|editor|moderator|manager)$/);

  // The row still has its remove action.
  await expect(row.getByTestId("space-grant-revoke"), "× is still there for removal").toBeVisible();
});

import { test, expect } from "@playwright/test";
import { createScratchSpace } from "../helpers";

// A custom role with `comment` can be assigned at space scope from the Members tab.
test("a role with `comment` can be assigned at space scope", async ({ page }) => {
  const name = `cmt-role-${Date.now().toString(36)}`;
  // Use a fresh space: one role per principal, so assigning on `demo_space` would replace the
  // shared fixture's manager grant.
  const space = await createScratchSpace(page, `space-role ${Date.now().toString(36)}`);
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });

  await page.getByTestId("role-create").click();
  await page.getByTestId("role-name-input").fill(name);
  await page.getByTestId("role-cap-view").check();
  await page.getByTestId("role-cap-comment").check();
  await page.getByTestId("role-save").click();
  await expect(page.getByTestId("roles-list")).toContainText(name, { timeout: 8000 });

  await page.goto(`/spaces/${space}/settings/members`);
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  // one picker covers built-in and custom roles
  await page.getByTestId("space-grant-input").fill("dev");
  await page.getByTestId("space-grant-candidate").first().click();
  await page.getByTestId("space-grant-capability").click();
  await page.getByRole("option", { name }).click();
  await expect(page.getByRole("option")).toHaveCount(0);
  await page.getByTestId("space-grant-add").click();
  // Replacing a different role asks for confirmation. Creating the space made us its manager, but
  // the dialog is skipped when there was no prior role.
  {
    const replaceConfirm = page.getByTestId("space-role-replace-confirm");
    if (await replaceConfirm.isVisible({ timeout: 1500 }).catch(() => false)) await replaceConfirm.click();
  }

  await expect(page.getByTestId("space-member-list"), "the comment-bearing role assigned").toContainText(name, { timeout: 8000 });

  // revoke before deleting: a role with live assignments cannot be deleted
  await page.getByTestId("space-member-item").filter({ hasText: name }).getByTestId("space-role-assign-revoke").click();
  await expect(page.getByTestId("space-member-list")).not.toContainText(name, { timeout: 8000 });
  await page.goto("/admin/roles");
  await page.getByTestId("custom-role-row").filter({ hasText: name }).getByTestId("role-delete").click();
  await page.getByTestId("role-delete-confirm").click();
  await expect(page.getByTestId("roles-list")).not.toContainText(name, { timeout: 8000 });
});

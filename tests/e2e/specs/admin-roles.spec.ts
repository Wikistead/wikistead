import { test, expect } from "@playwright/test";
import { sleep, createScratchSpace } from "../helpers";

// Admin Roles console: create, edit, assign on a space, unassign and delete custom roles, plus the
// tenant-scope roles and the built-in role tooltip. FGA tuple expansion is covered by server tests.
test("create, edit, assign and delete a role that has a holder", async ({ page }) => {
  const name = `e2e-role-${Date.now()}`;
  await page.goto("/admin/roles");
  // Assigning replaces the principal's existing role, so use a scratch space: on demo_space this
  // would delete the seeded manager grant that other specs rely on.
  const space = await createScratchSpace(page, `role-assign ${Date.now()}`);
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("roles-list")).toContainText("Full access"); // built-ins are listed on every plan

  // Create: name + delete/view capabilities.
  await page.getByTestId("role-create").click();
  await page.getByTestId("role-name-input").fill(name);
  await page.getByTestId("role-cap-delete").check();
  await page.getByTestId("role-cap-view").check();
  await page.getByTestId("role-save").click();
  await expect(page.getByTestId("roles-list")).toContainText(name, { timeout: 8000 });

  // Edit via the inline picker, where a checkbox toggle commits immediately. The check must survive
  // a reload. Publish is used because a space assignment cannot carry comment.
  const row = page.getByTestId("custom-role-row").filter({ hasText: name });
  await row.getByTestId("role-edit-caps").click();
  await row.getByTestId("custom-cap-publish").click(); // check() cannot drive this controlled input, so the state is asserted below
  await expect(row.getByTestId("custom-cap-publish")).toBeChecked({ timeout: 8000 });
  await sleep(500);
  await page.reload();
  const rowAfter = page.getByTestId("custom-role-row").filter({ hasText: name });
  await expect(rowAfter).toBeVisible({ timeout: 10_000 });
  await rowAfter.getByTestId("role-edit-caps").click();
  await expect(rowAfter.getByTestId("custom-cap-publish")).toBeChecked({ timeout: 10_000 });

  // Assignment happens on the space's Members tab, through the picker for built-in and custom roles.
  await page.goto(`/spaces/${space}/settings/members`);
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("space-grant-input").fill("dev");
  await page.getByTestId("space-grant-candidate").first().click();
  await page.getByTestId("space-grant-capability").click();
  await page.getByRole("option", { name }).click();
  await expect(page.getByRole("option")).toHaveCount(0); // the listbox is closed, so radix has restored pointer events
  await page.getByTestId("space-grant-add").click();
  // The creator is already manager, and replacing that with a different role asks for confirmation.
  {
    const replaceConfirm = page.getByTestId("space-role-replace-confirm");
    if (await replaceConfirm.isVisible({ timeout: 1500 }).catch(() => false)) await replaceConfirm.click();
  }
  await expect(page.getByTestId("space-member-list")).toContainText(name, { timeout: 8000 });

  // Deleting a held role asks what happens to the holder. Removing it also drops the space grant.
  await page.goto("/admin/roles");
  const row2 = page.getByTestId("custom-role-row").filter({ hasText: name });
  await expect(row2.getByTestId("role-holder-count")).toBeVisible({ timeout: 8000 });
  await row2.getByTestId("role-delete").click();
  await expect(page.getByTestId("role-delete-holders")).toBeVisible();
  await expect(page.getByTestId("role-delete-holders-remove")).toBeChecked();
  await page.getByTestId("role-delete-confirm").click();
  await expect(page.getByTestId("roles-list")).not.toContainText(name, { timeout: 8000 });
  await page.goto(`/spaces/${space}/settings/members`);
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("space-member-list")).not.toContainText(name, { timeout: 8000 });
});

// The last capability of a role cannot be unchecked, and renaming uses the inline input.
test("last capability is locked and rename works inline", async ({ page }) => {
  const name = `e2e-lock-${Date.now()}`;
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });

  // Create a role with exactly one capability.
  await page.getByTestId("role-create").click();
  await page.getByTestId("role-name-input").fill(name);
  await page.getByTestId("role-cap-view").check();
  await page.getByTestId("role-save").click();
  const row = page.getByTestId("custom-role-row").filter({ hasText: name });
  await expect(row).toBeVisible({ timeout: 8000 });
  await row.getByTestId("role-edit-caps").click(); // the grid opens behind the edit button

  // The only checked box is disabled.
  await expect(row.getByTestId("custom-cap-view")).toBeChecked();
  await expect(row.getByTestId("custom-cap-view")).toBeDisabled();

  // Adding a second capability unlocks it.
  await row.getByTestId("custom-cap-edit").click(); // controlled input, asserted below
  await expect(row.getByTestId("custom-cap-edit")).toBeChecked({ timeout: 8000 });
  await expect(row.getByTestId("custom-cap-view")).toBeEnabled({ timeout: 8000 });

  // Rename through the pencil and Enter. The new name survives a reload.
  const renamed = `${name}-r`;
  await row.getByTestId("role-rename").click();
  // While renaming, the row's name span is replaced by the input, so locate the input on the page.
  const rename = page.getByTestId("role-rename-input");
  await rename.fill(renamed);
  await rename.press("Enter");
  await expect(page.getByTestId("custom-role-row").filter({ hasText: renamed })).toBeVisible({ timeout: 8000 });
  await sleep(500);
  await page.reload();
  const renamedRow = page.getByTestId("custom-role-row").filter({ hasText: renamed });
  await expect(renamedRow).toBeVisible({ timeout: 10_000 });

  // Cleanup.
  await renamedRow.getByTestId("role-delete").click();
  await page.getByTestId("role-delete-confirm").click();
  await expect(page.getByTestId("roles-list")).not.toContainText(renamed, { timeout: 8000 });
});

// The member default toggle is the tenant#space_creator wildcard, and a tenant-scope role is assigned
// tenant-wide with no space picker.
test("tenant defaults toggle and a tenant role assigns without a space picker", async ({ page }) => {
  const name = `e2e-trole-${Date.now()}`;
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });

  // The preset lives in its own section, apart from the built-in member role row.
  await expect(page.getByTestId("default-admin-create-spaces")).toHaveCount(0);
  // The defaults open under the member row.
  await page.getByTestId("builtin-role-member").getByTestId("member-defaults-toggle").click();
  const member = page.getByTestId("member-defaults").getByTestId("member-defaults-cap-createSpaces");
  await expect(member).toBeEnabled({ timeout: 8000 });
  const initial = await member.isChecked();
  await member.click();
  await expect(member).toBeChecked({ checked: !initial, timeout: 8000 });
  await member.click(); // restore the seeded default
  await expect(member).toBeChecked({ checked: initial, timeout: 8000 });

  // The workspace section creates tenant-scope roles.
  await page.getByTestId("role-create-tenant").click();
  await page.getByTestId("role-name-input").fill(name);
  await page.getByTestId("role-cap-createSpaces").check();
  await page.getByTestId("role-save").click();
  await expect(page.getByTestId("roles-list")).toContainText(name, { timeout: 8000 });

  // A tenant role is granted on the member's own row in the Members page.
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 10_000 });
  // The filter is a debounced server query. Wait for the response before acting on a row, or the
  // re-render detaches the locators.
  const filtered = page.waitForResponse((r) => r.url().includes("q=dev"), { timeout: 15_000 });
  await page.getByTestId("members-filter").fill("dev");
  await filtered;
  const roleCell = page.getByTestId("member-roles").first();
  await expect(roleCell).toBeVisible({ timeout: 8000 });
  // Also wait for the control to have a value, so the re-render has happened.
  await expect(roleCell.getByTestId("member-role-select")).toHaveText(/\S/, { timeout: 8000 });
  // Cleanup restores this tier. Demoting the last admin is refused by the server.
  const originalRole = (await roleCell.getByTestId("member-role-select").innerText()).trim();
  await roleCell.getByTestId("member-role-select").click();
  await page.getByRole("option", { name }).click();

  await expect(roleCell.getByTestId("member-role-select")).toHaveText(name, { timeout: 8000 });

  // Restore the tier (moving to another value replaces the role), then delete the role.
  await roleCell.getByTestId("member-role-select").click();
  await page.getByRole("option", { name: originalRole, exact: true }).click();
  await expect(roleCell.getByTestId("member-role-select")).toHaveText(originalRole, { timeout: 8000 });
  await page.goto("/admin/roles");
  await page.getByTestId("custom-role-row").filter({ hasText: name }).getByTestId("role-delete").click();
  await page.getByTestId("role-delete-confirm").click();
  await expect(page.getByTestId("roles-list")).not.toContainText(name, { timeout: 8000 });
});

// Built-in roles show their capabilities in a tooltip on the name, and assignment happens where the
// grant lives, picking members by name.
test("built-in roles show a capability tooltip and members are picked by name", async ({ page }) => {
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });

  // tapping toggles the same controlled tooltip as hovering
  await page.getByTestId("role-tip-manager").click();
  // Radix renders the content twice (tooltip plus an offscreen aria copy), so read the visible one.
  const tip = page.getByRole("tooltip").getByTestId("role-tip-manager-content");
  await expect(tip, "the manager name opens its capability list").toBeVisible({ timeout: 5000 });
  await expect(tip, "includes moderate").toContainText(/Moderate|モデレート/);
  await page.getByTestId("role-tip-manager").click(); // close it again
  await expect(page.getByTestId("roles-list"), "no run-on capability line").not.toContainText(" · ");

  // Members are picked by name, never by sub. Check it on the space Members tab.
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("space-grant-input").fill("e");
  const item = page.getByTestId("space-grant-candidate").first();
  await expect(item, "a tenant member matched the search").toBeVisible({ timeout: 8000 });
  const picked = (await item.innerText()).split("\n")[0]!.trim();
  await item.click();
  await expect(page.getByTestId("space-grant-input"), "the field holds the person's name").toHaveValue(picked);
  await expect(page.getByTestId("space-grant-candidates"), "the list closes once a member is chosen").toHaveCount(0);

  // The Roles tab only defines roles.
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("assign-form"), "no assignment control on the Roles tab").toHaveCount(0);
});

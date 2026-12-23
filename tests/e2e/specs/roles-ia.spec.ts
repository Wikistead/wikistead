import { test, expect } from "@playwright/test";
import { sleep, PAGE_API } from "../helpers";

// The roles tab shows what each role can do and holds the tenant's member policy. Built-in roles are not
// editable, so each is listed by name (hover shows what it confers). The member preset drives the
// tenant#space_creator wildcard through its endpoint.
test("the roles tab lists built-ins by scope and configures the member preset", async ({ page }) => {
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });

  // 1. The old standalone preset section is gone.
  await expect(page.getByTestId("default-admin-create-spaces")).toHaveCount(0);

  // 2. One roles list with scope as sections, where each built-in row is a name with no edit controls.
  const tenantList = page.getByTestId("roles-list");
  await expect(tenantList).toBeVisible();
  await expect(page.getByTestId("builtin-tenant-roles")).toHaveCount(0); // no separate tenant section
  await expect(page.getByTestId("builtin-roles")).toHaveCount(0);
  await expect(page.getByTestId("role-tip-admin"), "admin says what it confers by name").toBeVisible();
  await expect(page.getByTestId("role-tip-member"), "and so does member — same shape").toBeVisible();
  for (const row of ["admin", "member"]) {
    const boxes = page.getByTestId(`builtin-role-${row}`).locator("input[type=checkbox]");
    expect(await boxes.count(), `the ${row} row offers no editing surface`).toBe(0);
  }

  // 3. The member preset opens under the member row and changes the server preset.
  await page.getByTestId("builtin-role-member").getByTestId("member-defaults-toggle").click();
  const member = page.getByTestId("member-defaults").getByTestId("member-defaults-cap-createSpaces");
  await expect(member).toBeEnabled({ timeout: 8000 });
  const read = () =>
    page.evaluate(async (api) => {
      const r = await fetch(`${api}/admin/roles/tenant-defaults`, { headers: { Authorization: "Bearer dev-token" } });
      return (await r.json()) as { member: { createSpaces: boolean } };
    }, PAGE_API);
  const initial = (await read()).member.createSpaces;
  await member.click();
  await expect.poll(() => read().then((d) => d.member.createSpaces), { timeout: 8000 }).toBe(!initial);
  await member.click(); // restore the seeded default
  await expect.poll(() => read().then((d) => d.member.createSpaces), { timeout: 8000 }).toBe(initial);
  await sleep(200);
});

// Group-to-role mapping is not on this tab. Groups take tenant roles on the Members page.
test("the tenant Roles tab does not map groups to roles", async ({ page }) => {
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });
  for (const id of ["mapping-form", "mapping-group", "mapping-role", "mapping-add", "mapping-list", "mapping-tenant-note"]) {
    await expect(page.getByTestId(id), `${id} belongs to the removed mapping section`).toHaveCount(0);
  }
  // The section heading is gone too.
  await expect(page.getByText("Group mappings", { exact: true })).toHaveCount(0);
  await expect(page.getByText("グループマッピング", { exact: true })).toHaveCount(0);
});

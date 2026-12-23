import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { sleep, openTenantGrant } from "../helpers";

/**
 * Filter the member table and wait for the server's response. The filter is a debounced query, so
 * acting on a row right after typing races the re-render. Callers still have to wait for the row.
 */
async function filterMembers(page: Page, q: string): Promise<void> {
  const landed = page.waitForResponse((r) => r.url().includes(`q=${encodeURIComponent(q)}`), { timeout: 15_000 });
  await page.getByTestId("members-filter").fill(q);
  await landed;
}

// On /admin/members a tenant role is shown and changed on the member's own row, and the add form
// writes the same state.
const H = { authorization: "Bearer dev-token", "content-type": "application/json" };
// No JSON content type on a bodyless DELETE: Fastify rejects it with FST_ERR_CTP_EMPTY_JSON_BODY.
const H_NO_BODY = { authorization: "Bearer dev-token" };

/**
 * Remove a fixture role, assignments first: deleting an assigned role answers 409, which
 * `request.delete` does not reject. Leftover roles would pile up in the shared tenant.
 */
async function removeRole(request: APIRequestContext, ids: string[]): Promise<void> {
  const me = await request.get("/api/auth/me", { headers: H_NO_BODY });
  const tid = me.ok() ? ((await me.json()) as { tenantId?: string }).tenantId ?? "tenant_dev" : "tenant_dev";
  const list = await request.get(`/api/admin/roles/assignments?resourceType=tenant&resourceId=${tid}`, { headers: H_NO_BODY });
  if (list.ok()) {
    const body = (await list.json()) as { assignments?: { id: string; roleId: string | null }[] } | { id: string; roleId: string | null }[];
    const all = Array.isArray(body) ? body : (body.assignments ?? []);
    for (const a of all.filter((x) => x.roleId != null && ids.includes(x.roleId))) {
      await request.delete(`/api/admin/roles/assignments/${a.id}`, { headers: H_NO_BODY });
    }
  }
  for (const id of ids) {
    const res = await request.delete(`/api/admin/roles/${id}`, { headers: H_NO_BODY });
    expect(res.status(), "the fixture role was removed (409 means it is still assigned)").toBeLessThan(300);
  }
}

test("tenant roles are shown and changed on the member row", async ({ page, request }) => {
  const stamp = Date.now();
  const roleA = `e2e-rolea-${stamp}`;
  const roleB = `e2e-roleb-${stamp}`;
  const mk = async (name: string) => {
    const res = await request.post("/api/admin/roles", {
      headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
      data: { name, capabilities: ["createSpaces"], scope: "tenant" },
    });
    expect(res.status(), `create ${name}`).toBe(201);
    return (await res.json()).id as string;
  };
  const idA = await mk(roleA);
  const idB = await mk(roleB);

  try {
    await page.goto("/admin/members");
    await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 10_000 });

    // there is no separate assignment section
    await expect(page.getByTestId("tenant-assign-form")).toHaveCount(0);
    await expect(page.getByTestId("tenant-assignment-list")).toHaveCount(0);
    // The add dialog has the same user/group toggle as the space screen.
    await openTenantGrant(page);
    await expect(page.getByTestId("tenant-grant-type"), "the grantee-kind toggle exists").toHaveCount(1);
    // the role picker shows its placeholder before a pick
    await expect(page.getByTestId("tenant-grant-role"), "the role picker shows a placeholder").not.toHaveText("");
    // the form is a single row: every control shares a top edge
    const topOf = async (id: string) => Math.round((await page.getByTestId(id).boundingBox())!.y);
    const inputY = await topOf("tenant-grant-input");
    expect(await topOf("tenant-grant-type"), "kind toggle on the form's line").toBe(inputY);
    expect(await topOf("tenant-grant-role"), "role picker on the form's line").toBe(inputY);
    expect(await topOf("tenant-grant-add"), "add button on the form's line").toBe(inputY);
    // adding is a separate dialog with its own title, and the filter stays on the page
    const grantDialog = page.getByTestId("tenant-grant-dialog");
    await expect(grantDialog.getByRole("heading"), "the dialog has a title").not.toHaveText("");
    await expect(grantDialog.getByTestId("members-filter"), "the filter is not part of the form").toHaveCount(0);
    await page.keyboard.press("Escape"); // the dialog is modal

    // filter to one member by a term both the dev and e2e seeds match
    await filterMembers(page, "dev");
    await expect(page.getByTestId("member-roles").first()).toBeVisible({ timeout: 8000 });
    const rowRoles = page.getByTestId("member-roles").first();

    // A tenant principal holds one role: the control shows it, choosing another replaces it, and the
    // change survives a reload. Stacked roles are covered in builtin-grant-equivalence.
    await rowRoles.getByTestId("member-role-select").click();
    await expect(page.getByRole("option", { name: roleA }), "every tenant role is offered, held or not").toBeVisible();
    await page.getByRole("option", { name: roleA }).click();
    await expect(rowRoles.getByTestId("member-role-select"), "the control now shows what they have").toHaveText(roleA, { timeout: 8000 });

    await page.reload();
    await filterMembers(page, "dev");
    const after = page.getByTestId("member-roles").first();
    await expect(after.getByTestId("member-role-select"), "the role survives a reload").toHaveText(roleA, { timeout: 10_000 });

    // choosing another replaces the role
    await after.getByTestId("member-role-select").click();
    await page.getByRole("option", { name: roleB }).click();
    await expect(after.getByTestId("member-role-select")).toHaveText(roleB, { timeout: 8000 });
    await page.reload();
    await filterMembers(page, "dev");
    const reloaded = page.getByTestId("member-roles").first();
    await expect(reloaded.getByTestId("member-role-select"), "the replacement survives a reload").toHaveText(roleB, { timeout: 10_000 });
    await expect(reloaded.getByTestId("member-role-chip"), "no role chips for a single role").toHaveCount(0);
    await expect(reloaded.getByTestId("member-tier-chip")).toHaveCount(0);

    // The filter only narrows the table. It must not offer to create a group from unmatched text.
    await filterMembers(page, "nobody-matches-this");
    await expect(page.getByTestId("member-row-group"), "no existing group matches").toHaveCount(0, { timeout: 8000 });
    await expect(page.getByTestId("member-row-new-group"), "the filter does not offer a new group").toHaveCount(0);
    await filterMembers(page, "dev");
    await expect(page.getByTestId("member-roles").first()).toBeVisible();

    // The add form writes the same single role, so the member's row changes in place.
    await openTenantGrant(page);
    await page.getByTestId("tenant-grant-input").fill("dev");
    await page.getByTestId("tenant-grant-candidate").first().click();
    await page.getByTestId("tenant-grant-role").click();
    await page.getByRole("option", { name: roleA }).click();
    await page.getByTestId("tenant-grant-add").click();
    await expect(page.getByTestId("member-roles").first().getByTestId("member-role-select"), "the form's grant shows on the row")
      .toHaveText(roleA, { timeout: 8000 });
  } finally {
    await removeRole(request, [idA, idB]);
  }
});

// A group gets a tenant role by name from the member table, which shows the name (never a hash).
test("a group gets a tenant role by name from the member table", async ({ page, request }) => {
  const stamp = Date.now();
  const roleName = `e2e-roleg-${stamp}`;
  const res = await request.post("/api/admin/roles", {
    headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
    data: { name: roleName, capabilities: ["createSpaces"], scope: "tenant" },
  });
  expect(res.status()).toBe(201);
  const roleId = (await res.json()).id as string;

  try {
    await page.goto("/admin/members");
    await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("tenant-group-roles"), "there is no separate group-roles section").toHaveCount(0);

    // a typed group name, through the shared add form
    const groupName = `e2e-role-group-${stamp}`;
    // the form opens on users, so switch it to groups
    await openTenantGrant(page);
    await page.getByTestId("tenant-grant-type").click();
    await page.getByRole("option", { name: /group/i }).click();
    await page.getByTestId("tenant-grant-group-name").fill(groupName);
    await page.getByTestId("tenant-grant-role").click();
    await page.getByRole("option", { name: roleName }).click();
    await page.getByTestId("tenant-grant-add").click();

    await filterMembers(page, groupName);
    const row = page.getByTestId("member-row-group").filter({ hasText: groupName });
    await expect(row, "the group is listed by name").toBeVisible({ timeout: 8000 });
    await expect(row).not.toContainText(/[0-9a-f]{24}/);

    // Removal is in the row's ⋯ menu behind a confirm. The role Select's first item is a disabled
    // placeholder, so it cannot revoke.
    await row.getByTestId("group-actions-trigger").click();
    await page.getByTestId("group-unassign").click();
    await page.getByTestId("members-confirm").click();
    await expect(row, "with no grant left, the group leaves the table").toHaveCount(0, { timeout: 10_000 });
  } finally {
    await removeRole(request, [roleId]);
  }
});

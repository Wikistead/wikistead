import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";

// A group conferring a custom tenant role shows where its members' capability comes from, as for `admin`.
// The group's mark names the custom role. Uses a real grant, unlike the /members stub in
// group-role-mark. The tenant role is removed afterwards so it does not appear in every picker.
const STAMP = Date.now().toString(36);
const ROLE = `e2e-group-role-${STAMP}`;
const GROUP = "wiki Editors"; // the group the e2e fixture's dev-user carries

test("a group's custom tenant role is named on the member's row, like admin", async ({ page }) => {
  await openDemo(page);

  const roleId = await page.evaluate(async ({ api, name }) => {
    const r = await fetch(`${api}/admin/roles`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name, capabilities: ["createSpaces"], scope: "tenant" }),
    });
    return r.ok ? ((await r.json()) as { id: string }).id : null;
  }, { api: PAGE_API, name: ROLE });
  expect(roleId, "the fixture role was created").toBeTruthy();

  try {
    const tenantId = await page.evaluate(async ({ api }) => {
      const r = await fetch(`${api}/auth/me`, { headers: { Authorization: "Bearer dev-token" } });
      return r.ok ? ((await r.json()) as { tenantId?: string }).tenantId ?? "tenant_dev" : "tenant_dev";
    }, { api: PAGE_API });
    const granted = await page.evaluate(async ({ api, id, group, tid }) => {
      const r = await fetch(`${api}/admin/roles/${id}/assignments`, {
        method: "POST",
        headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ resourceType: "tenant", resourceId: tid, groupName: group }),
      });
      return r.ok;
    }, { api: PAGE_API, id: roleId, group: GROUP, tid: tenantId });
    expect(granted, "the group was given the custom tenant role").toBe(true);

    await page.goto("/admin/members");
    await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 10_000 });
    await sleep(600);

    // The member with that group has a mark, and opening it names the role and the group.
    const mark = page.getByTestId("group-roles-mark").first();
    await expect(mark, "a group conferring a custom role puts a mark on the row").toBeVisible({ timeout: 8_000 });
    await mark.hover();
    const list = page.getByTestId("group-roles-list");
    await expect(list).toBeVisible({ timeout: 3_000 });
    await expect(list, "a group's custom role is named, not only admin").toContainText(ROLE);
    await expect(list, "and the group it came from").toContainText(GROUP);

    // The row's control still shows the member's own role, with the mark beside it.
    const row = page.locator("tr").filter({ has: page.getByTestId("group-roles-mark") }).first();
    await expect(row.getByTestId("member-role-select"), "the control is untouched by what a group confers")
      .toBeVisible();
  } finally {
    await page.evaluate(async ({ api, id }) => {
      if (!id) return;
      const me = await fetch(`${api}/auth/me`, { headers: { Authorization: "Bearer dev-token" } });
      const tid = me.ok ? ((await me.json()) as { tenantId?: string }).tenantId ?? "tenant_dev" : "tenant_dev";
      const list = await fetch(`${api}/admin/roles/assignments?resourceType=tenant&resourceId=${tid}`, { headers: { Authorization: "Bearer dev-token" } });
      if (list.ok) {
        const body = (await list.json()) as { assignments?: { id: string; roleId: string | null }[] } | { id: string; roleId: string | null }[];
        const all = Array.isArray(body) ? body : (body.assignments ?? []);
        for (const a of all.filter((x) => x.roleId === id)) {
          await fetch(`${api}/admin/roles/assignments/${a.id}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } });
        }
      }
      await fetch(`${api}/admin/roles/${id}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } });
    }, { api: PAGE_API, id: roleId });
  }
});

import { test, expect, type Page } from "@playwright/test";

// The unconfirmed-group note must not move the picker controls, and the completion list must hang
// off the field. Geometry is compared before and after the note appears, with no hard-coded constants.
const GROUP_ROW = { input: "space-grant-group-name", list: "space-grant-group-list", note: "space-grant-group-unconfirmed", role: "space-grant-capability", add: "space-grant-add" };

async function openGroupHalf(page: Page): Promise<void> {
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("space-grant-type").click();
  await page.getByRole("option", { name: /group/i }).click();
  await expect(page.getByTestId(GROUP_ROW.input)).toBeVisible();
}

test("the unconfirmed note does not resize the field or move the row", async ({ page }) => {
  test.setTimeout(120_000);
  await openGroupHalf(page);
  const input = page.getByTestId(GROUP_ROW.input);
  const role = page.getByTestId(GROUP_ROW.role);
  const add = page.getByTestId(GROUP_ROW.add);

  const before = {
    input: (await input.boundingBox())!,
    role: (await role.boundingBox())!,
    add: (await add.boundingBox())!,
  };

  await input.fill(`zzz-nobody-carries-${Date.now().toString(36)}`);
  await expect(page.getByTestId(GROUP_ROW.note), "the note is the state under test").toBeVisible();

  const after = {
    input: (await input.boundingBox())!,
    role: (await role.boundingBox())!,
    add: (await add.boundingBox())!,
  };

  expect(Math.round(after.input.width), "the field keeps its width when the note appears").toBe(Math.round(before.input.width));
  expect(Math.round(after.role.y), "the role control does not move").toBe(Math.round(before.role.y));
  expect(Math.round(after.add.y), "the add button does not move").toBe(Math.round(before.add.y));
  expect(Math.round(after.input.y), "the field does not move").toBe(Math.round(before.input.y));
});

test("the completion list hangs off the field, not off whatever else is in the column", async ({ page }) => {
  test.setTimeout(120_000);
  // "wiki Editors" comes from the seeded member's groups (infra/db/seed.ts). Completion reads
  // `members.groups`, so a name only typed into a grant would not be offered.
  await openGroupHalf(page);
  const input = page.getByTestId(GROUP_ROW.input);
  await input.fill("wiki"); // a prefix: still being completed, not yet an answer
  const list = page.getByTestId(GROUP_ROW.list);
  await expect(list, "a prefix of a group the directory carries offers completion").toBeVisible({ timeout: 5000 });

  const box = (await input.boundingBox())!;
  const listBox = (await list.boundingBox())!;
  expect(Math.abs(listBox.y - (box.y + box.height) - 2), "the list sits just under the field").toBeLessThan(3);

  await expect(
    page.getByTestId(GROUP_ROW.note),
    "a name still being completed is not yet an unconfirmed name — the two answers contradict",
  ).toHaveCount(0);
});

// Taking the note out of flow must not make it overlap the member list below.
test("the note does not land on the list below it", async ({ page }) => {
  test.setTimeout(120_000);
  await openGroupHalf(page);
  await page.getByTestId(GROUP_ROW.input).fill(`zzz-nobody-carries-${Date.now().toString(36)}`);
  const note = page.getByTestId(GROUP_ROW.note);
  await expect(note).toBeVisible();
  const noteBox = (await note.boundingBox())!;
  const list = (await page.getByTestId("space-member-list").boundingBox())!;
  expect(noteBox.y + noteBox.height, `the note ends above the member list (note bottom ${Math.round(noteBox.y + noteBox.height)}, list top ${Math.round(list.y)})`)
    .toBeLessThanOrEqual(Math.round(list.y));
});

// The note's space is reserved outside the row, so the role select and add button stay aligned with
// the field and flipping Member/Group moves nothing.
test("the group half keeps one top edge, and flipping the kind moves nothing", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  const role = page.getByTestId(GROUP_ROW.role);
  const add = page.getByTestId(GROUP_ROW.add);
  const member = { role: (await role.boundingBox())!, add: (await add.boundingBox())! };

  await page.getByTestId("space-grant-type").click();
  await page.getByRole("option", { name: /group/i }).click();
  await expect(page.getByTestId(GROUP_ROW.input)).toBeVisible();
  const group = {
    input: (await page.getByTestId(GROUP_ROW.input).boundingBox())!,
    role: (await role.boundingBox())!,
    add: (await add.boundingBox())!,
  };

  expect(Math.round(group.role.y), "the role control has the field's top edge").toBe(Math.round(group.input.y));
  expect(Math.round(group.add.y), "the add button has the field's top edge").toBe(Math.round(group.input.y));
  expect(Math.round(group.role.y), "the kind flip moved nothing").toBe(Math.round(member.role.y));
  expect(Math.round(group.add.y)).toBe(Math.round(member.add.y));
});

// Changing a row between a custom and a built-in role replaces it on the server, and the screen must
// show one row in both directions without a reload (each direction updates a different listing).
test("changing a row's role replaces the row in place", async ({ page }) => {
  test.setTimeout(120_000);
  const stamp = Date.now().toString(36);
  const roleName = `e2e-578ghost-${stamp}`;
  const groupTag = `e2e-group-${roleName}`;
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  const made = await page.evaluate(async ({ name, group }) => {
    const h = { Authorization: "Bearer dev-token", "content-type": "application/json" };
    const roleRes = await fetch("/api/admin/roles", {
      method: "POST", headers: h,
      body: JSON.stringify({ name, capabilities: ["view", "comment"], scope: "resource" }),
    });
    const role = await roleRes.json();
    const assignRes = await fetch(`/api/admin/roles/${role.id}/assignments`, {
      method: "POST", headers: h,
      body: JSON.stringify({ resourceType: "space", resourceId: "demo_space", groupName: group }),
    });
    return { role: roleRes.status, assign: assignRes.status, roleId: role.id as string };
  }, { name: roleName, group: groupTag });
  expect(made.role, JSON.stringify(made)).toBeLessThan(300);
  expect(made.assign, JSON.stringify(made)).toBeLessThan(300);
  try {
    await page.reload();
    await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });

    const rowsFor = page.getByTestId("space-member-item").filter({ hasText: groupTag });
    await expect(rowsFor, "the custom-role row is on screen").toHaveCount(1);

    // Custom to built-in: the assignment listing must drop the old row.
    await rowsFor.getByTestId("space-member-role-select").click();
    await page.getByRole("option", { name: "Can edit", exact: true }).click();
    await expect(rowsFor.first().getByTestId("space-member-role-select"), "the control reads the new role").toContainText("Can edit", { timeout: 8000 });
    await expect(rowsFor, "one row per principal without a reload").toHaveCount(1);

    // Built-in to custom. Opened with focus + Enter and waiting for the options, because arrow keys
    // pressed before the listbox exists fall through to the page.
    const trigger = rowsFor.first().getByTestId("space-member-role-select");
    const highlightedName = () => page.evaluate(() =>
      (document.querySelector("[role=option][data-highlighted]") as HTMLElement | null)?.textContent?.trim() ?? "");
    // Use Radix typeahead. A click on a long list retries under the sticky
    // scroll button, and a refetch while open resets the highlight. Retried whole, and only the
    // target is ever committed.
    let committed = false;
    for (let attempt = 0; attempt < 3 && !committed; attempt++) {
      await trigger.focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector("[role=option]", { timeout: 5000 });
      // Keys pressed before focus arrives in the listbox fall through to the page, so wait for focus.
      await page.waitForFunction(() => document.activeElement?.closest("[role=listbox]") !== null
        || document.activeElement?.getAttribute("role") === "option", undefined, { timeout: 5000 }).catch(() => {});
      await page.keyboard.type(roleName, { delay: 20 });
      await page.waitForTimeout(150);
      if ((await highlightedName()) === roleName) {
        await page.keyboard.press("Enter");
        committed = true;
      } else {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
      }
    }
    expect(committed, "typed to the custom role and committed it").toBe(true);
    await expect(rowsFor.first().getByTestId("space-member-role-select")).toContainText(roleName, { timeout: 8000 });
    await expect(rowsFor, "still one row after the return trip").toHaveCount(1);
  } finally {
    // Clean up demo_space: leftover roles show up in every picker and make other specs
    // order-dependent. Assignments first, since a role in use returns 409 to DELETE.
    await page.evaluate(async ({ id, group }) => {
      const auth = { Authorization: "Bearer dev-token" };
      const json = { ...auth, "content-type": "application/json" };
      // content-type only when there is a body: Fastify rejects a bodyless DELETE that claims JSON.
      await fetch(`/api/spaces/demo_space/access`, { method: "DELETE", headers: json, body: JSON.stringify({ groupName: group, relation: "edit" }) }).catch(() => {});
      const list = await fetch(`/api/admin/roles/assignments?resourceType=space&resourceId=demo_space`, { headers: auth }).then((r) => r.json()).catch(() => []);
      for (const a of (Array.isArray(list) ? list : []).filter((x: { roleId: string | null }) => x.roleId === id)) {
        await fetch(`/api/admin/roles/assignments/${a.id}`, { method: "DELETE", headers: auth }).catch(() => {});
      }
      await fetch(`/api/admin/roles/${id}`, { method: "DELETE", headers: auth }).catch(() => {});
    }, { id: made.roleId, group: groupTag });
  }
});

// Every member row has the same role dropdown, including custom-role rows. Every row on screen is
// checked, so new row shapes are covered automatically.
test("every space member row carries the same role control", async ({ page }) => {
  test.setTimeout(120_000);
  // A custom-role row must be on screen for this to check anything, so create and assign one.
  const stamp = Date.now().toString(36);
  const roleName = `e2e-578row-${stamp}`;
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  const made = await page.evaluate(async ({ name }) => {
    const h = { Authorization: "Bearer dev-token", "content-type": "application/json" };
    const roleRes = await fetch("/api/admin/roles", {
      method: "POST", headers: h,
      // scope is 'resource' | 'tenant' at creation, and a space assignment takes a resource role
      body: JSON.stringify({ name, capabilities: ["view", "comment"], scope: "resource" }),
    });
    const role = await roleRes.json();
    const assignRes = await fetch(`/api/admin/roles/${role.id}/assignments`, {
      method: "POST", headers: h,
      body: JSON.stringify({ resourceType: "space", resourceId: "demo_space", groupName: `e2e-group-${name}` }),
    });
    return { role: roleRes.status, assign: assignRes.status, roleId: role.id as string, body: await assignRes.text() };
  }, { name: roleName });
  expect(made.role, `creating the role: ${JSON.stringify(made)}`).toBeLessThan(300);
  expect(made.assign, `assigning it: ${JSON.stringify(made)}`).toBeLessThan(300);
  try {
    await page.reload();
    await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
    const customRow = page.getByTestId("space-member-item").filter({ hasText: `e2e-group-${roleName}` });
    await expect(customRow, "the custom-role row is on screen").toHaveCount(1);
    await expect(customRow.getByTestId("space-member-role-select"), "the custom-role row has the role dropdown").toHaveCount(1);

    await page.goto("/spaces/demo_space/settings/members");
    await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
    const rows = page.getByTestId("space-member-item");
    const n = await rows.count();
    expect(n, "there are rows to check").toBeGreaterThan(0);
    const offenders: string[] = [];
    for (let i = 0; i < n; i++) {
      const row = rows.nth(i);
      // a machine-managed row is read-only and shows its own badge
      if (await row.getByTestId("space-grant-managed").count()) continue;
      if (!(await row.getByTestId("space-member-role-select").count())) {
        offenders.push((await row.textContent())?.trim().slice(0, 40) ?? `row ${i}`);
      }
    }
    expect(offenders, "a row whose role cannot be changed").toEqual([]);
  } finally {
    // Same cleanup as the test above. Assignments first, since a role in use returns 409 to DELETE.
    await page.evaluate(async ({ id }) => {
      // no content-type: Fastify rejects a bodyless DELETE that claims JSON
      const auth = { Authorization: "Bearer dev-token" };
      const list = await fetch(`/api/admin/roles/assignments?resourceType=space&resourceId=demo_space`, { headers: auth }).then((r) => r.json()).catch(() => []);
      for (const a of (Array.isArray(list) ? list : []).filter((x: { roleId: string | null }) => x.roleId === id)) {
        await fetch(`/api/admin/roles/assignments/${a.id}`, { method: "DELETE", headers: auth }).catch(() => {});
      }
      await fetch(`/api/admin/roles/${id}`, { method: "DELETE", headers: auth }).catch(() => {});
    }, { id: made.roleId });
  }
});

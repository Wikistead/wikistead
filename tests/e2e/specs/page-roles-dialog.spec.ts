import { test, expect } from "@playwright/test";
import postgres from "postgres";
import { PAGE_API, openDemo, sleep, openShareDialog } from "../helpers";
import { E2E } from "../fixtures";

// The page permissions dialog offers custom roles in the same picker as the five capabilities, and a
// role-conferred grant is its own row, revoked by unassigning (revoking it through the grant path
// would report success while changing nothing in FGA).
test("the page dialog offers custom roles beside the capabilities, and role rows unassign", async ({ page }) => {
  const stamp = Date.now().toString(36);
  const roleName = `e2e-pagerole-${stamp}`;
  // The role goes to a second member: a person's page grants fold into one row showing the strongest,
  // and dev-user already holds manage. The holder is seeded as a members row, as in
  // permissions-dialog-names.
  const holder = { sub: `e2e-roleholder-${stamp}`, name: `Role Holder ${stamp}` };
  const sql = postgres(E2E.pgAdmin);
  await sql`INSERT INTO members (tenant_id, sub, email, display_name, role)
            VALUES (${E2E.tenant}, ${holder.sub}, NULL, ${holder.name}, 'member')`;
  await openDemo(page);

  const { pageId, roleId } = await page.evaluate(async ({ api, roleName }) => {
    const p = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: `page roles ${roleName}` }),
    });
    const r = await fetch(`${api}/admin/roles`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name: roleName, capabilities: ["view", "comment"], scope: "resource" }),
    });
    return { pageId: ((await p.json()) as { id: string }).id, roleId: ((await r.json()) as { id: string }).id };
  }, { api: PAGE_API, roleName });

  try {
    await page.goto(`/p/${pageId}`);
    await page.waitForSelector("[data-pane=preview] .cm-content");
    await sleep(400);
    await openShareDialog(page); // the header's Share button
    await expect(page.getByTestId("grant-relation")).toBeVisible({ timeout: 10_000 });

    // One picker: the five capabilities and the tenant's resource-scope custom roles.
    await page.getByTestId("grant-relation").click();
    await expect(page.getByRole("option", { name: roleName }), "the custom role is in the same list").toBeVisible({ timeout: 8000 });
    await page.getByRole("option", { name: roleName }).click();

    // Granted to a member, the row reads as the role name.
    await page.getByTestId("grant-sub").fill(holder.sub);
    await sleep(400);
    const candidate = page.getByTestId("grant-candidate").first();
    if (await candidate.count()) await candidate.click();
    await page.getByTestId("grant-add").click();

    // A role-derived row shows the role's name in its permission menu.
    const roleRow = page.getByTestId("grant-item").filter({ hasText: holder.name }).filter({ hasText: roleName });
    await expect(roleRow, "a role is one row, not its expansion").toBeVisible({ timeout: 8000 });
    await expect(page.getByTestId("grant-item").filter({ hasText: "Can comment" }), "the role's capabilities are not enumerated as grants").toHaveCount(0);

    // It is revoked by unassigning. The capability × does not apply.
    await roleRow.getByTestId("grant-permission").click();
    await page.locator("[data-testid=grant-remove]:visible").click();
    await expect(page.getByTestId("grant-item").filter({ hasText: roleName })).toHaveCount(0, { timeout: 8000 });
  } finally {
    await page.evaluate(async ({ api, roleId, pageId }) => {
      await fetch(`${api}/admin/roles/${roleId}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } }).catch(() => {});
      await fetch(`${api}/pages/${pageId}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } }).catch(() => {});
    }, { api: PAGE_API, roleId, pageId });
    await sql`DELETE FROM members WHERE tenant_id = ${E2E.tenant} AND sub = ${holder.sub}`.catch(() => {});
    await sql.end();
  }
});

// Hovering, focusing or tapping a role shows what it confers. The `data-tip` tooltip renders one line
// only, and an uncontrolled Radix tooltip closes on pointerdown, which breaks tapping on a tablet.
test("a role badge lists what it lets someone do", async ({ page }) => {
  const stamp = Date.now().toString(36);
  await openDemo(page);
  const { pageId } = await page.evaluate(async ({ api, stamp }) => {
    const p = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: `role tip ${stamp}` }),
    });
    const pageId = ((await p.json()) as { id: string }).id;
    // one individually granted capability, so the dialog has a row to describe
    await fetch(`${api}/pages/${pageId}/access`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ grantee: "user:dev-user", relation: "edit" }),
    });
    return { pageId };
  }, { api: PAGE_API, stamp });

  try {
    await page.goto(`/p/${pageId}`);
    await page.waitForSelector("[data-pane=preview] .cm-content");
    await sleep(400);
    await openShareDialog(page); // the header's Share button
    await expect(page.getByTestId("grant-relation")).toBeVisible({ timeout: 10_000 });

    // The row's permission control carries the origin and opens the tip.
    const badge = page.getByTestId("grant-origin").first();
    await expect(badge, "the granted row is there to describe").toBeVisible({ timeout: 8000 });
    await badge.hover();
    const tip = page.getByRole("tooltip").first();
    await expect(tip).toBeVisible({ timeout: 4000 });
    expect((await tip.innerText()).trim().length, "it lists capabilities rather than showing an empty box").toBeGreaterThan(0);
    expect(["role", "grant"], "the badge says which kind of access it is").toContain(await badge.getAttribute("data-origin"));

    // Page-scoped row tips are covered by role-tip-scope and role-capability-list.
    //
    // The option shows only the name and capabilities are revealed on demand. Opened from the keyboard
    // because the dialog is still settling and Playwright's click waits for the trigger to stop moving.
    await page.getByTestId("grant-relation").focus();
    await page.keyboard.press("Enter");
    const option = page.getByTestId("grant-relation-builtin:manage");
    await expect(option, "the picker offers the built-in roles").toBeVisible({ timeout: 4000 });
    // At rest the option is just the name.
    const atRest = (await option.innerText()).trim().toLowerCase();
    expect(atRest, "the option is the role's name and nothing else").toBe("full access");

    // Hover reveals what it confers. Two mouse moves, since a single placement produces no movement.
    // Read whichever option ends up under the pointer, since the list settles after measuring.
    const box = (await option.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 2 + 1);
    await sleep(400);
    // The capabilities are in a floating panel beside the list. A custom role left by other specs may
    // be highlighted, so only check that the panel shows something.
    const hovered = await page.evaluate(() => {
      const it = document.querySelector("[role=option]:hover") as HTMLElement | null;
      const panel = document.querySelector("[data-testid$='-hint'], [data-testid='select-hint']") as HTMLElement | null;
      // An option can be under the pointer without `data-highlighted`, so the panel also watches hover.
      const hl = document.querySelector("[data-highlighted]") as HTMLElement | null;
      return { name: it?.textContent?.trim() ?? "", inRow: it?.innerText?.trim() ?? "", shown: panel?.innerText?.trim() ?? "", highlighted: hl !== null };
    });
    expect(hovered.name, "the pointer is on an option").not.toBe("");
    expect(hovered.inRow.toLowerCase(), "the option is still just its name").toBe(hovered.name.toLowerCase());
    expect(hovered.shown.length, `hovering ${hovered.name} raised a panel: ${hovered.shown}`).toBeGreaterThan(4);

    // Arrow keys reveal it too. Radix marks the option with `data-highlighted` and leaves DOM focus alone.
    await page.keyboard.press("ArrowDown");
    await sleep(300);
    const viaKeyboard = await page.evaluate(() => {
      const item = document.querySelector("[role=option][data-highlighted]") as HTMLElement | null;
      const panel = document.querySelector("[data-testid$='-hint'], [data-testid='select-hint']") as HTMLElement | null;
      return { name: item?.textContent?.trim().toLowerCase() ?? "", shown: panel?.innerText?.trim() ?? "" };
    });
    expect(viaKeyboard.name, "the highlight is on an option").not.toBe("");
    expect(viaKeyboard.shown.length, `the highlighted option (${viaKeyboard.name}) raised a panel: ${viaKeyboard.shown}`).toBeGreaterThan(4);
    await page.keyboard.press("Escape");
  } finally {
    await page.evaluate(async ({ api, pageId }) => {
      await fetch(`${api}/pages/${pageId}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } }).catch(() => {});
    }, { api: PAGE_API, pageId });
  }
});

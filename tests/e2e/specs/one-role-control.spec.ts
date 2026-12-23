import { test, expect } from "@playwright/test";

// Every role choice is made from one dropdown per row, counted in the rendered row.
const ROLE_CONTROLS = '[data-testid$="-role-select"], [data-testid$="-tier-select"], [data-testid$="-role-add"], [data-testid$="-role-add-select"], [data-testid="invite-role"], [data-testid="invite-role-id"]';

test("a member row offers exactly one way to choose a role", async ({ page }) => {
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15000 });

  const cells = page.getByTestId("member-roles");
  // Wait for the table: `count()` returns 0 while the member query is in flight.
  await expect(cells.first()).toBeVisible({ timeout: 15000 });
  const n = await cells.count();
  expect(n, "the member table rendered at least one row").toBeGreaterThan(0);
  for (let i = 0; i < n; i++) {
    const cell = cells.nth(i);
    await expect(cell.locator(ROLE_CONTROLS), `row ${i}: one control, not two`).toHaveCount(1);
    // It is the merged control: the other tier plus the roles not held.
    await expect(cell.getByTestId("member-role-select")).toBeVisible();
  }
});

// The row has no chips beside the control: its value is the member's role and the list offers every
// role, including the current one.
test("the row's control shows the member's role and offers every role", async ({ page }) => {
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15000 });

  const cell = page.getByTestId("member-roles").first();
  await expect(cell).toBeVisible({ timeout: 15000 });
  await expect(cell.getByTestId("member-role-chip"), "no chips beside the control").toHaveCount(0);
  await expect(cell.getByTestId("member-tier-chip")).toHaveCount(0);
  const shown = (await cell.getByTestId("member-role-select").innerText()).trim();
  expect(shown.length, "the control shows a value, not an empty prompt").toBeGreaterThan(0);

  await cell.getByTestId("member-role-select").click();
  const options = await page.getByRole("option").allInnerTexts();
  await page.keyboard.press("Escape");
  expect(options.join("|"), "both tiers are in the same list").toMatch(/Member/);
  expect(options.join("|")).toMatch(/Admin/);
  expect(options.some((o) => o.trim() === shown), "the list includes the current value").toBe(true);
});

test("the invite form chooses its role from one dropdown too", async ({ page }) => {
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15000 });

  // The invite composer is a dialog opened from the members toolbar.
  await page.getByTestId("invite-open").click();
  const form = page.getByTestId("invite-dialog");
  await expect(form.locator(ROLE_CONTROLS), "one role control in the invite form").toHaveCount(1);
  // Opened from the keyboard: the table is still settling and Playwright's click waits for the element
  // to stop moving.
  await page.getByTestId("invite-role").scrollIntoViewIfNeeded();
  await page.getByTestId("invite-role").focus();
  await page.keyboard.press("Enter");
  const options = await page.getByRole("option").allInnerTexts();
  await page.keyboard.press("Escape");
  expect(options.join("|"), "tiers are in the same list").toMatch(/\b(member|admin)\b/);
  expect(options.join("|"), 'and the "no custom role" placeholder that only existed to mark the other control is gone')
    .not.toMatch(/no custom role|カスタムロールなし/i);
});

// Row actions (add password login, clear view history, delete) are in a ⋯ menu. They are counted without
// listing them, so new actions must land there too.
test("a member row's actions are in the ⋯ menu", async ({ page }) => {
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15000 });
  const rows = page.locator("tbody tr").filter({ has: page.getByTestId("member-roles") });
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  const n = await rows.count();
  expect(n, "there are rows to measure").toBeGreaterThan(0);

  for (let i = 0; i < n; i++) {
    const row = rows.nth(i);
    // A group row has no per-person actions and a person's row has one menu trigger.
    const trigger = row.getByTestId("member-actions-trigger");
    if (await trigger.count() === 0) continue;
    const loose = row.locator("button:visible").filter({ hasNotText: "" });
    // The role Select and the ⋯ trigger are buttons. Anything more is an unfolded action.
    const buttons = await row.locator("button:visible").count();
    expect(buttons, `row ${i}: the role control and the ⋯ menu, nothing else`).toBeLessThanOrEqual(2);
    expect(await loose.count(), "the row renders buttons").toBeGreaterThan(0);
  }

  // The actions are still reachable inside the menu.
  const first = rows.filter({ has: page.getByTestId("member-actions-trigger") }).first();
  await first.getByTestId("member-actions-trigger").click();
  for (const id of ["member-enable-password", "member-erase-analytics", "member-remove"]) {
    await expect(page.getByTestId(id), `${id} is in the menu`).toBeVisible();
  }
});

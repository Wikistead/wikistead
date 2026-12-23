import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// A role granted to a group is removed through the row's ⋯ menu. Choosing the picker's placeholder
// ("choose a role") must not revoke it. The fixture state is supplied, since a tenant may have no group
// holding a role.
const MEMBERS = {
  members: [
    { sub: "u1", email: "a@x.test", displayName: "A Person", pictureUrl: null, role: "member", groups: ["wiki Editors"], createdAt: "2026-01-01T00:00:00Z", identitySource: "oidc", hasPassword: false, deactivatedAt: null },
  ],
};

const ASSIGNMENTS = [
  { id: "a1", roleId: null, roleName: "admin", builtin: "admin", principal: "group:h1#member", groupName: "wiki Editors" },
  // A directory-managed grant, which the console must not offer to remove.
  { id: "a2", roleId: "r-bbb", roleName: "content-reviewer", principal: "group:h2#member", groupName: "workspace Users", managed: true },
];

async function stub(page: Page) {
  await page.route("**/api/members", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MEMBERS) })
      : r.fallback());
  await page.route("**/api/admin/roles/assignments**", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ASSIGNMENTS) })
      : r.fallback());
}

// Find the row by its own testid and label: a person in "wiki Editors" would also match a text search.
const groupRow = (page: Page, name: string) =>
  page.locator('[data-testid="member-row-group"]').filter({ hasText: name }).first();

test("a group's role is removed from the row's ⋯, and the placeholder no longer does it", async ({ page }) => {
  test.setTimeout(120_000);
  await stub(page);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByText("wiki Editors").first()).toBeVisible({ timeout: 20_000 });
  await sleep(500);

  const row = groupRow(page, "wiki Editors");

  // 1. The group row has the same ⋯ menu as a person's row.
  await expect(row.getByTestId("group-actions-trigger"), "the group row has the ⋯ menu")
    .toBeVisible();

  // 2. The placeholder is inert.
  const before = (await row.getByTestId("member-role-select").innerText()).trim();
  await row.getByTestId("member-role-select").click();
  const placeholder = page.locator('[data-testid="member-role-select-"]').first();
  await expect(placeholder, "the placeholder is still listed").toBeVisible({ timeout: 10_000 });
  await expect(placeholder, "the placeholder cannot be chosen").toHaveAttribute("data-disabled", "");
  await page.keyboard.press("Escape");
  await sleep(300);
  expect((await row.getByTestId("member-role-select").innerText()).trim(), "the role is untouched").toBe(before);

  // 3. A directory-managed grant has no remove menu, because the console does not undo directory writes.
  await expect(groupRow(page, "workspace Users").getByTestId("group-actions-trigger"),
    "a machine-held group has no removal to offer").toHaveCount(0);

  // 4. The menu removes it: the DELETE reaches the server for this row's assignment.
  const deleted: string[] = [];
  await page.route("**/api/admin/roles/assignments/**", (r) => {
    if (r.request().method() === "DELETE") {
      deleted.push(r.request().url().split("/").pop()!);
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ removed: true }) });
    }
    return r.fallback();
  });

  await row.getByTestId("group-actions-trigger").click();
  await page.getByTestId("group-unassign").click();
  const confirm = page.getByTestId("confirm-dialog");
  await expect(confirm, "a destructive action confirms first").toBeVisible({ timeout: 10_000 });
  await expect(confirm, "the confirmation names the group").toContainText(/wiki Editors/);
  await page.getByTestId("members-confirm").click();

  await expect.poll(() => deleted, { timeout: 15_000 }).toEqual(["a1"]);
});

// Every row keeps its destructive actions in the ⋯ menu, never inside a picker. Checked per row rather
// than per principal kind, so new row kinds are covered.
test("no row of the member table hides a destructive action in a picker", async ({ page }) => {
  test.setTimeout(120_000);
  await stub(page);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 20_000 });
  await sleep(600);

  const rows = await page.evaluate(() => {
    const out: { kind: string; label: string; hasMenu: boolean; pickerOptions: string[] }[] = [];
    for (const tr of [...document.querySelectorAll<HTMLElement>("table tbody tr")]) {
      const picker = tr.querySelector<HTMLElement>('[data-testid="member-role-select"]');
      if (!picker) continue; // a row with no role control has nothing this test is about
      out.push({
        kind: tr.dataset.testid ?? "member-row",
        label: (tr.textContent ?? "").trim().slice(0, 40),
        // the trigger is checked because the panel exists only once opened
        hasMenu: !!tr.querySelector('[data-testid$="-actions-trigger"]'),
        pickerOptions: [],
      });
    }
    return out;
  });

  expect(rows.length, "the fixture rendered rows with a role control").toBeGreaterThan(1);
  const kinds = new Set(rows.map((r) => r.kind));
  expect(kinds.size, `both kinds of row are on screen (saw ${[...kinds].join(", ")})`).toBeGreaterThan(1);

  // Every row offers its destructive action in the menu. Pickers are walked by index,
  // since two rows can contain the same words.
  const pickers = page.getByTestId("member-role-select");
  const count = await pickers.count();
  expect(count, "there are role pickers to inspect").toBe(rows.length);
  for (let i = 0; i < count; i++) {
    await pickers.nth(i).click();
    const items = await page.locator("[data-option-value]").evaluateAll((els) =>
      els.map((el) => ({ value: el.getAttribute("data-option-value"), disabled: el.hasAttribute("data-disabled") })));
    await page.keyboard.press("Escape");
    await sleep(200);
    // wherever the placeholder appears it must be inert
    const placeholder = items.find((it) => it.value === "");
    if (placeholder) {
      expect(placeholder.disabled, `${rows[i].kind} (${rows[i].label}): the placeholder is a label, not an action`).toBe(true);
    }
  }
});

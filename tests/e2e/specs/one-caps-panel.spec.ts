import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Hovering one role name after another leaves one hover panel open. A closing panel stays mounted to
// animate out, and positioning runs from a ref callback on every render, so hovering a sibling must not
// reopen it. Panels are counted by `data-state="open"`, since a closing panel is still mounted.
const OPEN_CAPS = '[data-testid="group-role-caps"][data-state="open"]';

const MEMBERS = {
  members: [
    { sub: "two", email: "b@x.test", displayName: "Two Groups", pictureUrl: null, role: "member", groups: ["wiki Editors", "workspace Users"], createdAt: "2026-01-02T00:00:00Z", identitySource: "oidc", hasPassword: false, deactivatedAt: null },
  ],
};
const ASSIGNMENTS = [
  { id: "a1", roleId: null, roleName: "admin", builtin: "admin", principal: "group:h1#member", groupName: "wiki Editors" },
  { id: "a2", roleId: "r-bbb", roleName: "content-reviewer", principal: "group:h2#member", groupName: "workspace Users" },
];

async function stub(page: Page) {
  await page.route("**/api/members", (r) => r.request().method() === "GET"
    ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MEMBERS) })
    : r.fallback());
  await page.route("**/api/admin/roles/assignments**", (r) => r.request().method() === "GET"
    ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ASSIGNMENTS) })
    : r.fallback());
}

test("only the role name under the pointer shows its capabilities", async ({ page }) => {
  test.setTimeout(120_000);
  await stub(page);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 20_000 });
  await sleep(500);

  // Open the list of what this member's groups confer.
  const mark = page.getByTestId("group-roles-mark").first();
  await expect(mark, "the member carries group-conferred roles").toBeVisible({ timeout: 15_000 });
  await mark.hover();
  const names = page.getByTestId("group-role-name");
  await expect(names.first(), "the list opened").toBeVisible({ timeout: 10_000 });
  expect(await names.count(), "…with more than one name, or there is nothing to stack").toBeGreaterThan(1);

  // Hover each name. After each, exactly one panel is open.
  for (let i = 0; i < await names.count(); i++) {
    await names.nth(i).hover();
    await sleep(500); // past the open delay and the previous panel's exit
    expect(await page.locator(OPEN_CAPS).count(), `after hovering name ${i}, one panel is open`).toBe(1);
  }

  // After a fast walk back and forth, still one: each re-render could revive a closing panel.
  for (const i of [0, 1, 0, 1, 0]) {
    await names.nth(i).hover();
    await sleep(120);
  }
  await sleep(700);
  expect(await page.locator(OPEN_CAPS).count(), "a fast walk leaves one panel, not a stack").toBe(1);

  // The same rule for the keyboard.
  await names.first().focus();
  await sleep(400);
  await names.nth(1).focus();
  await sleep(500);
  expect(await page.locator(OPEN_CAPS).count(), "moving focus between names leaves one panel").toBe(1);

  // Leaving the chain closes everything.
  await page.mouse.move(4, 4);
  await expect.poll(() => page.locator(OPEN_CAPS).count(), { timeout: 10_000 }).toBe(0);
});

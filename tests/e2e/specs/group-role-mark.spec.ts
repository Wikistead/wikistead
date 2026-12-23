import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Roles conferred by groups show as one mark beside the role control, so the row keeps the same height
// as the others. GET /members is stubbed because the fixture has no member
// with several group-conferred roles.
const MEMBERS = {
  members: [
    { sub: "none", email: "a@x.test", displayName: "No Groups", pictureUrl: null, role: "member", groups: null, createdAt: "2026-01-01T00:00:00Z", identitySource: "oidc", hasPassword: false, deactivatedAt: null },
    { sub: "one", email: "b@x.test", displayName: "One Group", pictureUrl: null, role: "member", groups: ["wiki Editors"], createdAt: "2026-01-02T00:00:00Z", identitySource: "oidc", hasPassword: false, deactivatedAt: null },
    { sub: "three", email: "c@x.test", displayName: "Three Groups", pictureUrl: null, role: "member", groups: ["wiki Editors", "workspace Users", "calender Users"], createdAt: "2026-01-03T00:00:00Z", identitySource: "oidc", hasPassword: false, deactivatedAt: null },
    // 1, 3 and 5 groups, with realistic name lengths. Short names would let a badge layout fit.
    { sub: "five", email: "d@x.test", displayName: "Five Groups", pictureUrl: null, role: "member", groups: ["wiki Editors", "workspace Users", "calender Users", "support Engineers", "platform Operators"], createdAt: "2026-01-04T00:00:00Z", identitySource: "oidc", hasPassword: false, deactivatedAt: null },
  ],
};

/** Tenant-scope assignments: three groups, three roles (one principal has one role, so several roles
 *  need several groups). */
const ASSIGNMENTS = [
  { id: "a1", roleId: null, roleName: "admin", builtin: "admin", principal: "group:h1#member", groupName: "wiki Editors" },
  { id: "a2", roleId: "r-bbb", roleName: "content-reviewer", principal: "group:h2#member", groupName: "workspace Users" },
  { id: "a3", roleId: "r-ccc", roleName: "space-auditor", principal: "group:h3#member", groupName: "calender Users" },
  { id: "a4", roleId: "r-ddd", roleName: "template-maintainer", principal: "group:h4#member", groupName: "support Engineers" },
  { id: "a5", roleId: "r-eee", roleName: "integration-operator", principal: "group:h5#member", groupName: "platform Operators" },
];

async function stub(page: import("@playwright/test").Page, opts: { assignments?: typeof ASSIGNMENTS } = {}) {
  await page.route("**/api/members", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MEMBERS) })
      : r.fallback());
  await page.route("**/api/admin/roles/assignments**", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(opts.assignments ?? ASSIGNMENTS) })
      : r.fallback());
}

test("a group-conferred role is one mark, and the row keeps its height", async ({ page }) => {
  await stub(page);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByText("Three Groups")).toBeVisible({ timeout: 10_000 });
  await sleep(500);

  const heightOf = (name: string) =>
    page.locator("tr", { hasText: name }).first().evaluate((el) => Math.round(el.getBoundingClientRect().height));

  // Check the role column's width as well as the row height: the cell must not grow with the number
  // of conferring groups.
  const names = ["No Groups", "One Group", "Three Groups", "Five Groups"];
  const heights = await Promise.all(names.map(heightOf));
  expect([...new Set(heights)], `rows must share one height: ${heights.join(" / ")}`).toHaveLength(1);

  // Measure the element carrying the count: rows share column widths, and other columns change with
  // the fixture, so compare the mark's own width across group counts.
  const markWidth = (name: string) =>
    page.locator("tr", { hasText: name }).first().getByTestId("group-roles-mark")
      .evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const [w1, w3, w5] = await Promise.all([markWidth("One Group"), markWidth("Three Groups"), markWidth("Five Groups")]);
  // Three and five are identical: the count is on the mark.
  expect(w5, `five groups took more room than three: ${w3} → ${w5}`).toBe(w3);
  // One digit versus another may differ by a few pixels. A badge per group would add ~160px.
  expect(w5 - w1, `the mark grew with the group count: 1 group ${w1}px, 5 groups ${w5}px`).toBeLessThan(10);

  // One mark whatever the count, with the count shown on it.
  const markThree = page.locator("tr", { hasText: "Three Groups" }).getByTestId("group-roles-mark");
  await expect(markThree, "exactly one mark on a member with three").toHaveCount(1);
  await expect(markThree).toContainText("3");
  await expect(page.locator("tr", { hasText: "One Group" }).getByTestId("group-roles-mark")).toContainText("1");
  await expect(page.locator("tr", { hasText: "No Groups" }).getByTestId("group-roles-mark"),
    "nothing conferred → no mark at all").toHaveCount(0);

  // Hovering opens a list naming every group and the role it confers.
  await markThree.hover();
  const panel = page.getByTestId("group-roles-list");
  await expect(panel).toBeVisible({ timeout: 3_000 });
  for (const [group, role] of [["wiki Editors", "admin"], ["workspace Users", "content-reviewer"], ["calender Users", "space-auditor"]] as const) {
    await expect(panel, `${group} and what it confers`).toContainText(group);
    await expect(panel).toContainText(role);
  }

  // The pointer can move into the list without closing it.
  await panel.getByTestId("group-role-name").first().hover();
  await expect(panel, "the list survives the pointer entering it").toBeVisible();

  // The row's own control still shows the member's own role.
  await expect(page.locator("tr", { hasText: "Three Groups" }).getByTestId("member-role-select")).toBeVisible();
});

// No tier of the nested mark may leave the viewport, on either axis. Every live `[role=tooltip]`
// panel is checked, so a later tier is covered too.
async function panelsOnScreen(page: import("@playwright/test").Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[role=tooltip]')]
      .map((el) => ({
        id: (el as HTMLElement).dataset.testid ?? el.className,
        opacity: Number(getComputedStyle(el).opacity),
        ...(el.getBoundingClientRect().toJSON() as DOMRect),
      }))
      // A panel at opacity 0 is still being measured for placement and is not visible yet.
      .filter((r) => r.width > 0 && r.height > 0 && r.opacity > 0));
}

for (const [w, h] of [[1000, 700], [900, 700], [1280, 420]] as const) {
  test(`neither panel leaves a ${w}×${h} viewport, and the second never covers the first`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await stub(page);
    await openDemo(page);
    await page.goto("/admin/members");
    await expect(page.getByText("Three Groups")).toBeVisible({ timeout: 10_000 });
    await sleep(500);

    const mark = page.locator("tr", { hasText: "Three Groups" }).getByTestId("group-roles-mark");
    await mark.hover();
    const list = page.getByTestId("group-roles-list");
    await expect(list).toBeVisible({ timeout: 3_000 });
    await list.getByTestId("group-role-name").first().hover();
    await expect(page.getByTestId("group-role-caps")).toBeVisible({ timeout: 3_000 });

    for (const p of await panelsOnScreen(page)) {
      expect(p.left, `${p.id} left edge at ${w}×${h}`).toBeGreaterThanOrEqual(0);
      expect(p.top, `${p.id} top edge at ${w}×${h}`).toBeGreaterThanOrEqual(0);
      expect(p.right, `${p.id} right edge at ${w}×${h}`).toBeLessThanOrEqual(w);
      expect(p.bottom, `${p.id} bottom edge at ${w}×${h}`).toBeLessThanOrEqual(h);
    }

    // the second panel must not cover the first
    const l1 = (await list.boundingBox())!;
    const l2 = (await page.getByTestId("group-role-caps").boundingBox())!;
    const overlaps = l2.x < l1.x + l1.width && l2.x + l2.width > l1.x && l2.y < l1.y + l1.height && l2.y + l2.height > l1.y;
    expect(overlaps, `the capability panel sits on top of the list it came from (${w}×${h})`).toBe(false);
  });
}

test("role names in the list show a cue that they open further", async ({ page }) => {
  // Checked as a rendered mark inside the name.
  await stub(page);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByText("Three Groups")).toBeVisible({ timeout: 10_000 });
  await sleep(500);
  await page.locator("tr", { hasText: "Three Groups" }).getByTestId("group-roles-mark").hover();
  const name = page.getByTestId("group-roles-list").getByTestId("group-role-name").first();
  await expect(name).toBeVisible();
  await expect(name.locator("svg"), "a visible cue that this name opens something").toHaveCount(1);
});

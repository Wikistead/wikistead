import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Radix tooltips and hand-placed panels must share the same open delay, close grace and entrance
// animation.
const MEMBERS = {
  members: [
    { sub: "grouped-member", email: "g@x.test", displayName: "Has Groups", pictureUrl: null, role: "member", groups: ["G1", "G2"], createdAt: "2026-01-01T00:00:00Z", identitySource: "oidc", hasPassword: false, deactivatedAt: null },
  ],
};
const ASSIGNMENTS = [
  { id: "a1", roleId: null, roleName: "admin", builtin: "admin", principal: "group:h1#member", groupName: "G1" },
  { id: "a2", roleId: "r-bbb", roleName: "bbb", principal: "group:h2#member", groupName: "G2" },
];

async function stub(page: import("@playwright/test").Page) {
  await page.route("**/api/members", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MEMBERS) })
      : r.fallback());
  await page.route("**/api/admin/roles/assignments**", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ASSIGNMENTS) })
      : r.fallback());
}

/** Every floating explanation currently on screen, with the motion it was given. */
async function livePanels(page: import("@playwright/test").Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[role=tooltip], [data-slot=tooltip-content], [data-role-panel], .wks-tip')]
      .map((el) => {
        const box = el.getBoundingClientRect();
        // The animation may sit on an ancestor of the matched element, depending on which component
        // rendered it, so walk up until one is found.
        let node: HTMLElement | null = el as HTMLElement;
        let name = 'none';
        let dur = '';
        // Keep the animated element: after the loop, `node` is its parent.
        let animatedEl: HTMLElement | null = null;
        while (node && name === 'none') {
          const cs = getComputedStyle(node);
          if (cs.animationName !== 'none') { name = cs.animationName; dur = cs.animationDuration; animatedEl = node; }
          node = node.parentElement;
        }
        const tf = animatedEl ? getComputedStyle(animatedEl).transform : 'none';
        return {
          id: (el as HTMLElement).dataset.testid ?? (el as HTMLElement).className.slice(0, 40),
          radix: !!el.closest('[data-slot=tooltip-content]'),
          visible: box.width > 0 && box.height > 0,
          animationName: name,
          animationDuration: dur,
          transform: tf,
        };
      })
      .filter((p) => p.visible));
}

test("tooltips share one delay, close grace and entrance", async ({ page }) => {
  await stub(page);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByText("Has Groups")).toBeVisible({ timeout: 10_000 });
  await sleep(500);

  const mark = page.getByTestId("group-roles-mark").first();
  const trigger = page.locator('tr', { hasText: "Has Groups" }).getByTestId("member-role-select");

  // Delay: nothing shows before it elapses.
  await mark.hover();
  expect((await livePanels(page)).length, "hand-placed panel waits for the delay").toBe(0);
  await sleep(400);
  const afterMark = await livePanels(page);
  expect(afterMark.length, "and appears after it").toBeGreaterThan(0);
  const handPlaced = afterMark.find((p) => !p.radix);
  expect(handPlaced, "a hand-placed panel is on screen").toBeTruthy();

  await page.mouse.move(0, 0);
  await sleep(600);

  await trigger.hover();
  expect((await livePanels(page)).length, "the select's hint waits the same delay").toBe(0);
  await sleep(400);
  const afterTrigger = await livePanels(page);
  expect(afterTrigger.length, "the select's hint appears after it").toBeGreaterThan(0);

  // The roles list raises a Radix tooltip directly, while the members table only reaches it through a
  // hand-placed box, so visit both screens.
  await page.mouse.move(0, 0);
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 }).catch(() => {});
  await sleep(600);
  const roleName = page.locator('[data-testid^="role-tip-"]').first();
  await expect(roleName, "the roles screen offers a Radix-raised panel to hover").toBeVisible({ timeout: 8_000 });
  await roleName.hover();
  await sleep(400);
  const afterRole = await livePanels(page);
  const radix = afterRole.find((p) => p.radix);
  expect(radix, "a Radix panel is on screen").toBeTruthy();

  // Entrance: same animation and duration for both.
  const seen = [...afterMark, ...afterTrigger, ...afterRole];
  for (const p of seen) {
    expect(p.animationName, `${p.id} animates like the rest`).not.toBe("none");
  }
  expect(new Set(seen.map((p) => p.animationDuration)).size,
    `one duration across implementations — saw ${seen.map((p) => `${p.id}:${p.animationDuration}`).join(", ")}`).toBe(1);

  // Grace: leaving does not close it at once.
  await page.mouse.move(0, 0);
  await page.goto("/admin/members");
  await expect(page.getByText("Has Groups")).toBeVisible({ timeout: 10_000 });
  await sleep(500);
  await page.getByTestId("group-roles-mark").first().hover();
  await sleep(400);
  expect((await livePanels(page)).length, "open before leaving").toBeGreaterThan(0);
  await page.mouse.move(0, 0);
  await sleep(60);
  expect((await livePanels(page)).length, "still there a moment after the pointer left").toBeGreaterThan(0);
  await sleep(400);
  expect((await livePanels(page)).length, "and gone once the grace elapsed").toBe(0);
});

test("the nested walk still works with the delay in front of it", async ({ page }) => {
  await stub(page);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByText("Has Groups")).toBeVisible({ timeout: 10_000 });
  await sleep(500);

  await page.getByTestId("group-roles-mark").first().hover();
  const list = page.getByTestId("group-roles-list");
  await expect(list).toBeVisible({ timeout: 3_000 });
  await list.getByTestId("group-role-name").first().hover();
  await expect(page.getByTestId("group-role-caps"), "the second tier still opens").toBeVisible({ timeout: 3_000 });
  await expect(list, "and the first is still there to read").toBeVisible();
});

// Panels must visibly scale in at --dur-base. A matching name and duration alone would not show
// that anything moves.
test("every floating panel scales in, not just fades", async ({ page }) => {
  await stub(page);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByText("Has Groups")).toBeVisible({ timeout: 10_000 });
  await sleep(500);

  await page.getByTestId("group-roles-mark").first().hover();
  // 180ms open delay plus part of the entrance. `wks-pop` ends at `transform: none`, so sampling
  // later would look like it never moved.
  await sleep(230);
  const handMade = (await livePanels(page)).filter((p) => !p.radix);
  expect(handMade.length, "a hand-placed panel is open").toBeGreaterThan(0);

  await page.mouse.move(0, 0);
  await sleep(600);
  await page.goto("/admin/roles");
  await sleep(600);
  const roleName = page.locator('[data-testid^="role-tip-"]').first();
  await expect(roleName).toBeVisible({ timeout: 8_000 });
  await roleName.hover();
  await sleep(230);
  const radixMade = (await livePanels(page)).filter((p) => p.radix);
  expect(radixMade.length, "a Radix panel is open").toBeGreaterThan(0);

  for (const p of [...handMade, ...radixMade]) {
    expect(p.animationDuration, `${p.id}: entrance runs at --dur-base`).toBe("0.18s");
    expect(p.transform, `${p.id}: the panel is scaling`).not.toBe("none");
    expect(p.transform, `${p.id}: transform is not the identity`).not.toBe("matrix(1, 0, 0, 1, 0, 0)");
  }
});

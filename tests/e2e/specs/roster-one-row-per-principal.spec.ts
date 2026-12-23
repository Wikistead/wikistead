import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The roster API returns one row per capability, but the members screen shows one row per principal.
// Otherwise the space owner would appear twice, and the second row would offer a role change the server
// always refuses. Only the GET is stubbed: the product cannot create this state (a second capability
// for a manager returns 409), but existing data can hold it. Rendered rows are counted against
// distinct principals.
const ROSTER = [
  { grantee: "user:dev-user", capability: "manage", displayName: "Dev User", revocable: false, changeable: false },
  { grantee: "user:dev-user", capability: "view", displayName: "Dev User", revocable: true, changeable: false },
  { grantee: "user:someone-roster", capability: "edit", displayName: "Someone", revocable: true, changeable: true },
  { grantee: "user:someone-roster", capability: "comment", displayName: "Someone", revocable: true, changeable: true },
  { grantee: "user:lonely-roster", capability: "view", displayName: "Lonely", revocable: true, changeable: true },
];

test("the roster shows each principal once, whatever they hold", async ({ page }) => {
  await page.route("**/api/spaces/demo_space/access", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ROSTER) })
      : r.fallback());
  await openDemo(page);
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-member-list")).toBeVisible({ timeout: 10_000 });
  await sleep(600);

  // The payload carries a principal more than once.
  expect(ROSTER.length, "the fixture must contain the shape under test")
    .toBeGreaterThan(new Set(ROSTER.map((g) => g.grantee)).size);

  const principals = await page.locator('[data-testid="space-member-item"]').evaluateAll((els) =>
    els.map((el) => (el as HTMLElement).dataset.principal ?? ""));
  expect(principals.length, "rows rendered").toBeGreaterThan(0);
  expect(new Set(principals).size, `one row per principal, rendered: ${principals.join(", ")}`)
    .toBe(principals.length);
  expect(new Set(principals).size, "every principal is present").toBe(3);

  // The remaining row is the strongest capability held, whatever order they are listed in.
  const owner = page.locator('[data-testid="space-member-item"][data-principal="user:dev-user"]');
  await expect(owner).toHaveCount(1);
  await expect(owner, "the owner reads as a manager, not a viewer").toContainText(/manager/i);
});

// For an access-manager, rows beyond its authority (manager, and moderator via `ADMIN_CLASS_ROLE_CAPS`)
// are badges, while viewer/editor rows keep their control. The GET is stubbed. The server signal is
// covered in `space-access-manager` and `roster-offer-subset`. The frozen rows are `revocable: true`, as
// the server produces for the owner, so the `changeable` check is what makes them badges.
const NARROWED = [
  { grantee: "user:owner-roster", capability: "manage", displayName: "Owner", revocable: true, changeable: false },
  { grantee: "user:mod-roster", capability: "moderate", displayName: "Moderator", revocable: true, changeable: false },
  { grantee: "user:reader-roster", capability: "view", displayName: "Reader", revocable: true, changeable: true },
  { grantee: "user:writer-roster", capability: "edit", displayName: "Writer", revocable: true, changeable: true },
];

test("rows beyond the manager's authority are badges while the rest keep their control", async ({ page }) => {
  await page.route("**/api/spaces/demo_space/access", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(NARROWED) })
      : r.fallback());
  await openDemo(page);
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-member-list")).toBeVisible({ timeout: 10_000 });
  await sleep(600);

  const row = (p: string) => page.locator(`[data-testid="space-member-item"][data-principal="user:${p}"]`);
  for (const who of ["owner-roster", "mod-roster"]) {
    await expect(row(who).getByTestId("space-grant-locked"), `${who} is a badge`).toHaveCount(1);
    await expect(row(who).locator("button[role=combobox]"), `${who} offers no control`).toHaveCount(0);
  }
  for (const who of ["reader-roster", "writer-roster"]) {
    await expect(row(who).getByTestId("space-grant-locked"), `${who} is not a badge`).toHaveCount(0);
    await expect(row(who).locator("button[role=combobox]"), `${who} keeps its control`).toHaveCount(1);
  }
});

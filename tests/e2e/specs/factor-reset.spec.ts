import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";

// Admin reset of a member's second factor from the console: who it is offered to, the confirmation,
// and the self-reset refusal. GET /members is stubbed to provide rows with and without factors.
const MEMBERS = {
  members: [
    { sub: "dev-user", email: "a@x.test", displayName: "Admin Themselves", pictureUrl: null, role: "admin", groups: null, createdAt: "2026-01-01T00:00:00Z", identitySource: "oidc", hasPassword: false, hasFactor: true, deactivatedAt: null },
    { sub: "m-with", email: "b@x.test", displayName: "Holds A Factor", pictureUrl: null, role: "member", groups: null, createdAt: "2026-01-02T00:00:00Z", identitySource: "oidc", hasPassword: true, hasFactor: true, deactivatedAt: null },
    { sub: "m-without", email: "c@x.test", displayName: "Holds Nothing", pictureUrl: null, role: "member", groups: null, createdAt: "2026-01-03T00:00:00Z", identitySource: "oidc", hasPassword: true, hasFactor: false, deactivatedAt: null },
    { sub: "m-legacy", email: "d@x.test", displayName: "Older Response", pictureUrl: null, role: "member", groups: null, createdAt: "2026-01-04T00:00:00Z", identitySource: "oidc", hasPassword: true, deactivatedAt: null },
  ],
};

async function openMembers(page: import("@playwright/test").Page) {
  await page.route((url) => url.pathname === "/api/members", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MEMBERS) })
      : route.fallback());
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByText("Holds A Factor")).toBeVisible({ timeout: 20_000 });
  await sleep(300);
}

const row = (page: import("@playwright/test").Page, name: string) => page.locator("tr", { hasText: name });

/** Open a row's menu and return it. Radix portals the content outside the `tr`, so scope to the open menu. */
async function menuOf(page: import("@playwright/test").Page, name: string) {
  await row(page, name).getByTestId("member-actions-trigger").click();
  const open = page.locator('[data-testid="member-actions"][data-state="open"]');
  await expect(open, `${name}: menu opened`).toBeVisible({ timeout: 10_000 });
  return open;
}

/** Close the menu and wait, so only one is ever open. */
async function closeMenu(page: import("@playwright/test").Page) {
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-testid="member-actions"][data-state="open"]')).toHaveCount(0, { timeout: 10_000 });
}

test("reset is offered only for members who hold a factor", async ({ page }) => {
  test.setTimeout(120_000);
  await openMembers(page);

  await expect((await menuOf(page, "Holds A Factor")).getByTestId("member-reset-factors"),
    "reset item missing").toBeVisible();
  await closeMenu(page);

  // A reset succeeds on a member with no factor, so offering it would falsely report help.
  await expect((await menuOf(page, "Holds Nothing")).getByTestId("member-reset-factors")).toHaveCount(0);
  await closeMenu(page);

  // A response without the field (rolling deploy) reads as no factor.
  await expect((await menuOf(page, "Older Response")).getByTestId("member-reset-factors")).toHaveCount(0);
});

test("reset asks for confirmation and states the consequence", async ({ page }) => {
  test.setTimeout(120_000);
  await openMembers(page);

  let sent: string | null = null;
  await page.route((url) => /\/api\/members\/[^/]+\/factors$/.test(url.pathname), async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    sent = route.request().url();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ removed: 2 }) });
  });

  await (await menuOf(page, "Holds A Factor")).getByTestId("member-reset-factors").click();

  // The confirmation states the consequence.
  const dialog = page.getByRole("dialog");
  await expect(dialog, "no confirmation dialog").toBeVisible({ timeout: 10_000 });
  const asked = await dialog.innerText();
  expect(asked, "confirmation lacks the member name").toContain("Holds A Factor");
  expect(asked.toLowerCase(), "confirmation lacks re-enrolment").toMatch(/sign in|set one up|again/);
  expect(sent, "request sent before confirmation").toBeNull();

  await dialog.getByRole("button", { name: /reset|confirm|ok|yes/i }).first().click();
  await expect.poll(() => sent, { timeout: 15_000 }).not.toBeNull();
  expect(sent!, "request targets the row's member").toContain("m-with");
});

test("resetting yourself shows a specific error", async ({ page }) => {
  test.setTimeout(120_000);
  await openMembers(page);

  // The server refuses a self-reset. Stubbed because provoking it needs an enrolled admin.
  await page.route((url) => /\/api\/members\/[^/]+\/factors$/.test(url.pathname), (route) =>
    route.request().method() === "DELETE"
      ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "no", code: "reset_self" }) })
      : route.fallback());

  await (await menuOf(page, "Admin Themselves")).getByTestId("member-reset-factors").click();
  await page.getByRole("dialog").getByRole("button", { name: /reset|confirm|ok|yes/i }).first().click();

  // Assert the message itself as well as the absence of the generic error.
  await expect.poll(async () => (await page.locator("[data-sonner-toast], [role=status]").allInnerTexts()).join(" | "),
    { timeout: 20_000, intervals: [500] }).toMatch(/account settings/i);
  const said = (await page.locator("[data-sonner-toast], [role=status]").allInnerTexts()).join(" | ");
  expect(said, "generic error shown").not.toMatch(/Action failed/i);
});

test("the reset endpoint is gated on the server", async ({ page }) => {
  test.setTimeout(120_000);
  // The route itself must reject a request with no principal.
  await openDemo(page);
  const status = await page.evaluate(async (api) => {
    const res = await fetch(`${api}/members/m-with/factors`, { method: "DELETE" });
    return res.status;
  }, PAGE_API);
  expect(status, "unauthenticated caller was allowed").toBeGreaterThanOrEqual(400);
});

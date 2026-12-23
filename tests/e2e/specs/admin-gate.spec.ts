import { test, expect } from "@playwright/test";
import { openDemo, WEB_REAL_PORT, DEV_USER_SHOWN, expectSeatedFrom, inviteFromMembersPage } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Admin console gates. A tenant admin can reach the console and rename or delete a space. A plain
// member gets no menu entry, 403 on admin pages, and 404 on a space they cannot view.
const REAL_WEB = `http://dev.localhost:${WEB_REAL_PORT}`;

test("an admin opens the tenant console from the user menu and renames and deletes a space", async ({ page }) => {
  await openDemo(page);

  // User menu → Tenant admin → /admin/members (the re-homed Members screen).
  await page.getByTestId("user-menu").click();
  await expect(page.getByTestId("user-menu-admin")).toBeVisible();
  await page.getByTestId("user-menu-admin").click();
  await expect(page).toHaveURL(/\/admin\/members$/);
  // Exact match: the page also has a "Members and groups" heading.
  await expect(page.getByRole("heading", { name: "Members", exact: true })).toBeVisible();
  // `memberLabel` prefers the display name, so the raw sub does not appear.
  await expect(page.getByText(DEV_USER_SHOWN)).toBeVisible();

  // Back-compat: the old members URL redirects into the console.
  await page.goto("/settings/members");
  await expect(page).toHaveURL(/\/admin\/members$/);

  // A self-contained space to exercise General (avoids mutating the seed).
  await page.goto("/p/demo");
  await page.waitForSelector("[data-testid=space-switcher]");
  await page.getByTestId("space-switcher").click();
  await page.locator("[data-testid=space-menu]").getByText("New space").click();
  const createDlg = page.locator("[data-testid=rename-dialog][data-state=open]");
  await createDlg.waitFor();
  await createDlg.locator("input").fill("Settings E2E Space");
  // Read the new space's id from the response, since the rest of the test renames and deletes it.
  const [createRes] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/spaces")),
    createDlg.locator("button[type=submit]").click(),
  ]);
  const created = ((await createRes.json()) as { id: string }).id;
  expect(created, "the creation response carries the new space's id").toBeTruthy();
  // Wait for the switcher to show the new name. Until the space list re-fetches, the gear button
  // can still open the previously current space.
  await expect(page.getByTestId("space-switcher")).toContainText("Settings E2E Space");

  // Open its settings from the gear button (now in the sidebar header) and rename it.
  await page.getByTestId("space-settings-open").click();
  // Assert the exact id: a pattern matching any space would let the test rename and delete the
  // shared demo space.
  await expect(page, "the gear must open the space this test just created").toHaveURL(
    new RegExp(`/spaces/${created}/settings/general$`),
  );
  await expect(page.getByTestId("space-general")).toBeVisible();
  await page.getByTestId("space-name-input").fill("Renamed E2E Space");
  await page.getByTestId("space-name-save").click();
  // The rail title comes from the refetched space list.
  await expect(page.getByText("Renamed E2E Space · Settings")).toBeVisible();

  // Delete from the danger zone with type-to-confirm.
  await page.getByTestId("space-delete").click();
  await page.getByTestId("typed-confirm-input").fill("Renamed E2E Space");
  await page.getByTestId("space-delete-confirm").click();
  await expect(page).toHaveURL(/\/p\//);
});

test("space Members tab renders and the member typeahead finds a seeded member", async ({ page }) => {
  await openDemo(page);
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible();
  // The typeahead requires manage rights and returns only {sub, displayName}.
  await page.getByTestId("space-grant-input").fill("dev");
  await expect(page.getByTestId("space-grant-candidate").first()).toContainText(DEV_USER_SHOWN);
});

test("space Pages overview lists the space's pages", async ({ page }) => {
  await openDemo(page);
  await page.goto("/spaces/demo_space/settings/pages");
  await expect(page.getByTestId("space-pages")).toBeVisible();
  await expect(page.locator("[data-testid=space-page-row]").first()).toBeVisible();
});

test("admin Billing tab renders (self-hosted state when Stripe is not configured)", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/billing");
  await expect(page.getByTestId("admin-billing")).toBeVisible();
  // The e2e stack has no STRIPE_SECRET_KEY → billing disabled → self-hosted notice.
  await expect(page.getByTestId("billing-selfhosted")).toBeVisible();
});

test("the admin API tab shows a new key's plaintext once and can revoke the key", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/api");
  await expect(page.getByTestId("admin-api")).toBeVisible();

  await page.getByTestId("api-key-name").fill("e2e key");
  await page.getByTestId("api-key-create").click();
  // Plaintext shown once + the key appears in the list.
  await expect(page.getByTestId("api-key-plaintext")).toContainText("wks_");
  const row = page.locator("[data-testid=api-key-item]", { hasText: "e2e key" });
  await expect(row).toBeVisible();

  await row.getByTestId("api-key-revoke").click();
  await page.getByTestId("api-key-revoke-confirm").click();
  await expect(page.locator("[data-testid=api-key-item]", { hasText: "e2e key" })).toHaveCount(0);
});

test("admin Auth tab edits a sign-in method in its row and Test reports a bad issuer", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/auth");
  await expect(page.getByTestId("admin-auth")).toBeVisible();
  await expect(page.getByTestId("security-policies")).toBeVisible();
  await expect(page.getByTestId("sign-in-methods-list")).toBeVisible();

  const row = page.locator("[data-testid^=admin-connection-]").filter({ has: page.locator("[data-testid^=admin-connection-edit-]") }).first();
  await expect(row, "the seeded tenant has a connection to edit").toBeVisible();
  await row.locator("[data-testid^=admin-connection-edit-]").click();

  // Test connection against an unreachable issuer → a failure is reported (not enabled).
  await page.getByTestId("oidc-issuer").fill("http://127.0.0.1:1/");
  await page.getByTestId("oidc-test").click();
  await expect(page.getByTestId("oidc-test-result")).toBeVisible();
});

test("admin Spaces tab lists tenant spaces with counts and links to settings", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/spaces");
  await expect(page.getByTestId("admin-spaces")).toBeVisible();
  const row = page.locator("[data-testid=admin-space-row]", { hasText: "Demo Space" });
  await expect(row).toBeVisible();
  await row.getByTestId("admin-space-settings").click();
  await expect(page).toHaveURL(/\/spaces\/demo_space\/settings/);
});

test("non-admin member gets 403 on admin and 404 on an unviewable space", async ({ browser }) => {
  // The admin (dev-user) invites a member through the real-mode console.
  const adminCtx = await newContext(browser);
  const admin = await adminCtx.newPage();
  await admin.goto(`${REAL_WEB}/auth/login`);
  await admin.waitForURL((u) => !u.pathname.startsWith("/auth/"), { timeout: 15_000 });
  // A rejected sign-in also leaves /auth/ (redirect to /login?error=access), so check for it here.
  expect(admin.url(), "the sign-in was accepted (no error redirect)").not.toMatch(/[?&]error=/);
  await admin.goto(`${REAL_WEB}/admin/members`);
  await expect(admin.getByRole("heading", { name: "Members", exact: true })).toBeVisible();
  // The e2e issuer asserts `<sub>@e2e.test`, and an emailed invite only seats that address.
  const memberSub = `gate-${Date.now()}`;
  const inviteEmail = `${memberSub}@e2e.test`;
  await inviteFromMembersPage(admin, inviteEmail);
  // The link is shown once in a modal. Read it, then dismiss the modal that covers the console.
  const link = await admin.getByTestId("invite-link-value").textContent();
  expect(link).toMatch(/\/invite\?token=inv_/);
  await admin.getByTestId("secret-dialog-done").click();

  // A new identity accepts and is seated as a plain member, without admin or space manager.
  const memberCtx = await newContext(browser);
  await memberCtx.addCookies([{ name: "e2e_sub", value: memberSub, url: "http://127.0.0.1:4444" }]);
  const member = await memberCtx.newPage();
  await member.goto(link!);
  await member.getByTestId(/^invite-door-(oidc|platform)$/).first().click();
  await member.waitForURL((u) => !u.pathname.startsWith("/auth/") && u.pathname !== "/invite", { timeout: 20_000 });
  // The grant below needs the seated sub, which is `wc<conn8>_<memberSub>` (different from the issuer subject).
  const me = await member.request.get(`${REAL_WEB}/api/auth/me`);
  expect(me.status()).toBe(200);
  const seatedSub = (await me.json()).sub as string;
  expectSeatedFrom(seatedSub, memberSub);

  // New members get an onboarding dialog whose overlay blocks clicks, and it mounts late, so
  // dismissing it from the UI races. Mark onboarding complete and reload instead.
  await member.evaluate(async () => {
    await fetch("/api/me/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ onboardingCompleted: true }),
    });
  });
  await member.reload();
  await expect(member.locator("[data-slot=dialog-overlay]"), "no dialog blocks the page").toHaveCount(0, { timeout: 10_000 })
  await expect(member.getByTestId("onboarding-dialog")).toBeHidden();

  // Admin console: isAdmin false → 403 banner, and the user menu has no entry.
  await member.goto(`${REAL_WEB}/admin/members`);
  await expect(member.getByTestId("settings-forbidden")).toBeVisible();
  await member.getByTestId("user-menu").click();
  await expect(member.getByTestId("user-menu-admin")).toHaveCount(0);

  // A space the member cannot view returns 404, so its existence is not revealed.
  await member.goto(`${REAL_WEB}/spaces/demo_space/settings/general`);
  await expect(member.getByTestId("settings-notfound")).toBeVisible();

  // With view but not manage on the space, its settings return 403 instead of 404.
  const granted = await admin.request.post(`${REAL_WEB}/api/spaces/demo_space/access`, {
    data: { grantee: `user:${seatedSub}`, relation: "view" },
  });
  expect(granted.status()).toBe(204);
  await member.goto(`${REAL_WEB}/spaces/demo_space/settings/general`);
  await expect(member.getByTestId("settings-forbidden")).toBeVisible();

  // Clean up the grant (FGA persists across runs).
  await admin.request.delete(`${REAL_WEB}/api/spaces/demo_space/access`, {
    data: { grantee: `user:${seatedSub}`, relation: "view" },
  });

  await adminCtx.close();
  await memberCtx.close();
});

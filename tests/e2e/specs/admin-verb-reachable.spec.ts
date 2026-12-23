import { test, expect } from "@playwright/test";
import { API, WEB_REAL_PORT, addressCodeFromMailbox } from "../helpers";

// A non-admin member holding only the manageConnections tenant capability can reach the admin console
// and sees just the tab that capability opens.
const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
const REAL = `http://dev.localhost:${WEB_REAL_PORT}`;
const STAMP = Date.now().toString(36);
const EMAIL = `connmgr-${STAMP}@e2e.test`;
const PASSWORD = "an-e2e-passphrase-long-enough";

const setLocalLogin = (on: boolean) =>
  fetch(`${API}/admin/login-methods`, { method: "PATCH", headers: H, body: JSON.stringify({ localLoginEnabled: on }) });

test("a connection manager reaches the console and sees only their tab", async ({ page, request }) => {
  const on = await setLocalLogin(true);
  expect(on.status, await on.text()).toBe(204);
  let roleId = "";
  let sub = "";
  try {
    // an ordinary member who signs in with a password
    const created = await fetch(`${API}/members/invites`, {
      method: "POST", headers: H, body: JSON.stringify({ email: EMAIL, role: "member", kind: "local" }),
    });
    const inviteBody = await created.text();
    expect(created.status, inviteBody).toBe(201);
    const token = new URL((JSON.parse(inviteBody) as { inviteUrl: string }).inviteUrl).searchParams.get("token")!;

    await page.goto(`${REAL}/invite?token=${encodeURIComponent(token)}`);
    await expect(page.getByTestId("set-password")).toBeVisible({ timeout: 10_000 });
    // Submit stays disabled until a display name is filled.
    await page.getByTestId("set-password-display-name").fill("Connection Manager");
    await page.getByTestId("set-password-input").fill(PASSWORD);
    await page.getByTestId("set-password-confirm").fill(PASSWORD);
    // The emailed invite requires the code mailed to EMAIL before a password can be set.
    await page.getByTestId("set-password-send-code").click();
    await expect(page.getByTestId("set-password-code-sent")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("set-password-code").fill(await addressCodeFromMailbox(request, token));
    await page.getByTestId("set-password-submit").click();
    await page.waitForURL((u) => !u.pathname.startsWith("/invite"), { timeout: 15_000 });

    // roles are assigned to the sub
    const me = await page.evaluate(async () => (await fetch("/api/auth/me", { credentials: "include" })).json());
    sub = (me as { sub: string }).sub;
    expect(sub, "the invited member has a sub").toBeTruthy();
    expect((me as { isAdmin?: boolean }).isAdmin ?? false, "and is not an admin").toBe(false);

    // Mark onboarding done via the account API so the first-run dialog does not cover the header.
    const marked = await page.evaluate(async () =>
      (await fetch("/api/me/settings", {
        method: "PATCH", credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ onboardingCompleted: true }),
      })).status,
    );
    expect(marked, "the first-run dialog is marked seen").toBeLessThan(300);

    // Before the role there is no console entry.
    await page.goto(`${REAL}/`);
    await page.getByTestId("user-menu").click();
    await expect(page.getByTestId("user-menu-admin"), "a plain member has no admin entry").toHaveCount(0);
    await page.keyboard.press("Escape");

    // Assign a tenant role carrying only manageConnections.
    const role = await fetch(`${API}/admin/roles`, {
      method: "POST", headers: H,
      body: JSON.stringify({ name: `connmgr-${STAMP}`, capabilities: ["manageConnections"], scope: "tenant" }),
    });
    const roleBody = await role.text();
    expect(role.status, roleBody).toBe(201);
    roleId = (JSON.parse(roleBody) as { id: string }).id;
    const assign = await fetch(`${API}/admin/roles/${roleId}/assignments`, {
      method: "POST", headers: H,
      body: JSON.stringify({ resourceType: "tenant", resourceId: "tenant_dev", principal: `user:${sub}` }),
    });
    expect(assign.status, await assign.text()).toBe(201);

    // Reload: the admin surfaces response is cached per session.
    await page.goto(`${REAL}/`);
    await page.getByTestId("user-menu").click();
    await expect(page.getByTestId("user-menu-admin"), "the capability adds the admin entry").toBeVisible({ timeout: 10_000 });
    await page.getByTestId("user-menu-admin").click();

    // The console lands on the sign-in methods screen.
    await page.waitForURL((u) => u.pathname.startsWith("/admin"), { timeout: 15_000 });
    await expect(page.getByTestId("admin-auth"), "lands on the tab for their capability").toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("sign-in-methods"), "sign-in methods are rendered").toBeVisible();

    // Only that one tab is offered.
    const tabs = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[data-testid^='settings-tab-']")).map((el) => el.getAttribute("data-testid")!),
    );
    expect(tabs.length, `only one tab (saw ${tabs.join(", ")})`).toBe(1);

    // A direct link to another tab is refused.
    await page.goto(`${REAL}/admin/roles`);
    await expect(page.getByTestId("settings-forbidden"), "a direct link to another tab is refused").toBeVisible({ timeout: 10_000 });

    // The SSO switch is visible but disabled for them.
    await page.goto(`${REAL}/admin/auth`);
    await expect(page.getByTestId("sign-in-methods")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("sso-required-toggle"), "only admins can change the SSO requirement").toBeDisabled();
    await expect(page.getByTestId("sso-exemptions"), "exemptions are not offered").toHaveCount(0);
  } finally {
    if (roleId) {
      await fetch(`${API}/admin/roles/${roleId}/assignments`, {
        method: "DELETE", headers: H,
        body: JSON.stringify({ resourceType: "tenant", resourceId: "tenant_dev", principal: `user:${sub}` }),
      }).catch(() => {});
      await fetch(`${API}/admin/roles/${roleId}`, { method: "DELETE", headers: H }).catch(() => {});
    }
    await setLocalLogin(false).catch(() => {});
  }
});

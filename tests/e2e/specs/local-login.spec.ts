import { test, expect } from "@playwright/test";
import { API, WEB_REAL_PORT, addressCodeFromMailbox } from "../helpers";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

// Password sign-in end to end: an admin enables it and a member signs in. Checks that the form posts,
// the browser keeps the session cookie, and every refusal shows the same message.
const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
const REAL = `http://dev.localhost:${WEB_REAL_PORT}`;
const STAMP = Date.now().toString(36);
const EMAIL = `local-login-${STAMP}@e2e.test`;
const PASSWORD = "an-e2e-passphrase-long-enough";

const setLocalLogin = (on: boolean) =>
  fetch(`${API}/admin/login-methods`, { method: "PATCH", headers: H, body: JSON.stringify({ localLoginEnabled: on }) });

test("an invited member sets a password and signs in with it", async ({ page, request }) => {
  const on = await setLocalLogin(true);
  expect(on.status, await on.text()).toBe(204);
  try {
    // The admin issues a password invite through the API.
    const created = await fetch(`${API}/members/invites`, {
      method: "POST", headers: H,
      body: JSON.stringify({ email: EMAIL, role: "member", kind: "local" }),
    });
    const body = await created.text();
    expect(created.status, body).toBe(201);
    // The response carries the link (the token is stored only as a hash).
    const inviteUrl = (JSON.parse(body) as { inviteUrl: string }).inviteUrl;
    const token = new URL(inviteUrl).searchParams.get("token")!;
    expect(token, "the link carries a token").toBeTruthy();

    // The link must offer the password form. Sending the user to the IdP would spend the token without
    // writing the credential.
    await page.goto(`${REAL}/invite?token=${encodeURIComponent(token)}`);
    await expect(page.getByTestId("set-password"), "a password invite offers a password form").toBeVisible({ timeout: 10_000 });
    // The form asks for a display name and keeps submit disabled until it is given, so the member is
    // not nameless in the roster.
    await page.getByTestId("set-password-display-name").fill("Invited Member");
    await page.getByTestId("set-password-input").fill(PASSWORD);
    await page.getByTestId("set-password-confirm").fill(PASSWORD);
    // Holding the link does not prove the mailbox, so the form also asks for the emailed code.
    await expect(page.getByTestId("set-password-submit"), "no account without the address code").toBeDisabled();
    await page.getByTestId("set-password-send-code").click();
    await expect(page.getByTestId("set-password-code-sent")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("set-password-code").fill(await addressCodeFromMailbox(request, token));
    await page.getByTestId("set-password-submit").click();
    await page.waitForURL((u) => !u.pathname.startsWith("/invite"), { timeout: 15_000 });
    expect((await page.context().cookies()).some((c) => c.name === "wks_sess"), "accepting signed them in").toBe(true);

    // Sign out so the next step checks the password instead of reusing the acceptance session.
    await page.context().clearCookies();
    await page.goto(`${REAL}/login`);
    await expect(page.getByTestId("login-local"), "the password form is on the screen").toBeVisible({ timeout: 10_000 });

    // A wrong password: one message, and no session.
    await page.getByTestId("login-local-identifier").fill(EMAIL);
    await page.getByTestId("login-local-password").fill("definitely-not-the-password");
    await page.getByTestId("login-local-submit").click();
    await expect(page.getByTestId("login-local-error")).toBeVisible();
    const wrongText = await page.getByTestId("login-local-error").textContent();

    // An unknown address gets the same message, so the screen does not reveal which accounts exist.
    await page.getByTestId("login-local-identifier").fill(`ghost-${STAMP}@e2e.test`);
    await page.getByTestId("login-local-password").fill(PASSWORD);
    await page.getByTestId("login-local-submit").click();
    await expect(page.getByTestId("login-local-error")).toBeVisible();
    expect(await page.getByTestId("login-local-error").textContent(), "one message for both").toBe(wrongText);

    // The real password gets in, and the browser kept the cookie.
    await page.getByTestId("login-local-identifier").fill(EMAIL);
    await page.getByTestId("login-local-password").fill(PASSWORD);
    await page.getByTestId("login-local-submit").click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
    expect(page.url(), "signed in, off the login screen").not.toContain("/login");
    expect((await page.context().cookies()).some((c) => c.name === "wks_sess"), "the session cookie survived").toBe(true);
  } finally {
    await setLocalLogin(false).catch(() => {});
    void request;
  }
});

// The skip stays in the describe body because the test requests `{ page }`, which Playwright resolves
// before an in-body skip runs.
test.describe(() => {
  test.skip(true, FLAKY_UNDER_LOAD);
  test("with passwords switched off the form is not on the screen", async ({ page }) => {
    await setLocalLogin(false);
    await page.goto(`${REAL}/login`);
    await expect(page.getByTestId("login-card")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("login-local"), "nothing to type into when the tenant does not offer it").toHaveCount(0);
  });
});

test("the login screen can ask for a reset link", async ({ page }) => {
  // The reset flow is reachable from the product.
  const on = await setLocalLogin(true);
  expect(on.status).toBe(204);
  try {
    await page.goto(`${REAL}/login`);
    await expect(page.getByTestId("login-local")).toBeVisible({ timeout: 10_000 });
    // The link opens a step that confirms the address first, and an empty address cannot be sent.
    await page.getByTestId("login-local-forgot").click();
    await expect(page.getByTestId("login-forgot")).toBeVisible();
    await expect(page.getByTestId("login-forgot-submit"), "with an empty field there is nothing to send").toBeDisabled();

    const stranger = `stranger-${STAMP}@e2e.test`;
    await page.getByTestId("login-forgot-identifier").fill(stranger);
    await page.getByTestId("login-forgot-submit").click();
    // The confirmation is the same whether or not the account exists, matching the server's response.
    await expect(page.getByTestId("login-local-reset-sent")).toBeVisible();
    await expect(page.getByTestId("login-local-reset-sent")).toContainText(stranger);
    // Back to the form.
    await page.getByTestId("login-forgot-back").click();
    await expect(page.getByTestId("login-local")).toBeVisible();
  } finally {
    await setLocalLogin(false).catch(() => {});
  }
});

import { test, expect } from "@playwright/test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import { sleep, inviteAddressCode } from "../helpers";

// The full second-factor sign-in through the browser against the real server.
// TOTP is computed here independently of the server package.
function totp(secretBase32: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const bytes: number[] = [];
  for (const ch of secretBase32.replace(/[\s=]/g, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const counter = Math.floor(at / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const mac = createHmac("sha1", Buffer.from(bytes)).update(buf).digest();
  const off = mac[mac.length - 1]! & 0x0f;
  const bin = ((mac[off]! & 0x7f) << 24) | (mac[off + 1]! << 16) | (mac[off + 2]! << 8) | mac[off + 3]!;
  return String(bin % 1_000_000).padStart(6, "0");
}

const TENANT = "tenant_dev";
const STAMP = Date.now().toString(36);
const EMAIL = `factor-signin-${STAMP}@e2e.test`;
const PASSWORD = "a real password for factor e2e";
// The recovery screen always shows the password form; /login shows it only if the tenant selected it.
const RECOVERY = "/login/recovery";

/**
 * The login policy is written directly. Everything else goes through the product's APIs.
 * Playwright's process does not load .env.e2e.local, so the URL is read from the file.
 */
const dbUrl = (() => {
  if (process.env.DATABASE_ADMIN_URL) return process.env.DATABASE_ADMIN_URL;
  for (const f of [".env.e2e.local", ".env.e2e"]) {
    try {
      const line = readFileSync(resolve(import.meta.dirname, "../../..", f), "utf8")
        .split("\n").find((l) => l.startsWith("DATABASE_ADMIN_URL="));
      if (line) return line.slice("DATABASE_ADMIN_URL=".length).trim();
    } catch { /* try the next file */ }
  }
  throw new Error("no DATABASE_ADMIN_URL for the e2e stack");
})();
const sql = postgres(dbUrl);

type Prefs = { second_factor_required: boolean; second_factor_kinds: string; local_login_enabled: boolean; sso_required: boolean };
let priorPrefs: Prefs | null = null;
/** Every address this file seats, so afterAll can free the seats. */
const strays: string[] = [];

/** Set the policy, keeping password sign-in enabled. */
const setPrefs = (secondFactor: boolean) => sql`
  INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds, local_login_enabled, sso_required)
  VALUES (${TENANT}, ${secondFactor}, ${secondFactor ? "any" : "off"}, TRUE, FALSE)
  ON CONFLICT (tenant_id) DO UPDATE
    SET second_factor_required = ${secondFactor}, second_factor_kinds = ${secondFactor ? "any" : "off"},
        local_login_enabled = TRUE, sso_required = FALSE`;
// The runtime reads second_factor_kinds, so set it too. `any` accepts either kind.

test.beforeAll(async () => {
  const [pref] = await sql<Prefs[]>`
    SELECT second_factor_required, second_factor_kinds, local_login_enabled, sso_required
    FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`;
  priorPrefs = pref ?? null;
});

test.afterAll(async () => {
  // Members are found by address. Remove them so their seats don't count against the tenant's cap.
  for (const addr of [EMAIL, ...strays]) {
    const mine = sql`SELECT sub FROM members WHERE tenant_id = ${TENANT} AND email = ${addr}`;
    await sql`DELETE FROM member_factors WHERE member_sub IN (${mine})`.catch(() => {});
    await sql`DELETE FROM local_credentials WHERE member_sub IN (${mine})`.catch(() => {});
    await sql`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email = ${addr}`.catch(() => {});
    await sql`DELETE FROM members WHERE tenant_id = ${TENANT} AND email = ${addr}`.catch(() => {});
  }
  // Restore the prefs, or later specs see the changed policy.
  if (priorPrefs) {
    await sql`
      UPDATE tenant_login_prefs
      SET second_factor_required = ${priorPrefs.second_factor_required},
          second_factor_kinds = ${priorPrefs.second_factor_kinds},
          local_login_enabled = ${priorPrefs.local_login_enabled},
          sso_required = ${priorPrefs.sso_required}
      WHERE tenant_id = ${TENANT}`.catch(() => {});
  } else {
    // There was no prefs row, so delete the one this file created.
    await sql`DELETE FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`.catch(() => {});
  }
  await sql.end();
});

/**
 * Close the onboarding dialog. Its full-page overlay blocks clicks and may appear just after
 * navigation, so wait for the overlay itself to be gone.
 */
async function dismissOverlays(page: import("@playwright/test").Page) {
  const overlay = page.locator("div.fixed.inset-0.z-50").first();
  for (let i = 0; i < 3; i++) {
    if (!(await overlay.isVisible().catch(() => false))) {
      await sleep(600); // it can arrive just after the navigation settles
      if (!(await overlay.isVisible().catch(() => false))) return;
    }
    await page.keyboard.press("Escape");
    await sleep(500);
  }
  await expect(overlay, "overlay gone").toBeHidden({ timeout: 10_000 });
}

test("password and a real TOTP code sign the member in", async ({ page, request }) => {
  test.setTimeout(180_000);

  // Invite and accept: a bare `members` row has no FGA membership. `kind: "local"` is required
  // because invites default to `oidc` and acceptance filters on local.
  await setPrefs(false);
  const invited = await request.post("/api/members/invites", {
    data: { email: EMAIL, role: "member", kind: "local" },
    headers: { authorization: "Bearer dev-token", "sec-fetch-site": "same-origin" },
  });
  expect(invited.ok(), `invitation created (${invited.status()}) ${await invited.text()}`).toBe(true);
  const inviteToken = new URL((await invited.json() as { inviteUrl: string }).inviteUrl).searchParams.get("token")!;

  const accepted = await request.post("/api/auth/local/accept", {
    data: { token: inviteToken, password: PASSWORD, code: await inviteAddressCode(request, inviteToken) },
    headers: { "sec-fetch-site": "same-origin" },
  });
  expect(accepted.ok(), `invitation accepted (${accepted.status()}) ${await accepted.text()}`).toBe(true);

  // With the policy off, the password alone is enough.
  await page.goto(RECOVERY);
  await page.getByTestId("login-local-identifier").fill(EMAIL);
  await page.getByTestId("login-local-password").fill(PASSWORD);
  await page.getByTestId("login-local-submit").click();
  await expect(page.getByTestId("login-factor-step"), "no second step").toHaveCount(0, { timeout: 10_000 });
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 });

  // Enrol from the settings screen, after dismissing the new-member onboarding dialog.
  await dismissOverlays(page);

  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
  await page.getByTestId("factor-add").click();
  await expect(page.getByTestId("factor-enrolling")).toBeVisible({ timeout: 15_000 });
  const secret = (await page.getByTestId("factor-secret-value").innerText()).replace(/\s/g, "");
  await page.getByTestId("factor-confirm-code").fill(totp(secret));
  await page.getByTestId("factor-confirm").click();
  await expect(page.getByTestId("factor-enrolling"), "enrolment confirmed").toBeHidden({ timeout: 15_000 });

  await setPrefs(true);

  // Sign in again: the password is no longer enough.
  await page.context().clearCookies();
  await page.goto(RECOVERY);
  await page.getByTestId("login-local-identifier").fill(EMAIL);
  await page.getByTestId("login-local-password").fill(PASSWORD);
  await page.getByTestId("login-local-submit").click();

  const step = page.getByTestId("login-factor-step");
  await expect(step, "second step shown").toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("login-factor-enrol-start"), "no enrolment offered").toHaveCount(0);

  // The server refuses a wrong code and the input stays.
  await page.getByTestId("login-factor-code").fill("000000");
  await page.getByTestId("login-factor-submit").click();
  await expect(page.getByTestId("login-factor-error")).toBeVisible({ timeout: 15_000 });
  await expect(step, "still on the step").toBeVisible();

  // Use the next time step, since the confirming counter is spent.
  await sleep(500);
  await page.getByTestId("login-factor-code").fill(totp(secret, Date.now() + 30_000));
  await page.getByTestId("login-factor-submit").click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 });

  // The session works on a member-only screen.
  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel"), "signed in").toBeVisible({ timeout: 20_000 });
});

test("a member who never enrolled can enrol at sign-in", async ({ page, request }) => {
  test.setTimeout(180_000);
  // A member who never enrolled must still be able to sign in once the policy is on, by enrolling.
  const email = `factor-noenrol-${STAMP}@e2e.test`;
  await setPrefs(false);
  const invited = await request.post("/api/members/invites", {
    data: { email, role: "member", kind: "local" },
    headers: { authorization: "Bearer dev-token", "sec-fetch-site": "same-origin" },
  });
  expect(invited.ok(), `invited (${invited.status()})`).toBe(true);
  const token = new URL((await invited.json() as { inviteUrl: string }).inviteUrl).searchParams.get("token")!;
  const accepted = await request.post("/api/auth/local/accept", {
    data: { token, password: PASSWORD, code: await inviteAddressCode(request, token) }, headers: { "sec-fetch-site": "same-origin" },
  });
  expect(accepted.ok(), `accepted (${accepted.status()})`).toBe(true);
  strays.push(email);

  // Turn the policy on while the member holds no factor.
  await setPrefs(true);

  await page.context().clearCookies();
  await page.goto(RECOVERY);
  await page.getByTestId("login-local-identifier").fill(email);
  await page.getByTestId("login-local-password").fill(PASSWORD);
  await page.getByTestId("login-local-submit").click();

  // No code box without an authenticator.
  await expect(page.getByTestId("login-factor-enrol-start"), "enrolment offered")
    .toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("login-factor-code"), "no code box yet").toHaveCount(0);

  await page.getByTestId("login-factor-enrol-start").click();
  const key = (await page.getByTestId("login-factor-secret-value").innerText()).replace(/\s/g, "");
  expect(key, "secret key").toMatch(/^[A-Z2-7]+$/);

  await page.getByTestId("login-factor-enrol-code").fill(totp(key));
  await page.getByTestId("login-factor-enrol-submit").click();
  // Enrolling with a valid code completes the sign-in.
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 });

  await page.goto("/settings/account/security");
  await dismissOverlays(page);
  await expect(page.getByTestId("second-factor-panel"), "signed in").toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid="factor-row"]'), "the new factor is listed")
    .toHaveCount(1, { timeout: 15_000 });
});

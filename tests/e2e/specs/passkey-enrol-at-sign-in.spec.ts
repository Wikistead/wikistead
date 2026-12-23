import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import { sleep, inviteAddressCode } from "../helpers";

// A member with no factor creates a passkey on the sign-in screen and lands in the product. The server
// half is covered by `factor-interstitial-routes`. This needs a real WebAuthn ceremony, run against a
// virtual authenticator over CDP. The tenant requires `passkey`, so the key is the only way in.
test.describe.configure({ mode: "serial" });

const TENANT = "tenant_dev";
const STAMP = Date.now().toString(36);
const EMAIL = `passkey-enrol-${STAMP}@e2e.test`;
const PASSWORD = "a real password for passkey enrolment";
const RECOVERY = "/login/recovery"; // this screen always renders the password form

/** The Playwright process does not load the env files (only the apps it spawns do). */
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

type Prefs = { second_factor_required: boolean; second_factor_kinds: string; local_login_enabled: boolean };
let prior: Prefs | null = null;

const setStance = (kinds: string) => sql`
  INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds, local_login_enabled)
  VALUES (${TENANT}, ${kinds !== "off"}, ${kinds}, TRUE)
  ON CONFLICT (tenant_id) DO UPDATE
    SET second_factor_required = ${kinds !== "off"}, second_factor_kinds = ${kinds}, local_login_enabled = TRUE`;

test.beforeAll(async () => {
  const [row] = await sql<Prefs[]>`
    SELECT second_factor_required, second_factor_kinds, local_login_enabled
    FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`;
  prior = row ?? null;
});

test.afterAll(async () => {
  // Remove the member so its seat does not push the tenant past its cap in later runs.
  const mine = sql`SELECT sub FROM members WHERE tenant_id = ${TENANT} AND email = ${EMAIL}`;
  await sql`DELETE FROM member_factors WHERE member_sub IN (${mine})`.catch(() => {});
  await sql`DELETE FROM local_credentials WHERE tenant_id = ${TENANT} AND member_sub IN (${mine})`.catch(() => {});
  await sql`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email = ${EMAIL}`.catch(() => {});
  await sql`DELETE FROM members WHERE tenant_id = ${TENANT} AND email = ${EMAIL}`.catch(() => {});
  if (prior) {
    await sql`
      UPDATE tenant_login_prefs
      SET second_factor_required = ${prior.second_factor_required},
          second_factor_kinds = ${prior.second_factor_kinds},
          local_login_enabled = ${prior.local_login_enabled}
      WHERE tenant_id = ${TENANT}`.catch(() => {});
  } else {
    // The seed writes no prefs row, so delete the one created here to keep the required-factor setting
    // from leaking into later specs.
    await sql`DELETE FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`.catch(() => {});
  }
  await sql.end();
});

test("a member with no factor creates a passkey at sign-in and signs in", async ({ page, request }) => {
  test.setTimeout(240_000);

  // ── a member with a password and nothing else, via an invitation ──
  // A hand-written row has no FGA membership, so `establishMemberSession` would refuse it.
  await setStance("off"); // the invite is accepted while nothing is required
  const invite = await request.post("/api/members/invites", {
    data: { email: EMAIL, role: "member", kind: "local" },
    headers: { authorization: "Bearer dev-token", "sec-fetch-site": "same-origin" },
  });
  expect(invite.ok(), `the invite was issued: ${invite.status()} ${await invite.text()}`).toBe(true);
  const token = new URL((await invite.json() as { inviteUrl: string }).inviteUrl).searchParams.get("token")!;
  const accepted = await request.post("/api/auth/local/accept", {
    data: { token, password: PASSWORD, code: await inviteAddressCode(request, token) }, headers: { "sec-fetch-site": "same-origin" },
  });
  expect(accepted.ok(), `they accepted and chose a password: ${accepted.status()}`).toBe(true);

  await setStance("passkey");

  // ── the key is really created by Chromium ──
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2", transport: "internal", hasResidentKey: true,
      // Both true, or the key answers `userVerified: false` and the server rightly refuses it.
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    },
  });

  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "en"); } catch { /* private */ } });
  await page.goto(RECOVERY);
  await expect(page.getByTestId("login-local"), "the password form is on screen").toBeVisible({ timeout: 20_000 });
  await page.getByTestId("login-local-identifier").fill(EMAIL);
  await page.getByTestId("login-local-password").fill(PASSWORD);
  await page.getByTestId("login-local-submit").click();

  // ── the second step offers only the key ──
  await expect(page.getByTestId("login-factor-step"), "a correct password stops here").toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("login-factor-enrol-passkey"), "passkey enrolment is offered").toBeVisible();
  // The tenant requires passkeys, so an authenticator app is not offered.
  await expect(page.getByTestId("login-factor-enrol-start"),
    "an authenticator app is not offered under a passkey stance").toHaveCount(0);

  await page.getByTestId("login-factor-enrol-passkey").click();

  // ── signed in ──
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 });
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  expect(credentials.length, "the authenticator holds the key it just made").toBe(1);

  const [row] = await sql<{ kind: string; confirmed: boolean }[]>`
    SELECT f.kind, f.confirmed_at IS NOT NULL AS confirmed
    FROM member_factors f JOIN members m ON m.sub = f.member_sub
    WHERE m.tenant_id = ${TENANT} AND m.email = ${EMAIL}`;
  expect(row?.kind, "the server stored a passkey").toBe("passkey");
  expect(row?.confirmed, "the passkey is confirmed").toBe(true);

  // ── the session survives a reload ──
  await page.reload();
  await sleep(800);
  expect(new URL(page.url()).pathname.startsWith("/login"), "still signed in after a reload").toBe(false);
});

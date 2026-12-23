import { test, expect } from "@playwright/test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import { sleep, inviteAddressCode } from "../helpers";

// Recovery codes end to end: a member creates a set (with re-authentication), copies a code from the
// one-time display, signs in without their device, spends the code, and the code works only once.
// Codes are read from the display because only hashes are stored.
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
const EMAIL = `recovery-${STAMP}@e2e.test`;
const PASSWORD = "a real password for the recovery-code e2e";
// The break-glass screen always renders the password form; /login hides it unless the tenant enables
// password sign-in.
const LOGIN = "/login/recovery";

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

const setPrefs = (secondFactor: boolean) => sql`
  INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds, local_login_enabled, sso_required)
  VALUES (${TENANT}, ${secondFactor}, ${secondFactor ? "any" : "off"}, TRUE, FALSE)
  ON CONFLICT (tenant_id) DO UPDATE
    SET second_factor_required = ${secondFactor}, second_factor_kinds = ${secondFactor ? "any" : "off"},
        local_login_enabled = TRUE, sso_required = FALSE`;

test.beforeAll(async () => {
  const [pref] = await sql<Prefs[]>`
    SELECT second_factor_required, second_factor_kinds, local_login_enabled, sso_required
    FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`;
  priorPrefs = pref ?? null;

  // The e2e tenant is seeded with a multi-seat plan (`SEED_TENANT_PLAN` in .env.e2e), so the invite
  // does not hit `seat_limit`. Changing the plan here would not apply at once (30 s tenant cache).
});

test.afterAll(async () => {
  // Remove the member so later tests that depend on the tenant's seat count are unaffected.
  const mine = sql`SELECT sub FROM members WHERE tenant_id = ${TENANT} AND email = ${EMAIL}`;
  await sql`DELETE FROM member_recovery_codes WHERE member_sub IN (${mine})`.catch(() => {});
  await sql`DELETE FROM email_outbox WHERE member_sub IN (${mine})`.catch(() => {});
  await sql`DELETE FROM member_factors WHERE member_sub IN (${mine})`.catch(() => {});
  await sql`DELETE FROM local_credentials WHERE member_sub IN (${mine})`.catch(() => {});
  await sql`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email = ${EMAIL}`.catch(() => {});
  await sql`DELETE FROM members WHERE tenant_id = ${TENANT} AND email = ${EMAIL}`.catch(() => {});
  if (priorPrefs) {
    await sql`
      UPDATE tenant_login_prefs
      SET second_factor_required = ${priorPrefs.second_factor_required},
          second_factor_kinds = ${priorPrefs.second_factor_kinds},
          local_login_enabled = ${priorPrefs.local_login_enabled},
          sso_required = ${priorPrefs.sso_required}
      WHERE tenant_id = ${TENANT}`.catch(() => {});
  } else {
    // The seed writes no prefs row. Delete the one created here so the required-factor setting does
    // not leak into later specs.
    await sql`DELETE FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`.catch(() => {});
  }
  await sql.end();
});

/** A new member meets the onboarding dialog, and its `fixed inset-0 z-50` overlay covers every click. */
async function dismissOverlays(page: import("@playwright/test").Page) {
  const overlay = page.locator("div.fixed.inset-0.z-50").first();
  for (let i = 0; i < 3; i++) {
    if (!(await overlay.isVisible().catch(() => false))) {
      await sleep(600);
      if (!(await overlay.isVisible().catch(() => false))) return;
    }
    await page.keyboard.press("Escape");
    await sleep(500);
  }
  await expect(overlay, "nothing is left covering the page").toBeHidden({ timeout: 10_000 });
}

async function signInWithPassword(page: import("@playwright/test").Page) {
  await page.goto(LOGIN);
  await page.getByTestId("login-local-identifier").fill(EMAIL);
  await page.getByTestId("login-local-password").fill(PASSWORD);
  await page.getByTestId("login-local-submit").click();
}

test("a lost device, a code from the drawer, and back in", async ({ page, request }) => {
  test.setTimeout(240_000);
  // Record the recovery routes' responses so a failure names the failing call.
  const calls: string[] = [];
  page.on("response", (r) => {
    if (r.url().includes("recovery")) calls.push(`${r.request().method()} ${new URL(r.url()).pathname} → ${r.status()}`);
  });

  // ── create a member via an invitation ──
  // Hand-written rows lack FGA membership, so the password would be rejected.
  await setPrefs(false);
  const invited = await request.post("/api/members/invites", {
    data: { email: EMAIL, role: "member", kind: "local" },
    headers: { authorization: "Bearer dev-token", "sec-fetch-site": "same-origin" },
  });
  expect(invited.ok(), `the invitation was created (${invited.status()}) ${await invited.text()}`).toBe(true);
  const inviteToken = new URL((await invited.json() as { inviteUrl: string }).inviteUrl).searchParams.get("token")!;
  const accepted = await request.post("/api/auth/local/accept", {
    data: { token: inviteToken, password: PASSWORD, code: await inviteAddressCode(request, inviteToken) },
    headers: { "sec-fetch-site": "same-origin" },
  });
  expect(accepted.ok(), `they accepted and chose a password (${accepted.status()})`).toBe(true);

  await signInWithPassword(page);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 });
  await dismissOverlays(page);

  // ── enrol an authenticator ──
  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);

  // Before any factor exists, the panel explains why codes cannot be created yet.
  await expect(page.getByTestId("recovery-needs-factor"), "nothing to recover yet").toBeVisible();
  await expect(page.getByTestId("recovery-mint")).toHaveCount(0);

  await page.getByTestId("factor-add").click();
  await expect(page.getByTestId("factor-enrolling")).toBeVisible({ timeout: 15_000 });
  const secret = (await page.getByTestId("factor-secret-value").innerText()).replace(/\s/g, "");
  await page.getByTestId("factor-confirm-code").fill(totp(secret));
  await page.getByTestId("factor-confirm").click();
  await expect(page.getByTestId("factor-enrolling"), "the enrolment took").toBeHidden({ timeout: 15_000 });

  // ── create the codes ──
  await expect(page.getByTestId("recovery-mint"), "…and now there is").toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("recovery-status")).toBeVisible();
  await page.getByTestId("recovery-mint").click();

  // Creating codes requires re-authentication.
  await expect(page.getByTestId("recovery-reauth"), "it asks who this is").toBeVisible({ timeout: 10_000 });
  // The chooser offers the two methods this member has. Checked as visible text with real clicks.
  const reauth = page.getByTestId("recovery-reauth");
  await expect(reauth, "the two proofs this member holds are offered").toContainText("Authenticator code");
  await expect(reauth, "the password option is offered").toContainText("Your password");
  await expect(page.getByTestId("recovery-reauth-choose-passkey"),
    "and not a passkey, which this member has never enrolled").toHaveCount(0);
  // No input is shown until a method is picked.
  await expect(page.getByTestId("recovery-reauth-password"), "no field while choosing").toHaveCount(0);

  await page.getByTestId("recovery-reauth-choose-password").click();
  // A visible label names the chosen field, since a placeholder disappears once the user types.
  await expect(reauth, "the chosen proof is named on screen").toContainText("Your password");
  await expect(page.getByTestId("recovery-reauth-code"), "and only the chosen one is asked for").toHaveCount(0);
  await page.getByTestId("recovery-reauth-password").fill(PASSWORD);
  await page.getByTestId("recovery-reauth-submit").click();

  await expect(page.getByTestId("recovery-minted"), `the set appears (recovery calls: ${JSON.stringify(calls)})`)
    .toBeVisible({ timeout: 20_000 });
  // Read the codes off the screen, the only place the plaintext exists.
  const shown = (await page.getByTestId("recovery-codes-value").innerText()).trim();
  const codes = shown.split(/\s*\n\s*/).map((c) => c.replace(/\s+/g, "")).filter(Boolean);
  expect(codes.length, `ten codes were displayed (saw: ${JSON.stringify(shown).slice(0, 200)})`).toBe(10);

  await page.getByTestId("recovery-done").click();
  await expect(page.getByTestId("recovery-status"), "…and afterwards, only a count").toContainText("10");
  await expect(page.getByTestId("recovery-codes-value"), "the codes are not shown again").toHaveCount(0);

  // ── sign in without the device ──
  await setPrefs(true);
  await page.context().clearCookies();
  await signInWithPassword(page);

  const step = page.getByTestId("login-factor-step");
  await expect(step, "the second step appears").toBeVisible({ timeout: 20_000 });
  // The "lost your device" link appears because the sign-in response says the member has codes.
  const open = page.getByTestId("login-recovery-open");
  await expect(open, "the way back is on the screen").toBeVisible({ timeout: 10_000 });
  await open.click();

  // The consequence is stated before the input.
  await expect(page.getByTestId("login-recovery-warning")).toBeVisible();

  // The server refuses a wrong code and the form stays open.
  await page.getByTestId("login-recovery-code").fill("ZZZZ-ZZZZ-ZZZZ-ZZZZ");
  await page.getByTestId("login-recovery-submit").click();
  await expect(page.getByTestId("login-factor-error")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("login-recovery-form"), "still here").toBeVisible();

  // A real code signs in and the screen says the code is used and how many remain.
  await page.getByTestId("login-recovery-code").fill(codes[0]!);
  await page.getByTestId("login-recovery-submit").click();
  await expect(page.getByTestId("login-recovery-remaining"), "the count left is on screen")
    .toContainText("9", { timeout: 20_000 });
  await expect(page.getByTestId("login-recovery-low"), "nine is not low").toHaveCount(0);
  await page.getByTestId("login-recovery-continue").click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 });

  // ── one sign-in only ──
  await dismissOverlays(page);
  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel"), "signed in").toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("factor-label"), "the authenticator is still enrolled").toHaveCount(1);
  await expect(page.getByTestId("recovery-status"), "the rest of the set still works").toContainText("9");
  const live = await sql<{ n: string }[]>`
    SELECT count(*) AS n FROM member_recovery_codes
    WHERE member_sub IN (SELECT sub FROM members WHERE tenant_id = ${TENANT} AND email = ${EMAIL})
      AND used_at IS NULL AND revoked_at IS NULL`;
  expect(Number(live[0]!.n), "only the spent code was used").toBe(9);

  // The same code is refused on a fresh sign-in.
  await page.context().clearCookies();
  await signInWithPassword(page);
  await expect(page.getByTestId("login-factor-step")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("login-recovery-open").click();
  await page.getByTestId("login-recovery-code").fill(codes[0]!);
  await page.getByTestId("login-recovery-submit").click();
  await expect(page.getByTestId("login-factor-error"), "a code signs in once").toBeVisible({ timeout: 15_000 });
  await setPrefs(false);
});

import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import { openDemo, sleep, inviteAddressCode } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Turning the second-factor requirement on from the admin screen makes a password sign-in without a
// factor stop at the second step. Also covers turning it off and the no-enrolled-admin state.
const TENANT = "tenant_dev";
const STAMP = Date.now().toString(36);
const ADMIN = "dev-user"; // the only admin in the e2e tenant, which `openDemo` signs in as
const EMAIL = `factor-policy-${STAMP}@e2e.test`;
const PASSWORD = "a real password for the policy switch";

/** Only the apps Playwright spawns load the env files. Its own process does not. */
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

// Serial: both tests write the same tenant-level state.
test.describe.configure({ mode: "serial" });

type Prefs = { second_factor_required: boolean; second_factor_kinds: string; local_login_enabled: boolean; sso_required: boolean };
let priorPrefs: Prefs | null = null;

const stanceInDb = async (): Promise<boolean> => {
  const [row] = await sql<{ v: boolean }[]>`
    SELECT second_factor_kinds <> 'off' AS v FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`;
  // The runtime reads the kinds column.
  return row?.v ?? false;
};

/** Give the admin a confirmed factor, which `canEnable` counts. No TOTP secret is needed. */
const enrolAdmin = () => sql`
  INSERT INTO member_factors (id, tenant_id, member_sub, kind, label, confirmed_at)
  VALUES (${`factor-policy-${STAMP}`}, ${TENANT}, ${ADMIN}, 'totp', 'switch spec', now())
  ON CONFLICT (id) DO UPDATE SET confirmed_at = now()`;
const unenrolAdmin = () => sql`DELETE FROM member_factors WHERE id = ${`factor-policy-${STAMP}`}`;

test.beforeAll(async () => {
  const [pref] = await sql<Prefs[]>`
    SELECT second_factor_required, second_factor_kinds, local_login_enabled, sso_required
    FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`;
  priorPrefs = pref ?? null;
  // Start with the requirement off and password sign-in enabled.
  await sql`
    INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds, local_login_enabled)
    VALUES (${TENANT}, FALSE, 'off', TRUE)
    ON CONFLICT (tenant_id) DO UPDATE
      SET second_factor_required = FALSE, second_factor_kinds = 'off', local_login_enabled = TRUE`;
});

test.afterAll(async () => {
  await unenrolAdmin().catch(() => {});
  // Remove the member too, or the seat counts against the tenant's cap.
  const mine = sql`SELECT sub FROM members WHERE tenant_id = ${TENANT} AND email = ${EMAIL}`;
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
    await sql`DELETE FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`.catch(() => {});
  }
  await sql.end();
});

async function openSwitchboard(page: import("@playwright/test").Page, lang = "en") {
  await page.addInitScript((l) => { try { localStorage.setItem("wks.lang", l); } catch { /* private */ } }, lang);
  await openDemo(page);
  await page.goto("/admin/auth");
  await expect(page.getByTestId("sign-in-method-second-factor-required"),
    "requirement row visible").toBeVisible({ timeout: 20_000 });
  await sleep(300);
}

test("turning the requirement on blocks password-only sign-in", async ({ page, browser, request }) => {
  test.setTimeout(240_000);
  await enrolAdmin(); // else the server refuses with `admin_factor_required`

  // Create the member through an invitation: a bare `members` row has no FGA membership.
  const invite = await request.post("/api/members/invites", {
    data: { email: EMAIL, role: "member", kind: "local" }, // the default kind is `oidc`, and
    headers: { authorization: "Bearer dev-token", "sec-fetch-site": "same-origin" }, // acceptance requires local
  });
  expect(invite.ok(), `the invite was issued :: ${invite.status()} ${await invite.text()}`).toBe(true);
  const token = new URL((await invite.json() as { inviteUrl: string }).inviteUrl).searchParams.get("token")!;
  const accepted = await request.post("/api/auth/local/accept", {
    data: { token, password: PASSWORD, code: await inviteAddressCode(request, token) },
    headers: { "sec-fetch-site": "same-origin" },
  });
  expect(accepted.ok(), `the invite was accepted :: ${accepted.status()} ${await accepted.text()}`).toBe(true);

  // Flip the switch.
  await openSwitchboard(page);
  const toggle = page.getByTestId("second-factor-required-toggle");
  await expect(toggle, "switch enabled").toBeEnabled();
  await expect(page.getByTestId("second-factor-no-admin"),
    "no blocking reason").toHaveCount(0);
  expect(await stanceInDb(), "off before the click").toBe(false);

  // Turning on asks first, since existing sessions become subject to it.
  await toggle.click();
  const confirm = page.getByTestId("second-factor-required-confirm");
  await expect(confirm, "confirmation before turning on").toBeVisible({ timeout: 10_000 });
  expect(await stanceInDb(), "not written before confirming").toBe(false);
  await confirm.click();

  await expect.poll(stanceInDb, { timeout: 20_000, message: "stance written" }).toBe(true);
  await expect(page.getByTestId("second-factor-required-toggle"))
    .toHaveAttribute("aria-checked", "true", { timeout: 10_000 });

  // A fresh context: a password sign-in with no factor must now stop at enrolment.
  const ctx = await newContext(browser);
  const visitor = await ctx.newPage();
  await visitor.goto("/login/recovery"); // always renders the password form
  await expect(visitor.getByTestId("login-local"), "password form visible").toBeVisible({ timeout: 20_000 });
  await visitor.getByTestId("login-local-identifier").fill(EMAIL);
  await visitor.getByTestId("login-local-password").fill(PASSWORD);
  await visitor.getByTestId("login-local-submit").click();
  await expect(visitor.getByTestId("login-factor-step"),
    "password leads to the second step").toBeVisible({ timeout: 20_000 });
  await expect(visitor.getByTestId("login-factor-enrol-start"),
    "enrolment offered").toBeVisible({ timeout: 10_000 });
  await ctx.close();

  // Turning off also asks, and is never blocked.
  await page.getByTestId("second-factor-required-toggle").click();
  const offConfirm = page.getByTestId("second-factor-required-confirm");
  await expect(offConfirm, "confirmation before turning off").toBeVisible({ timeout: 10_000 });
  expect(await stanceInDb(), "not written before confirming").toBe(true);

  // The off dialog's heading must not describe turning it on.
  const offHeading = (await offConfirm.evaluate((el) => {
    const box = el.closest('[role="dialog"], [role="alertdialog"]') ?? el.parentElement;
    return box?.querySelector("h1,h2,h3,[data-testid$=-title]")?.textContent ?? "";
  })).trim();
  expect(offHeading.length, "confirmation has no heading").toBeGreaterThan(0);
  expect(offHeading, `off dialog heading reads as turning it on :: ${offHeading}`)
    .toMatch(/stop|やめ|解除|外す/i);

  // Cancelling changes nothing.
  await page.keyboard.press("Escape");
  await expect(offConfirm).toBeHidden({ timeout: 10_000 });
  await sleep(1200);
  expect(await stanceInDb(), "cancel changes nothing").toBe(true);

  await page.getByTestId("second-factor-required-toggle").click();
  await page.getByTestId("second-factor-required-confirm").click();
  await expect.poll(stanceInDb, { timeout: 20_000, message: "turned off" }).toBe(false);
});

test("without an enrolled admin the switch is disabled and says why", async ({ page }) => {
  test.setTimeout(180_000);
  await unenrolAdmin();
  expect(await stanceInDb(), "requirement off").toBe(false);

  await openSwitchboard(page);
  await expect(page.getByTestId("second-factor-required-toggle"),
    "switch disabled").toBeDisabled();

  // The reason is visible without hovering.
  const reason = page.getByTestId("second-factor-no-admin");
  await expect(reason, "reason shown").toBeVisible();
  await expect(reason).toContainText(/enrol a second factor/i);
  // Missing enrolment is not a plan refusal.
  await expect(page.getByTestId("second-factor-unentitled"), "no plan message").toHaveCount(0);

  // The Japanese string renders too.
  await openSwitchboard(page, "ja");
  await expect(page.getByTestId("second-factor-no-admin")).toContainText("登録");
});

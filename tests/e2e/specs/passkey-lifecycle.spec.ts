import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import { openDemo, sleep, nameNewestFactor, grantDevUserPassword } from "../helpers";

// Only a member with a password sign-in is offered enrolment. The seeded dev-user has none.
let undoPassword: (() => Promise<void>) | undefined;
test.beforeAll(async () => { undoPassword = await grantDevUserPassword(); });
test.afterAll(async () => { await undoPassword?.(); });

// A passkey is registered from the screen and removed by signing with it. Chromium's WebAuthn runs
// against a virtual authenticator over CDP with nothing stubbed, and the server verifies the assertion
// as it would for a physical key.
test.describe.configure({ mode: "serial" });

/** Playwright's own process is not started with the env files (only the apps it spawns are). */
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

test.afterAll(async () => {
  // dev-user's factors are shared with other specs, so delete only this file's labels.
  await sql`DELETE FROM member_factors WHERE label LIKE 'key-lifecycle-%'`.catch(() => {});
  await sql.end();
});

async function virtualKey(page: import("@playwright/test").Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      // Both true, or the key answers `userVerified: false` and the server rightly refuses it.
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

const openSecurity = async (page: import("@playwright/test").Page, lang = "en") => {
  await page.addInitScript((l) => { try { localStorage.setItem("wks.lang", l as string); } catch { /* private */ } }, lang);
  await openDemo(page);
  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await sleep(400);
};

const rowFor = (page: import("@playwright/test").Page, label: string) =>
  page.locator('[data-testid="factor-row"]', { hasText: label });

test("a passkey registered from the screen comes off by signing with itself", async ({ page }) => {
  test.setTimeout(240_000);
  const { cdp, authenticatorId } = await virtualKey(page);
  const label = `key-lifecycle-${Date.now().toString(36)}`;

  await openSecurity(page);

  // ── register ──
  // Enrolment takes no name. The key is named after it is registered.
  await page.getByTestId("factor-add-passkey").click();
  await nameNewestFactor(page, label);
  await expect(rowFor(page, label), "the key is listed once it is registered").toBeVisible({ timeout: 30_000 });
  // Check it is registered. A merely started row is listed too, with a pending mark.
  await expect(rowFor(page, label).getByTestId("factor-pending-mark"),
    "…and it is confirmed, not a half-finished enrolment").toHaveCount(0);
  // Chromium holds the credential too, so a key was actually created.
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  expect(credentials.length, "the authenticator holds the credential").toBe(1);

  // ── remove by signing ──
  const row = rowFor(page, label);
  // One remove control for every kind. The key is asked for after the click.
  await expect(row.getByTestId("factor-remove"), "the row has the shared remove control").toBeVisible();
  await row.getByTestId("factor-remove").click();
  await expect(row.getByTestId("factor-remove-code"), "no code input is shown").toHaveCount(0);

  // The toast names what was removed (`factor-kind-naming` covers the non-ceremony path). The verb is
  // required too, since the enrolment toast also says "passkey".
  await expect(
    page.locator("[data-sonner-toast]").filter({ hasText: /removed|削除/i }),
    "removing a passkey does not say a passkey went",
  ).toContainText(/passkey|パスキー/i, { timeout: 30_000 });

  await expect(rowFor(page, label), "the key is gone").toHaveCount(0, { timeout: 30_000 });
  // The row could also vanish on a failed refetch, so reload and check that the factor is gone.
  await page.reload();
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await sleep(600);
  await expect(rowFor(page, label), "the key is still gone after a reload").toHaveCount(0);
});

test("without the key, the removal is refused and the factor stays", async ({ page }) => {
  test.setTimeout(240_000);
  const { cdp, authenticatorId } = await virtualKey(page);
  const label = `key-lifecycle-kept-${Date.now().toString(36)}`;

  await openSecurity(page);
  await page.getByTestId("factor-add-passkey").click();
  await nameNewestFactor(page, label);
  await expect(rowFor(page, label)).toBeVisible({ timeout: 30_000 });

  // Remove the authenticator, as when a phone is lost. Removal requires the assertion.
  await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });

  await rowFor(page, label).getByTestId("factor-remove").click();
  await sleep(2500);
  await expect(rowFor(page, label), "the factor is not removed without the key").toBeVisible();
  await page.reload();
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await sleep(600);
  await expect(rowFor(page, label), "the factor is still there after a reload").toBeVisible();

  // Left in place, since a new authenticator cannot sign for it. `afterAll` deletes it in the database
  // so the per-member limit is not reached on the next run.
  void cdp;
});

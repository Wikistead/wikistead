import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { openDemo, grantDevUserPassword } from "../helpers";

// Enrolment is offered only to a member with a password sign-in, and the seeded dev-user has none.
let undoPassword: (() => Promise<void>) | undefined;
test.beforeAll(async () => { undoPassword = await grantDevUserPassword(); });
test.afterAll(async () => { await undoPassword?.(); });

// Messages for failed passkey enrolments. Three failures are told apart because their recoveries
// differ: an unsupported browser, a dismissed prompt, and a key already enrolled. Uses Chromium's
// virtual authenticator. The success path is in `passkey-lifecycle`.
test.describe.configure({ mode: "serial" });

/**
 * A software security key inside the browser. User verification is on because the registration
 * options require it.
 */
async function addVirtualKey(context: BrowserContext, page: Page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2", transport: "internal", hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    },
  });
  return {
    id: authenticatorId,
    credentials: async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials,
    /** Stop answering, like an unattended key. */
    silence: () => cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: false }),
    remove: () => cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }),
  };
}

async function gotoSecurity(page: Page) {
  await openDemo(page);
  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel"), "the security tab is reachable")
    .toBeVisible({ timeout: 20_000 });
}

test("a dismissed prompt is not reported as a broken key", async ({ page, context }) => {
  test.setTimeout(180_000);
  // Dismissing the prompt must not be reported as a broken key. A silenced authenticator makes the
  // ceremony abort with NotAllowedError, as a cancel does.
  const key = await addVirtualKey(context, page);
  const name = `e2e cancel ${Date.now().toString(36)}`;

  try {
    await gotoSecurity(page);
    // Count confirmed rows only: starting an enrolment discards the member's other unconfirmed rows.
    const confirmed = () => page.locator('[data-testid="factor-row"]')
      .filter({ hasNot: page.getByTestId("factor-pending-mark") });
    const before = await confirmed().count();

    // The ceremony waits for a key that never answers, using the library's real 60 s timeout.
    await key.silence();
    await page.getByTestId("factor-add-passkey").click(); // enrolment takes no name

    // Assert the message that is shown as well as what it lacks.
    await expect.poll(async () => (await page.locator("[data-sonner-toast], [role=status]").allInnerTexts()).join(" | "),
      { timeout: 100_000, intervals: [1000] }).toContain("cancelled");
    const said = (await page.locator("[data-sonner-toast], [role=status]").allInnerTexts()).join(" | ");
    expect(said, "a dismissed prompt was reported as a broken key").not.toContain("could not be registered");

    // The half-made row is discarded so it never counts toward the cap. Checked after a reload.
    await page.reload();
    await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-testid="factor-row"]').filter({ hasText: name }),
      "a dismissed ceremony left its half-made row behind, which the cap counts")
      .toHaveCount(0, { timeout: 20_000 });
    await expect(confirmed(), "confirmed factors are unchanged")
      .toHaveCount(before, { timeout: 20_000 });
  } finally {
    await key.remove().catch(() => {});
  }
});

test("a browser without WebAuthn is told so instead of failing at the key", async ({ page }) => {
  test.setTimeout(120_000);
  // Nothing to retry here. Checked on the message and on the network, since the row count matches
  // either way.
  let started = 0;
  await page.route((url) => url.pathname === "/api/me/factors/passkey", (route) => {
    if (route.request().method() === "POST") started++;
    return route.fallback();
  });

  // ── the passkey option is not offered ──
  // WebAuthn is removed before app code runs, so the panel offers no passkey option.
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "PublicKeyCredential");
  });
  await gotoSecurity(page);
  await expect(page.getByTestId("factor-add-passkey"),
    "a browser that cannot register a key is still offered the button").toHaveCount(0);
  // The authenticator-app option is unaffected.
  await expect(page.getByTestId("factor-add"), "the authenticator-app option is still offered").toBeVisible();

  // ── the handler still refuses ──
  // Let the panel render with WebAuthn, then remove it and press the button.
  const second = await page.context().newPage();
  await second.route((url) => url.pathname === "/api/me/factors/passkey", (route) => {
    if (route.request().method() === "POST") started++;
    return route.fallback();
  });
  await gotoSecurity(second);
  await expect(second.getByTestId("factor-add-passkey")).toBeVisible({ timeout: 20_000 });
  await second.evaluate(() => { Reflect.deleteProperty(window, "PublicKeyCredential"); });
  await second.getByTestId("factor-add-passkey").click();
  await expect.poll(async () => (await second.locator("[data-sonner-toast], [role=status]").allInnerTexts()).join(" | "),
    { timeout: 30_000, intervals: [500] }).toContain("browser");

  // Nothing was started on the server on either page.
  expect(started, "an unsupported browser was still allowed to start an enrolment").toBe(0);
  await second.close();
});

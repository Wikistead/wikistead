import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep, grantDevUserPassword } from "../helpers";

// The screen offers enrolment only to a member with a password sign-in, which the seeded dev-user lacks.
let undoPassword: (() => Promise<void>) | undefined;
test.beforeAll(async () => { undoPassword = await grantDevUserPassword(); });
test.afterAll(async () => { await undoPassword?.(); });

// The second-factor panel states each fact once. Removed sentences are checked by absence, and how-to
// steps must appear only once an enrolment has started.

const GONE = {
  // The passkey domain note (nothing the user can act on).
  domain: { ja: "登録したときのドメインでのみ使えます", en: "only works on the host it was created for" },
  // The panel-level how-to.
  howto: { ja: "認証アプリに登録し、表示されたコードで確認してください", en: "Add the app on your phone" },
};

async function openSecurity(page: Page, lang: "en" | "ja") {
  await page.addInitScript((l) => localStorage.setItem("wks.lang", l as string), lang);
  await openDemo(page);
  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await sleep(300);
}

for (const lang of ["en", "ja"] as const) {
  test(`the two lines are gone from the panel (${lang})`, async ({ page }) => {
    test.setTimeout(120_000);
    await openSecurity(page, lang);
    const text = await page.locator("body").innerText();

    expect(text, `the domain note is still on the panel (${lang})`).not.toContain(GONE.domain[lang]);
    expect(text, `the panel-level how-to is still there (${lang})`).not.toContain(GONE.howto[lang]);

  // The text that stays is present, so the panel did render.
    expect(text, "the panel's own description went too").toMatch(/two-factor authentication|2 要素認証/i);
  });

  test(`the steps appear when there are steps to take, not before (${lang})`, async ({ page }) => {
    test.setTimeout(120_000);
    await openSecurity(page, lang);

  // Counted without matching wording: no prose before enrolment starts, some once a key shows.
    const panel = page.getByTestId("second-factor-panel");
    /**
     * The panel's prose, excluding controls, rows, the full-cap warning and the section header (whose
     * "accepted kinds" line is covered by the first test).
     */
    const prose = (root: ReturnType<Page["getByTestId"]>) => root.evaluate((el) => {
      const clone = el.cloneNode(true) as HTMLElement;
      clone.querySelectorAll(':scope > header, [data-testid="factor-list"], [data-testid="factor-limit-note"], button, input, label')
        .forEach((n) => n.remove());
      return ((clone as HTMLElement).innerText ?? clone.textContent ?? "").trim();
    });

    expect(await prose(panel), "the panel shows instructions before enrolment starts")
      .toBe("");

    await panel.getByTestId("factor-add").click();
    await expect(page.getByTestId("factor-enrolling")).toBeVisible({ timeout: 20_000 });
    // Instructions do appear once a key is shown.
    expect((await prose(page.getByTestId("factor-enrolling"))).length,
      "there is a key on screen and nothing says what to do with it").toBeGreaterThan(20);

    // Remove the pending row: abandoned enrolments count against the per-member cap of ten.
    await page.getByTestId("factor-cancel").click();
    await expect(page.getByTestId("factor-enrolling")).toHaveCount(0, { timeout: 15_000 });
  });
}

// The one-time key box already says the key is shown once, so no note may repeat it. Counted rather
// than matched, since the same box is used on the settings panel and the sign-in enrolment screen.
test("the one-time key box says 'only once' once, on the screen that enrols during sign-in", async ({ page }) => {
  test.setTimeout(120_000);
  const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/auth/local/login", (r) => r.fulfill(json({ ok: false, factor: "enrolment-required" })));
  await page.route("**/api/auth/local/factor/enrol", (r) =>
    r.fulfill(json({ factorId: "f-stub", secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/W:a?secret=JBSWY3DPEHPK3PXP" }, 201)));

  // The break-glass screen always renders the password form (as in `factor-interstitial`).
  await page.goto("/login/recovery");
  await expect(page.getByTestId("login-local")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("login-local-identifier").fill("someone@example.test");
  await page.getByTestId("login-local-password").fill("hunter2");
  await page.getByTestId("login-local-submit").click();

  await expect(page.getByTestId("login-factor-enrol-start")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("login-factor-enrol-start").click();
  const box = page.getByTestId("login-factor-secret");
  await expect(box).toBeVisible({ timeout: 20_000 });

  // Everything the box says except the key (a base32 secret can spell any word).
  const prose = await box.evaluate((el) => {
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("code").forEach((n) => n.remove());
    return clone.innerText ?? clone.textContent ?? "";
  });
  const claims = (prose.match(/only once|shown once|一度しか/gi) ?? []).length;
  expect(claims, `the box says the key is shown once ${claims} times:\n${prose}`).toBe(1);
  // It must say it at least once.
  expect(claims, "the box no longer warns that the key is shown once").toBeGreaterThan(0);
});

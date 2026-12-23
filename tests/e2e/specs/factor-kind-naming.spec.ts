import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Each second-factor row and its removal message name the factor's own kind, including unknown kinds.
// GET /me/factors is stubbed to list unlike rows side by side. The test compares the nouns without
// spelling them out.

const UNNAMED = { label: "", createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null, counts: true };
const FACTORS = {
  factors: [
    { ...UNNAMED, id: "u-totp", kind: "totp", confirmedAt: "2026-01-01T00:00:00Z" },
    { ...UNNAMED, id: "u-key", kind: "passkey", confirmedAt: "2026-01-01T00:00:00Z" },
    // A kind this build does not implement must not borrow a real name.
    { ...UNNAMED, id: "u-future", kind: "smartcard", confirmedAt: "2026-01-01T00:00:00Z" },
    { ...UNNAMED, id: "n-key", kind: "passkey", label: "YubiKey", confirmedAt: "2026-01-01T00:00:00Z" },
    // Unconfirmed rows are removed without a ceremony, so the removal message can be read.
    // The labels share no prefix because `hasText` is a substring match.
    { ...UNNAMED, id: "p-key", kind: "passkey", label: "Unfinished key", confirmedAt: null, counts: false },
    { ...UNNAMED, id: "p-totp", kind: "totp", label: "Started app", confirmedAt: null, counts: false },
  ],
  stance: "any",
};

async function openSecurity(page: Page, lang: "en" | "ja") {
  await page.addInitScript((l) => localStorage.setItem("wks.lang", l as string), lang);
  await page.route((url) => url.pathname === "/api/me/factors", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(FACTORS) })
      : route.fallback());
  await openDemo(page);
  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid="factor-row"]')).toHaveCount(FACTORS.factors.length, { timeout: 15_000 });
  await expect(page.locator('html')).toHaveAttribute("lang", lang);
  await sleep(200);
}

/** The row's name, without the status marks beside it. */
const nameOf = async (page: Page, i: number) => {
  const row = page.locator('[data-testid="factor-row"]').nth(i);
  return (await row.getByTestId("factor-label").evaluate((el) => {
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("[data-testid]").forEach((n) => n.remove());
    return clone.textContent ?? "";
  })).trim();
};

for (const lang of ["en", "ja"] as const) {
  test(`unnamed rows get distinct names by kind (${lang})`, async ({ page }) => {
    test.setTimeout(120_000);
    await openSecurity(page, lang);

    const [totp, key, future] = [await nameOf(page, 0), await nameOf(page, 1), await nameOf(page, 2)];

    // An unnamed passkey must not use the authenticator app's name.
    expect(key, `an unnamed passkey has the authenticator app name (${totp})`)
      .not.toBe(totp);
    expect(totp.length, "an unnamed authenticator app has no name at all").toBeGreaterThan(0);
    expect(key.length, "an unnamed passkey has no name at all").toBeGreaterThan(0);

    // An unknown kind gets its own name.
    expect([totp, key], `an unknown kind reuses another name (${future})`).not.toContain(future);
    expect(future.length, "an unknown kind has no name at all").toBeGreaterThan(0);
  });

  test(`named rows show their kind and unnamed rows do not repeat it (${lang})`, async ({ page }) => {
    test.setTimeout(120_000);
    await openSecurity(page, lang);

    // Named rows show their kind too, since the list mixes kinds.
    const named = page.locator('[data-testid="factor-row"]').filter({ hasText: "YubiKey" }).first();
    await expect(named.getByTestId("factor-kind-mark"), "named row has no kind mark").toHaveCount(1);
    // Same noun as the unnamed row of that kind.
    expect((await named.getByTestId("factor-kind-mark").textContent())?.trim()).toBe(await nameOf(page, 1));

    // An unnamed row's name is already the kind.
    const unnamed = page.locator('[data-testid="factor-row"]').nth(1);
    await expect(unnamed.getByTestId("factor-kind-mark"), "unnamed row repeats its kind").toHaveCount(0);
  });

  test(`the removal sentence names the kind that was removed (${lang})`, async ({ page }) => {
    test.setTimeout(120_000);
    await openSecurity(page, lang);
    // Unconfirmed rows need no ceremony.
    await page.route((url) => /^\/api\/me\/factors\/[^/]+$/.test(url.pathname), (route) =>
      route.request().method() === "DELETE" ? route.fulfill({ status: 204, body: "" }) : route.fallback());

    const say = async (rowText: string) => {
      const row = page.locator('[data-testid="factor-row"]').filter({ hasText: rowText }).first();
      await row.getByTestId("factor-remove").click();
      const toast = page.locator("[data-sonner-toast]");
      await expect(toast).toBeVisible({ timeout: 15_000 });
      // Exactly one toast, so it belongs to this click (the page is reloaded between calls).
      await expect(toast, "expected a single toast").toHaveCount(1);
      const said = (await toast.textContent())?.trim() ?? "";
      await page.reload();
      await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
      await sleep(300);
      return said;
    };

    const forKey = await say("Unfinished key");
    const forApp = await say("Started app");

    expect(forKey, `both kinds give the same removal message: "${forKey}"`)
      .not.toBe(forApp);
    expect(forKey, "passkey removal does not name the kind").toContain(await nameOf(page, 1));
    expect(forApp, "authenticator removal does not name the kind").toContain(await nameOf(page, 0));
  });
}

test("the remove button uses the danger colour at rest", async ({ page }) => {
  test.setTimeout(120_000);
  await openSecurity(page, "en");

  // Destructive actions use the danger colour at rest. Compared to the --danger token, which differs by theme.
  const row = page.locator('[data-testid="factor-row"]').first();
  const danger = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--danger").trim());
  expect(danger, "the theme has no --danger token to compare against").not.toBe("");

  const [removeColour, renameColour] = await Promise.all([
    row.getByTestId("factor-remove").evaluate((el) => getComputedStyle(el).color),
    row.getByTestId("factor-rename").evaluate((el) => getComputedStyle(el).color),
  ]);
  const asRgb = async (css: string) => page.evaluate((c) => {
    const probe = document.createElement("span");
    probe.style.color = c; document.body.appendChild(probe);
    const out = getComputedStyle(probe).color; probe.remove(); return out;
  }, css);

  expect(removeColour, "remove icon is not the danger colour").toBe(await asRgb(danger));
  // Rename in the same row must not look destructive.
  expect(renameColour, "rename uses the danger colour").not.toBe(removeColour);
});

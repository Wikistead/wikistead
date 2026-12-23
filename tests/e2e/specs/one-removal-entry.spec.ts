import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Every factor row offers the same controls, whatever kind it holds. Rows are compared with each other
// (no list of kinds), so a new kind with its own control fails. GET /me/factors is stubbed
// to put unlike rows side by side (`passkey-lifecycle` drives a real ceremony).
const FACTORS = {
  factors: [
    { id: "f-totp", kind: "totp", label: "Phone", createdAt: "2026-01-01T00:00:00Z", confirmedAt: "2026-01-01T00:00:00Z", lastUsedAt: null, counts: true },
    { id: "f-key", kind: "passkey", label: "YubiKey", createdAt: "2026-01-02T00:00:00Z", confirmedAt: "2026-01-02T00:00:00Z", lastUsedAt: null, counts: true },
    // A kind this build does not know must still look like the others.
    { id: "f-future", kind: "smartcard", label: "Company card", createdAt: "2026-01-03T00:00:00Z", confirmedAt: "2026-01-03T00:00:00Z", lastUsedAt: null, counts: true },
    // An unconfirmed one: what it asks for after the click may differ, but not how it is reached.
    { id: "f-pending", kind: "totp", label: "Half done", createdAt: "2026-01-04T00:00:00Z", confirmedAt: null, lastUsedAt: null, counts: false },
  ],
  stance: "any",
};

async function openSecurity(page: Page) {
  await page.route((url) => url.pathname === "/api/me/factors", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(FACTORS) })
      : route.fallback());
  await openDemo(page);
  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid="factor-row"]')).toHaveCount(FACTORS.factors.length, { timeout: 15_000 });
  await sleep(200);
}

/** The interactive controls a row offers, as a set of testids read from the DOM. */
const controlsOf = (page: Page, i: number) =>
  page.locator('[data-testid="factor-row"]').nth(i)
    .locator("[data-testid]")
    .evaluateAll((els) => [...new Set(els.map((e) => e.getAttribute("data-testid") ?? ""))]
      .filter((t) => t && t !== "factor-row").sort());

test("every row offers the same controls, whatever kind it holds", async ({ page }) => {
  test.setTimeout(120_000);
  await openSecurity(page);

  const sets = await Promise.all(FACTORS.factors.map((_, i) => controlsOf(page, i)));
  const names = FACTORS.factors.map((f) => `${f.label} (${f.kind}${f.confirmedAt ? "" : ", unconfirmed"})`);

  // The pending mark is a status, and `factor-kind-mark` is absent on unnamed rows by design, so neither
  // is counted.
  const STATUS = new Set(["factor-label", "factor-pending-mark", "factor-kind-mark"]);
  const controls = sets.map((s) => s.filter((t) => !STATUS.has(t)));

  const first = controls[0]!;
  for (let i = 1; i < controls.length; i++) {
    expect(controls[i], `${names[i]} offers different controls from ${names[0]}\n  ${names[0]}: ${first.join(", ")}\n  ${names[i]}: ${controls[i]!.join(", ")}`)
      .toEqual(first);
  }

  // The rows do differ in kind.
  const kinds = new Set(FACTORS.factors.map((f) => f.kind));
  expect(kinds.size, "the fixture has rows of different kinds").toBeGreaterThan(2);
  // The shared control is the removal one.
  expect(first, "no row offers a way to remove the factor at all").toContain("factor-remove");
});

test("the proof asked after the click may differ by kind", async ({ page }) => {
  test.setTimeout(120_000);
  await openSecurity(page);

  // The kind decides the proof (a code or the key itself), and that comes after the click.
  const rows = page.locator('[data-testid="factor-row"]');
  const totpRow = rows.filter({ hasText: "Phone" }).first();
  const keyRow = rows.filter({ hasText: "YubiKey" }).first();

  await totpRow.getByTestId("factor-remove").click();
  await expect(totpRow.getByTestId("factor-remove-code"), "an authenticator app asks for a code, in the row")
    .toBeVisible({ timeout: 10_000 });
  // Leave that state before using the other row.
  await totpRow.getByRole("button", { name: /cancel|キャンセル/i }).click();
  await expect(totpRow.getByTestId("factor-remove-code")).toHaveCount(0, { timeout: 10_000 });

  await keyRow.getByTestId("factor-remove").click();
  await expect(keyRow.getByTestId("factor-remove-code"), "a passkey has no code input")
    .toHaveCount(0);
});

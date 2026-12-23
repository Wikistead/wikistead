import { test, expect } from "@playwright/test";
import { sleep } from "../helpers";

// The sign-in screen. The auth callback redirects failures to /login?error=<kind>. The /login route renders
// the card and shows the error, so a denied or seat-full sign-in is not silent. `access` stays vague (no
// enumeration). This covers the screen and error wiring without a full round trip with an IdP.

test("/login renders the branded sign-in card with a sign-in button", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByTestId("login-card")).toBeVisible();
  await expect(page.getByTestId("login-brand")).toBeVisible();
  await expect(page.getByTestId("login-signin")).toBeVisible();
  // no error banner without an ?error query
  await expect(page.getByTestId("login-error")).toHaveCount(0);
});

test("/login?error=access shows a generic error", async ({ page }) => {
  await page.goto("/login?error=access");
  await sleep(200);
  const err = page.getByTestId("login-error");
  await expect(err).toBeVisible();
  // Generic: it does not name the account or the reason.
  await expect(err).not.toContainText(/not found|no such|unknown user/i);
});

// Clicking sign-in navigates to /auth/login, so the button shows a spinner and the buttons lock. The
// navigation is held so the spinner can be observed.
test("clicking sign-in shows a spinner and disables the button", async ({ page }) => {
  // Answer /auth/login with 204, which leaves the current document in place. Match /auth/login exactly:
  // a "**/auth/login**" glob would also catch /auth/login-options and break the screen.
  await page.route(/\/auth\/login(?:\?.*)?$/, (route) => route.fulfill({ status: 204, body: "" }));
  await page.goto("/login");
  const btn = page.getByTestId("login-signin");
  await expect(btn).toBeVisible();
  await expect(page.getByTestId("login-spinner")).toHaveCount(0); // no spinner before the click
  await btn.click();
  await expect(page.getByTestId("login-spinner")).toBeVisible(); // spinner appears (rendered before the nav)
  await expect(btn).toBeDisabled(); // the button locks so it can't be re-triggered
});

test("/login?error=seat_full shows the seat-limit message", async ({ page }) => {
  await page.goto("/login?error=access");
  await sleep(150);
  const vague = (await page.getByTestId("login-error").textContent()) ?? "";
  await page.goto("/login?error=seat_full");
  await sleep(150);
  const seat = (await page.getByTestId("login-error").textContent()) ?? "";
  expect(seat.length).toBeGreaterThan(0);
  expect(seat).not.toBe(vague); // seat-full is a distinct, specific message
});

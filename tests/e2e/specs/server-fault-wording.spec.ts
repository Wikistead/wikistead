import { test, expect } from "@playwright/test";

// When the server answers 500, the sign-in screen must not say the email and password are wrong, which
// would send users to password reset during an outage. A unit test covers the predicate and this checks the
// sentence shown.
test("a 500 does not blame the user's password", async ({ page }) => {
  test.setTimeout(60_000);
  // Install the route before the screen loads, or it races the submit.
  await page.route("**/auth/local/login", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) }));

  await page.goto("/login/recovery");
  await expect(page.getByTestId("login-local")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("login-local-identifier").fill("someone@example.test");
  await page.getByTestId("login-local-password").fill("whatever-1234");
  await page.getByTestId("login-local-submit").click();

  const err = page.getByTestId("login-local-error");
  await expect(err, "the screen said nothing at all").toBeVisible({ timeout: 20_000 });
  const text = (await err.textContent()) ?? "";
  // Check that the credential sentence is absent and the outage sentence is present, using the wording
  // from the locale files.
  expect(text, `a 500 still blamed the credentials: ${text}`).not.toMatch(/メールアドレスとパスワード|email address and password/);
  expect(text, `a 500 did not say the service is at fault: ${text}`).toMatch(/問題が起きて|wrong on our side/);
});

test("a 401 still says the credentials are wrong", async ({ page }) => {
  // Guards against showing the outage message for every error.
  test.setTimeout(60_000);
  await page.route("**/auth/local/login", (route) =>
    route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "no" }) }));

  await page.goto("/login/recovery");
  await expect(page.getByTestId("login-local")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("login-local-identifier").fill("someone@example.test");
  await page.getByTestId("login-local-password").fill("whatever-1234");
  await page.getByTestId("login-local-submit").click();

  const err = page.getByTestId("login-local-error");
  await expect(err).toBeVisible({ timeout: 20_000 });
  const text = (await err.textContent()) ?? "";
  expect(text, `a 401 stopped naming the credentials: ${text}`).toMatch(/メールアドレスとパスワード|email address and password/);
});

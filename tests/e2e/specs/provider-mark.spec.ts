import { test, expect } from "@playwright/test";

// A connection with a preset shows its provider's mark and one without a preset shows none.
test("the sign-in button carries its provider's mark, and only when it has a preset", async ({ page }) => {
  test.setTimeout(120_000);
  await page.route("**/auth/login-options", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      // One preset connection and one without.
      body: JSON.stringify({
        methods: ["oidc"],
        connections: [
          { id: "c-google", kind: "oidc", label: null, brand: "google" },
          { id: "c-custom", kind: "oidc", label: "Acme SSO", brand: null },
        ],
      }),
    }));
  // `/login` is the screen. `/auth/login` starts the OIDC redirect and leaves the app.
  await page.goto("/login");
  await expect(page.getByTestId("login-signin")).toBeVisible({ timeout: 15_000 });

  // The primary (preset) button has a mark.
  await expect(page.getByTestId("login-signin").locator("svg"), "a preset connection carries its mark").toHaveCount(1);
  await expect(page.getByTestId("login-signin")).toContainText(/Google/i);

  // The one without a preset is text only (still a full button).
  const custom = page.getByTestId("login-conn-c-custom");
  await expect(custom).toBeVisible();
  await expect(custom).toContainText("Acme SSO");
  await expect(custom.locator("svg"), "no preset, no mark — a generic glyph would be decoration pretending to identify").toHaveCount(0);

  // No separate social-login block.
  await expect(page.locator("[data-testid^=login-social]"), "no separate social block").toHaveCount(0);
});

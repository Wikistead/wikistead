import { test, expect } from "@playwright/test";

// With the dev token, no cookie shows a DEV badge. After a real OIDC login the session wins and the
// badge is gone.
test("the DEV badge shows for the dev token and hides after a real login", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("user-avatar")).toBeVisible();
  await expect(page.getByTestId("dev-mode-badge")).toBeVisible();

  // Real login through the same-origin proxy.
  await page.goto("/auth/login");
  await page.waitForURL((u) => !u.pathname.startsWith("/auth/"), { timeout: 15_000 });
  const sess = (await page.context().cookies()).find((c) => c.name === "wks_sess");
  expect(sess, "session cookie set after login").toBeTruthy();

  await page.goto("/");
  await expect(page.getByTestId("user-avatar")).toBeVisible();
  await expect(page.getByTestId("dev-mode-badge")).toBeHidden();
});

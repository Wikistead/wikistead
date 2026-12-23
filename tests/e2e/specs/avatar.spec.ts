import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// The header user menu trigger shows an avatar. dev-user has no picture, so it falls back to initials.
test("the header shows a user avatar with initials fallback (no picture)", async ({ page }) => {
  await openDemo(page);
  const avatar = page.getByTestId("user-avatar");
  await expect(avatar).toBeVisible();

  await expect(avatar).toHaveText(/^DE$/);
  expect(await avatar.locator("img").count()).toBe(0);
  // the avatar still opens the menu
  await page.getByTestId("user-menu").click();
  await expect(page.getByTestId("user-menu-content")).toBeVisible();
});

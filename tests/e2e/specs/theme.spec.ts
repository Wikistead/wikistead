import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// The personal theme sets <html data-theme> and persists per user.
test("switching the personal theme to dark persists across reload and can switch back to light", async ({ page }) => {
  await openDemo(page);
  await page.getByTestId("user-menu").click();
  await page.getByTestId("user-menu-theme").click();
  await page.getByTestId("user-menu-theme-dark").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.reload();
  await page.waitForSelector("[data-testid=sidebar]");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.getByTestId("user-menu").click();
  await page.getByTestId("user-menu-theme").click();
  await page.getByTestId("user-menu-theme-light").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

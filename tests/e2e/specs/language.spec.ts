import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// The language switcher is in the account menu and the choice persists across reloads (localStorage).
// Each test gets a fresh context, so the default is English (browser locale en-US).
test("account-menu language switcher toggles the UI to Japanese and persists across reload", async ({ page }) => {
  await openDemo(page);
  // Default English. The Edit control is icon-only, so check its accessible label.
  await expect(page.getByTestId("edit-toggle")).toHaveAttribute("aria-label", "Edit");

  // Switch to Japanese from the account menu.
  await page.getByTestId("user-menu").click();
  await page.getByTestId("user-menu-language").click();
  await page.getByTestId("user-menu-language-ja").click();
  await expect(page.getByTestId("edit-toggle")).toHaveAttribute("aria-label", "編集");
  // <html lang> follows the choice.
  await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe("ja");

  // Persists across a reload.
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await expect(page.getByTestId("edit-toggle")).toHaveAttribute("aria-label", "編集");
});

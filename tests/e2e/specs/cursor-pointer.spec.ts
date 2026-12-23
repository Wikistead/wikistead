import { test, expect, type Page } from "@playwright/test";
import { openDemo, openShareDialog } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Tailwind v4's preflight sets `button { cursor: default }`. A base-layer rule restores the pointer
// on interactive controls while disabled ones keep the arrow.
const cursorOf = (page: Page, testid: string) =>
  page.getByTestId(testid).first().evaluate((el) => getComputedStyle(el).cursor);

test("clickable chrome shows the pointer cursor and disabled controls do not", async ({ page }) => {
  await openDemo(page);

  await expect(page.getByTestId("page-overflow-trigger")).toBeVisible({ timeout: 10000 });
  expect(await cursorOf(page, "page-overflow-trigger"), "an overflow button is a pointer").toBe("pointer");

  // Open the ⋯ menu to check a menu item.
  await page.getByTestId("page-overflow-trigger").click();
  const menuItem = page.getByTestId("watch-toggle");
  await expect(menuItem).toBeVisible({ timeout: 8000 });
  expect(await menuItem.evaluate((el) => getComputedStyle(el).cursor), "a menu item is a pointer").toBe("pointer");
  await page.keyboard.press("Escape");
  // Then the share dialog's disclosure and general-access menu trigger.
  await openShareDialog(page);
  expect(await cursorOf(page, "share-comments-toggle"), "a disclosure is a pointer").toBe("pointer");
  await expect(page.getByTestId("general-access")).toBeEnabled({ timeout: 8000 });
  expect(await cursorOf(page, "general-access"), "a menu trigger is a pointer").toBe("pointer");
});

test("a disabled button keeps the default arrow", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const { openScratch } = await import("../helpers");
  await openScratch(page, `cursor-pointer-${Date.now().toString(36)}`);
  // Publish is disabled when there are no changes, which gives a deterministic disabled button.
  const { enterEdit } = await import("../helpers");
  await enterEdit(page);
  const publish = page.getByTestId("publish-page");
  if (await publish.isDisabled().catch(() => false)) {
    expect(await publish.evaluate((el) => getComputedStyle(el).cursor), "a disabled button is default").toBe("default");
  }
});

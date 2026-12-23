import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// The fence settings button names its shortcut, and the panel closes on an outside click only.
async function seedFence(page: Page) {
  await openScratch(page, `fence-dismiss-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```ts\nconst a = 1\n```\n\nbelow\n");
  await sleep(600);
}
const openViaMenu = async (page: Page) => {
  await page.getByText("const a = 1", { exact: true }).click({ button: "right" });
  await expect(page.getByTestId("ctx-item-codesettings")).toBeVisible({ timeout: 8000 });
  await page.getByTestId("ctx-item-codesettings").click();
  await expect(page.getByTestId("fence-settings-panel")).toBeVisible({ timeout: 8000 });
};

test("the settings button names its keyboard shortcut", async ({ page }) => {
  await seedFence(page);
  const btn = page.locator(".cm-lp-code-settings-btn").first();
  await expect(btn).toBeVisible();
  const label = `${await btn.getAttribute("aria-label")} ${await btn.getAttribute("title")}`;
  expect(label, "label names the shortcut").toContain("Alt");
  expect(label).toMatch(/↵|Enter/);
});

test("an outside click closes the panel and an inside click does not", async ({ page }) => {
  await seedFence(page);
  await openViaMenu(page);

  // A click on the panel's own control must not close it.
  await page.getByTestId("macro-setting-title").click();
  await sleep(300);
  await expect(page.getByTestId("fence-settings-panel"), "still open after inside click").toBeVisible();

  await page.getByText("below", { exact: true }).click();
  await expect(page.getByTestId("fence-settings-panel"), "closed by outside click").toHaveCount(0, { timeout: 5000 });

  await openViaMenu(page);
  await page.getByTestId("fence-settings-close").click();
  await expect(page.getByTestId("fence-settings-panel")).toHaveCount(0, { timeout: 5000 });
});

import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Vim ex commands: `:q` leaves edit mode, `:w` publishes and stays, `:wq` publishes and leaves.
async function toNormalMode(page: import("@playwright/test").Page) {
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
}

test("vim :q leaves edit mode (back to the rendered view)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vim-q");
  await enterEdit(page);
  expect(await page.getByTestId("edit-toggle").count()).toBe(0);

  await toNormalMode(page);
  await page.keyboard.type(":q");
  await page.keyboard.press("Enter");

  await expect(page.getByTestId("edit-toggle")).toBeVisible();
});

test("vim :w publishes but stays in the editor (does not return to view)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vim-w-stays");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("publish me via :w");
  await sleep(300);

  await toNormalMode(page);
  await page.keyboard.type(":w");
  await page.keyboard.press("Enter");

  await expect(page.getByText(/^Published$|^反映しました$/)).toBeVisible({ timeout: 10_000 });

  await sleep(500);
  expect(await page.getByTestId("edit-toggle").count()).toBe(0);
  await expect(page.locator("[data-pane=preview] .cm-content")).toHaveAttribute("contenteditable", "true");

  // The editor was not remounted: a further edit still lands. After :w vim is in normal mode, so `A`
  // enters insert mode at end of line.
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("A");
  await page.keyboard.type(" - still live");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-pane=preview] .cm-content")).toContainText("publish me via :w - still live");
});

test("vim :wq publishes and leaves edit mode (back to the rendered view)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vim-wq");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("publish me via :wq");
  await sleep(300);

  await toNormalMode(page);
  await page.keyboard.type(":wq");
  await page.keyboard.press("Enter");

  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("[data-pane=preview] .cm-content")).toContainText("publish me via :wq");
});

import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Ctrl+Alt+V toggles the editor's vim keymap for the session. The vim-toggle button's aria-pressed shows
// the state.
test("Ctrl+Alt+V toggles vim from the keyboard", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "km-shortcut");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");

  const toggle = page.getByTestId("vim-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  await page.keyboard.press("Control+Alt+v");
  await sleep(80);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  await page.keyboard.press("Control+Alt+v");
  await sleep(80);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
});

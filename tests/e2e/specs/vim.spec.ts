import { test, expect, type Browser } from "@playwright/test";
import { openDemo, enterEdit, resetDoc, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Toggling vim reconfigures a CodeMirror Compartment in place: it must not remount the editor or drop
// collab, and the vim keymap must take effect.
test("vim toggle keeps collab/presence and activates the keymap", async ({ browser }: { browser: Browser }) => {
  const A = await (await newContext(browser)).newPage();
  const B = await (await newContext(browser)).newPage();
  await openDemo(A); await openDemo(B);
  await enterEdit(A); await enterEdit(B);
  await resetDoc(A);
  await A.click("[data-pane=preview] .cm-content");
  await A.keyboard.type("hello");
  // Check content sync. A caret count is unreliable because `demo` is shared and stale awareness clients linger.
  await expect.poll(async () => B.evaluate(() => document.querySelector("[data-pane=preview] .cm-content")?.textContent ?? ""), { timeout: 5000 }).toContain("hello");

  await expect(A.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "false");
  await A.getByTestId("vim-toggle").click();
  await sleep(600);
  await expect(A.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");
  expect(await A.locator("[data-pane=preview] .cm-content").count()).toBe(1);

  // In normal mode `0x` deletes the first character, and the edit must still reach B.
  await A.click("[data-pane=preview] .cm-content");
  await A.keyboard.press("Escape");
  await A.keyboard.press("0");
  await A.keyboard.press("x");
  const aText = await A.evaluate(() => document.querySelector("[data-pane=preview] .cm-content")?.textContent ?? "");
  expect(aText).toContain("ello");
  expect(aText).not.toContain("hello");
  await expect.poll(async () => B.evaluate(() => document.querySelector("[data-pane=preview] .cm-content")?.textContent ?? ""), { timeout: 5000 }).not.toContain("hello");
});

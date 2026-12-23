import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Hide-marks (WYSIWYG) is stored on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// WYSIWYG suppresses only the automatic caret-in reveal. Explicit entry (Ctrl+Enter or ✎) still opens
// a block for editing, and Esc restores it.
test("in WYSIWYG only Ctrl+Enter opens a details block for editing and Esc restores it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "wys-explicit-entry");
  await enterEdit(page);
  // An open details block adds a nested `.cm-content` with a testid, so select the outer one.
  await page.click("[data-pane=preview] .cm-content:not([data-testid])");
  await page.keyboard.insertText(":::details[More]\nhidden body\n:::\n\nafter\n");
  await sleep(400);
  await enterHideMarks(page);
  await sleep(400);

  const bar = page.getByTestId("details-summary-bar");
  await expect(bar).toBeVisible();
  let raw = await page.locator("[data-pane=preview] .cm-content:not([data-testid])").innerText();
  expect(raw).not.toContain(":::details");

  await page.click("[data-pane=preview] .cm-content:not([data-testid])");
  await page.keyboard.press("Control+Home");         
  await sleep(300);
  raw = await page.locator("[data-pane=preview] .cm-content:not([data-testid])").innerText();
  expect(raw).not.toContain(":::details");
  await expect(page.getByTestId("details-summary-bar")).toBeVisible();

  // The edit panel never shows raw `:::`.
  await page.keyboard.press("Control+Enter");
  await sleep(400);
  await expect(page.getByTestId("details-editui")).toBeVisible({ timeout: 5000 });
  raw = await page.locator("[data-pane=preview] .cm-content:not([data-testid])").innerText();
  expect(raw, "no raw fences while editing").not.toContain(":::details");
  await expect(page.getByTestId("details-summary-bar")).toHaveCount(0);

  await page.keyboard.press("Escape");
  await sleep(400);
  raw = await page.locator("[data-pane=preview] .cm-content:not([data-testid])").innerText();
  expect(raw).not.toContain(":::details");
  await expect(page.getByTestId("details-summary-bar")).toBeVisible();
});

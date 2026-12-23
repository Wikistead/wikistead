import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// WYSIWYG is the hide-marks setting, stored on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// WYSIWYG never reveals the callout syntax, so the rendered panel needs its own edit button that
// opens the callout editor.
test("the WYSIWYG callout panel has an edit button", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "wys-callout");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::warning\nwatch out\n:::\n\nbelow\n");
  await sleep(400);
  await enterHideMarks(page);
  await sleep(400);
  // rendered as a panel
  const panel = page.locator("[data-pane=preview] .cm-lp-callout-panel").first();
  await expect(panel).toBeVisible();
  const raw = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(raw).not.toContain(":::warning");
  await panel.hover();
  const edit = page.getByTestId("callout-panel-edit");
  await expect(edit).toBeVisible();
  await edit.click();
  await sleep(300);
  await expect(page.getByTestId("callout-edit-type")).toBeVisible();
});

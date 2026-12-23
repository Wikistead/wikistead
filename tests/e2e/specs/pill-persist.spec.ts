import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// On a reveal-on-cursor macro (callout, mermaid, ...) the Ctrl+↵ pill stays visible for the whole reveal,
// not only with the caret on the head line: it keys off .cm-lp-macro-raw, not .cm-lp-macro-raw-head.
test("the entry pill stays visible while the caret is on a body line of the reveal", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `pill-persist-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::warning\nbody line one\nbody line two\n:::\n\nbelow\n");
  await sleep(400);

  // Click into the rendered callout body: the ::: lines reveal with the caret on a body line.
  await page.getByText("body line one").click();
  await sleep(400);
  const raw = page.locator("[data-pane=preview] .cm-lp-macro-raw");
  await expect(raw).toHaveCount(1, { timeout: 5000 }); // revealed
  await page.mouse.move(2, 2); // move the pointer away so hover does not show the pill
  await sleep(300);

  const pill = page.locator("[data-pane=preview] .cm-lp-macro-richui-raw").first();
  const onBody = Number(await pill.evaluate((el) => getComputedStyle(el).opacity));
  expect(onBody, `pill visible with the caret on a body line (opacity ${onBody})`).toBeGreaterThan(0.5);

  // Move down within the body and the pill stays.
  await page.keyboard.press("ArrowDown");
  await sleep(300);
  const onBody2 = Number(await pill.evaluate((el) => getComputedStyle(el).opacity));
  expect(onBody2, "still visible on the next body line").toBeGreaterThan(0.5);

  // Leaving the block ends the reveal and hides the pill.
  await page.getByText("below", { exact: true }).click();
  await sleep(500);
  await expect(page.locator("[data-pane=preview] .cm-lp-macro-raw")).toHaveCount(0, { timeout: 5000 });
});

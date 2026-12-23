import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Each column or tab has a hover `×` that removes that item (any item, including ones before the last),
// and a trailing `＋` adds one. Each is one Y.Text edit.
async function columnsDoc(page: any) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\nAAA\n:::\n:::column\nBBB\n:::\n::::\n\nbot\n");
  await sleep(700);
}
const cols = (page: any) => page.locator("[data-pane=preview] [data-testid=macro-columns] .cm-lp-column");

test("a per-item × removes that column and a trailing ＋ adds one", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const errs: string[] = []; page.on("pageerror", (e) => errs.push(String(e)));
  await openScratch(page, "layout-struct"); await enterEdit(page);
  await columnsDoc(page);
  await page.getByText("bot").click(); await sleep(200); // caret out so the widget renders
  await expect(cols(page)).toHaveCount(2);

  // Remove the first column with its ×; the second (BBB) remains.
  const removes = page.locator("[data-pane=preview] [data-testid=layout-remove-column]");
  await expect(removes).toHaveCount(2);
  await removes.nth(0).click({ force: true }); await sleep(300);
  await page.getByText("bot").click(); await sleep(200);
  await expect(cols(page)).toHaveCount(1);
  await expect(cols(page).first()).toContainText("BBB");
  await expect(cols(page).first()).not.toContainText("AAA");

  // Add with the trailing ＋: back to 2 columns.
  await page.locator("[data-pane=preview] [data-testid=macro-columns]").hover(); await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=layout-add-column]").click({ force: true }); await sleep(300);
  await page.getByText("bot").click(); await sleep(200);
  await expect(cols(page)).toHaveCount(2);
  expect(errs, errs.join(" | ")).toHaveLength(0);
});

// Clicking ＋ does not scroll the editor: addLayoutItem does not use `scrollIntoView`, which would jump to
// the outer caret at the top.
test("adding a column via ＋ does not scroll the editor to the top", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 900, height: 500 } })).newPage();
  await openScratch(page, "layout-struct-scroll"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  const filler = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
  await page.keyboard.insertText(`${filler}\n\n::::columns\n:::column\nAAA\n:::\n:::column\nBBB\n:::\n::::\n\nbot\n`);
  await sleep(700);
  await page.getByText("bot").click(); await sleep(200); // caret out so the widget renders
  await page.keyboard.press("Control+Home"); await sleep(150); // put the outer caret at the top
  await page.locator("[data-pane=preview] [data-testid=macro-columns]").scrollIntoViewIfNeeded(); await sleep(250);
  const scroller = page.locator("[data-pane=preview] .cm-scroller").first();
  const before = await scroller.evaluate((el) => el.scrollTop);
  expect(before, "the columns should be scrolled well below the fold").toBeGreaterThan(100);
  await page.locator("[data-pane=preview] [data-testid=layout-add-column]").click({ force: true }); await sleep(350);
  const after = await scroller.evaluate((el) => el.scrollTop);
  expect(after, `scrollTop must not jump toward the top on ＋ (was ${before}, now ${after})`).toBeGreaterThan(before - 60);
});

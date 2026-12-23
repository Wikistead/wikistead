import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const ranges = (p: import("@playwright/test").Page) => p.evaluate(() => (window as any).__lpRanges as { from: number; to: number }[]);

// Vim blockwise visual (Ctrl+V) needs allowMultipleSelections, which minimalSetup omits. Without it
// the per-line ranges collapse to the caret line.
test("Ctrl+V blockwise visual makes a multi-range rectangle while v stays single-range", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "blockwise");
  await enterEdit(page);
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");

  await page.keyboard.press("i");
  await page.keyboard.type("aaaa\nbbbb\ncccc\ndddd");
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg0");

  // Extend down 3 lines and right 1 column.
  await page.keyboard.press("Control+v");
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.keyboard.press("l");
  await sleep(200);
  const block = await ranges(page);
  expect(block.length, "blockwise visual spans one range per line").toBeGreaterThanOrEqual(4);
  // Each range covers the column span on its line.
  expect(block.every((r) => r.to > r.from)).toBe(true);

  // Charwise `v` stays one contiguous range.
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg0");
  await page.keyboard.press("v");
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await sleep(200);
  const char = await ranges(page);
  expect(char.length, "charwise v stays one range").toBe(1);
});

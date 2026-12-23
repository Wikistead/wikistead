import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Links in table cells: rendered cell links are styled as links, and a URL pasted into an editing cell
// renders an <a>. The copy side is unit-tested in link-copy.test.
test("a link inside a rendered table cell is styled as a link (cm-lp-link)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-link-style");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| A | B |\n| --- | --- |\n| [docs](https://ex.test/d) | 2 |\n\nbelow\n");
  await sleep(500);
  // The cell's anchor has cm-lp-link, so the theme's colour and underline apply.
  const anchor = page.locator("[data-pane=preview] table.cm-lp-table a.cm-lp-link").first();
  await expect(anchor).toBeVisible();
  await expect(anchor).toHaveText("docs");
  const deco = await anchor.evaluate((a) => getComputedStyle(a).textDecorationLine);
  expect(deco).toContain("underline");
});

test("pasting a URL into an editing cell shows an <a> immediately", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-paste-link");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| A | B |\n| --- | --- |\n| 1 | 2 |\n\nbelow\n");
  await sleep(300);
  await page.locator("[data-pane=preview] table.cm-lp-table").click();
  await sleep(150);
  await page.keyboard.press("Control+Enter");
  await expect(page.getByTestId("table-edit")).toBeVisible();
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await sleep(100);
  await page.evaluate(() => navigator.clipboard.writeText("https://ex.test/z"));
  await page.keyboard.press("Control+v");
  await sleep(250);
  // The editing cell shows an <a>. The literal [https://…](https://…) text must not appear.
  await expect(cell.locator("a")).toHaveAttribute("href", "https://ex.test/z");
});

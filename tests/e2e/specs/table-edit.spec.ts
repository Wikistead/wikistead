import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const tableCount = (p: Page) => p.locator("[data-pane=preview] table.cm-lp-table").count();
const hrCount = (p: Page) => p.locator("[data-pane=preview] .cm-lp-hr").count();
const text = (p: Page) => p.locator("[data-pane=preview] .cm-content").innerText();
const head = (p: Page) => p.evaluate(() => (window as Window & { __lpHeadLine?: number }).__lpHeadLine);

// A rendered block stays editable as source: the caret visits its lines one at a time and it re-renders
// on leave. Arrows and vim behave the same (tables, horizontal rules).

// Build: A0 / blank / table(3-5) / blank / B0 / B1 / B2(9). Caret ends on line 9.
async function buildTable(page: Page) {
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["A0", "", "| H | I |", "| --- | --- |", "| a | b |", "", "B0", "B1"]) {
    await page.keyboard.type(l);
    await page.keyboard.press("Enter");
  }
  await page.keyboard.type("B2");
  await sleep(300);
}

test("arrows traverse a table's source line-by-line without skipping", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tbl-arrow");
  await enterEdit(page);
  await buildTable(page);
  await expect.poll(() => tableCount(page), { timeout: 4000 }).toBe(1); // rendered (caret far)

  const heads: (number | undefined)[] = [];
  const revealed: number[] = [];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("ArrowUp");
    await sleep(110);
    heads.push(await head(page));
    revealed.push(await tableCount(page));
  }
  // Every line in order, with no jump over the collapsed table.
  expect(heads).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
  // Revealed only while the caret is on rows 3-5.
  expect(revealed).toEqual([1, 1, 1, 0, 0, 0, 1, 1]);
});

test("vim k traverses a table's source line-by-line without skipping", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tbl-vim");
  await enterEdit(page);
  await buildTable(page);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content"); // the toggle button took focus
  await page.keyboard.press("Escape"); // normal mode
  await page.keyboard.type("G"); // last line
  await sleep(200);

  const heads: (number | undefined)[] = [];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("k");
    await sleep(110);
    heads.push(await head(page));
  }
  expect(heads).toEqual([8, 7, 6, 5, 4, 3, 2, 1]); // one line per k
});

// Plain caret entry shows raw Markdown. Ctrl+Enter must still open the grid editor under vim,
// or vim users could not reach it.
test("vim Ctrl+Enter opens the table editor while plain entry stays raw", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tbl-vim-richui");
  await enterEdit(page);
  await buildTable(page);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  const richUI = () => page.locator("[data-pane=preview] .cm-lp-table-merged, [data-pane=preview] td[contenteditable], [data-pane=preview] th[contenteditable]").count();

  // gg then down onto a table row: raw, no grid editor.
  await page.keyboard.type("gg");
  await sleep(120);
  for (let i = 0; i < 3; i++) { await page.keyboard.press("j"); await sleep(90); }
  expect(await richUI(), "plain caret entry stays raw").toBe(0);

  await page.keyboard.press("Control+Enter");
  await sleep(400);
  expect(await richUI(), "Ctrl+Enter opens the table editor under vim").toBeGreaterThanOrEqual(1);
});

test("vim gg/G jumps land correctly rather than at the table edge, then j/k step row-by-row", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tbl-jump");
  await enterEdit(page);
  await buildTable(page); // A0 / blank / table(3-5) / blank / B0 / B1 / B2(9)
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");

  // gg must reach line 1. A redirect to a table edge is the bug.
  await page.keyboard.type("gg");
  await sleep(200);
  expect(await head(page)).toBe(1);

  // j steps through the table rows and out.
  const down: (number | undefined)[] = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("j");
    await sleep(110);
    down.push(await head(page));
  }
  expect(down).toEqual([2, 3, 4, 5, 6, 7]); // including each table row
});

test("table source is editable in place, and re-renders on leave", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tbl-edit");
  await enterEdit(page);
  await buildTable(page);
  await expect.poll(() => tableCount(page), { timeout: 4000 }).toBe(1);

  // Move up to the header row, then insert inside the first cell to keep the table valid.
  for (let i = 0; i < 8 && (await head(page)) !== 3; i++) {
    await page.keyboard.press("ArrowUp");
    await sleep(110);
  }
  expect(await head(page)).toBe(3);
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("X");
  await sleep(200);
  expect(await text(page)).toContain("XH");

  // leave → re-renders
  for (let i = 0; i < 10 && (await tableCount(page)) === 0; i++) {
    await page.keyboard.press("ArrowDown");
    await sleep(110);
  }
  await expect.poll(() => tableCount(page), { timeout: 4000 }).toBe(1);
});

test("a horizontal rule shows when the caret is away and raw *** shows when it is on the line", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "hr-edit");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["top", "", "***", "", "p1", "p2"]) {
    await page.keyboard.type(l);
    await page.keyboard.press("Enter");
  }
  await page.keyboard.type("p3");
  await sleep(300);
  // caret far below → the rule renders, the glyph is hidden
  expect(await hrCount(page)).toBe(1);
  expect(await text(page)).not.toContain("***");

  // arrow up onto the rule line (line 3) → raw *** revealed and the rule is gone
  for (let i = 0; i < 8 && (await head(page)) !== 3; i++) {
    await page.keyboard.press("ArrowUp");
    await sleep(110);
  }
  expect(await head(page)).toBe(3);
  expect(await text(page)).toContain("***");
  expect(await hrCount(page)).toBe(0); // the rule is gone while its source is shown

  // move away → the rule comes back, glyph hidden again
  await page.keyboard.press("ArrowUp");
  await sleep(150);
  expect(await hrCount(page)).toBe(1);
  expect(await text(page)).not.toContain("***");
});

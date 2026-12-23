import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Keyboard table editing: Ctrl+Enter focuses the grid, hjkl/arrows/Tab move (a merged cell is one
// stop), i/a/Enter edit, and Escape returns to the document with the caret on the table.

const VIEW = `(() => { const c = document.querySelector("[data-pane=preview] .cm-content"); return c.cmTile?.view ?? document.querySelector("[data-pane=preview] .cm-editor").cmView?.view; })()`;
const doc = (p: Page) => p.evaluate(`${VIEW}.state.doc.toString()`) as Promise<string>;
const head = (p: Page) => p.evaluate(`${VIEW}.state.selection.main.head`) as Promise<number>;
const selectedCells = (p: Page) =>
  p.evaluate(() => Array.from(document.querySelectorAll("[data-pane=preview] [data-testid=table-edit] .cm-lp-cell-sel")).map((el) => (el as HTMLElement).dataset.cellkey));
const gridHasFocus = (p: Page) => p.evaluate(() => !!document.activeElement?.closest("[data-testid=table-edit]"));

const TABLE = [
  ":::table",
  "<table>",
  '<tr><th colspan="2">Head AB</th><th>Head C</th></tr>',
  "<tr><td>needle one</td><td>cell b1</td><td>cell c1</td></tr>",
  "<tr><td>cell a2</td><td>cell b2</td><td>cell c2</td></tr>",
  "<tr><td>cell a3</td><td>cell b3</td><td>cell c3</td></tr>",
  "</table>",
  ":::",
].join("\n");
const PIPE = "| p | q |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |";
const BODY = `top\n\n${TABLE}\n\nbetween\n\n${PIPE}\n\nbot\n`;

async function setup(browser: import("@playwright/test").Browser, label: string, vim: boolean) {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `table-keys-${label}-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate(`(() => { const v = ${VIEW}; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(BODY)} } }); })()`);
  await sleep(900);
  if (vim) {
    await page.getByTestId("vim-toggle").click();
    await sleep(300);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.press("Escape");
    await page.keyboard.type("gg");
    await sleep(150);
    await page.keyboard.press("j"); await sleep(150);
    await page.keyboard.press("j"); await sleep(250); // on the :::table atom
  } else {
    await page.evaluate(`(() => { const v = ${VIEW}; v.dispatch({ selection: { anchor: ${BODY.indexOf(":::table")} } }); v.focus(); })()`);
    await sleep(250);
  }
  return page;
}

test("with vim, Ctrl+Enter focuses the first cell and hjkl and Tab move", async ({ browser }) => {
  const page = await setup(browser, "nav", true);
  const tableFrom = BODY.indexOf(":::table");
  expect(await head(page), "the caret is on the table atom").toBe(tableFrom);
  await page.keyboard.press("Control+Enter"); await sleep(500);
  await expect(page.locator("[data-pane=preview] [data-testid=table-edit]")).toBeVisible();
  expect(await gridHasFocus(page), "the grid has the keyboard").toBe(true);
  expect(await selectedCells(page)).toEqual(["0,0"]);

  const steps: [string, string][] = [
    ["l", "0,2"], // the merged header (0,0)-(0,1) is one stop
    ["j", "1,2"],
    ["h", "1,1"],
    ["h", "1,0"],
    ["h", "1,0"], // left edge: stays
    ["k", "0,0"], // up into the merged header
    ["Tab", "0,2"],
    ["Tab", "1,0"],
    ["Shift+Tab", "0,2"],
    ["ArrowDown", "1,2"],
    ["ArrowLeft", "1,1"],
  ];
  for (const [key, cell] of steps) {
    await page.keyboard.press(key); await sleep(120);
    expect(await selectedCells(page), `after ${key}`).toEqual([cell]);
    expect(await gridHasFocus(page), `still in the grid after ${key}`).toBe(true);
  }
  expect(await doc(page), "moving between cells edits nothing").toBe(BODY);
});

test("with vim, i and a edit cells and Escape returns to the table", async ({ browser }) => {
  const page = await setup(browser, "edit", true);
  const tableFrom = BODY.indexOf(":::table");
  await page.keyboard.press("Control+Enter"); await sleep(500);
  await page.keyboard.press("j"); await sleep(120); // (1,0) "needle one"
  await page.keyboard.press("i"); await sleep(150);
  await page.keyboard.type("X"); await sleep(100);
  await page.keyboard.press("Enter"); await sleep(400);
  let now = await doc(page);
  expect(now).toContain("<td>Xneedle one</td>"); // i: typed at the start of the cell
  expect(await gridHasFocus(page), "the grid kept the keyboard after the commit").toBe(true);
  expect(await selectedCells(page)).toEqual(["1,0"]);

  await page.keyboard.press("l"); await sleep(120); // (1,1) "cell b1"
  await page.keyboard.press("a"); await sleep(150);
  await page.keyboard.type("Y"); await sleep(100);
  await page.keyboard.press("Escape"); await sleep(250); // Escape in a cell discards the typing
  expect(await doc(page)).toBe(now);
  expect(await gridHasFocus(page)).toBe(true);
  await page.keyboard.press("a"); await sleep(150);
  await page.keyboard.type("Y"); await sleep(100);
  await page.keyboard.press("Enter"); await sleep(400);
  now = await doc(page);
  expect(now).toContain("<td>cell b1Y</td>"); // a: typed at the end of the cell

  // letters that are not grid commands are never cell text
  await page.keyboard.press("x"); await page.keyboard.press("z"); await sleep(200);
  expect(await doc(page)).toBe(now);

  await page.keyboard.press("Escape"); await sleep(400);
  expect(await page.locator("[data-pane=preview] [data-testid=table-edit]").count(), "the grid closed").toBe(0);
  expect(await head(page), "the caret is on the table").toBe(tableFrom);
  expect(await page.locator("[data-pane=preview] .cm-lp-atom-sel").count(), "the ring is on the table").toBe(1);
  // nothing leaked outside the table
  const outside = (s: string) => s.slice(0, s.indexOf(":::table")) + s.slice(s.indexOf("</table>\n:::") + "</table>\n:::".length);
  expect(outside(await doc(page))).toBe(outside(BODY));
  // and vim works on the document again: j steps off the table
  await page.keyboard.press("j"); await sleep(200);
  expect(await page.locator("[data-pane=preview] .cm-lp-atom-sel").count()).toBe(0);
});

test("without vim, arrows and Tab move and typing overwrites a cell", async ({ browser }) => {
  const page = await setup(browser, "plain", false);
  await page.keyboard.press("Control+Enter"); await sleep(500);
  expect(await gridHasFocus(page)).toBe(true);
  expect(await selectedCells(page)).toEqual(["0,0"]);
  await page.keyboard.press("ArrowDown"); await sleep(100);
  await page.keyboard.press("Tab"); await sleep(100);
  expect(await selectedCells(page)).toEqual(["1,1"]);
  await page.keyboard.type("Q"); await sleep(100);
  await page.keyboard.press("Enter"); await sleep(400);
  expect(await doc(page)).toContain("<td>Q</td>");
  expect(await gridHasFocus(page)).toBe(true);
  await page.keyboard.press("Escape"); await sleep(400);
  expect(await page.locator("[data-pane=preview] [data-testid=table-edit]").count()).toBe(0);
});

test("with vim, a GFM table is keyboard-editable too", async ({ browser }) => {
  const page = await setup(browser, "pipe", true);
  // walk down with j from the :::table onto the GFM table's header line (it reveals its source there)
  const pipeFrom = BODY.indexOf("| p |");
  for (let i = 0; i < 10 && (await head(page)) !== pipeFrom; i++) { await page.keyboard.press("j"); await sleep(120); }
  expect(await head(page), "the caret is on the GFM table header").toBe(pipeFrom);
  await page.keyboard.press("Control+Enter"); await sleep(500);
  expect(await gridHasFocus(page)).toBe(true);
  expect(await selectedCells(page)).toEqual(["0,0"]);
  await page.keyboard.press("j"); await page.keyboard.press("l"); await sleep(150); // (1,1) "2"
  await page.keyboard.press("i"); await sleep(150);
  await page.keyboard.type("Z"); await sleep(100);
  await page.keyboard.press("Enter"); await sleep(400);
  const now = await doc(page);
  expect(now).toMatch(/\|\s*Z2\s*\|/);
  expect(now.slice(now.indexOf("bot"))).toBe("bot\n"); // nothing typed into the document below the table
  expect(await gridHasFocus(page)).toBe(true);
});

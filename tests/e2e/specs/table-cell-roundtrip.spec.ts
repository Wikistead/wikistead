import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Typing in a table cell must not cost the cell its mention, blocked link, math or image. Real keys in
// a real contenteditable, because the browser decides what happens to the elements around the caret.

const MENTION = "[@Alice](/members/11111111-2222-4333-8444-555555555555)";
const IMAGE = "![alt](wks-attachment:fake-id)";

async function openEditor(page: Page, table: string[]) {
  await openScratch(page, "cell-roundtrip");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText([...table, "", "below"].join("\n"));
  await sleep(300);
  await page.locator("[data-pane=preview] table.cm-lp-table").click();
  await sleep(150);
  await page.keyboard.press("Control+Enter");
  await expect(page.getByTestId("table-edit")).toBeVisible();
}

const cellAt = (page: Page, n: number) => page.getByTestId("table-edit").locator("td").nth(n);

async function source(page: Page): Promise<string> {
  await page.keyboard.press("Escape"); // leave the table editor
  await sleep(200);
  await page.getByTestId("displaymode-source").click();
  await sleep(250);
  return page.locator("[data-pane=preview] .cm-content").innerText();
}

test("typing beside a mention, a blocked link or math keeps its source", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openEditor(page, ["| A | B |", "| --- | --- |", `| ask ${MENTION} | b |`, "| [run](javascript:x) | $x^2$ |"]);

  await expect(cellAt(page, 0).locator(".cm-lp-mention")).toHaveText("@Alice");
  await cellAt(page, 0).dblclick({ position: { x: 5, y: 5 } });
  await page.keyboard.press("End");
  await page.keyboard.type(" now");
  await page.keyboard.press("Home");
  await page.keyboard.type("please ");
  await page.keyboard.press("Enter");
  await sleep(200);

  for (const n of [2, 3]) {
    await cellAt(page, n).dblclick({ position: { x: 5, y: 5 } });
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await page.keyboard.press("Enter");
    await sleep(200);
  }

  const src = await source(page);
  expect(src).toContain(`| please ask ${MENTION} now | b |`);
  expect(src).toContain("| [run](javascript:x)! | $x^2$! |");
});

test("Backspace after a mention deletes it whole", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openEditor(page, ["| A |", "| --- |", `| x ${MENTION} |`]);
  await cellAt(page, 0).dblclick({ position: { x: 5, y: 5 } });
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await expect(cellAt(page, 0).locator(".cm-lp-mention")).toHaveCount(0);
  await page.keyboard.type("y");
  await page.keyboard.press("Enter");
  await sleep(200);
  expect(await source(page)).toContain("| x y |");
});

test("typing beside an image keeps the image", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openEditor(page, ["| A |", "| --- |", `| see ${IMAGE} |`]);
  await cellAt(page, 0).dblclick({ position: { x: 5, y: 5 } });
  await page.keyboard.press("End");
  await page.keyboard.type(" here");
  await page.keyboard.press("Enter");
  await sleep(200);
  expect(await source(page)).toContain(`| see ${IMAGE} here |`);
});

test("entering a cell and leaving it changes nothing in the source", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const row = `|ask ${MENTION}|b|`;
  await openEditor(page, ["|A|B|", "|:---:|---|", row]);
  await cellAt(page, 0).dblclick({ position: { x: 5, y: 5 } });
  await expect(cellAt(page, 0)).toHaveAttribute("contenteditable", "true");
  await page.keyboard.press("Enter");
  await sleep(200);
  await expect(cellAt(page, 0)).not.toHaveAttribute("contenteditable", "true");
  // and by clicking away
  await cellAt(page, 0).dblclick({ position: { x: 5, y: 5 } });
  await cellAt(page, 1).click();
  await sleep(200);
  await expect(cellAt(page, 0)).not.toHaveAttribute("contenteditable", "true");
  await cellAt(page, 1).click();
  const src = await source(page);
  expect(src).toContain("|:---:|---|");
  expect(src).toContain(row);
});

test("editing one cell keeps the pipes and align of the others", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openEditor(page, ["op | price", "--- | ---:", "`a \\| b` | 10", "x | y"]);
  await expect(page.getByTestId("table-edit").locator("tr")).toHaveCount(3);
  await cellAt(page, 2).dblclick({ position: { x: 5, y: 5 } });
  await page.keyboard.press("End");
  await page.keyboard.type("|z");
  await page.keyboard.press("Enter");
  await sleep(200);
  await expect(page.getByTestId("table-edit").locator("tr").nth(2).locator("td")).toHaveCount(2);
  await expect(cellAt(page, 1)).toHaveCSS("text-align", "right");
  expect(await source(page)).toContain(["| op | price |", "| --- | ---: |", "| `a \\| b` | 10 |", "| x\\|z | y |"].join("\n"));
});

test("<br> in a cell is a line break and survives an edit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openEditor(page, ["| A | B |", "| --- | --- |", `| ${MENTION}<br/>two | b |`]);
  await expect(cellAt(page, 0).locator("br")).toHaveCount(1);
  await expect(cellAt(page, 0)).not.toContainText("<br");
  await cellAt(page, 0).dblclick({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End"); // the end of the first line, after the mention
  await page.keyboard.type(" one");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("three");
  await page.keyboard.press("Enter");
  await sleep(200);
  await expect(cellAt(page, 0).locator("br")).toHaveCount(2);
  expect(await source(page)).toContain(`| ${MENTION} one<br>two<br>three | b |`);
});

test("a table with HTML the grid can't hold opens as source", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const html = '<table><tr><th>a</th><td><strong>b</strong> <a href="https://example.com">link</a></td></tr></table>';
  await openScratch(page, "cell-roundtrip-html");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText([":::table", html, ":::", "", "below"].join("\n"));
  await sleep(300);
  await page.locator("[data-pane=preview] [data-testid=macro-table]").click();
  await sleep(150);
  await page.keyboard.press("Control+Enter");
  await sleep(300);
  await expect(page.getByTestId("table-edit")).toHaveCount(0);
  await expect(page.locator("[data-pane=preview] .cm-content")).toContainText("<strong>b</strong>");
  expect(await source(page)).toContain(html);
});

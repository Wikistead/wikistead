import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Editing table cells in place. Enter commits the cell straight to the doc, Shift+Enter adds a <br>
// (promoting the table to :::table), and Escape leaves the editor.
async function openTableInline(page: any) {
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["| A | B |", "| --- | --- |", "| 1 | 2 |", "", "below"]) { await page.keyboard.type(l); await page.keyboard.press("Enter"); }
  await sleep(250);
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter"); // opens the table editor
  // mounted inside .cm-content (no modal)
  await expect(page.getByTestId("table-edit")).toBeVisible();
  expect(await page.getByTestId("macro-modal").count()).toBe(0);
}

test("double-click a cell → type → Enter commits the new text to the doc (stays a pipe table)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "celledit");
  await enterEdit(page);
  await openTableInline(page);

  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await page.keyboard.press("Shift+Home");
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter"); // commit
  await sleep(200);
  await page.keyboard.press("Escape"); // back to the static render
  await sleep(200);

  // still a plain pipe table
  await expect(page.locator("[data-pane=preview] [data-testid=macro-table]")).toHaveCount(0);
  const tbl = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(tbl).toBeVisible();
  await expect(tbl.locator("td").first()).toHaveText("hello");
});

// Spreadsheet behaviour: typing on a selected cell replaces it, Enter/F2 edits the existing text.
test("typing on a selected cell overwrites it and Enter edits the existing text", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-overwrite");
  await enterEdit(page);
  await openTableInline(page);

  // a single click selects, and typing then replaces "1"
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.click();
  await sleep(120);
  await page.keyboard.type("Z");
  await sleep(120);
  await expect(page.getByTestId("table-edit").locator("td.cm-lp-cell-editing")).toHaveText("Z");
  await page.keyboard.press("Enter");
  await sleep(200);
  await page.keyboard.press("Escape");
  await sleep(200);
  await expect(page.locator("[data-pane=preview] table.cm-lp-table").locator("td").first()).toHaveText("Z");

  // Enter on a selected cell appends to the existing text
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter");
  await expect(page.getByTestId("table-edit")).toBeVisible();
  await page.getByTestId("table-edit").locator("td").first().click();
  await sleep(120);
  await page.keyboard.press("Enter");
  await sleep(120);
  await page.keyboard.type("9");
  await page.keyboard.press("Enter");
  await sleep(200);
  await page.keyboard.press("Escape");
  await sleep(200);
  await expect(page.locator("[data-pane=preview] table.cm-lp-table").locator("td").first()).toHaveText("Z9");
});

test("Shift+Enter inserts an in-cell newline → promotes to :::table with a <br>", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cellnewline");
  await enterEdit(page);
  await openTableInline(page);

  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await page.keyboard.press("Shift+Home");
  await page.keyboard.type("x");
  await page.keyboard.press("Shift+Enter"); // in-cell newline
  await page.keyboard.type("y");
  await page.keyboard.press("Enter");
  await sleep(200);
  await page.keyboard.press("Escape");
  await sleep(200);

  // a newline cannot be written in a pipe table, so it becomes :::table HTML
  const macroTable = page.locator("[data-pane=preview] [data-testid=macro-table]");
  await expect(macroTable).toBeVisible();
  expect(await macroTable.locator("td br").count()).toBeGreaterThanOrEqual(1);
  await expect(macroTable.locator("td").first()).toContainText("x");
  await expect(macroTable.locator("td").first()).toContainText("y");
});

// Escape discards the cell's text and keeps the cell selected. A second Escape leaves the editor. The
// grid is unchanged, so nothing remounts and the discard has to reset the contenteditable DOM.
test("Escape while editing a cell discards the text and exits the cell edit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "celldiscard");
  await enterEdit(page);
  await openTableInline(page);

  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await page.keyboard.press("Shift+Home");
  await page.keyboard.type("DISCARDME");
  await page.keyboard.press("Escape"); // cancels the cell edit only
  await sleep(200);
  await expect(page.getByTestId("table-edit")).toBeVisible();
  const firstCell = page.getByTestId("table-edit").locator("td").first();
  await expect(firstCell).toHaveText("1");
  await expect(firstCell).not.toHaveAttribute("contenteditable", "true");

  await page.keyboard.press("Escape"); // leaves the editor
  await sleep(200);
  const tbl = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(tbl.locator("td").first()).toHaveText("1");
});

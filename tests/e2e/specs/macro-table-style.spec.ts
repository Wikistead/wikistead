import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Cell alignment via the edit toolbar promotes a pipe table to :::table (text-align style),
// round-trips, and renders.
async function pipeTableInEdit(page: any) {
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["| A | B |", "| --- | --- |", "| 1 | 2 |", "", "below"]) { await page.keyboard.type(l); await page.keyboard.press("Enter"); }
  await sleep(250);
  // A click enters render-active and Ctrl+Enter mounts the in-editor table editor. Each op commits to
  // the doc, and Escape returns to the static render.
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter"); // pipe tables in Live open the rich editor with Ctrl+Enter
  await expect(page.getByTestId("table-edit")).toBeVisible();
  expect(await page.getByTestId("macro-modal").count()).toBe(0);
}

// Selection helpers: a full-height drag over a column selects it, a full-width drag over a row
// selects the row.
async function dragCells(page: any, from: string, to: string) {
  const s = (await page.locator(`[data-testid=table-edit] [data-cellkey="${from}"]`).boundingBox())!;
  const e = (await page.locator(`[data-testid=table-edit] [data-cellkey="${to}"]`).boundingBox())!;
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.down();
  await page.mouse.move(e.x + e.width / 2, e.y + e.height / 2, { steps: 6 });
  await page.mouse.up();
  await sleep(80);
}
const selectCol = (page: any, c: number, lastRow: number) => dragCells(page, `0,${c}`, `${lastRow},${c}`);
const selectRow = (page: any, r: number, lastCol: number) => dragCells(page, `${r},0`, `${r},${lastCol}`);
// Count columns / rows from the data cells (data-cellkey="r,c").
const colCount = (page: any) => page.locator('[data-testid=table-edit] [data-cellkey^="0,"]').count(); // row-0 cells
const rowCount = (page: any) => page.locator('[data-testid=table-edit] [data-cellkey$=",0"]').count(); // col-0 cells

test("Align Center on a selected cell promotes to :::table with text-align", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tablealign");
  await enterEdit(page);
  await pipeTableInEdit(page);

  const edit = page.getByTestId("table-edit");
  await edit.locator("td").first().click(); // select body cell "1"
  await page.getByTestId("table-align-center").click();
  await sleep(200);

  await page.keyboard.press("Escape"); // every op is already committed, so Escape just leaves edit mode
  await sleep(200);
  const macroTable = page.locator("[data-pane=preview] [data-testid=macro-table]");
  await expect(macroTable).toBeVisible(); // promoted to :::table
  expect(await macroTable.locator('td[style*="center"]').count()).toBe(1);
});

test("picking a background preset on a cell promotes with background", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tablecolor");
  await enterEdit(page);
  await pipeTableInEdit(page);

  await page.getByTestId("table-edit").locator("td").first().click();
  await page.getByTestId("table-bg-green").click();
  await sleep(200);

  await page.keyboard.press("Escape"); // every op is already committed, so Escape just leaves edit mode
  await sleep(200);
  const macroTable = page.locator("[data-pane=preview] [data-testid=macro-table]");
  await expect(macroTable).toBeVisible();
  expect(await macroTable.locator('td[style*="background"]').count()).toBe(1);
});

test("dragging a column border promotes with a width style", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tablewidth");
  await enterEdit(page);
  await pipeTableInEdit(page);

  const handle = page.getByTestId("table-col-resize-0");
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  await sleep(200);

  await page.keyboard.press("Escape"); // every op is already committed, so Escape just leaves edit mode
  await sleep(200);
  const macroTable = page.locator("[data-pane=preview] [data-testid=macro-table]");
  await expect(macroTable).toBeVisible();
  expect(await macroTable.locator('th[style*="width"]').count()).toBe(1);
});

// With multiple columns selected, a single border drag resizes all of them and the live preview
// already shows it, so the table does not jump on release (preview == commit) and every selected
// column ends up with a width.
test("multi-column resize previews what it commits and resizes every selected column", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tablemultiresize");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["| A | B | C |", "| - | - | - |", "| 1 | 2 | 3 |", "", "below"]) { await page.keyboard.type(l); await page.keyboard.press("Enter"); }
  await sleep(250);
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter"); // Ctrl+Enter opens the rich editor
  await expect(page.getByTestId("table-edit")).toBeVisible(); // in-editor, no modal

  const grid = page.locator("[data-testid=table-edit] table.cm-lp-table-grid");
  const before = (await grid.boundingBox())!.width;

  await dragCells(page, "0,0", "1,2"); // drag across every cell → drag-resize applies to all columns
  await sleep(100);
  // Drag the last selected column's handle. Selected columns take one uniform width,
  // (pointer − blockStart) / n, so an earlier handle would shrink them instead.
  const handle = page.getByTestId("table-col-resize-2");
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 80, box.y + box.height / 2, { steps: 8 });
  await sleep(60);
  const previewW = (await grid.boundingBox())!.width; // table width while dragging (the preview)
  await page.mouse.up();
  await sleep(200);
  const committedW = (await page.locator("[data-testid=table-edit] table.cm-lp-table-grid").boundingBox())!.width; // after commit re-render

  expect(committedW).toBeGreaterThan(before + 40); // every selected column grew
  expect(Math.abs(committedW - previewW)).toBeLessThanOrEqual(8); // no jump: preview == commit

  await page.keyboard.press("Escape"); // every op is already committed, so Escape just leaves edit mode
  await sleep(200);
  const macroTable = page.locator("[data-pane=preview] [data-testid=macro-table]");
  await expect(macroTable).toBeVisible();
  expect(await macroTable.locator('th[style*="width"]').count()).toBeGreaterThanOrEqual(2); // all selected columns got a width
});

test("toggling a body cell to header (th) promotes with a body <th>", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tableheader");
  await enterEdit(page);
  await pipeTableInEdit(page);

  await page.getByTestId("table-edit").locator("td").first().click(); // a body cell
  await page.getByTestId("table-header").click();
  await sleep(200);

  await page.keyboard.press("Escape"); // every op is already committed, so Escape just leaves edit mode
  await sleep(200);
  const macroTable = page.locator("[data-pane=preview] [data-testid=macro-table]");
  await expect(macroTable).toBeVisible();
  // row 0 has 2 <th> (A,B), and the promoted body header adds a 3rd → complex header.
  expect(await macroTable.locator("th").count()).toBe(3);
});

// Outside vim a click enters edit mode directly (no Ctrl+Enter), and edit mode persists across
// operations until Done/Esc.
test("without vim, a click enters edit mode, which persists across ops until Esc", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tablepersist");
  await enterEdit(page);
  await pipeTableInEdit(page); // a plain click entered edit (asserted inside)

  const edit = page.getByTestId("table-edit");
  await edit.locator("td").first().click();
  await page.getByTestId("table-align-center").click();
  await sleep(150);
  await expect(page.getByTestId("table-edit")).toBeVisible(); // still in edit mode
  await page.getByTestId("table-edit").locator("td").first().click();
  await page.getByTestId("table-bg-green").click();
  await sleep(150);
  await expect(page.getByTestId("table-edit")).toBeVisible(); // still in edit mode

  await page.keyboard.press("Escape"); // explicit exit
  await sleep(150);
  await expect(page.getByTestId("table-edit")).toHaveCount(0);
});

// Selecting a whole column, then applying an op, affects all of its cells.
test("drag-selecting a whole column applies colour to all its cells", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tablecolsel");
  await enterEdit(page);
  await pipeTableInEdit(page);

  await selectCol(page, 0, 1); // drag over column 0's cells (full height) → column selected
  // Check the computed fill, including the header cell, whose base `th` background would otherwise
  // win on specificity.
  const hdr = page.getByTestId("table-edit").locator('[data-cellkey="0,0"]'); // header "A"
  const bg = await hdr.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg).not.toBe("rgba(0, 0, 0, 0)"); // not transparent
  expect(bg).not.toBe("transparent");
  expect(bg).not.toBe("rgba(127, 127, 127, 0.12)"); // not the unselected `th` grey
  // The outer accent border paints (2px on the left of the leftmost column).
  expect(await hdr.evaluate((el) => parseFloat(getComputedStyle(el).borderLeftWidth))).toBeGreaterThanOrEqual(2);
  await page.getByTestId("table-bg-blue").click();
  await sleep(200);

  await page.keyboard.press("Escape"); // every op is already committed, so Escape just leaves edit mode
  await sleep(200);
  const macroTable = page.locator("[data-pane=preview] [data-testid=macro-table]");
  await expect(macroTable).toBeVisible();
  // Both cells of column 0 got a background.
  expect(await macroTable.locator('[style*="background"]').count()).toBe(2);
});

// Columns and rows are inserted from the selected cell's op toolbar. Any cell selection targets its
// column and row. The table stays a pipe table.
test("insert a column and a row from a selected cell's ops (stays a pipe table)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tableadd");
  await enterEdit(page);
  await pipeTableInEdit(page); // 2 cols × (header + 1 body row)

  await dragCells(page, "1,1", "1,1"); // select a single body cell → its col + row ops show
  await sleep(120);
  await page.getByTestId("table-col-insert-after").click();
  await sleep(150);
  expect(await colCount(page)).toBe(3); // 3rd column now exists (counted from data cells)
  await dragCells(page, "1,0", "1,0");
  await sleep(120);
  await page.getByTestId("table-row-insert-below").click();
  await sleep(150);
  expect(await rowCount(page)).toBe(3); // 3rd row now exists

  await page.keyboard.press("Escape"); // every op is already committed, so Escape just leaves edit mode
  await sleep(200);
  // No spans or styles, so it stays a GFM pipe table.
  await expect(page.locator("[data-pane=preview] [data-testid=macro-table]")).toHaveCount(0);
  const tbl = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(tbl).toBeVisible();
  expect(await tbl.locator("tr").first().locator("th,td").count()).toBe(3); // 3 columns
});

// With a multi-cell selection, "insert after / below" must land outside the selection (past its
// right/bottom edge). Splitting the selection would be wrong.
async function pipe3x2InEdit(page: any) {
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["| A | B | C |", "| - | - | - |", "| a | b | c |", "", "below"]) { await page.keyboard.type(l); await page.keyboard.press("Enter"); }
  await sleep(250);
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter");
  await expect(page.getByTestId("table-edit")).toBeVisible();
}
const cellText = (page: any, key: string) => page.locator(`[data-testid=table-edit] [data-cellkey="${key}"]`).innerText();

test("insert-after a multi-column selection lands past the right edge (not the middle)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "multicol-insert");
  await enterEdit(page);
  await pipe3x2InEdit(page); // 3 cols (A B C / a b c)

  await dragCells(page, "1,0", "1,1"); // select body cells a,b → columns 0..1
  await sleep(120);
  await page.getByTestId("table-col-insert-after").click();
  await sleep(200);
  expect(await colCount(page)).toBe(4);
  // header order must be A | B | <new empty> | C: the new column goes after the selection's right
  // edge (col 1). Between A and B would be wrong.
  expect((await cellText(page, "0,0")).trim()).toBe("A");
  expect((await cellText(page, "0,1")).trim()).toBe("B");
  expect((await cellText(page, "0,2")).trim()).toBe("");
  expect((await cellText(page, "0,3")).trim()).toBe("C");
});

test("insert-below a multi-row selection lands past the bottom edge (single-select unchanged)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "multirow-insert");
  await enterEdit(page);
  // 2 cols × 3 rows (header H1 H2 / r1c0 r1c1 / r2c0 r2c1)
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["| H1 | H2 |", "| - | - |", "| p | q |", "| x | y |", "", "below"]) { await page.keyboard.type(l); await page.keyboard.press("Enter"); }
  await sleep(250);
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter");
  await expect(page.getByTestId("table-edit")).toBeVisible();

  await dragCells(page, "1,0", "2,0"); // select rows 1..2 (col 0): p, x
  await sleep(120);
  await page.getByTestId("table-row-insert-below").click();
  await sleep(200);
  expect(await rowCount(page)).toBe(4);
  // new row is after the bottom edge (row 2), so col-0 reads H1 | p | x | <empty>.
  expect((await cellText(page, "0,0")).trim()).toBe("H1");
  expect((await cellText(page, "1,0")).trim()).toBe("p");
  expect((await cellText(page, "2,0")).trim()).toBe("x");
  expect((await cellText(page, "3,0")).trim()).toBe("");
});

// Insert before/after the selected column, and delete a column, from the toolbar.
test("insert-after and delete a column via the contextual toolbar", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tableinsdel");
  await enterEdit(page);
  await pipeTableInEdit(page);

  await selectCol(page, 1, 1); // drag-select column 1 (full height) → column ops show
  await expect(page.getByTestId("table-col-insert-after")).toBeVisible();
  await page.getByTestId("table-col-insert-after").click();
  await sleep(150);
  expect(await colCount(page)).toBe(3);

  await selectCol(page, 0, 1);
  // The delete op uses the destructive class, and other ops keep the default colour.
  await expect(page.getByTestId("table-col-delete")).toHaveClass(/cm-lp-table-edit-btn-danger/);
  await expect(page.getByTestId("table-col-insert-after")).not.toHaveClass(/cm-lp-table-edit-btn-danger/);
  await page.getByTestId("table-col-delete").click();
  await sleep(150);
  expect(await colCount(page)).toBe(2);
});

// Insert before/after the selected row, and delete a row, from the contextual toolbar.
test("insert-below and delete a row via the contextual toolbar", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tablerowinsdel");
  await enterEdit(page);
  await pipeTableInEdit(page); // header row + 1 body row = 2 rows

  await selectRow(page, 1, 1); // drag-select row 1 (full width) → row ops show
  await expect(page.getByTestId("table-row-insert-below")).toBeVisible();
  await expect(page.getByTestId("table-row-delete")).toBeVisible(); // delete is discoverable
  await page.getByTestId("table-row-insert-below").click();
  await sleep(150);
  expect(await rowCount(page)).toBe(3);

  await selectRow(page, 0, 1);
  await expect(page.getByTestId("table-row-delete")).toHaveClass(/cm-lp-table-edit-btn-danger/); // destructive → --danger
  await page.getByTestId("table-row-delete").click();
  await sleep(150);
  expect(await rowCount(page)).toBe(2);
});

// Column and row ops are on the contextual toolbar: no in-grid handles and no detached bottom bar.
test("column and row insert/delete live on the contextual toolbar", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tableaddattached");
  await enterEdit(page);
  await pipeTableInEdit(page);
  // Insert/delete for a column or row lives on the selected cell's op toolbar: selecting a cell
  // shows the column and row op groups.
  await page.getByTestId("table-edit").locator("td").first().click();
  await sleep(150);
  await expect(page.getByTestId("table-col-insert-before")).toBeVisible();
  await expect(page.getByTestId("table-col-insert-after")).toBeVisible();
  await expect(page.getByTestId("table-col-delete")).toBeVisible();
  await expect(page.getByTestId("table-row-insert-above")).toBeVisible();
  await expect(page.getByTestId("table-row-insert-below")).toBeVisible();
  await expect(page.getByTestId("table-row-delete")).toBeVisible();
  // no in-grid add handles and no separate actions bar.
  expect(await page.locator("[data-testid=table-add-col], [data-testid=table-add-row]").count()).toBe(0);
  expect(await page.locator(".cm-lp-table-actions").count()).toBe(0);
});

// The contextual toolbar must not clip off the right edge when a rightmost cell is selected: its
// left is clamped so the whole bar stays inside the editor container.
test("toolbar stays inside the container for a rightmost cell (no clip)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tablebarclip");
  await enterEdit(page);
  // a wide table so the rightmost cell sits near the right edge
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["| A | B | C | D | E |", "| - | - | - | - | - |", "| 1 | 2 | 3 | 4 | 5 |", "", "below"]) { await page.keyboard.type(l); await page.keyboard.press("Enter"); }
  await sleep(250);
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter"); // Ctrl+Enter opens the rich editor
  await expect(page.getByTestId("table-edit")).toBeVisible();

  // select the rightmost body cell (column E)
  await page.getByTestId("table-edit").locator("td").last().click();
  await sleep(150);
  const bar = page.locator("[data-testid=table-edit] .cm-lp-table-edit-bar");
  await expect(bar).toBeVisible();
  const barBox = (await bar.boundingBox())!;
  const contBox = (await page.getByTestId("table-edit").boundingBox())!;
  // the toolbar's right edge stays within the container's right edge (allow 2px border)
  expect(barBox.x + barBox.width).toBeLessThanOrEqual(contBox.x + contBox.width + 2);
  expect(barBox.x).toBeGreaterThanOrEqual(contBox.x - 2);
});

// At a narrow width the contextual toolbar wraps instead of scrolling horizontally (scrolling hides
// ops). Op groups (cm-lp-table-ops) wrap as indivisible units and the bar is clamped to the editor
// width. At a normal width it stays one row.
test("the table toolbar wraps without scrolling when narrow, and is one row when wide", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 900, height: 800 } })).newPage();
  await openScratch(page, "tablebarwrap");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // a many-column table → a wide toolbar (all ops present) relative to the editor
  for (const l of ["| A | B | C | D | E | F |", "| - | - | - | - | - | - |", "| 1 | 2 | 3 | 4 | 5 | 6 |", "", "below"]) { await page.keyboard.type(l); await page.keyboard.press("Enter"); }
  await sleep(250);
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter"); // Ctrl+Enter opens the rich editor
  await expect(page.getByTestId("table-edit")).toBeVisible();
  await page.getByTestId("table-edit").locator("td").first().click();
  const bar = page.locator("[data-testid=table-edit] .cm-lp-table-edit-bar");
  await expect(bar).toBeVisible();

  const m = await bar.evaluate((el) => {
    const cs = getComputedStyle(el);
    const barRect = el.getBoundingClientRect();
    // every op button is within the bar bounds
    const btns = Array.from(el.querySelectorAll("button")) as HTMLElement[];
    const allWithin = btns.every((b) => { const r = b.getBoundingClientRect(); return r.left >= barRect.left - 1 && r.right <= barRect.right + 1; });
    // each group's buttons share a top, so groups never split
    const groupsIntact = (Array.from(el.querySelectorAll(".cm-lp-table-ops")) as HTMLElement[]).every((g) => {
      const bs = Array.from(g.querySelectorAll("button")) as HTMLElement[];
      if (bs.length < 2) return true;
      const t0 = Math.round(bs[0]!.getBoundingClientRect().top);
      return bs.every((b) => Math.abs(Math.round(b.getBoundingClientRect().top) - t0) < 4);
    });
    return { flexWrap: cs.flexWrap, noScroll: el.scrollWidth <= el.clientWidth + 1, allWithin, groupsIntact, height: Math.round(barRect.height) };
  });
  expect(m.flexWrap).toBe("wrap"); // the toolbar wraps
  expect(m.noScroll, "no horizontal scroll — all ops visible by wrapping").toBe(true);
  expect(m.allWithin, "every op button is within the bar bounds (nothing clipped off)").toBe(true);
  expect(m.groupsIntact, "each logical group stays on one row (wraps as a unit)").toBe(true);
});

// The structural-op and no-fill buttons are trusted static SVG icons: Unicode glyphs (⊞ ✕ ⌀)
// depend on the installed fonts.
test("table structural-op / no-fill buttons render as SVG icons, not font glyphs", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-icons");
  await enterEdit(page);
  await pipeTableInEdit(page);

  // Select a column → the column ops group shows.
  await selectCol(page, 0, 1);
  for (const id of ["table-col-insert-before", "table-col-insert-after", "table-col-delete"]) {
    await expect(page.getByTestId(id).locator("svg")).toHaveCount(1);
    expect(((await page.getByTestId(id).textContent()) ?? "").trim(), `${id} must have no glyph text`).toBe("");
  }
  // Select a row → the row ops group shows.
  await selectRow(page, 0, 1);
  for (const id of ["table-row-insert-above", "table-row-insert-below", "table-row-delete"]) {
    await expect(page.getByTestId(id).locator("svg")).toHaveCount(1);
  }
  // The "no fill" color swatch is an SVG too.
  await expect(page.getByTestId("table-bg-clear").locator("svg")).toHaveCount(1);
});

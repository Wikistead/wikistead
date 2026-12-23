import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Cell merge: a GFM pipe table, Ctrl+Enter, select cells, Merge promotes it to a :::table (HTML colspan).
// Unmerge on the :::table demotes it back to a pipe table.
test("merging promotes a pipe table to :::table and unmerging demotes it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tablemerge");
  await enterEdit(page);

  await page.click("[data-pane=preview] .cm-content");
  for (const line of ["| A | B |", "| --- | --- |", "| 1 | 2 |", "", "below"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(300);

  // The pipe table renders (not a :::table yet).
  await expect(page.locator("[data-pane=preview] table.cm-lp-table")).toBeVisible();
  expect(await page.locator("[data-pane=preview] [data-testid=macro-table]").count()).toBe(0);

  // Click, then Ctrl+Enter enters edit mode with the merge toolbar.
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter"); // a pipe table in Live opens its rich editor on Ctrl+Enter
  const edit = page.getByTestId("table-edit");
  await expect(edit).toBeVisible();

  // Drag-select the two body cells, then Merge.
  const c0 = (await edit.locator("td").nth(0).boundingBox())!;
  const c1 = (await edit.locator("td").nth(1).boundingBox())!;
  await page.mouse.move(c0.x + c0.width / 2, c0.y + c0.height / 2);
  await page.mouse.down();
  await page.mouse.move(c1.x + c1.width / 2, c1.y + c1.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.getByTestId("table-merge").click();
  await sleep(200);

  // Merge commits immediately (host.replaceSource). Escape exits edit mode, and the :::table renders with a
  // colspan=2 cell.
  await page.keyboard.press("Escape");
  await sleep(200);
  const macroTable = page.locator("[data-pane=preview] [data-testid=macro-table]");
  await expect(macroTable).toBeVisible();
  expect(await macroTable.locator('td[colspan="2"]').count()).toBe(1);

  // Demote: click the :::table, select the merged cell, Unmerge.
  await macroTable.click();
  await expect(page.getByTestId("table-edit")).toBeVisible();
  await page.getByTestId("table-edit").locator('td[colspan="2"]').click();
  await page.getByTestId("table-unmerge").click();
  await sleep(200);

  await page.keyboard.press("Escape"); // already committed, so Escape only exits edit mode
  await sleep(200);
  // No :::table remains. A plain pipe table renders.
  expect(await page.locator("[data-pane=preview] [data-testid=macro-table]").count()).toBe(0);
  await expect(page.locator("[data-pane=preview] table.cm-lp-table")).toBeVisible();
});

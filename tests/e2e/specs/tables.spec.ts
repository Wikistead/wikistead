import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// GFM tables in the live preview: rendering, revealing raw source, the rich-editor entry and inline
// markdown in cells. Uses scratch pages so presence carets do not linger on the shared demo doc.
test("a GFM table renders as HTML and the cursor reveals its markdown", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tables");
  await enterEdit(page);

  await page.click("[data-pane=preview] .cm-content");
  // The blank line stops the next paragraph becoming a table row, and leaves the caret far enough
  // below that the table is not revealed.
  for (const line of ["| Name | Age |", "| --- | --- |", "| Alice | 30 |", "", "below the table"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(400);

  const table = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(table).toBeVisible();
  await expect(table).toContainText("Name");
  await expect(table).toContainText("Alice");
  await expect(table.locator("th").first()).toContainText("Name");
  await expect(table.locator("td").first()).toContainText("Alice");

  // With vim on, moving the caret into the table reveals raw markdown (a click opens the editor).
  await page.getByTestId("vim-toggle").click();
  await expect(page.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.press("g");
  await page.keyboard.press("g"); // into the table
  await sleep(300);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("| Name | Age |");
});

// The rich-editor pill shows while the raw table source is revealed (never on the rendered table). It
// sits above the first raw row and needs no hover.
test("the rich-editor pill shows only while the table source is revealed", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-richui-raw");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| Name | Age |\n| --- | --- |\n| Alice | 30 |\n\nbelow\n");
  await sleep(400);
  // caret below the table: it renders and has no pill
  const table = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(table).toBeVisible();
  await expect(page.getByTestId("table-richui-enter")).toHaveCount(0);

  // clicking into the table reveals the source, and the pill appears
  await table.click();
  await sleep(250);
  const content = page.locator("[data-pane=preview] .cm-content");
  expect(await content.innerText()).toContain("| Name | Age |");
  const btn = page.getByTestId("table-richui-enter");
  await expect(btn).toHaveCount(1);
  // the explanation uses `data-tip` like other tooltips (no `title`)
  await expect(btn).toHaveAttribute("data-tip", /Ctrl\+Enter/);
  await expect(btn).toContainText("Ctrl+↵"); // key hint
  // visible without hover
  const opacityNoHover = Number(await btn.evaluate((el) => getComputedStyle(el).opacity));
  expect(opacityNoHover).toBeGreaterThan(0.4);
  // the pill floats above the first raw row without covering it
  const firstRaw = content.locator(".cm-line", { hasText: "| Name | Age |" }).first();
  const rowBox = (await firstRaw.boundingBox())!;
  const bb = (await btn.boundingBox())!;
  expect(bb.width).toBeGreaterThan(0);
  expect(bb.y).toBeLessThanOrEqual(rowBox.y + 2);
  expect(bb.x).toBeLessThanOrEqual(rowBox.x + rowBox.width);
  await btn.click();
  await expect(page.getByTestId("table-edit")).toBeVisible();
});

// A rendered pipe cell shows inline markdown instead of literal marks, and stays a pipe table.
// It is not promoted to :::table.
test("a pipe table cell renders inline markdown when not editing", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-inline-render");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| Name | Note |\n| --- | --- |\n| Alice | **bold** x ~~strike~~ |\n\nbelow\n");
  await sleep(400);
  const table = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(table).toBeVisible();
  await expect(table.locator("td strong")).toHaveText("bold");
  await expect(table.locator("td s")).toHaveText("strike");
  expect(await table.innerText()).not.toContain("**");
});

// Ctrl+Enter opens the rich editor, whose grid cells render inline markdown.
test("Ctrl+Enter opens the rich editor with rendered cell markdown", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-richui-render");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| H | Note |\n| - | - |\n| a | **bold** `code` [lnk](https://x.test) |\n\nbelow\n");
  await sleep(400);
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); // caret in: raw
  await sleep(150);
  await page.keyboard.press("Control+Enter");
  const grid = page.getByTestId("table-edit");
  await expect(grid).toBeVisible();
  await expect(grid.locator("td strong")).toHaveText("bold");
  await expect(grid.locator("td code")).toHaveText("code");
  await expect(grid.locator("td a")).toHaveText("lnk");
  expect(await grid.innerText()).not.toContain("**");
});

// Code and links also render in a rendered pipe table.
test("a rendered pipe table shows code and links", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-code-link");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| H | Note |\n| - | - |\n| a | `code` and [lnk](https://x.test) |\n\nbelow\n");
  await sleep(400);
  const table = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(table).toBeVisible();
  const bodyCell = table.locator("td").nth(1);
  await expect(bodyCell.locator("code")).toHaveText("code");
  await expect(bodyCell.locator("a")).toHaveText("lnk");
  await expect(bodyCell.locator("a")).toHaveAttribute("href", "https://x.test");

  // the rich editor grid renders them too
  await table.click();
  await sleep(150);
  await page.keyboard.press("Control+Enter");
  const grid = page.getByTestId("table-edit");
  await expect(grid).toBeVisible();
  await expect(grid.locator("td code").first()).toHaveText("code");
  await expect(grid.locator("td a").first()).toHaveText("lnk");
});

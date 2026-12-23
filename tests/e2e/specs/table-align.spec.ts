import { test, expect, type Page } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Block alignment via `:::table{align=…}`. Left is the default and writes no attribute. A GFM pipe
// table is promoted to `:::table` when centred or right-aligned.
const TABLE = ":::table\n<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>\n:::";

const srcText = async (p: Page) => {
  await p.getByTestId("displaymode-source").click();
  await sleep(250);
  return p.locator("[data-pane=preview] .cm-content").innerText();
};

test("right-click a :::table → Align right writes {align=right} and left drops it again", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-align");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`${TABLE}\n\nbelow\n`);
  await page.getByText("below", { exact: true }).click();
  await sleep(500);

  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await expect(wrap).toBeVisible();
  await expect(wrap).not.toHaveClass(/cm-lp-align-/); // left is the default, with no align class

  await wrap.click({ button: "right" });
  await expect(page.getByTestId("context-menu")).toBeVisible({ timeout: 5000 });
  await page.getByTestId("ctx-item-align-right").click();
  await expect(wrap).toHaveClass(/cm-lp-align-right/, { timeout: 8000 });

  // Check geometry as well as the class.
  const wrapBox = (await wrap.boundingBox())!;
  const tableBox = (await wrap.locator("table").first().boundingBox())!;
  expect(tableBox.x + tableBox.width).toBeGreaterThan(wrapBox.x + wrapBox.width * 0.6);

  // Back to left: the attribute is dropped and, with no spans, the block returns to plain pipes.
  await wrap.click({ button: "right" });
  await page.getByTestId("ctx-item-align-left").click();
  await sleep(600);
  await expect(page.locator("[data-pane=preview] .cm-lp-macro-wrap")).toHaveCount(0, { timeout: 8000 });
  const s = await srcText(page);
  expect(s).not.toContain("{align="); // left never writes an attribute
  expect(s).toMatch(/\|\s*A\s*\|\s*B\s*\|/);
});

test("Align center actually centres the table and writes the attribute", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-align-center");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`${TABLE}\n\nbelow\n`);
  await page.getByText("below", { exact: true }).click();
  await sleep(500);

  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await wrap.click({ button: "right" });
  await expect(page.getByTestId("context-menu")).toBeVisible({ timeout: 5000 });
  await page.getByTestId("ctx-item-align-center").click();
  await expect(wrap, "centre has its own class").toHaveClass(/cm-lp-align-center/, { timeout: 8000 });

  // The gaps on both sides of the table match.
  const wrapBox = (await wrap.boundingBox())!;
  const tableBox = (await wrap.locator("table").first().boundingBox())!;
  const leftGap = tableBox.x - wrapBox.x;
  const rightGap = wrapBox.x + wrapBox.width - (tableBox.x + tableBox.width);
  expect(leftGap, "table is not flush left").toBeGreaterThan(4);
  expect(Math.abs(leftGap - rightGap), `centred within a pixel or two (l=${leftGap} r=${rightGap})`).toBeLessThan(2);
  const s = await srcText(page);
  expect(s, "centre is not the default, so it is written").toContain("{align=center}");
});

// A pipe table has the same hover align control as `:::table`. Check it becomes visible, since it
// could be mounted but styled only for the macro wrapper.
test("a rendered pipe table shows the hover align segment and promotes on center", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-align-hover");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| A | B |\n| --- | --- |\n| 1 | 2 |\n\nbelow\n");
  await page.getByText("below", { exact: true }).click(); // caret out, so the table renders
  await sleep(600);

  const wrap = page.locator("[data-pane=preview] .cm-lp-table-wrap").first();
  await expect(wrap, "the pipe table renders as a widget").toBeVisible();
  const align = wrap.getByTestId("macro-align");
  await expect(align, "align control is mounted on the pipe table").toHaveCount(1);

  await wrap.hover();
  await expect(async () => {
    const op = await align.evaluate((el) => Number(getComputedStyle(el).opacity));
    expect(op).toBeGreaterThan(0.9);
  }).toPass({ timeout: 4000 });

  await wrap.getByTestId("macro-align-center").click();
  await sleep(600);
  const promoted = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await expect(promoted, "the promoted block renders as a centred :::table").toHaveClass(/cm-lp-align-center/, { timeout: 8000 });
  const s = await srcText(page);
  expect(s).toContain(":::table{align=center}");
});

// The whole-table align control stays visible while the grid editor is open. It is separate from the
// per-cell text-align buttons.
test("the whole-table align segment shows while the edit island is open", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-align-editing");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`${TABLE}\n\nbelow\n`);
  await page.getByText("below", { exact: true }).click();
  await sleep(500);

  // Clicking a body cell opens the editor.
  await page.locator("[data-pane=preview] .cm-lp-macro-wrap").first().locator("td").first().click();
  const island = page.getByTestId("table-edit");
  await expect(island).toBeVisible({ timeout: 8000 });

  const wrap = page.locator("[data-pane=preview] .cm-lp-table-edit").first();
  const align = wrap.getByTestId("macro-align");
  await expect(align, "align control is present while editing").toHaveCount(1);
  await wrap.hover();
  await expect(async () => {
    const op = await align.evaluate((el) => Number(getComputedStyle(el).opacity));
    expect(op).toBeGreaterThan(0.9);
  }).toPass({ timeout: 4000 });
  // The per-cell toolbar only appears on cell selection, so assert attached (visible would fail).
  await expect(wrap.getByTestId("macro-align")).toHaveAttribute("data-align", "left");
  await expect(page.getByTestId("table-align-left"), "per-cell align toolbar is separate").toBeAttached();
});

test("a GFM pipe table offers alignment and becomes :::table on centre", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-align-pipe");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| A | B |\n| --- | --- |\n| 1 | 2 |\n\nbelow\n");
  await page.getByText("below", { exact: true }).click();
  await sleep(600);

  const table = page.locator("[data-pane=preview] table").first();
  await expect(table).toBeVisible();
  await table.click({ button: "right" });
  await expect(page.getByTestId("context-menu"), "pipe tables get align entries").toBeVisible({ timeout: 5000 });
  await expect(page.getByTestId("ctx-item-align-center")).toBeVisible();
  await page.getByTestId("ctx-item-align-center").click();
  await sleep(600);

  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await expect(wrap, "the promoted block renders as a centred :::table").toHaveClass(/cm-lp-align-center/, { timeout: 8000 });
  let s = await srcText(page);
  expect(s).toContain(":::table{align=center}");
  expect(s).toContain("<table");

  // Back to left returns plain pipes.
  await page.getByTestId("displaymode-live").click();
  await sleep(400);
  await page.locator("[data-pane=preview] .cm-lp-macro-wrap").first().click({ button: "right" });
  await page.getByTestId("ctx-item-align-left").click();
  await sleep(600);
  s = await srcText(page);
  expect(s).not.toContain(":::table");
  expect(s).toMatch(/\|\s*A\s*\|\s*B\s*\|/);
});

test("a cell edit preserves the align attribute (the rewrite carries the fence)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-align-keep");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`:::table{align=right}\n<table><tr><th>H</th></tr><tr><td>x</td></tr></table>\n:::\n\nbelow\n`);
  await page.getByText("below", { exact: true }).click();
  await sleep(500);
  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await expect(wrap).toHaveClass(/cm-lp-align-right/);

  // Each cell commit rewrites the :::table source.
  await wrap.locator("td").first().click();
  await expect(page.getByTestId("table-edit")).toBeVisible({ timeout: 8000 });
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await page.keyboard.press("Shift+Home");
  await page.keyboard.type("edited");
  await page.keyboard.press("Enter");
  await sleep(300);
  await page.keyboard.press("Escape");
  await sleep(400);
  const s = await srcText(page);
  expect(s).toContain(":::table{align=right}"); // the cell edit kept the alignment
  expect(s).toContain("edited");
});

test("a nested :::table{align=right} aligns on the read/nested surface too (md-render path)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-align-nested");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`::::columns\n:::column\n:::table{align=right}\n<table><tr><td>n</td></tr></table>\n:::\n:::\n:::column\nplain\n:::\n::::\n\nbelow\n`);
  await page.getByText("below", { exact: true }).click();
  await sleep(700);
  // The class comes from a fixed enum, never free text.
  const nestedWrap = page.locator("[data-pane=preview] .cm-lp-column .cm-lp-align-right").first();
  await expect(nestedWrap).toBeVisible({ timeout: 8000 });
  await expect(nestedWrap.locator("table")).toBeVisible();
});

// Nested bodies are drawn by `renderMarkdownToDom` (also used for HTML export), a separate renderer
// from the editor surface.
test("a nested :::table{align=center} centres on the read surface (md-render path)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "table-align-center-nested");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`::::columns\n:::column\n:::table{align=center}\n<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>\n:::\n:::\n:::column\nplain\n:::\n::::\n\nbelow\n`);
  await page.getByText("below", { exact: true }).click();
  await sleep(700);

  const wrap = page.locator("[data-pane=preview] .cm-lp-column .cm-lp-align-center").first();
  await expect(wrap, "explicit centre gets the align class").toBeVisible({ timeout: 8000 });
  // The table must actually move.
  const wrapBox = (await wrap.boundingBox())!;
  const tableBox = (await wrap.locator("table").boundingBox())!;
  const leftGap = tableBox.x - wrapBox.x;
  const rightGap = wrapBox.x + wrapBox.width - (tableBox.x + tableBox.width);
  expect(leftGap, `centred table is not flush left (l=${leftGap} r=${rightGap})`).toBeGreaterThan(2);
  expect(Math.abs(leftGap - rightGap), `centred within a pixel or two (l=${leftGap} r=${rightGap})`).toBeLessThan(2);
});

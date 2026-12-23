import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// hide-marks is stored on the shared dev member, so reset it
test.afterEach(async () => { await setHideMarks(false); });

// Block interactions for nested macros in WYSIWYG. Needs a real browser for hit-testing
// and :has() hover suppression.

// A fence nested in a directive is found by a text scan, not only the syntax tree.
test("a nested mermaid fence has a hover ✎ in WYSIWYG", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await openScratch(page, "nested-fence-pencil");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::columns\n:::column\n```mermaid\ngraph TD\nA-->B\n```\n:::\n:::column\nplain\n:::\n::::\n\nbelow\n");
  await sleep(600);
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(600);

  const columns = page.locator("[data-pane=preview] [data-testid=macro-columns]").first();
  await expect(columns).toBeVisible();
  // the nested slot is tagged data-mac-name
  const slot = columns.locator("[data-mac-name=mermaid]").first();
  await expect(slot).toBeVisible();
  await slot.hover();
  await expect(columns.getByTestId("nested-macro-edit").first(), "nested mermaid has a hover ✎").toBeVisible();
  expect(errors, errors.join(" | ")).toHaveLength(0);
});

// Columns and tabs containers have no edit button of their own, so only the nested one shows.
test("hovering a nested slot suppresses the container ✎", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "inner-outer-pencil");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::columns\n:::column\n:::note\nhi\n:::\n:::\n:::column\nplain\n:::\n::::\n\nbelow\n");
  await sleep(500);
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(500);

  // the container's edit button would be in the widget wrap, a sibling of macro-columns
  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap:has([data-testid=macro-columns])").first();
  const slot = wrap.locator("[data-mac-pos]").first();
  await slot.hover();
  await sleep(150);
  const opacity = (loc: ReturnType<typeof wrap.getByTestId>) => loc.first().evaluate((el) => getComputedStyle(el).opacity);
  expect(Number(await opacity(wrap.getByTestId("nested-macro-edit")))).toBeGreaterThan(0);
  await expect(wrap.locator("> .cm-lp-macro-btnrow [data-testid=macro-edit]")).toHaveCount(0);
});

// A nested click re-renders the macro, and the active tab must survive.
test("a nested click keeps the active tab (no reset to tab 1)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tab-persist");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::tabs\n:::tab[One]\nplain one\n:::\n:::tab[Two]\n:::note\nin two\n:::\n:::\n::::\n\nbelow\n");
  await sleep(600);
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(600);

  const tabs = page.locator("[data-pane=preview] [data-testid=macro-tabs]").first();
  await expect(tabs).toBeVisible();
  const tabBtns = tabs.locator(".cm-lp-tab");
  await tabBtns.nth(1).click();
  await sleep(200);
  await expect(tabBtns.nth(1)).toHaveClass(/cm-lp-tab-active/);
  // clicking the nested callout re-renders
  await tabs.locator(".cm-lp-callout-panel").first().click();
  await sleep(300);
  await expect(tabBtns.nth(1), "tab 2 stays active after the nested click").toHaveClass(/cm-lp-tab-active/);
  await expect(tabBtns.nth(0)).not.toHaveClass(/cm-lp-tab-active/);
});

// The nested renderer needs the GFM Table extension.
test("a pipe table nested in columns renders as a <table>", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "nested-pipe-table");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::columns\n:::column\n| A | B |\n| - | - |\n| 1 | 2 |\n:::\n:::column\nplain\n:::\n::::\n\nbelow\n");
  await sleep(600);
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(600);

  const columns = page.locator("[data-pane=preview] [data-testid=macro-columns]").first();
  await expect(columns).toBeVisible();
  const table = columns.locator("table").first();
  await expect(table, "the nested pipe table renders as a real <table>").toBeVisible();
  await expect(table.locator("th")).toHaveCount(2);
  await expect(table.locator("tbody td")).toHaveCount(2);
});

// The slot island replaces the clicked cell in the same flex slot and the ＋ stays
// rendered, so the other column must not change width.
test("entering a column's island does not reflow the neighbouring column", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1100, height: 700 } })).newPage();
  await openScratch(page, "nested-callout-reflow"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\n:::warning\nhi there\n:::\n:::\n:::column\nBBB\n:::\n::::\n\nbot\n");
  await sleep(800);
  await page.getByText("bot", { exact: true }).click(); await sleep(300);
  const cols = page.locator("[data-pane=preview] [data-testid=macro-columns] .cm-lp-column");
  const before = await cols.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
  expect(before.length).toBe(2);
  // open the slot island
  await page.locator("[data-pane=preview] .cm-lp-callout-warning").first().click({ force: true }); await sleep(500);
  await expect(page.locator("[data-testid=slot-edit-island]"), "one click enters the slot island").toHaveCount(1);
  const state = await page.evaluate(() => {
    const other = document.querySelector("[data-pane=preview] [data-testid=macro-columns] .cm-lp-column") as HTMLElement | null;
    const island = document.querySelector("[data-testid=slot-edit-island]") as HTMLElement | null;
    const row = island?.closest(".cm-lp-columns") as HTMLElement | null;
    return {
      otherW: other ? Math.round(other.getBoundingClientRect().width) : null,
      islandRight: island ? Math.round(island.getBoundingClientRect().right) : null,
      rowRight: row ? Math.round(row.getBoundingClientRect().right) : null,
      plus: !!document.querySelector("[data-testid=layout-add-column]"),
    };
  });
  expect(state.plus, "the ＋ stays rendered while the island is open").toBe(true);
  expect(Math.abs((state.otherW ?? 0) - before[1]!), `the untouched column keeps its width (was ${before[1]}, now ${state.otherW})`).toBeLessThanOrEqual(2);
  expect(state.islandRight! <= state.rowRight! + 1, "the island stays inside the row").toBe(true);
});

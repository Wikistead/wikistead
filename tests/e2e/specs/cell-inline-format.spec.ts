import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The inline format toolbar in a table cell: link popover, per-line marks across <br>,
// toggling, and valid source after commit.
async function openRichUICell(page: any) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| A | B |\n| --- | --- |\n| 1 | 2 |\n\nbelow\n");
  await sleep(300);
  await page.locator("[data-pane=preview] table.cm-lp-table").click();
  await sleep(150);
  await page.keyboard.press("Control+Enter"); // enter the rich editor
  await expect(page.getByTestId("table-edit")).toBeVisible();
}
// the toolbar shows only for a non-collapsed selection inside the cell
async function selectCell(cell: any) {
  await cell.evaluate((el: HTMLElement) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    const s = window.getSelection()!;
    s.removeAllRanges();
    s.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });
}

test("cell Link toolbar opens a URL popover → inserts a real [text](url)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-link");
  await enterEdit(page);
  await openRichUICell(page);
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await sleep(100);
  await selectCell(cell);
  await sleep(150);
  await expect(page.getByTestId("cell-format-bar")).toBeVisible();
  await page.getByTestId("cell-format-link").click();
  await expect(page.getByTestId("cell-link-popover")).toBeVisible();
  await page.getByTestId("cell-link-url").fill("https://example.com/z");
  await page.keyboard.press("Enter");
  await sleep(200);
  await expect(cell.locator("a")).toHaveAttribute("href", "https://example.com/z");
  await expect(cell.locator("a")).toHaveText("1");
});

test("a mark across an in-cell <br> wraps each line", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-multiline");
  await enterEdit(page);
  await openRichUICell(page);
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await sleep(100);
  await selectCell(cell);
  await page.keyboard.type("one");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("two");
  await sleep(100);
  await selectCell(cell);
  await sleep(150);
  await expect(page.getByTestId("cell-format-bar")).toBeVisible();
  await page.getByTestId("cell-format-bold").click();
  await sleep(200);
  // one <strong> spanning the <br> would not round-trip to source
  await expect(cell.locator("strong")).toHaveCount(2);
  await expect(cell.locator("br")).toHaveCount(1);
});

// Pressing a format button again removes the mark. A mixed selection unifies on the first
// press and clears on the second.
test("bold toggles off on the second press with a body selection", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "body-toggle");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("hello world");
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
  await sleep(200);
  const bubble = page.getByTestId("format-bubble");
  await expect(bubble).toBeVisible();
  await bubble.locator("button", { hasText: "B" }).first().click();
  await sleep(200);
  let src = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(src).toContain("**hello** world");
  // the selection is kept, so B again removes the mark
  await expect(bubble).toBeVisible();
  await bubble.locator("button", { hasText: "B" }).first().click();
  await sleep(200);
  src = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(src).toContain("hello world");
  expect(src).not.toContain("**");
});

test("cell bold toggles on and off, and mixed selections unify first", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-toggle");
  await enterEdit(page);
  await openRichUICell(page);
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await sleep(100);
  await selectCell(cell);
  await sleep(150);
  await expect(page.getByTestId("cell-format-bar")).toBeVisible();
  await page.getByTestId("cell-format-bold").click();
  await sleep(150);
  await expect(cell.locator("strong")).toHaveCount(1);
  // applyCellMark re-selects the cell
  await page.getByTestId("cell-format-bold").click();
  await sleep(150);
  await expect(cell.locator("strong")).toHaveCount(0);
  // mixed: "1x" with only "1" bold
  await page.keyboard.press("ArrowRight"); // collapse to the end
  await page.keyboard.type("x");
  await selectCell(cell);
  await page.getByTestId("cell-format-bold").click();
  await sleep(120);
  const rInfo = await cell.evaluate((el: HTMLElement) => {
    // unbold only the first character
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const t = walker.nextNode() as Text;
    const r = document.createRange();
    r.setStart(t, 0); r.setEnd(t, 1);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    return t.nodeValue;
  });
  expect(rInfo).toBeTruthy();
  await page.getByTestId("cell-format-bold").click(); // splits, so the second stays bold
  await sleep(120);
  await expect(cell.locator("strong")).toHaveCount(1);
  await selectCell(cell);
  await page.getByTestId("cell-format-bold").click();
  await sleep(120);
  await expect(cell.locator("strong")).toHaveCount(1);
  await page.getByTestId("cell-format-bold").click();
  await sleep(120);
  await expect(cell.locator("strong")).toHaveCount(0);
});

// A toggle keeps the selection in place, so a second press removes the same sub-range.
test("cell sub-range toggle keeps the selection and reverses it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-toggle-sel");
  await enterEdit(page);
  await openRichUICell(page);
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await sleep(100);
  await selectCell(cell);
  await page.keyboard.type("abcdef");
  await sleep(80);
  // select "cd" inside the text node
  await cell.evaluate((el: HTMLElement) => {
    const t = Array.from(el.childNodes).find((n) => n.nodeType === Node.TEXT_NODE) as Text;
    const r = document.createRange(); r.setStart(t, 2); r.setEnd(t, 4);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await sleep(120);
  await page.getByTestId("cell-format-bold").click();
  await sleep(150);
  await expect(cell.locator("strong")).toHaveText("cd");
  // still exactly "cd" (the whole cell is not selected)
  const selText = await page.evaluate(() => window.getSelection()?.toString());
  expect(selText).toBe("cd");
  await page.getByTestId("cell-format-bold").click();
  await sleep(150);
  await expect(cell.locator("strong")).toHaveCount(0);
  await expect(cell).toHaveText("abcdef");
});

// Edge whitespace inside a mark would serialise to `**one **`, which CommonMark does not
// parse as emphasis, so check the committed static render.
test("bold with a trailing space commits to valid source", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-ws-trail");
  await enterEdit(page);
  await openRichUICell(page);
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await sleep(100);
  // bold "one " including the trailing space
  await cell.evaluate((el: HTMLElement) => { el.textContent = "one two"; });
  await cell.evaluate((el: HTMLElement) => {
    const t = el.firstChild as Text;
    const r = document.createRange(); r.setStart(t, 0); r.setEnd(t, 4);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await sleep(150);
  await page.getByTestId("cell-format-bold").click();
  await sleep(150);
  await page.keyboard.press("Enter"); // commit the cell
  await sleep(150);
  await page.keyboard.press("Escape"); // leave the editor
  await sleep(300);
  const tbl = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(tbl).toBeVisible();
  const firstCell = tbl.locator("td").first();
  await expect(firstCell.locator("strong")).toHaveText("one");
  await expect(firstCell).not.toContainText("**");
});

// The trailing space sits outside the mark, and that unmarked edge must not stop the
// second press from toggling bold off.
test("a trailing-space selection toggles bold off again", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-ws-toggle");
  await enterEdit(page);
  await openRichUICell(page);
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await sleep(100);
  await cell.evaluate((el: HTMLElement) => { el.textContent = "one two"; });
  await cell.evaluate((el: HTMLElement) => {
    const t = el.firstChild as Text;
    const r = document.createRange(); r.setStart(t, 0); r.setEnd(t, 4);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await sleep(150);
  await page.getByTestId("cell-format-bold").click();
  await sleep(150);
  await expect(cell.locator("strong")).toHaveCount(1);
  await page.getByTestId("cell-format-bold").click();
  await sleep(150);
  await expect(cell.locator("strong")).toHaveCount(0);
});

test("multi-line bold with a trailing space renders both lines bold", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cell-ws-multiline");
  await enterEdit(page);
  await openRichUICell(page);
  const cell = page.getByTestId("table-edit").locator("td").first();
  await cell.dblclick();
  await sleep(100);
  await cell.evaluate((el: HTMLElement) => { el.replaceChildren(document.createTextNode("one "), document.createElement("br"), document.createTextNode("two")); });
  await selectCell(cell);
  await sleep(150);
  await page.getByTestId("cell-format-bold").click();
  await sleep(150);
  await page.keyboard.press("Enter");
  await sleep(150);
  await page.keyboard.press("Escape");
  await sleep(300);
  const firstCell = page.locator("[data-pane=preview] table.cm-lp-table td").first();
  await expect(firstCell.locator("strong")).toHaveCount(2);
  await expect(firstCell).not.toContainText("**");
});

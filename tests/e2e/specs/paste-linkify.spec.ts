import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Pasting a URL in the body becomes a Markdown [url](url) link, and a dangerous scheme stays plain. Uses the
// real clipboard and Ctrl+V and checks the rendered result.

async function ctx(browser: any) {
  const c = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  return c.newPage();
}
async function realPaste(page: any, text: string) {
  await page.evaluate((t: string) => navigator.clipboard.writeText(t), text);
  await page.keyboard.press("Control+v");
  await sleep(300);
}
async function caretToTop(page: any) { // click line 1 ("anchor") to move the caret off the pasted line 2
  await page.locator("[data-pane=preview] .cm-line").first().click();
  await sleep(300);
}
const linkOf = (page: any) => page.evaluate(() => {
  const l = document.querySelector("[data-pane=preview] .cm-lp-link") as HTMLElement | null;
  return l ? { text: l.textContent, href: l.getAttribute("data-href") } : null;
});
const rawText = (page: any) => page.locator("[data-pane=preview] .cm-content").innerText();

test("pasting an http(s) URL inserts [url](url) that renders as a clickable link", async ({ browser }) => {
  const page = await ctx(browser);
  await openScratch(page, "paste-url");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("anchor\n"); // line 1, caret on line 2
  await realPaste(page, "https://example.com/x");
  expect(await rawText(page)).toContain("[https://example.com/x](https://example.com/x)"); // source stays Markdown
  await caretToTop(page);
  const link = await linkOf(page);
  expect(link?.href).toBe("https://example.com/x"); // rendered as a clickable link…
  expect(link?.text).toBe("https://example.com/x"); // showing the URL (not a blank link)
});

test("pasting a javascript URL does not linkify (stays plain text)", async ({ browser }) => {
  const page = await ctx(browser);
  await openScratch(page, "paste-js");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("anchor\n");
  await realPaste(page, "javascript:alert(1)");
  const text = await rawText(page);
  expect(text).toContain("javascript:alert(1)"); // present as plain text
  expect(text).not.toContain("](javascript:"); // but never as a link target
  await caretToTop(page);
  expect(await linkOf(page)).toBeNull(); // and no clickable link produced
});

test("selected text + pasted URL wraps the selection as the link anchor", async ({ browser }) => {
  const page = await ctx(browser);
  await openScratch(page, "paste-sel");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("anchor\n");
  await page.keyboard.type("my site");
  await page.keyboard.press("Shift+Home"); // select "my site" on line 2
  await realPaste(page, "https://example.com");
  expect(await rawText(page)).toContain("[my site](https://example.com)");
  await caretToTop(page);
  const link = await linkOf(page);
  expect(link?.text).toBe("my site");
  expect(link?.href).toBe("https://example.com");
});

// Ctrl+V is taken from vim only in insert mode. In normal and visual it stays vim's blockwise visual.
test("with vim, Ctrl+V linkifies in insert mode and does not paste in normal mode", async ({ browser }) => {
  const page = await ctx(browser);
  await openScratch(page, "paste-vim");
  await enterEdit(page);
  await page.getByTestId("vim-toggle").click();
  await expect(page.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");
  await page.click("[data-pane=preview] .cm-content");

  // Normal mode: Ctrl+V is blockwise visual and does not paste.
  await page.keyboard.press("Escape");
  await realPaste(page, "https://example.com/n");
  expect(await rawText(page)).not.toContain("example.com/n");
  await page.keyboard.press("Escape"); // leave any visual-block selection

  // Insert mode: Ctrl+V pastes and linkifies.
  await page.keyboard.press("i");
  await realPaste(page, "https://example.com/v");
  expect(await rawText(page)).toContain("[https://example.com/v](https://example.com/v)");
});

// The custom context menu's "paste" bypasses the browser paste event, so it calls the same linkify helper.
test("the context-menu paste linkifies a URL", async ({ browser }) => {
  const page = await ctx(browser);
  await openScratch(page, "paste-ctx");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate(() => navigator.clipboard.writeText("https://example.com/ctx"));
  await page.locator("[data-pane=preview] .cm-content").click({ button: "right" });
  await page.getByTestId("context-menu").waitFor({ timeout: 4000 });
  await page.getByTestId("ctx-item-paste").click();
  await sleep(400);
  expect(await rawText(page)).toContain("[https://example.com/ctx](https://example.com/ctx)");
});

// A URL pasted onto a selected table cell goes into the cell. The body handler would otherwise insert it
// at the table's atom boundary, so it steps aside when the table island has focus and the table starts
// editing the cell.
test("URL paste onto a selected cell lands in the cell, not the atom boundary", async ({ browser }) => {
  const page = await ctx(browser);
  await openScratch(page, "paste-cell");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| A | B |\n| --- | --- |\n| 1 | 2 |\n\nbelow\n");
  await sleep(300);
  await page.locator("[data-pane=preview] table.cm-lp-table").click();
  await sleep(150);
  await page.keyboard.press("Control+Enter"); // pipe x Live RichUI opt-in
  await expect(page.getByTestId("table-edit")).toBeVisible();

  const cell = page.getByTestId("table-edit").locator("td").first(); // body cell "1"
  await cell.click(); // single click = select (non-edit)
  await sleep(150);
  await page.evaluate(() => navigator.clipboard.writeText("https://example.com/cell"));
  await page.keyboard.press("Control+v");
  await sleep(250);

  // The URL is linkified into the cell.
  await expect(cell.locator("a")).toHaveAttribute("href", "https://example.com/cell");
  await page.keyboard.press("Enter"); // commit the cell
  await sleep(150);
  await page.keyboard.press("Escape"); // exit edit mode -> static render
  await sleep(300);
  // The committed cell renders the link inside the table.
  const tbl = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(tbl.locator("td").first().locator("a")).toHaveAttribute("href", "https://example.com/cell");
  // The paragraph below is still just "below".
  const below = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(below).not.toContain("example.com/cell\nbelow"); // not dropped right before "below"
});

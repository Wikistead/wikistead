import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// Vim Ctrl-D and Ctrl-U stop at the document ends. @replit/codemirror-vim would otherwise wrap the
// caret to the other end.

function longDoc(): string {
  let s = "# Half page\n\n";
  for (let i = 0; i < 200; i++) s += `line ${i} — the quick brown fox jumps over the lazy dog\n\n`;
  return s + "TAILMARK\n";
}

const readCaret = (page: import("@playwright/test").Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __lpHeadLine?: number; __lpSel?: { head: number } };
    const sc = document.querySelector("[data-pane=preview] .cm-scroller") as HTMLElement | null;
    return {
      line: w.__lpHeadLine ?? -1,
      head: w.__lpSel?.head ?? -1,
      scrollTop: sc ? Math.round(sc.scrollTop) : -1,
      max: sc ? Math.round(sc.scrollHeight - sc.clientHeight) : -1,
      docLen: (document.querySelector("[data-pane=preview] .cm-content") as HTMLElement | null) ? -1 : -1,
    };
  });

async function ctrl(page: import("@playwright/test").Page, key: string) {
  await page.keyboard.down("Control");
  await page.keyboard.press(key);
  await page.keyboard.up("Control");
  await sleep(200);
}

test("Ctrl-D at the end of the document does not wrap to the top", async ({ page }) => {
  await openScratch(page, `vimhp-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(longDoc());
  await sleep(600);
  const vimBtn = page.locator("[data-testid=vim-toggle], [data-testid=toggle-vim]").first();
  if (await vimBtn.count()) { await vimBtn.click(); await sleep(500); }
  // focus without a click: the long doc keeps re-rendering, which stalls Playwright's stability
  // wait
  await page.evaluate(() => (document.querySelector("[data-pane=preview] .cm-content") as HTMLElement | null)?.focus());
  await page.keyboard.press("Escape");
  await sleep(300);

  const atEnd = await readCaret(page);
  expect(atEnd.line, "the caret starts on the last line").toBeGreaterThan(300);

  await ctrl(page, "d");
  const after = await readCaret(page);
  // the caret must not jump back to the start
  expect(after.head, "Ctrl-D at EOF must not send the caret back to the document start").toBeGreaterThan(atEnd.head - 200);
  expect(after.line, "Ctrl-D at EOF keeps the caret near the end (no wrap)").toBeGreaterThan(300);
  expect(after.scrollTop, "the view stays at the bottom too").toBeGreaterThan(after.max - 200);

  await ctrl(page, "d");
  await ctrl(page, "d");
  const held = await readCaret(page);
  expect(held.line, "repeated Ctrl-D at EOF is a no-op, never a wrap").toBeGreaterThan(300);
});

test("Ctrl-U at the start of the document does not wrap to the bottom", async ({ page }) => {
  await openScratch(page, `vimhpu-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(longDoc());
  await sleep(600);
  const vimBtn = page.locator("[data-testid=vim-toggle], [data-testid=toggle-vim]").first();
  if (await vimBtn.count()) { await vimBtn.click(); await sleep(500); }
  await page.evaluate(() => (document.querySelector("[data-pane=preview] .cm-content") as HTMLElement | null)?.focus());
  await page.keyboard.press("Escape");
  await sleep(300);

  await page.keyboard.type("gg");
  await sleep(400);
  const atTop = await readCaret(page);
  expect(atTop.line, "the caret is at the top").toBeLessThan(5);

  await ctrl(page, "u");
  const after = await readCaret(page);
  expect(after.line, "Ctrl-U at the start must not wrap to the end").toBeLessThan(30);
  expect(after.scrollTop, "the view stays at the top").toBeLessThan(400);
});

test("Ctrl-D still pages down normally mid-document", async ({ page }) => {
  await openScratch(page, `vimhpm-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(longDoc());
  await sleep(600);
  const vimBtn = page.locator("[data-testid=vim-toggle], [data-testid=toggle-vim]").first();
  if (await vimBtn.count()) { await vimBtn.click(); await sleep(500); }
  await page.evaluate(() => (document.querySelector("[data-pane=preview] .cm-content") as HTMLElement | null)?.focus());
  await page.keyboard.press("Escape");
  await sleep(300);
  await page.keyboard.type("gg");
  await sleep(400);

  const start = await readCaret(page);
  await ctrl(page, "d");
  const one = await readCaret(page);
  await ctrl(page, "d");
  const two = await readCaret(page);
  expect(one.line, "one Ctrl-D moves down a half page").toBeGreaterThan(start.line + 3);
  expect(two.line, "a second Ctrl-D keeps going down").toBeGreaterThan(one.line + 3);
  await ctrl(page, "u");
  const back = await readCaret(page);
  expect(back.line, "Ctrl-U pages back up").toBeLessThan(two.line - 3);
});

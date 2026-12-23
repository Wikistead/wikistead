import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const vimInsert = (p: import("@playwright/test").Page) => p.evaluate(() => (window as any).__lpVimInsert as boolean);
const headLine = (p: import("@playwright/test").Page) => p.evaluate(() => (window as any).__lpHeadLine as number);

// In vim, one Esc while editing revealed mermaid source returns to normal mode: the reveal is caret-based,
// so vim receives Esc directly. The caret stays, and moving it out leaves the reveal.
test("one Esc returns vim to normal while editing revealed mermaid source ", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "macro-raw-esc");
  await enterEdit(page);
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\ngraph TD\nA-->B\n```\nbot\n"); // paste-like (vim stays normal)
  await sleep(400);
  await page.getByText("bot").click(); // caret off the block so it renders as the atom
  await sleep(300);

  // A click puts the caret inside the diagram and reveals the source (vim in normal mode).
  await page.getByTestId("macro-mermaid").first().click();
  await sleep(250);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("```mermaid"); // raw shown

  // Enter insert mode without typing, confirm it, then press Esc once.
  await page.keyboard.press("i");
  await sleep(120);
  expect(await vimInsert(page)).toBe(true); // we are in insert mode
  await page.keyboard.press("Escape");
  await sleep(300);

  // Vim is in normal mode after one Esc.
  expect(await vimInsert(page), "one Esc returned vim to normal").toBe(false);
  // The caret is on a real line inside the revealed fence.
  const line = await headLine(page);
  expect(line).toBeGreaterThanOrEqual(2); // 1 top · 2-5 ```mermaid…``` · 6 bot
});

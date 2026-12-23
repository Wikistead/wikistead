import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// WYSIWYG is the hide-marks setting. It lives on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// Revealing a block only for an empty caret must not break copying its source. Two rules:
//  B: a non-empty selection inside a revealed block keeps the reveal, so a sub-range of its source can
//     be selected and copied. A selection crossing the block boundary never reveals.
//  A: copy/cut with an empty caret on a block atom takes the whole block source (CM's copy-the-line
//     default would copy only "```mermaid" in WYSIWYG).
// Uses the real clipboard via context permissions.

const CONTENT = "top line\n\n```mermaid\nflowchart TD\n  A-->B\n```\n\nbottom\n";
const MERMAID_SRC = "```mermaid\nflowchart TD\n  A-->B\n```";

async function newPage(browser: any) {
  const ctx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  await openScratch(page, "select-copy");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(CONTENT);
  await sleep(700);
  await page.getByText("bottom", { exact: true }).click();
  await sleep(300);
  return page;
}

test("B: a drag inside a revealed block keeps the reveal and copies the sub-range", async ({ browser }) => {
  const page = await newPage(browser);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").first().click(); // caret-in reveal
  await sleep(500);
  const flow = page.locator("[data-pane=preview]").getByText("flowchart TD");
  await expect(flow, "raw revealed").toHaveCount(1);
  const fb = (await flow.boundingBox())!;
  await page.mouse.move(fb.x + 2, fb.y + fb.height / 2);
  await page.mouse.down();
  await page.mouse.move(fb.x + 150, fb.y + fb.height * 1.6, { steps: 8 });
  await page.mouse.up();
  await sleep(400);
  await expect(flow, "still revealed with a non-empty contained selection").toHaveCount(1);
  await page.keyboard.press("Control+c");
  await sleep(200);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip, "the selected source sub-range was copied").toContain("flowchart TD");
  expect(clip).toContain("A-->B");
  expect(clip, "a sub-range without fence markers").not.toContain("```");
});

test("B: a selection crossing the block boundary keeps the atom and still copies full source", async ({ browser }) => {
  const page = await newPage(browser);
  const top = (await page.locator("[data-pane=preview]").getByText("top line").boundingBox())!;
  const bot = (await page.locator("[data-pane=preview]").getByText("bottom", { exact: true }).boundingBox())!;
  await page.mouse.move(top.x + 2, top.y + top.height / 2);
  await page.mouse.down();
  await page.mouse.move(bot.x + 40, bot.y + bot.height / 2, { steps: 10 });
  await page.mouse.up();
  await sleep(400);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]"), "the atom stays rendered").toHaveCount(1);
  await page.keyboard.press("Control+c");
  await sleep(200);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip, "the copied slice has the full source").toContain(MERMAID_SRC);
  expect(clip).toContain("top line");
  expect(clip).toContain("bottom");
});

test("A: WYSIWYG atom-click + Ctrl+C copies the whole block and paste round-trips", async ({ browser }) => {
  const page = await newPage(browser);
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(600);
  await page.evaluate(() => navigator.clipboard.writeText("SENTINEL"));
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").first().click();
  await sleep(300);
  await page.keyboard.press("Control+c");
  await sleep(200);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip, "the whole block source, not the first line").toBe(MERMAID_SRC);
  // Paste after "bottom" and round-trip via Source mode
  await page.getByText("bottom", { exact: true }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+v");
  await sleep(500);
  await page.locator("[role=radiogroup] [role=radio]").nth(1).click(); // Source
  await sleep(500);
  const src = await page.locator("[data-pane=preview] .cm-content").first().innerText();
  expect((src.match(/```mermaid/g) || []).length, "the pasted fence is intact (no broken fragment)").toBe(2);
  expect((src.match(/A-->B/g) || []).length).toBe(2);
});

// Details must be copyable in WYSIWYG. The summary bar's mousedown toggles collapse, so a summary click
// in WYSIWYG places a caret on the block (not in Live, where it would flip the panel to raw). Callout
// gets the same check.
const DIRECTIVE_CONTENT = "top line\n\n:::details[More]\nhidden body\n:::\n\n:::note[Hello]\nnote body\n:::\n\nbottom\n";
const DETAILS_SRC = ":::details[More]\nhidden body\n:::";
const NOTE_SRC = ":::note[Hello]\nnote body\n:::";

async function newDirectivePage(browser: any) {
  const ctx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  await openScratch(page, "select-copy-directive");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(DIRECTIVE_CONTENT);
  await sleep(700);
  await page.getByText("bottom", { exact: true }).click();
  await sleep(300);
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(600);
  await page.evaluate(() => navigator.clipboard.writeText("SENTINEL"));
  return page;
}

test("A: clicking WYSIWYG details + Ctrl+C copies the directive, and paste round-trips", async ({ browser }) => {
  const page = await newDirectivePage(browser);
  await page.locator("[data-pane=preview] [data-testid=details-summary-bar]").first().click();
  await sleep(300);
  await page.keyboard.press("Control+c");
  await sleep(200);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip, "the whole :::details block").toBe(DETAILS_SRC);
  // Paste after "bottom" and round-trip via Source mode.
  await page.getByText("bottom", { exact: true }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+v");
  await sleep(500);
  await page.locator("[role=radiogroup] [role=radio]").nth(1).click(); // Source
  await sleep(500);
  const src = await page.locator("[data-pane=preview] .cm-content").first().innerText();
  expect((src.match(/:::details\[More\]/g) || []).length, "the pasted directive is intact").toBe(2);
  expect((src.match(/hidden body/g) || []).length).toBe(2);
});

test("A: WYSIWYG details Ctrl+X cuts the whole directive", async ({ browser }) => {
  const page = await newDirectivePage(browser);
  await page.locator("[data-pane=preview] [data-testid=details-summary-bar]").first().click();
  await sleep(300);
  await page.keyboard.press("Control+x");
  await sleep(400);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toBe(DETAILS_SRC);
  const src = await page.locator("[data-pane=preview] .cm-content").first().innerText();
  expect(src, "the details block is gone from the doc").not.toContain("hidden body");
  expect(src, "the callout was untouched").toContain("note body");
});

test("A: clicking a WYSIWYG callout + Ctrl+C copies the whole directive", async ({ browser }) => {
  const page = await newDirectivePage(browser);
  await page.locator("[data-pane=preview] [data-testid=callout-panel]").first().click();
  await sleep(300);
  await page.keyboard.press("Control+c");
  await sleep(200);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip, "the whole :::note block").toBe(NOTE_SRC);
});

test("A: Ctrl+X on an atom cuts the whole block", async ({ browser }) => {
  const page = await newPage(browser);
  // WYSIWYG, where the block never reveals and the caret rests on the atom (in Live, Ctrl+X cuts the line).
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(600);
  await page.evaluate(() => navigator.clipboard.writeText("SENTINEL"));
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").first().click();
  await sleep(400);
  await page.keyboard.press("Control+x");
  await sleep(400);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toBe(MERMAID_SRC);
  const src = await page.locator("[data-pane=preview] .cm-content").first().innerText();
  expect(src, "the block is gone from the doc").not.toContain("flowchart");
  expect(src).toContain("top line");
  expect(src).toContain("bottom");
});

import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// An inline atom (attachment chip, inline image) inside prose is not a block atom: horizontal motion
// skips over its hidden source, and vertical motion keeps the column instead of snapping to the line
// start. The two use different mechanisms:
//   - horizontal: WYSIWYG with arrow keys (vim is off there), via wysiwygInlineSkip.
//   - vertical: Live with vim j, via blockEntry's isInlineAtom filter.

const CHIP_LINE = "ab [doc.pdf](wks-attachment:aaaabbbb-1111-2222-3333-444455556666) cd";
const IMG_LINE = "xx ![pic](wks-attachment:aaaabbbb-1111-2222-3333-444455556666) yy";

// WYSIWYG is Live plus the hide-marks account setting (it steps aside while vim is on).
type Mode = "live" | "wysiwyg";
test.afterEach(async () => { await setHideMarks(false); });

async function setup(page: Page, body: string, mode: Mode, vim: boolean) {
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(body);
  await sleep(600);
  if (vim) {
    await page.getByTestId("vim-toggle").click();
    await sleep(400);
  }
  if (mode === "wysiwyg") await enterHideMarks(page);
  else { await page.getByTestId("displaymode-live").click(); await sleep(400); }
  await page.locator("[data-pane=preview] .cm-content").focus();
  await sleep(200);
}

const head = (page: Page) => page.evaluate(() => (window as unknown as { __lpSel?: { head: number } }).__lpSel?.head ?? -1);

async function pressAndHead(page: Page, key: string): Promise<number> {
  await page.keyboard.press(key);
  await sleep(180);
  return head(page);
}

for (const [name, line, marker] of [
  ["attachment chip", CHIP_LINE, "[doc.pdf"],
  ["inline image", IMG_LINE, "!["],
] as const) {
  test(`an arrow crosses the ${name} in one press`, async ({ browser }) => {
    const page = await (await newContext(browser)).newPage();
    await openScratch(page, `inline-atom-${Date.now()}`);
    await setup(page, `${line}\n`, "wysiwyg", false);
    const from = line.indexOf(marker);
    const to = line.indexOf(")") + 1; // the atom's source range in the (single-line) doc

    // No vim on this surface. The doc ends in a newline, so the caret starts on the empty last line and
    // needs Ctrl+Home to reach the top.
    await page.keyboard.press("Control+Home");
    await sleep(250);
    expect(await head(page), "the caret starts at the document start").toBe(0);

    // Walk the line: the atom is crossed in one step and the caret never rests inside its range.
    const seq: number[] = [];
    for (let i = 0; i < 8; i++) seq.push(await pressAndHead(page, "ArrowRight"));
    const crossIdx = seq.findIndex((h, i) => (i === 0 ? 0 : seq[i - 1]!) < from && h >= to);
    expect(seq.some((h) => h > from && h < to), `no press rests inside the atom (${JSON.stringify(seq)})`).toBe(false);
    expect(crossIdx, `one press crosses from before the atom to after it (${JSON.stringify(seq)})`).toBeGreaterThanOrEqual(0);

    // The way back is symmetric.
    const back: number[] = [];
    for (let i = 0; i < 8; i++) back.push(await pressAndHead(page, "ArrowLeft"));
    expect(back.some((h) => h > from && h < to), `nothing rests inside the atom on the way back (${JSON.stringify(back)})`).toBe(false);
    expect(back[back.length - 1], "the caret returns to the line start").toBe(0);
  });
}

test("vim j onto an inline-atom line keeps its column", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `inline-atom-j-${Date.now()}`);
  // Live, since there is no vim in WYSIWYG; blockEntry does not depend on the mode.
  await setup(page, `intro line\n${CHIP_LINE}\n`, "live", true);
  await page.keyboard.press("Escape"); // into vim normal mode
  await sleep(200);

  await page.keyboard.type("gg");
  await sleep(200);
  const atStart = await head(page);
  expect(atStart, "vim is active: gg moved the caret").toBe(0);

  await page.keyboard.type("$"); // end of "intro line" (col 9)
  await sleep(200);
  const j = await pressAndHead(page, "j");
  const lineFrom = "intro line\n".length;
  // The line is prose, so j keeps the column instead of snapping to the line start.
  expect(j, "j does not snap to the line start").toBeGreaterThan(lineFrom);
});

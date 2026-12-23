import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const content = (p: Page) => p.locator("[data-pane=preview] .cm-content").innerText();
const headLine = (p: Page) => p.evaluate(() => (window as Window & { __lpHeadLine?: number }).__lpHeadLine ?? -1);

// Vim visual selection across block macros. A block must not switch between atom and raw source while
// a selection grows: that changes `atomicRanges` and warps vim's head. Reveal is for empty carets only.
test("vim V-selection across a :::details keeps it a rendered atom (no reveal, no cursor warp)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vim-visual-details");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top line\n\n:::details[More info]\nthe hidden body\n:::\n\nbottom line\n");
  await sleep(400);
  await page.getByText("bottom line").click(); // caret off the block, so details renders as an atom
  await sleep(200);
  const box = page.locator("[data-pane=preview] [data-testid=macro-details]");
  await expect(box).toBeVisible();

  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg");
  await sleep(120);

  // Extend down across the block: the head advances one doc line per `j` and the source stays hidden.
  await page.keyboard.press("V");
  await sleep(80);
  const lines: number[] = [await headLine(page)];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("j");
    await sleep(80);
    lines.push(await headLine(page));
    expect(await content(page), `step ${i}: details stayed an atom (no raw reveal)`).not.toContain(":::details");
    await expect(box, `step ${i}: the details box is still rendered`).toBeVisible();
  }
  for (let i = 1; i < lines.length; i++) expect(lines[i]!, `head line non-decreasing: ${lines}`).toBeGreaterThanOrEqual(lines[i - 1]!);
  expect(lines[lines.length - 1]!, "the selection reached past the block").toBeGreaterThan(lines[0]!);
});

// Touching atoms (no blank line) would chain CM's atomicRanges skip, so one `j` could jump over all of
// them. j/k must step one atom per press.
const THREE_ADJACENT = "top\n```mermaid\ngraph TD\nA-->B\n```\n```mermaid\ngraph TD\nC-->D\n```\n```mermaid\ngraph TD\nE-->F\n```\nafter\n";
// doc lines: 1 top, mermaid blocks at 2-5, 6-9 and 10-13, 14 after

async function vimReady(page: Page, fixture: string) {
  await openScratch(page, fixture);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(THREE_ADJACENT);
  await sleep(700);
  await page.getByText("after", { exact: true }).click();
  await sleep(200);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg");
  await sleep(150);
}

test("visual j steps one adjacent atom per press (no cluster chain-skip)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await vimReady(page, "vim-adjacent-visual");
  await page.keyboard.press("v");
  await sleep(80);
  const lines: number[] = [await headLine(page)];
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("j");
    await sleep(120);
    lines.push(await headLine(page));
  }
  // the head stops inside each block in turn
  expect(lines[0], `start (timeline ${lines})`).toBe(1);
  const inM1 = lines[1]!, inM2 = lines[2]!, inM3 = lines[3]!, after = lines[4]!;
  expect(inM1, `m1 stop (timeline ${lines})`).toBeGreaterThanOrEqual(2);
  expect(inM1).toBeLessThanOrEqual(5);
  expect(inM2, `m2 stop (timeline ${lines})`).toBeGreaterThanOrEqual(6);
  expect(inM2).toBeLessThanOrEqual(9);
  expect(inM3, `m3 stop (timeline ${lines})`).toBeGreaterThanOrEqual(10);
  expect(inM3).toBeLessThanOrEqual(13);
  expect(after, `exit past the cluster (timeline ${lines})`).toBeGreaterThanOrEqual(14);
});

test("normal-mode j/k never chain-skip the cluster (reveal-to-edit stepping)", async ({ browser }) => {
  // In normal mode the empty caret reveals each block and steps its raw lines. No single press may
  // jump the whole cluster, in either direction.
  const page = await (await newContext(browser)).newPage();
  await vimReady(page, "vim-adjacent-normal");
  const lines: number[] = [await headLine(page)];
  for (let i = 0; i < 16 && lines[lines.length - 1]! < 14; i++) { await page.keyboard.press("j"); await sleep(100); lines.push(await headLine(page)); }
  expect(lines[lines.length - 1]!, `down reached the exit (timeline ${lines})`).toBeGreaterThanOrEqual(14);
  for (let i = 1; i < lines.length; i++) {
    expect(lines[i]!, `monotonic down ${lines}`).toBeGreaterThanOrEqual(lines[i - 1]!);
    expect(lines[i]! - lines[i - 1]!, `no whole-cluster jump in one press (${lines})`).toBeLessThanOrEqual(5);
  }
  const up: number[] = [await headLine(page)];
  for (let i = 0; i < 16 && up[up.length - 1]! > 1; i++) { await page.keyboard.press("k"); await sleep(100); up.push(await headLine(page)); }
  expect(up[up.length - 1]!, `k reached the top (${up})`).toBe(1);
  for (let i = 1; i < up.length; i++) {
    expect(up[i]!, `monotonic up ${up}`).toBeLessThanOrEqual(up[i - 1]!);
    expect(up[i - 1]! - up[i]!, `no whole-cluster jump in one press (${up})`).toBeLessThanOrEqual(5);
  }
});

test("atoms crossed by a visual selection get the selection tint", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await vimReady(page, "vim-adjacent-tint");
  await page.keyboard.press("V");
  await sleep(80);
  await page.keyboard.press("j"); // onto the first atom
  await sleep(150);
  await page.keyboard.press("j"); // past it, so the selection covers atom 1
  await sleep(250);
  const tinted = page.locator("[data-pane=preview] .cm-lp-atom-insel");
  await expect(tinted.first(), "the crossed atom shows the selection tint").toBeVisible({ timeout: 5000 });
  // collapsing the selection clears the tint
  await page.keyboard.press("Escape");
  await sleep(300);
  await expect(page.locator("[data-pane=preview] .cm-lp-atom-insel")).toHaveCount(0);
});

// Reveal state is frozen for the life of a selection. Otherwise the block holding the anchor would fold
// back to an atom as the head left it, killing the selection.
const sel = (p: Page) => p.evaluate(() => (window as Window & { __lpSel?: { from: number; to: number; head: number; anchor: number } }).__lpSel!);

test("a visual selection started inside revealed source survives growing out of the block", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await vimReady(page, "vim-growth-out");
  // Move into the first mermaid so it reveals its source, then select downwards past its end.
  await page.keyboard.press("j");
  await sleep(200);
  expect(await content(page), "the block under the caret revealed its raw source").toContain("graph TD");
  const startLine = await headLine(page);
  await page.keyboard.press("v");
  await sleep(100);
  const grown: number[] = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("j");
    await sleep(150);
    const s = await sel(page);
    grown.push(s.head);
    expect(s.to - s.from, `step ${i}: the selection is still alive`).toBeGreaterThan(0);
    expect(await content(page), `step ${i}: the anchor block keeps its raw source`).toContain("graph TD");
  }
  // the head left the starting block
  expect(await headLine(page), `head advanced past the anchor block (from line ${startLine})`).toBeGreaterThan(startLine);
  for (let i = 1; i < grown.length; i++) expect(grown[i]!, `head monotonic (no warp): ${grown}`).toBeGreaterThanOrEqual(grown[i - 1]!);
});

const DRAG_DOC = "top line\n\n```mermaid\nflowchart TD\n  A-->B\n```\n\nbottom\n";
test("a mouse drag started inside revealed source survives growing out of the block", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "drag-growth-out");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(DRAG_DOC);
  await sleep(700);
  // Reveal by moving the caret: clicking the widget sets explicit entry, which always holds the reveal.
  await page.getByText("top line", { exact: true }).click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await sleep(500);
  const flow = page.locator("[data-pane=preview]").getByText("flowchart TD");
  await expect(flow, "raw revealed before the drag (caret entry, no explicit entry)").toHaveCount(1);
  const fb = (await flow.boundingBox())!;
  const bot = (await page.locator("[data-pane=preview]").getByText("bottom", { exact: true }).boundingBox())!;
  await page.mouse.move(fb.x + 4, fb.y + fb.height / 2);
  await page.mouse.down();
  await page.mouse.move(bot.x + 40, bot.y + bot.height / 2, { steps: 12 }); // drag past the block end
  await sleep(250);
  await expect(flow, "the anchored block kept its raw source mid-drag").toHaveCount(1);
  await page.mouse.up();
  await sleep(300);
  // The selection must grow past the closing fence. Stalling there is the bug.
  const bottomAt = DRAG_DOC.indexOf("bottom");
  const s = await sel(page);
  expect(s.to, `the selection grew past the block edge into the text below (sel ${JSON.stringify(s)})`).toBeGreaterThanOrEqual(bottomAt);
});

// `v` leaves CodeMirror's selection empty until the first motion, so the adjacent-atom handling must
// not treat that empty visual state as "no selection" and collapse it.
test("a visual selection started above an adjacent cluster grows from the first press", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await vimReady(page, "vim-visual-from-above");
  // Click past the end of the line: the caret sits after the last character, so `v` selects nothing
  // yet. Positioning with gg or other keys never produces that state.
  const topLine = page.locator("[data-pane=preview] .cm-line").first();
  const lb = (await topLine.boundingBox())!;
  await page.mouse.click(lb.x + lb.width - 6, lb.y + lb.height / 2);
  await sleep(200);
  const start = await sel(page);
  await page.keyboard.press("v");
  await sleep(120);

  const seen: { from: number; to: number; anchor: number }[] = [];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("j");
    await sleep(160);
    const s = await sel(page);
    seen.push({ from: s.from, to: s.to, anchor: s.anchor });
  }

  const shown = JSON.stringify(seen);
  expect(seen[0]!.to - seen[0]!.from, `the first j opens a selection (${shown})`).toBeGreaterThan(0);
  for (const [i, s] of seen.entries()) {
    expect(s.to - s.from, `press ${i + 1} keeps the selection non-empty (${shown})`).toBeGreaterThan(0);
    expect(s.anchor, `the anchor stays where v was pressed (${shown})`).toBe(start.head);
  }
  // and each press extends it
  for (let i = 1; i < seen.length; i++) {
    expect(seen[i]!.to, `press ${i + 1} extends past press ${i} (${shown})`).toBeGreaterThan(seen[i - 1]!.to);
  }
});

import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A still-rendered macro is one motion stop for vim j/k, is highlighted when the caret is on it,
// is entered with Ctrl+Enter, and dd/yy act on the whole block.
// Fixtures are inserted with insertText to bypass the editor's auto-pairing.
// mermaid reveals its source on caret-in, so atom tests use :::table and mermaid is only for motion below it.
async function insertTallMermaid(page: any) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\ngraph TD\nA-->B\nA-->C\n```\nmid\nbot\n");
  await sleep(400);
}
const blocks = (page: any) => page.evaluate(() => (window as any).__lpBlocks ?? []);
const headLine = (page: any) => page.evaluate(() => (window as any).__lpHeadLine);
async function vimOn(page: any) {
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
}

test("a tall macro is a single atom range covering its whole fence", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-range");
  await enterEdit(page);
  await insertTallMermaid(page);
  // one atom spanning the whole fence (lines 2-6)
  expect(await blocks(page)).toEqual([{ fromLine: 2, toLine: 6 }]);
});

test("vim j/k step over a tall macro as one stop and gg/G still work", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-motion");
  await enterEdit(page);
  await insertTallTable(page); // :::table stays rendered when the caret lands on it
  await vimOn(page);

  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(110);
  expect(await headLine(page)).toBe(1); // gg goes to the top
  await page.keyboard.press("j"); await sleep(100);
  expect(await headLine(page)).toBe(2); // lands on the atom
  await page.keyboard.press("j"); await sleep(100);
  expect(await headLine(page)).toBe(7); // past the whole atom (line 8 would be wrong)
  // and upward: one stop on the atom, then past it
  await page.keyboard.press("k"); await sleep(100);
  expect(await headLine(page)).toBe(6); // lands on the atom from below
  await page.keyboard.press("k"); await sleep(100);
  expect(await headLine(page)).toBe(1); // past the atom to the top

  await page.keyboard.press("G"); await sleep(100);
  expect(await headLine(page)).toBeGreaterThanOrEqual(8); // G goes to the last line
});

test("the atom is highlighted only when the caret is on it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-hl");
  await enterEdit(page);
  await insertTallTable(page);
  await vimOn(page);
  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(110);
  expect(await page.locator("[data-pane=preview] .cm-lp-atom-sel").count()).toBe(0); // on "top"
  await page.keyboard.press("j"); await sleep(110);
  expect(await page.locator("[data-pane=preview] .cm-lp-atom-sel").count()).toBe(1); // on the atom
});

test("Ctrl+Enter opens the editor of a :::table atom", async ({ browser }) => {
  // mermaid and plantuml reveal source instead (see mermaid-reveal.spec).
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-enter");
  await enterEdit(page);
  await insertTallTable(page);
  await vimOn(page);
  await page.keyboard.press("g"); await page.keyboard.press("g"); await page.keyboard.press("j"); await sleep(110);
  expect((await blocks(page)).length).toBe(1); // on the atom, still rendered
  await page.keyboard.press("Control+Enter"); await sleep(250);
  // the rendered atom is replaced by the table editor
  expect(await page.locator("[data-pane=preview] [data-testid=macro-table]").count()).toBe(0);
  await expect(page.getByTestId("table-edit")).toBeVisible();
});

// Landing the caret in a source macro reveals its source and stays in vim normal mode.
const vimInsert = (page: any) => page.evaluate(() => (window as any).__lpVimInsert);
test("landing in a revealed source macro stays in vim normal mode", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-enter-normal");
  await enterEdit(page);
  await insertTallMermaid(page);
  await vimOn(page);
  await page.keyboard.press("g"); await page.keyboard.press("g"); await page.keyboard.press("j"); await sleep(150);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("```mermaid"); // source is revealed
  expect(await vimInsert(page)).toBe(false); // still normal mode
  // j moves through the revealed source, so keys reach vim as commands
  const head0 = await headLine(page);
  await page.keyboard.press("j"); await sleep(80);
  expect(await headLine(page)).not.toBe(head0);
  // only `i` enters insert mode
  await page.keyboard.press("i"); await sleep(80);
  expect(await vimInsert(page)).toBe(true);
});

// dd/yy on atoms is macro-agnostic and tested with :::table, whose range is resolved from the
// directive's lines since there is no fence node.
async function insertTallTable(page: any) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n:::table\n<table>\n<tr><td>CELLDATA</td><td>b</td></tr>\n</table>\n:::\nmid\nbot\n");
  await sleep(400);
}

test(":::table directive is a single atom spanning its whole block", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tbl-atom-range");
  await enterEdit(page);
  await insertTallTable(page);
  expect(await blocks(page)).toEqual([{ fromLine: 2, toLine: 6 }]); // the whole block
});

test("dd on a :::table directive atom deletes the whole block verbatim", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tbl-dd");
  await enterEdit(page);
  await insertTallTable(page);
  await vimOn(page);
  await page.keyboard.press("g"); await page.keyboard.press("g"); await page.keyboard.press("j"); await sleep(110); // land on the atom
  await page.keyboard.press("d"); await page.keyboard.press("d"); await sleep(200);
  expect((await blocks(page)).length).toBe(0); // the whole block is gone
  const text = (await page.locator("[data-pane=preview] .cm-content").innerText()).replace(/\n+/g, "|").replace(/\|$/, "");
  expect(text).toBe("top|mid|bot");
  // p restores the block with its content
  await page.keyboard.press("G"); await sleep(110);
  await page.keyboard.press("p"); await sleep(200);
  expect((await blocks(page)).length).toBe(1);
  expect((await page.locator("[data-pane=preview] .cm-content").innerText()).match(/CELLDATA/g)?.length).toBe(1); // with the cell body
});

test("yy on a :::table atom yanks the whole block and p pastes it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tbl-yy");
  await enterEdit(page);
  await insertTallTable(page);
  await vimOn(page);
  await page.keyboard.press("g"); await page.keyboard.press("g"); await page.keyboard.press("j"); await sleep(110); // land on the atom
  await page.keyboard.press("y"); await page.keyboard.press("y"); await sleep(150);
  expect((await blocks(page)).length).toBe(1); // yy does not change the doc
  await page.keyboard.press("G"); await sleep(110); // below the block so p does not land inside it
  await page.keyboard.press("p"); await sleep(200);
  expect((await blocks(page)).length).toBe(2); // pasted as a second atom
  // the pasted atom must carry the cell content
  const txt = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect((txt.match(/CELLDATA/g) || []).length).toBe(2); // original and pasted
});

// Binding `y` must not break plain yy on a normal line.
test("yy on a normal line yanks just that line", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-yy-plain");
  await enterEdit(page);
  await insertTallMermaid(page);
  await vimOn(page);
  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(110); // line 1
  await page.keyboard.press("y"); await page.keyboard.press("y"); await sleep(120);
  await page.keyboard.press("p"); await sleep(150);
  expect((await blocks(page)).length).toBe(1); // no new macro
  const text = (await page.locator("[data-pane=preview] .cm-content").innerText());
  expect(text.split("top").length - 1).toBe(2);
});

// A tall widget mounts its SVG asynchronously, so a ResizeObserver must trigger requestMeasure or
// vim motion below it drifts.
test("motion below a tall rendered mermaid is one line per key", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-tall-render");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\nflowchart TD\n  A --> B\n  B --> C\n  C --> D\n```\nB0\nB1\nB2\nB3\n");
  await sleep(2500); // wait for the SVG to mount
  const svgH = await page.evaluate(() => { const m = document.querySelector("[data-pane=preview] [data-testid=macro-mermaid]") as HTMLElement; return m ? Math.round(m.getBoundingClientRect().height) : 0; });
  expect(svgH).toBeGreaterThan(120);
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  const head = async () => page.evaluate(() => (window as any).__lpHeadLine);
  // each j below the widget must advance exactly one line
  await page.getByText("B0", { exact: true }).click();
  await sleep(120);
  let prev = await head();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("j");
    await sleep(90);
    const cur = await head();
    expect(cur).toBe(prev + 1);
    prev = cur;
  }
});

// A tall table must not drift the lines below it either.
test("motion below a tall table is one line per key", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-tall-table");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  let rows = "| A | B |\n| - | - |\n";
  for (let i = 0; i < 12; i++) rows += `| r${i} | v${i} |\n`;
  await page.keyboard.insertText("top\n" + rows + "\nB0\nB1\nB2\nB3\n");
  await sleep(500);
  const tH = await page.evaluate(() => { const t = document.querySelector("[data-pane=preview] table.cm-lp-table") as HTMLElement; return t ? Math.round(t.getBoundingClientRect().height) : 0; });
  expect(tH).toBeGreaterThan(120);
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  const head = async () => page.evaluate(() => (window as any).__lpHeadLine);
  await page.getByText("B0", { exact: true }).click();
  await sleep(120);
  let prev = await head();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("j");
    await sleep(90);
    const cur = await head();
    expect(cur).toBe(prev + 1);
    prev = cur;
  }
});

// MacroWidget.eq compares the registry name. With the per-render macro object, the widget would be
// recreated on every selection change and re-measures while vim computes motion.
test("a :::table widget is reused (not recreated) across selection changes", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-table-reuse");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("| A | B |\n| - | - |\n| 1 | 2 |\n\nL0\nL1\nL2\n");
  await sleep(300);
  // a cell colour promotes the pipe table to :::table
  await page.locator("[data-pane=preview] table.cm-lp-table").click(); await sleep(150); await page.keyboard.press("Control+Enter"); // a pipe table opens its editor on Ctrl+Enter
  await sleep(250);
  await page.getByTestId("table-edit").locator("td").first().click();
  await sleep(150);
  await page.getByTestId("table-bg-green").click();
  await sleep(250);
  await page.keyboard.press("Escape"); // colour commits per op, and Escape leaves the editor
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-table]")).toBeVisible();
  // tag the node, then change the selection repeatedly below it
  await page.evaluate(() => { (document.querySelector("[data-pane=preview] [data-testid=macro-table]") as any).__mark = "KEEP"; });
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.getByText("L0", { exact: true }).click();
  await sleep(120);
  for (let i = 0; i < 4; i++) { await page.keyboard.press("j"); await sleep(60); await page.keyboard.press("k"); await sleep(60); }
  // a recreated widget would lose the property
  const reused = await page.evaluate(() => (document.querySelector("[data-pane=preview] [data-testid=macro-table]") as any)?.__mark === "KEEP");
  expect(reused).toBe(true);
});

// Widget roots use padding. CM's height map excludes margins, so a margin's error adds up across
// stacked widgets.
test("motion below two stacked tall macros is one line per key", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-stacked");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\nflowchart TD\n  A --> B\n  B --> C\n```\n```mermaid\nflowchart TD\n  D --> E\n  E --> F\n```\nB0\nB1\nB2\nB3\n");
  await sleep(3000); // both SVGs mount
  expect(await page.locator("[data-pane=preview] [data-testid=macro-mermaid] .cm-lp-figure-scroll > svg").count()).toBe(2);
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  const head = async () => page.evaluate(() => (window as any).__lpHeadLine);
  await page.getByText("B0", { exact: true }).click();
  await sleep(120);
  let prev = await head();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("j");
    await sleep(80);
    const cur = await head();
    expect(cur).toBe(prev + 1);
    prev = cur;
  }
});

// A large fence macro present at load renders as an atom (no fold placeholder).
test("a large macro present at load renders as an atom, not a fold placeholder", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const id = await openScratch(page, "atom-noautofold");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // a 12-line fence
  await page.keyboard.insertText(
    "top\n```mermaid\nflowchart TD\nA-->B\nB-->C\nC-->D\nD-->E\nE-->F\nF-->G\nG-->H\nH-->I\n```\nbot\n",
  );
  await sleep(2500); // the SVG mounts and collab persists the doc

  // after reload the macro arrives from the provider at sync time
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(page);
  await sleep(2500); // no cursor interaction with the macro

  // rendered, with no fold placeholder
  expect(await page.getByTestId("macro-folded").count()).toBe(0);
  expect(await page.locator("[data-pane=preview] [data-testid=macro-mermaid] .cm-lp-figure-scroll > svg").count()).toBeGreaterThanOrEqual(1);
});

// Display math atoms live in mathField, separate from livePreview.blocks, and must also reach the
// motion facet or j/k skip lines around them.
test("vim j/k move one line at a time over a math atom and code fence", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vim-math-motion");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("$x^2$\n\n$$a^2+b^2$$\n\n```js\n```\n");
  await sleep(400);
  await vimOn(page);
  // display math is exposed to the motion facet
  const mathAtoms = await page.evaluate(() => (window as any).__lpMathAtoms ?? []);
  expect(mathAtoms.length, "display math is a motion atom").toBeGreaterThan(0);

  // down: press j until the line stops advancing
  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(120);
  const down: number[] = [await headLine(page)];
  for (let i = 0; i < 8; i++) { await page.keyboard.press("j"); await sleep(110); const h = await headLine(page); if (h === down[down.length - 1]) break; down.push(h); }
  // up: the same with k from the bottom
  await page.keyboard.press("G"); await sleep(120);
  const up: number[] = [await headLine(page)];
  for (let i = 0; i < 8; i++) { await page.keyboard.press("k"); await sleep(110); const h = await headLine(page); if (h === up[up.length - 1]) break; up.push(h); }

  // every step moves exactly one line
  for (let i = 1; i < down.length; i++) expect(down[i]! - down[i - 1]!, `down step ${i}: ${down.join(",")}`).toBe(1);
  for (let i = 1; i < up.length; i++) expect(up[i - 1]! - up[i]!, `up step ${i}: ${up.join(",")}`).toBe(1);
  // k retraces j's lines in reverse
  expect(up.slice().reverse(), `down ${down.join(",")} vs up ${up.join(",")}`).toEqual(down);
});

// An empty fence atom gets one stop in each direction and k retraces j. excalidraw stays rendered on
// caret-in (mermaid and plantuml do not). Stale Vite HMR can fake an asymmetry locally.
for (const lang of ["excalidraw"] as const) {
  test(`an empty \`\`\`${lang} atom gets one vim j/k stop each way`, async ({ browser }) => {
    const page = await (await newContext(browser)).newPage();
    await openScratch(page, `empty-${lang}`);
    await enterEdit(page);
    await page.click("[data-pane=preview] .cm-content");
    // 1 top · 2 blank · 3-4 ```lang``` (atom) · 5 blank · 6 bot
    await page.keyboard.insertText("top\n\n```" + lang + "\n```\n\nbot\n");
    await sleep(500);
    expect(await blocks(page)).toEqual([{ fromLine: 3, toLine: 4 }]); // one atom (lines 3-4)
    await vimOn(page);

    await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(120);
    const down: (number | undefined)[] = [await headLine(page)];
    for (let i = 0; i < 5; i++) { await page.keyboard.press("j"); await sleep(100); const h = await headLine(page); if (h === down[down.length - 1]) break; down.push(h); }
    const up: (number | undefined)[] = [await headLine(page)];
    for (let i = 0; i < 5; i++) { await page.keyboard.press("k"); await sleep(100); const h = await headLine(page); if (h === up[up.length - 1]) break; up.push(h); }

    // one stop inside the atom in each direction
    expect(down.filter((l) => l === 3 || l === 4), `down ${down.join(",")}`).toHaveLength(1);
    expect(up.filter((l) => l === 3 || l === 4), `up ${up.join(",")}`).toHaveLength(1);
    // and the same number of presses both ways
    expect(up.length, `down ${down.join(",")} vs up ${up.join(",")}`).toBe(down.length);
  });
}

// Upward motion over a tall rendered widget is where stale geometry would add an extra k press.
async function measureUpDownSymmetry(page: any, inAtom: (l: number | undefined) => boolean) {
  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(130);
  const down: (number | undefined)[] = [await headLine(page)];
  for (let i = 0; i < 12; i++) { await page.keyboard.press("j"); await sleep(100); const h = await headLine(page); if (h === down[down.length - 1]) break; down.push(h); }
  const up: (number | undefined)[] = [await headLine(page)];
  for (let i = 0; i < 12; i++) { await page.keyboard.press("k"); await sleep(100); const h = await headLine(page); if (h === up[up.length - 1]) break; up.push(h); }
  return { down, up };
}
const inRange = (a: { fromLine: number; toLine: number }) => (l: number | undefined) => l !== undefined && l >= a.fromLine && l <= a.toLine;

// Checked on a tall rendered :::table, which stays rendered when the caret lands on it.
test("vim k over a tall rendered :::table mirrors j with one stop", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vim-table-symmetry");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  let rows = "";
  for (let i = 0; i < 12; i++) rows += `<tr><td>r${i}</td><td>v${i}</td></tr>\n`;
  await page.keyboard.insertText("top\n:::table\n<table>\n" + rows + "</table>\n:::\nB0\nB1\nB2\n");
  await sleep(600);
  const tH = await page.evaluate(() => { const m = document.querySelector("[data-pane=preview] [data-testid=macro-table]") as HTMLElement; return m ? Math.round(m.getBoundingClientRect().height) : 0; });
  expect(tH).toBeGreaterThan(120); // tall and rendered
  const [atom] = await blocks(page);
  await vimOn(page);
  const { down, up } = await measureUpDownSymmetry(page, inRange(atom));
  expect(down.filter(inRange(atom)), `down ${down.join(",")}`).toHaveLength(1); // one stop going down
  expect(up.filter(inRange(atom)), `up ${up.join(",")}`).toHaveLength(1); // one stop going up
  expect(up.length, `down ${down.join(",")} vs up ${up.join(",")}`).toBe(down.length); // same number of presses
});

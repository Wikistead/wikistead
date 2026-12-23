import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Vim `o`/`O` near a macro: on the neighbouring lines it opens a line there, and on a macro atom it
// opens outside the macro without splitting it.

const readDoc = (p: Page) => p.evaluate(() => {
  const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
  const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
    { state: { doc: { toString(): string } } };
  return view.state.doc.toString();
});

// Whether the caret is inside a live-preview atom (a revealed macro is not one).
const onAtom = (p: Page) => p.evaluate(() => {
  const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
  const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
    { state: { selection: { main: { head: number } }; values: unknown[] } };
  const head = view.state.selection.main.head;
  let blocks: { from: number; to: number }[] = [];
  for (const v of view.state.values) {
    const b = (v as { blocks?: { from: number; to: number }[] } | null)?.blocks;
    if (Array.isArray(b)) blocks = blocks.concat(b);
  }
  return blocks.some((b) => head >= b.from && head <= b.to);
});

const MACROS: Record<string, string> = {
  children: ":::children\n:::",
  columns: ":::columns\n::column\nhi\n:::",
  warning: ":::warning\ncareful\n:::",
  mermaid: "```mermaid\ngraph TD\nA-->B\n```",
  table: "| a | b |\n| --- | --- |\n| 1 | 2 |",
};

async function vimPage(browser: import("@playwright/test").Browser, body: string, label: string) {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `vim-openline-${label}-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(body);
  await sleep(900);
  await page.getByText("lastline", { exact: true }).click(); // caret off the macro so it renders as an atom
  await sleep(300);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  return page;
}

// `o` on the line below a macro opens the next line down.
for (const [name, src] of Object.entries(MACROS)) {
  test(`o on the line below a ${name} opens the line under it, not at the atom's edge`, async ({ browser }) => {
    const page = await vimPage(browser, `top\n${src}\nbelowline\nlastline\n`, name);
    await page.getByText("belowline", { exact: true }).click();
    await sleep(250);
    await page.keyboard.press("Escape");
    await sleep(150);

    await page.keyboard.press("o");
    await sleep(250);
    await page.keyboard.insertText("XXMARK");
    await sleep(400);

    const lines = (await readDoc(page)).split("\n");
    const below = lines.indexOf("belowline");
    const mark = lines.findIndex((l) => l.includes("XXMARK"));
    expect(below, "fixture line is present").toBeGreaterThan(0);
    expect(mark, `the new line opened directly below "belowline" (doc: ${JSON.stringify(lines)})`).toBe(below + 1);
  });
}

test("O on the line above a macro opens above that line (it does not cross the macro)", async ({ browser }) => {
  const page = await vimPage(browser, "top\n:::warning\ncareful\n:::\nbelowline\nlastline\n", "above");
  await page.getByText("top", { exact: true }).click();
  await sleep(250);
  await page.keyboard.press("Escape");
  await sleep(150);

  await page.keyboard.press("O");
  await sleep(250);
  await page.keyboard.insertText("YYMARK");
  await sleep(400);

  const lines = (await readDoc(page)).split("\n");
  expect(lines[0], "the new line is above the line the caret was on").toContain("YYMARK");
  expect(lines[1]).toBe("top");
});

// A macro that reveals its source under the caret (warning, mermaid, table...) leaves
// livePreview.blocks, so `o` edits the source. One that stays rendered (children) is an atom.
test("on a macro that stays an atom under the caret, o opens outside the whole macro", async ({ browser }) => {
  const page = await vimPage(browser, "top\n:::children\n:::\nbelowline\nlastline\n", "onatom");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg");
  await sleep(200);
  await page.keyboard.press("j"); // one motion stop lands on the atom
  await sleep(300);
  expect(await onAtom(page), "this macro stays an atom under the caret").toBe(true);

  await page.keyboard.press("o");
  await sleep(250);
  await page.keyboard.insertText("ZZMARK");
  await sleep(400);

  const lines = (await readDoc(page)).split("\n");
  const open = lines.findIndex((l) => l.startsWith(":::children"));
  const close = lines.findIndex((l, i) => i > open && l.trim() === ":::");
  const mark = lines.findIndex((l) => l.includes("ZZMARK"));
  expect(open, "the macro survived intact").toBeGreaterThan(-1);
  expect(close, "closing fence survived").toBeGreaterThan(open);
  expect(mark, `the new line is outside the macro (doc: ${JSON.stringify(lines)})`).toBeGreaterThan(close);
});

test("on a macro revealed under the caret, o edits its source and leaves the macro well-formed", async ({ browser }) => {
  const page = await vimPage(browser, "top\n:::warning\ncareful\n:::\nbelowline\nlastline\n", "revealed");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg");
  await sleep(200);
  await page.keyboard.press("j");
  await sleep(300);
  expect(await onAtom(page), "the revealed macro is no longer an atom").toBe(false);

  await page.keyboard.press("o");
  await sleep(250);
  await page.keyboard.insertText("WWMARK");
  await sleep(400);

  const lines = (await readDoc(page)).split("\n");
  const open = lines.findIndex((l) => l.startsWith(":::warning"));
  const close = lines.findIndex((l, i) => i > open && l.trim() === ":::");
  expect(open, "the opening fence is intact").toBeGreaterThan(-1);
  expect(close, "closing fence is intact").toBeGreaterThan(open);
  const mark = lines.findIndex((l) => l.includes("WWMARK"));
  expect(mark, `the new line landed in the revealed source, between the fences (doc: ${JSON.stringify(lines)})`).toBeGreaterThan(open);
  expect(mark).toBeLessThan(close);

  // moving the caret away renders it again
  await page.keyboard.press("Escape");
  await page.getByText("lastline", { exact: true }).click();
  await sleep(500);
  await expect(page.locator("[data-pane=preview] [data-testid=callout-panel]").first(), "it renders as a callout again").toBeVisible({ timeout: 8000 });
});

// Adjacent macros with no blank line between them.
test("o below a cluster of adjacent macros opens under the cursor line", async ({ browser }) => {
  const body = "top\n:::children\n:::\n:::warning\ncareful\n:::\nbelowline\nlastline\n";
  const page = await vimPage(browser, body, "cluster");
  await page.getByText("belowline", { exact: true }).click();
  await sleep(250);
  await page.keyboard.press("Escape");
  await sleep(150);

  await page.keyboard.press("o");
  await sleep(250);
  await page.keyboard.insertText("CCMARK");
  await sleep(400);

  const lines = (await readDoc(page)).split("\n");
  const below = lines.indexOf("belowline");
  expect(lines[below + 1], `doc: ${JSON.stringify(lines)}`).toContain("CCMARK");
});

test("o on a blank line under a macro opens a further line down", async ({ browser }) => {
  const page = await vimPage(browser, "top\n:::children\n:::\n\nlastline\n", "blank");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg");
  await sleep(200);
  await page.keyboard.press("j"); // onto the atom
  await sleep(250);
  await page.keyboard.press("j"); // onto the blank line under it
  await sleep(250);
  const lineBefore = await page.evaluate(() => (window as { __lpHeadLine?: number }).__lpHeadLine ?? -1);

  await page.keyboard.press("o");
  await sleep(250);
  const lineAfter = await page.evaluate(() => (window as { __lpHeadLine?: number }).__lpHeadLine ?? -1);
  expect(lineAfter, "the caret moved down one line").toBe(lineBefore + 1);
});

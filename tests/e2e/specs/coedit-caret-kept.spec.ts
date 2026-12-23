import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The island editor is re-mounted when a peer joins or leaves, and the caret must be carried
// across. The caret is read from the island's editor, since a lost caret is offset 0.

const BODY = "one two three four five six seven";
const DOC = `:::note\n${BODY}\n:::\n\nafter\n`;

// CodeMirror exposes the EditorView through its content element
const ISLAND_VIEW = `(() => {
  const el = document.querySelector(".cm-lp-editui-wrap .cm-content");
  return el ? (el.cmView && el.cmView.view) || (el.cmTile && el.cmTile.view) : null;
})()`;
const islandCaret = (p: Page) => p.evaluate(`(() => {
  const view = ${ISLAND_VIEW};
  return view ? view.state.selection.main.head : -1;
})()`) as Promise<number>;
const setIslandCaret = (p: Page, at: number) => p.evaluate(`(() => {
  const view = ${ISLAND_VIEW};
  if (!view) return false;
  view.focus();
  view.dispatch({ selection: { anchor: ${at}, head: ${at} } });
  return true;
})()`) as Promise<boolean>;

async function enterIsland(p: Page) {
  await p.click("[data-pane=preview] .cm-content");
  await p.keyboard.press("Control+Home");
  await sleep(200);
  await p.keyboard.press("Control+Enter");
  await sleep(900);
}

test("a peer arriving or leaving does not move my caret in the island", async ({ browser }) => {
  test.setTimeout(120_000);
  const ctxA = await newContext(browser); const a = await ctxA.newPage();
  const id = await openScratch(a, `coedit-caret-${Date.now()}`);
  await enterEdit(a);
  await a.click("[data-pane=preview] .cm-content");
  await a.keyboard.insertText(DOC);
  await sleep(900);

  const ctxB = await newContext(browser); const b = await ctxB.newPage();
  await b.goto(`/p/${id}`); await b.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(b); await sleep(800);

  await enterIsland(a);
  expect(await islandCaret(a), "the island is open on A").toBeGreaterThanOrEqual(0);
  await setIslandCaret(a, 12);
  await sleep(200);

  await enterIsland(b);
  await sleep(1400);
  expect(await islandCaret(a), "A's caret survives the peer arriving").toBe(12);

  await b.keyboard.press("Escape");
  await sleep(1800);
  expect(await islandCaret(a), "A's caret survives the peer leaving").toBe(12);

  await ctxA.close(); await ctxB.close();
});

// Known failure: when the peer edits before leaving, the flush replaces the widget and the
// caret goes to 0, because no surface is left to read it from. Stashing the caret per block
// anchor at teardown is the likely fix.
test("a peer who edits then leaves does not move my caret", async ({ browser }) => {
  test.setTimeout(120_000);
  const ctxA = await newContext(browser); const a = await ctxA.newPage();
  const id = await openScratch(a, `coedit-caret-edit-${Date.now()}`);
  await enterEdit(a);
  await a.click("[data-pane=preview] .cm-content");
  await a.keyboard.insertText(DOC);
  await sleep(900);
  const ctxB = await newContext(browser); const b = await ctxB.newPage();
  await b.goto(`/p/${id}`); await b.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(b); await sleep(800);
  await enterIsland(a);
  await setIslandCaret(a, 12);
  await enterIsland(b);
  await sleep(1400);
  await b.keyboard.type("ZZ");
  await sleep(600);
  await b.keyboard.press("Escape");
  await sleep(1800);
  const after = await islandCaret(a);
  expect(after, `A's caret survives the peer editing and leaving (got ${after})`).toBeGreaterThan(8);
  await ctxA.close(); await ctxB.close();
});

import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Escape in a co-edited mermaid island must commit once: a double commit, or a peer's
// whole-block replace, would duplicate the fence. Assertions use the exact document string,
// since the rendering can look fine.
const DOC = "# t\n\n```mermaid\ngraph TD\n  A[start] --> B[end]\n```\n\nafter\n";

const docText = (p: Page) => p.evaluate(() => {
  const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
  const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
    { state: { doc: { toString(): string } } };
  return view.state.doc.toString();
});
// an exact string, because a fence count would not notice a ```` run
const EXPECTED = "# t\n\n```mermaid\ngraph TD\n  A[start] --> B[end]X\n```\n\nafter\n";
const islandOpen = (p: Page) => p.evaluate(() => !!document.querySelector(".cm-lp-editui-wrap"));

async function enterFenceIsland(p: Page) {
  await p.click("[data-pane=preview] .cm-content");
  await p.keyboard.press("Control+Home");
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("ArrowDown");
  await sleep(200);
  await p.keyboard.press("Control+Enter");
  await sleep(900);
}

test("Escaping a co-edited island commits once, without duplicating the block", async ({ browser }) => {
  const ctxA = await newContext(browser); const a = await ctxA.newPage();
  const id = await openScratch(a, `coedit-escape-${Date.now()}`);
  await enterEdit(a);
  await a.click("[data-pane=preview] .cm-content");
  await a.keyboard.insertText(DOC);
  await sleep(1000);

  const ctxB = await newContext(browser); const b = await ctxB.newPage();
  await b.goto(`/p/${id}`); await b.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(b); await sleep(800);

  expect(await docText(a), "the fixture starts intact").toBe(DOC);

  await enterFenceIsland(a);
  await enterFenceIsland(b);
  expect(await islandOpen(a), "both clients are in the island").toBe(true);
  expect(await islandOpen(b)).toBe(true);

  // A types one character and leaves
  await a.keyboard.press("Control+End");
  await a.keyboard.type("X");
  await sleep(500);
  await a.keyboard.press("Escape");
  await sleep(1500);

  for (const [who, page] of [["A", a], ["B", b]] as const) {
    expect(await docText(page), `${who}: the document after one edit + Escape`).toBe(EXPECTED);
  }
  // the peer's editor stays open
  expect(await islandOpen(b), "B's RichUI survives A's commit").toBe(true);

  await ctxA.close(); await ctxB.close();
});

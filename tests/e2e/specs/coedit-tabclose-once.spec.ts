import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A peer closing their tab mid-edit must have the edit written once, by a single elected
// writer. Two concurrent flushes would be merged by Yjs into two inserts.
const DOC = "# t\n\n```mermaid\ngraph TD\n  A[start] --> B[end]\n```\n\nafter\n";
const docText = (p: Page) => p.evaluate(() => {
  const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
  const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
    { state: { doc: { toString(): string } } };
  return view.state.doc.toString();
});
async function enterIsland(p: Page) {
  await p.click("[data-pane=preview] .cm-content");
  await p.keyboard.press("Control+Home"); await p.keyboard.press("ArrowDown"); await p.keyboard.press("ArrowDown");
  await sleep(200); await p.keyboard.press("Control+Enter"); await sleep(900);
}
test("a peer closing their tab mid-edit writes the edit once", async ({ browser }) => {
  const ctxA = await newContext(browser); const a = await ctxA.newPage();
  const id = await openScratch(a, `coedit-tabclose-${Date.now()}`);
  await enterEdit(a); await a.click("[data-pane=preview] .cm-content");
  await a.keyboard.insertText(DOC); await sleep(1000);
  const ctxB = await newContext(browser); const b = await ctxB.newPage();
  await b.goto(`/p/${id}`); await b.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(b); await sleep(800);
  await enterIsland(a); await enterIsland(b);
  await b.keyboard.press("Control+End"); await b.keyboard.type("QRS"); await sleep(600);
  await ctxB.close();          // closes without Escape
  await sleep(2000);
  // a second flush would show up as "QRSQRS"
  expect(await docText(a), "the peer's edit is in the document exactly once")
    .toBe("# t\n\n```mermaid\ngraph TD\n  A[start] --> B[end]QRS\n```\n\nafter\n");
  await ctxA.close();
});

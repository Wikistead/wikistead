import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A second client can enter an island a peer is already editing. The surface re-mount during
// the co-edit bind blurs it, so commits are suppressed for the swap, and no text may be lost.

const BODY = "hello from the callout";
const DOC = `:::note\n${BODY}\n:::\n\nafter\n`;
const docText = (p: Page) => p.evaluate(() => {
  const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
  const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
    { state: { doc: { toString(): string } } };
  return view.state.doc.toString();
});
const islandUp = (p: Page) => p.evaluate(() => !!document.querySelector(".cm-lp-editui-wrap"));
async function enterIsland(p: Page) {
  await p.click("[data-pane=preview] .cm-content");
  await p.keyboard.press("Control+Home");
  await sleep(200);
  await p.keyboard.press("Control+Enter");
  await sleep(900);
}

test("a second client entering an occupied island keeps it open, and no text is lost", async ({ browser }) => {
  const ctxA = await newContext(browser); const a = await ctxA.newPage();
  const id = await openScratch(a, `coedit-occupied-${Date.now()}`);
  await enterEdit(a);
  await a.click("[data-pane=preview] .cm-content");
  await a.keyboard.insertText(DOC);
  await sleep(900);
  const ctxB = await newContext(browser); const b = await ctxB.newPage();
  await b.goto(`/p/${id}`); await b.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(b); await sleep(800);

  await enterIsland(a);
  expect(await islandUp(a), "the first client's island is open").toBe(true);
  await enterIsland(b);
  await sleep(1200); // well past the 30ms teardown
  expect(await islandUp(b), "the second island stays open through the co-edit bind").toBe(true);
  expect(await docText(a), "and the body survives on the first client").toContain(BODY);
  expect(await docText(b), "and on the second").toContain(BODY);
  await ctxA.close(); await ctxB.close();
});

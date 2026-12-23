import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// Scrolling does not re-render the editor. The route keeps the active heading in state for the TOC, so the
// callbacks it passes to the memoised <Editor> must be stable. `foundation` checks the same for typing.
test("scrolling does not re-render the editor", async ({ page }) => {
  test.setTimeout(120_000);
  await openScratch(page, `scroll-isolation-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Long enough that scrolling changes the active heading several times.
  const doc = Array.from({ length: 40 }, (_, i) => `## Heading ${i}\n\npara ${i} text\n`).join("\n");
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const v = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void };
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text } });
  }, doc);
  await sleep(1200);

  const before = await page.evaluate(() => (window as unknown as { __editorRenders?: number }).__editorRenders ?? -1);
  expect(before, "the dev render probe is present").toBeGreaterThanOrEqual(0);
  for (let i = 0; i < 10; i++) { await page.mouse.wheel(0, 400); await sleep(120) }
  await sleep(600);
  const after = await page.evaluate(() => (window as unknown as { __editorRenders?: number }).__editorRenders ?? -1);

  expect(after - before, `ten scroll steps re-rendered the editor ${after - before} times`).toBe(0);
});

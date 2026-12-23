import { test, expect, type Page } from "@playwright/test";
import { enterEdit, openScratch, sleep, createScratchPage, publishAndWait } from "../helpers";

// The backlinks footer sits in the editor's scroller outside CodeMirror's content DOM, so vim motion
// never stops on it: G reaches the last line, j stays there, k moves up one.

const LINES = 40;

async function caretLine(page: Page): Promise<{ line: number; lines: number } | null> {
  return page.evaluate(() => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as
      { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as
      { state: { selection: { main: { head: number } }; doc: { lines: number; lineAt(p: number): { number: number } } } } | undefined;
    if (!view) return null;
    return { line: view.state.doc.lineAt(view.state.selection.main.head).number, lines: view.state.doc.lines };
  });
}

test("vim G, j and k ignore the backlinks footer", async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => { try { localStorage.removeItem("wks.editorVim"); } catch { /* private */ } });

  // a tall target, published
  const body = Array.from({ length: LINES }, (_, i) => `line ${i + 1} of the target page`).join("\n");
  const target = await openScratch(page, `blfoot-target-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(body);
  await sleep(600);
  await publishAndWait(page, target, `line ${LINES} of the target page`);

  // a second page links to it, so the footer has a row
  const linker = await createScratchPage(page, `blfoot-linker-${Date.now().toString(36)}`);
  await page.goto(`/p/${linker}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`see [the target](/p/${target})`);
  await sleep(600);
  await publishAndWait(page, linker, `/p/${target}`);

  // back on the target with vim on
  await page.goto(`/p/${target}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(page);
  await expect(page.getByTestId("backlinks-footer"), "the footer is present").toBeVisible({ timeout: 15_000 });
  await page.getByTestId("vim-toggle").first().click();
  await sleep(400);
  await page.click("[data-pane=preview] .cm-line >> nth=0");
  await page.keyboard.press("Escape");
  await sleep(200);

  await page.keyboard.press("Shift+G");
  await sleep(300);
  const atEnd = await caretLine(page);
  expect(atEnd, "the editor exposes its view").not.toBeNull();
  expect(atEnd!.line, `G lands on the last line (${atEnd!.lines})`).toBe(atEnd!.lines);

  await page.keyboard.press("j");
  await sleep(300);
  expect((await caretLine(page))!.line, "j on the last line stays there").toBe(atEnd!.lines);

  await page.keyboard.press("k");
  await sleep(300);
  expect((await caretLine(page))!.line, "k moves up exactly one line").toBe(atEnd!.lines - 1);

  // the footer is below the text and does not squeeze the text column
  const g = await page.evaluate(() => {
    const content = document.querySelector("[data-pane=preview] .cm-content");
    const footer = content?.closest(".cm-scroller")?.querySelector("[data-testid=backlinks-footer]");
    if (!content || !footer) return null;
    const c = content.getBoundingClientRect();
    const f = footer.getBoundingClientRect();
    return { contentBottom: c.bottom, contentWidth: c.width, footerTop: f.top, footerLeft: f.left, contentRight: c.right };
  });
  expect(g, "the footer sits in the editing surface's scroller").not.toBeNull();
  expect(g!.footerTop, `the footer starts below the text :: ${JSON.stringify(g)}`).toBeGreaterThanOrEqual(g!.contentBottom - 1);
  expect(g!.footerLeft, `the footer is not beside the text :: ${JSON.stringify(g)}`).toBeLessThan(g!.contentRight);
  expect(g!.contentWidth, `the text keeps its column :: ${JSON.stringify(g)}`).toBeGreaterThan(400);
});

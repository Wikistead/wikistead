import { test, expect } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The fence header (filename tab) has the same computed styles in the editor and the exported file.
// Width is not compared: the editor column includes the gutter.
const FIXTURE = ['```js title="app.js" showLineNumbers {2}', "const x = 1;", "const y = 2;", "```", "", "tail text", ""].join("\n");

const READ_TAB = `(() => {
  const el = document.querySelector(".cm-lp-code-tab");
  if (!el) return null;
  const c = getComputedStyle(el);
  const header = document.querySelector(".cm-lp-code-header");
  // The header is a bar inside the card: the opening line wears it in the editor, the header row in a
  // static render.
  const bar = document.querySelector(".cm-lp-code-head") ?? document.querySelector(".cm-lp-fence-card > .cm-lp-code-header");
  const b = bar ? getComputedStyle(bar) : null;
  return {
    radius: c.borderTopLeftRadius, padTop: c.paddingTop, padLeft: c.paddingLeft,
    font: c.fontSize, background: c.backgroundColor, border: c.borderTopColor, transform: c.textTransform,
    headerFont: header ? getComputedStyle(header).fontSize : null,
    bar: b ? { background: b.backgroundColor, separator: b.borderBottomWidth, padLeft: b.paddingLeft, height: Math.round(bar!.getBoundingClientRect().height) } : null,
  };
})()`;

test("the fence header matches in the editor and the exported file", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const id = await openScratch(page, `fence-header-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Dispatched, since typing a fence info string triggers auto-closing quotes.
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view to write the fixture into");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, FIXTURE);
  await sleep(1200);
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId: id });
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(1500);

  const inApp = (await page.evaluate(READ_TAB)) as Record<string, string> | null;
  expect(inApp, "filename tab in the editor").not.toBeNull();

  await page.click("[data-testid=page-overflow-trigger]");
  await page.getByTestId("export-menu").click(); // the formats live in the Export submenu
  const dl = page.waitForEvent("download");
  await page.getByTestId("export-page-html").click();
  const savedPath = join(mkdtempSync(join(tmpdir(), "wks-fence-header-")), "export.html");
  await (await dl).saveAs(savedPath);

  const ctx = await newContext(browser);
  const opened = await ctx.newPage();
  await opened.goto(`file://${savedPath}`);
  await sleep(400);
  const inFile = (await opened.evaluate(READ_TAB)) as Record<string, string> | null;
  await ctx.close();
  expect(inFile, "filename tab in the file").not.toBeNull();

  expect(inFile, "the tab matches on both surfaces").toEqual(inApp);
});

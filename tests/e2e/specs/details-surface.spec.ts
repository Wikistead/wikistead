import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Details and callout bodies are edited on the shared CodeMirror surface, so they get the page's
// editing features.

const docText = (p: Page) => p.evaluate(() => {
  const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
  const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
    { state: { doc: { toString(): string } } };
  return view.state.doc.toString();
});

async function openDetailsEditor(page: Page) {
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await sleep(200);
  await page.keyboard.press("Control+Enter");
  await sleep(600);
  await expect(page.getByTestId("details-editui")).toBeVisible({ timeout: 8000 });
}

test("the details body edits on the shared surface, not a textarea", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `details-surface-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::details[More]\noriginal body\n:::\n\nbelow\n");
  await sleep(800);
  await page.getByText("below", { exact: true }).click();
  await sleep(400);

  await openDetailsEditor(page);

  const body = page.getByTestId("details-edit-body");
  await expect(body).toBeVisible();
  expect(await body.evaluate((el) => el.tagName), "a CodeMirror surface, not a <textarea>").not.toBe("TEXTAREA");
  expect(await body.evaluate((el) => el.classList.contains("cm-content")), "is a CodeMirror content element").toBe(true);

  // Typing commits to the document on blur.
  await body.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" plus more");
  await page.getByText("below", { exact: true }).click();
  await sleep(800);

  const doc = await docText(page);
  expect(doc, "the edit landed in the details body").toContain("original body plus more");
  expect(doc, "and the fence head survived").toContain(":::details[More]");
});

test("the shared surface brings the slash palette to a details body", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `details-surface-slash-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::details[More]\nbody\n:::\n\nbelow\n");
  await sleep(800);
  await page.getByText("below", { exact: true }).click();
  await sleep(400);

  await openDetailsEditor(page);
  const body = page.getByTestId("details-edit-body");
  await body.click();
  await page.keyboard.press("End");
  await page.keyboard.type("\n/");
  await sleep(600);

  await expect(page.getByTestId("slash-palette"), "the page's slash palette opens inside the details body").toBeVisible({ timeout: 8000 });
  await page.keyboard.press("Escape");
});

test("the callout body edits on the shared surface too", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `callout-surface-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::warning[Careful]\ncallout body\n:::\n\nbelow\n");
  await sleep(800);
  await page.getByText("below", { exact: true }).click();
  await sleep(400);

  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await sleep(200);
  await page.keyboard.press("Control+Enter");
  await sleep(700);

  const body = page.getByTestId("callout-edit-body");
  await expect(body).toBeVisible({ timeout: 8000 });
  expect(await body.evaluate((el) => el.tagName), "a CodeMirror surface, not a <textarea>").not.toBe("TEXTAREA");
  expect(await body.evaluate((el) => el.classList.contains("cm-content"))).toBe(true);

  await body.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" extended");
  await page.getByText("below", { exact: true }).click();
  await sleep(800);

  const doc = await docText(page);
  expect(doc, "the edit landed in the callout body").toContain("callout body extended");
  expect(doc, "and the fence head survived").toContain(":::warning[Careful]");
});

import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// An empty `:::todo` shows a placeholder naming the macro. It has no lines to decorate, so without
// one the block would be invisible.
test("an empty todo block says what it is", async ({ page }) => {
  test.setTimeout(120_000);
  await openScratch(page, `todo-empty-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate(() => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "head paragraph\n\n:::todo\n:::\n\ntail paragraph\n" } });
  });
  await sleep(900);

  const label = page.locator("[data-pane=preview] [data-testid=macro-empty]");
  await expect(label, "the empty block is shown").toHaveCount(1);
  const text = (await label.innerText()).trim();
  expect(text.length, "the label has text").toBeGreaterThan(0);
  expect(text, `the label says which macro it is: ${text}`).toMatch(/To-do|ToDo|進捗/i);
});

test("a todo block with tasks is unchanged", async ({ page }) => {
  test.setTimeout(120_000);
  await openScratch(page, `todo-filled-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate(() => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: ":::todo\n- [ ] one\n- [x] two\n:::\n" } });
  });
  await sleep(900);

  await expect(page.getByTestId("todo-block-icon"), "gutter icon is drawn").toHaveCount(1);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-empty]"), "no empty placeholder").toHaveCount(0);
});

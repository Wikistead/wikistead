import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// vim `za`/`zo` fold and unfold a macro, using CodeMirror folding plus a foldService for macro fences.
test("vim za/zo fold and unfold a macro block", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vimfold");
  await enterEdit(page);

  await page.click("[data-pane=preview] .cm-content");
  for (const line of ["```mermaid", "graph TD; A-->B;", "```", "", "below"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(300);

  // vim on.
  await page.getByTestId("vim-toggle").click();
  await expect(page.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");

  // Click the rendered block to put the caret at its start (revealing the source), then normal mode.
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").click();
  await sleep(150);
  await page.keyboard.press("Escape");

  // za folds the block to its summary line.
  await page.keyboard.press("z");
  await page.keyboard.press("a");
  await sleep(200);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-folded]")).toBeVisible();

  // zo unfolds it.
  await page.keyboard.press("z");
  await page.keyboard.press("o");
  await sleep(200);
  expect(await page.locator("[data-pane=preview] [data-testid=macro-folded]").count()).toBe(0);
});

import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Rich edit opens on click and there is no "edit" hint. A macro without a rich editor (mermaid) opens no
// modal on click (Excalidraw's modal is covered in macro-excalidraw.spec).
test("a non-rich macro (mermaid) shows no edit hint and opens no modal on click", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "macroclick");
  await enterEdit(page);

  await page.click("[data-pane=preview] .cm-content");
  for (const line of ["```mermaid", "graph TD; A-->B;", "```", "", "below"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(300);

  // No "edit" hint anywhere.
  expect(await page.getByTestId("macro-edit-hint").count()).toBe(0);

  // Clicking mermaid places the caret and never opens a modal.
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").click();
  await sleep(150);
  expect(await page.getByTestId("macro-modal").count()).toBe(0);
});

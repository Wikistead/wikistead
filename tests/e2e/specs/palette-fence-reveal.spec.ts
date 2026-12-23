import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const content = (p: import("@playwright/test").Page) => p.locator("[data-pane=preview] .cm-content").innerText();
const headLine = (p: import("@playwright/test").Page) => p.evaluate(() => (window as any).__lpHeadLine);

// Inserting a fence macro (mermaid/plantuml) from the `/` palette also enters the raw state in the same
// transaction, so the caret is not on a line the atom hides. Moving the caret out renders the diagram.
test("/mermaid inserts revealed, vim j moves down, and leaving renders the diagram", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "palette-mermaid");
  await enterEdit(page);
  await page.getByTestId("vim-toggle").click(); // vim in Live
  await page.click("[data-pane=preview] .cm-content");

  // A sentinel first line (to click out to later) and an empty line below where the fence goes.
  await page.keyboard.press("i"); // vim insert
  await page.keyboard.type("sentinel\n\n"); // line 1 sentinel, line 2 for the fence, line 3 empty
  await page.keyboard.press("ArrowUp"); // back to the empty line 2

  // Insert mermaid from the palette by clicking the row.
  await page.keyboard.type("/mermaid");
  await page.locator('[data-testid="slash-item-macro:mermaid"]').click();
  await expect(page.getByTestId("slash-palette")).toHaveCount(0);
  await sleep(200);

  // The fence shows its raw source (not the atom or the editUI), so the caret is on a visible line.
  await expect(page.getByTestId("macro-mermaid")).toHaveCount(0);
  await expect(page.getByTestId("mermaid-edit-src")).toHaveCount(0);

  // Typing appears in the visible body right away.
  await page.keyboard.type("graph TD");
  await sleep(150);
  expect(await content(page)).toContain("graph TD");

  // Esc to normal mode, where `j` moves the caret down (by more than one line if the hidden closing ``` is
  // skipped).
  await page.keyboard.press("Escape");
  await sleep(120);
  const before = await headLine(page);
  await page.keyboard.press("j");
  await sleep(120);
  const after = await headLine(page);
  expect(after).toBeGreaterThan(before);

  // Moving the caret out renders the diagram and hides the raw body.
  await page.getByText("sentinel").click();
  await sleep(500);
  await expect(page.getByTestId("macro-mermaid").first()).toBeVisible();
  expect(await content(page)).not.toContain("graph TD");
});

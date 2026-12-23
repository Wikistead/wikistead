import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Macro registry on the code-fence path: a ```mermaid block registers, renders an SVG, and round-trips
// its source. Uses a throwaway page so the presence caret does not appear in other specs.
test("```mermaid renders, survives a re-render and round-trips its source", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "macros");
  await enterEdit(page);

  await page.click("[data-pane=preview] .cm-content");
  // A mermaid fence, then a line below so the caret ends off the block and it renders. Uses the
  // multi-line `flowchart TD` form (the bundled mermaid rejects `graph TD; A-->B;`), inserted with
  // insertText because per-key typing triggers auto-pairing.
  await page.keyboard.insertText("```mermaid\nflowchart TD\n  A --> B\n```\n\nbelow the diagram\n");
  await sleep(400);

  // The macro widget mounts and mermaid (lazy-loaded) draws an <svg>.
  const macro = page.locator("[data-pane=preview] [data-testid=macro-mermaid]");
  await expect(macro).toBeVisible();
  await expect(macro.locator("svg")).toBeVisible({ timeout: 15000 }); // first mermaid load

  // Re-render via a display-mode round trip (source → live): the diagram keeps its <svg>, so cleanup
  // removes only the 'd'-prefixed temp element, never #<id>.
  await page.getByTestId("displaymode-source").click();
  await sleep(200);
  expect(await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").count()).toBe(0); // source mode shows raw text
  await page.getByTestId("displaymode-live").click();
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible();
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid] svg")).toBeVisible({ timeout: 15000 });

  // Round trip: the source survived rendering. Switch to Source to read it.
  await page.getByTestId("displaymode-source").click();
  await sleep(300);
  const text = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(text).toContain("```mermaid");
  expect(text).toContain("flowchart TD");
});

// An empty macro shows a visible, named placeholder, so the block is not invisible space the caret jumps
// over. Rendered in the shared MacroWidget.
test("an empty macro renders a visible 'Empty …' placeholder", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "emptymacro");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // An empty mermaid fence with a line after it, inserted without auto-close. Click the "after" line so
  // the caret leaves the fence and the placeholder renders.
  await page.keyboard.insertText("```mermaid\n\n```\nafter\n");
  await sleep(300);
  await page.getByText("after", { exact: true }).click();
  await sleep(300);
  const ph = page.locator("[data-pane=preview] [data-testid=macro-empty]");
  await expect(ph).toBeVisible();
  await expect(ph).toContainText("mermaid"); // names the macro
  expect((await ph.boundingBox())!.height).toBeGreaterThan(0); // occupies space
});

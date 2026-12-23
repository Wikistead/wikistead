import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const head = (p: any) => p.evaluate(() => (window as any).__lpHeadLine);

// A registered macro can be inserted from the `/` palette: `/excalidraw` inserts the fence.
test("slash palette inserts a macro (excalidraw) from its registration", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slashmacro");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/excalidraw");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  expect(await page.locator("[data-testid=slash-palette] .lp-palette-row").count()).toBeGreaterThan(0);
  await page.keyboard.press("Enter");
  await sleep(200);
  // The empty fence renders the shared empty-macro placeholder, which names the macro and opens it on
  // click. So /excalidraw inserted a working fence.
  const empty = page.locator("[data-pane=preview] [data-testid=macro-empty]");
  await expect(empty).toBeVisible();
  await expect(empty).toContainText("excalidraw");
});

// vim G jumps past a macro one line below the caret: blockEntry does not intercept the jump.
test("vim G jumps past a macro to the last line", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "gjump");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // The caret will be on "line2", just above the macro.
  for (const line of ["line1", "line2", "```mermaid", "graph TD; A-->B;", "```", "lastline"]) {
    await page.keyboard.type(line); await page.keyboard.press("Enter");
  }
  await sleep(300);
  await page.getByTestId("vim-toggle").click();
  await expect(page.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  // Go to line 2 (just above the macro), then G.
  await page.keyboard.press("g"); await page.keyboard.press("g"); // line 1
  await page.keyboard.press("j"); // line 2 (the macro's near edge from above)
  await sleep(80);
  expect(await head(page)).toBe(2);
  await page.keyboard.press("Shift+G");
  await sleep(120);
  const line = await head(page);
  expect(line).toBeGreaterThanOrEqual(6); // reached the bottom (lastline/empty), past the macro on line 3
});

// A vertical step from below a tall block widget moves one line (it must not jump to the top).
test("ArrowUp / vim k from below a macro step one line", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "kstep");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["line1", "line2", "```mermaid", "graph TD; A-->B;", "```", "lastline"]) { await page.keyboard.type(l); await page.keyboard.press("Enter"); }
  await sleep(300);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid] svg").first().waitFor({ timeout: 15000 }).catch(() => {});
  await sleep(200);
  // Non-vim ArrowUp from the bottom goes to lastline (6). Landing on line 1 or 2 is the bug.
  await page.keyboard.press("Control+End"); await sleep(80);
  await page.keyboard.press("ArrowUp"); await sleep(100);
  expect(await head(page)).toBe(6);
  // vim k from the bottom also moves one line.
  await page.getByTestId("vim-toggle").click();
  await expect(page.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+G"); await sleep(100); // to last line
  await page.keyboard.press("k"); await sleep(100);
  expect(await head(page)).toBeGreaterThanOrEqual(6); // stepped to lastline/empty
});

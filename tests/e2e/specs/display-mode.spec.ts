import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, enterReading, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The header segment switches between Live (syntax shown under the caret) and Source (always raw);
// Ctrl+Alt+E cycles. Display-only.
test("the display mode segment switches between Live and Source", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "dispmode");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // A callout and a mermaid widget: both must show raw in Source mode.
  await page.keyboard.insertText(":::note\nhello body\n:::\n\n```mermaid\ngraph TD; A-->B\n```\n\nplain tail\n");
  await sleep(300);
  await page.keyboard.press("Control+End"); // caret away so Live hides the fence
  await sleep(200);

  const content = () => page.locator("[data-pane=preview] .cm-content").innerText();
  const segment = page.getByTestId("displaymode-segment");
  const grips = page.locator("[data-pane=preview] [data-testid=block-grip]");
  const setMode = async (m: string) => {
    await page.getByTestId(`displaymode-${m}`).click();
    await sleep(250);
    await expect(segment).toHaveAttribute("data-mode", m);
  };

  // Live: fences hidden and the surface editable.
  await setMode("live");
  expect(await content()).not.toContain(":::note");
  expect(await content()).not.toContain("```mermaid");
  expect(await grips.count()).toBeGreaterThan(0);

  // Source: everything raw, including the widget macro.
  await setMode("source");
  expect(await content()).toContain(":::note");
  expect(await content()).toContain("```mermaid");
  expect(await content()).toContain("graph TD");

  // Back to Live.
  await setMode("live");
  expect(await content()).not.toContain(":::note");
  expect(await page.locator("[data-pane=preview] .cm-content").getAttribute("contenteditable")).toBe("true");

  await expect(page.getByTestId("displaymode-live")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("displaymode-source")).toHaveAttribute("aria-checked", "false");

  // Ctrl+Alt+E still cycles.
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+Alt+e");
  await sleep(250);
  await expect(segment).toHaveAttribute("data-mode", "source");
  await page.keyboard.press("Control+Alt+e");
  await sleep(250);
  await expect(segment).toHaveAttribute("data-mode", "live");
});

// Switching display modes must not break vim navigation.
test("vim navigation survives a Source round-trip", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "dispmode-vim");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("L0\nL1\nL2\nL3\n");
  await sleep(200);
  await page.getByTestId("vim-toggle").click();
  await sleep(200);
  const head = () => page.evaluate(() => (window as Window & { __lpHeadLine?: number }).__lpHeadLine);
  const normalTop = async () => { await page.click("[data-pane=preview] .cm-content"); await page.keyboard.press("Escape"); await page.keyboard.type("gg"); await sleep(150); };

  for (const m of ["source", "live"]) {
    await page.getByTestId(`displaymode-${m}`).click();
    await sleep(250);
    await normalTop();
    const before = await head();
    await page.keyboard.press("j");
    await sleep(150);
    expect(await head(), `vim j moves in ${m}`).toBe((before ?? 1) + 1);
  }
});

// Reading mode is read-only, so clicking a table does not start editing.
test("the reading surface blocks table editing (click does not open the in-editor editor)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "dispmode-readonly-table");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  for (const l of ["| A | B |", "| --- | --- |", "| 1 | 2 |", "", "below"]) { await page.keyboard.type(l); await page.keyboard.press("Enter"); }
  await sleep(250);
  await enterReading(page);
  const tbl = page.locator("[data-pane=preview] table.cm-lp-table");
  await expect(tbl).toBeVisible();
  await tbl.click();
  await sleep(200);
  expect(await page.getByTestId("table-edit").count()).toBe(0);
});

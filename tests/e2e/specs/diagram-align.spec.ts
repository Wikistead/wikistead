import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A mermaid diagram is centred by default and can be aligned from the context menu. An align-only
// change swaps the class in place without rebuilding the widget.
test("Align left from the context menu realigns a diagram", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "align-menu");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```mermaid\ngraph TD\nA-->B\n```\n\nbelow\n");
  await sleep(600);

  const wrap = () => page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await expect(wrap()).toBeVisible();
  await expect(wrap()).toHaveClass(/cm-lp-align-center/); // default, no attribute written

  await wrap().click({ button: "right" });
  await expect(page.getByTestId("context-menu")).toBeVisible({ timeout: 5000 });
  await page.getByTestId("ctx-item-align-left").click();
  await expect(wrap()).toHaveClass(/cm-lp-align-left/, { timeout: 8000 });
});

// Changing alignment must not jump the scroll: a rebuild would collapse the SVG height while it
// re-renders.
test("changing a diagram's alignment does not jump the scroll position", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1000, height: 600 } })).newPage();
  await openScratch(page, "align-scroll");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  const above = Array.from({ length: 25 }, (_, i) => `above ${i}`).join("\n");
  const below = Array.from({ length: 40 }, (_, i) => `below ${i}`).join("\n");
  await page.keyboard.insertText(`${above}\n\n\`\`\`mermaid\ngraph TD\nA-->B\n\`\`\`\n\n${below}\n`);
  await sleep(700);

  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await wrap.scrollIntoViewIfNeeded(); // scrollTop > 0
  await sleep(200);
  const scroller = page.locator("[data-pane=preview] .cm-scroller");
  const before = await scroller.evaluate((el) => el.scrollTop);
  expect(before).toBeGreaterThan(100); // scrolled down

  await wrap.click({ button: "right" });
  await page.getByTestId("ctx-item-align-left").click();
  await expect(wrap).toHaveClass(/cm-lp-align-left/, { timeout: 8000 });
  await sleep(400); // let any reflow settle
  const after = await scroller.evaluate((el) => el.scrollTop);
  expect(Math.abs(after - before)).toBeLessThan(40);
});

import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// When the caret leaves a revealed diagram for the line below, the block re-mounts as an atom whose SVG
// renders async and grows. The drawn caret (.cm-cursor-primary) must end up below the widget, outside
// the figure. A tall viewport keeps scrolling out of it.
test("after an async re-render on source-exit, the drawn caret follows below the widget", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 900, height: 1000 } })).newPage();
  await openScratch(page, "exit-caret");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  const chain = Array.from({ length: 10 }, (_, i) => `  N${i} --> N${i + 1}`).join("\n");
  await page.keyboard.insertText(`top\n\`\`\`mermaid\nflowchart TD\n${chain}\n\`\`\`\nBELOWLINE\ntail\n`);
  await sleep(1500);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible();

  // Reveal the source, then put the caret on the line below the fence. The SVG then re-renders taller.
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").click();
  await sleep(300);
  expect(await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").count()).toBe(0);
  await page.getByText("BELOWLINE", { exact: true }).click();
  await sleep(1800); // async render, height settle and re-anchor

  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible();
  const geom = await page.evaluate(() => {
    const c = document.querySelector("[data-pane=preview] .cm-cursor-primary") as HTMLElement | null;
    const w = document.querySelector("[data-pane=preview] [data-testid=macro-mermaid]") as HTMLElement | null;
    if (!c || !w) return null;
    return { caretTop: c.getBoundingClientRect().top, widgetTop: w.getBoundingClientRect().top, widgetBottom: w.getBoundingClientRect().bottom };
  });
  expect(geom, "no primary cursor / widget rect").not.toBeNull();
  // The drawn caret is at or below the widget's bottom.
  expect(
    geom!.caretTop,
    `drawn caret top ${geom!.caretTop} must be >= widget bottom ${geom!.widgetBottom} (was stuck inside the figure at ~${geom!.widgetTop})`,
  ).toBeGreaterThanOrEqual(geom!.widgetBottom - 2);
});

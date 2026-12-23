import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { TORTURE_PAGE as TORTURE } from "../fixtures/torture-page";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Uses the torture-page fixture: 4 mermaid diagrams among long content.

// CM6 destroys block widgets that scroll out of view. A (theme + code)-keyed SVG cache re-injects the same
// SVG on re-entry: the diagram's SVG id is unchanged after a scroll round trip, and a different body gets
// a new render.

const svgId = (page: import("@playwright/test").Page) =>
  page.locator("[data-pane=preview] [data-testid=macro-mermaid] svg").first().getAttribute("id");

test("a mermaid SVG survives a scroll round-trip with the same id (render cache hit)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "mermaid-cache");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // A mermaid at the top, then a tall tail so scrolling removes the diagram's widget, then back.
  const tail = Array.from({ length: 80 }, (_, i) => `filler line ${i}`).join("\n");
  await page.keyboard.insertText(`top\n\`\`\`mermaid\nflowchart TD\n  A --> B\n\`\`\`\n${tail}\n`);
  await sleep(1200);
  await page.keyboard.press("Control+Home"); // caret to top, so the diagram renders as an atom
  await sleep(800);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid] svg").first()).toBeVisible({ timeout: 15000 });
  const idBefore = await svgId(page);
  expect(idBefore).toBeTruthy();

  // Scroll to the bottom and back.
  const scroller = page.locator("[data-pane=preview] .cm-scroller");
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await sleep(600);
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  await sleep(800);

  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid] svg").first()).toBeVisible({ timeout: 15000 });
  const idAfter = await svgId(page);
  // Same id: the cached SVG was re-injected. A body or theme edit changes the key and the id.
  expect(idAfter).toBe(idBefore);

  // Two different diagrams have different ids.
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n```mermaid\nflowchart LR\n  X --> Y\n```\n");
  await sleep(1000);
  const ids = await page.locator("[data-pane=preview] [data-testid=macro-mermaid] .cm-lp-figure-scroll > svg").evaluateAll((els) => els.map((e) => e.id));
  expect(new Set(ids).size).toBe(ids.length); // all distinct: no cross-body cache bleed
});

// A render while the widget is momentarily zero-width (fast scroll) still caches the SVG: the key uses the
// width it was rendered at. Over two round trips the top diagram's id stays stable.
test("the top mermaid stays cached across two scroll round trips", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1310, height: 940 } })).newPage();
  await openScratch(page, "mermaid-torture");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // A text line, then a known diagram, then the torture body for scroll distance. The text line keeps
  // Control+Home outside the fence (a caret on the fence reveals raw source).
  await page.keyboard.insertText("intro\n```mermaid\nflowchart TD\n  A[Top] --> B[Diagram]\n```\n\n" + TORTURE);
  await page.keyboard.press("Control+Home");
  await sleep(1500); // let the top diagram render
  const scroller = page.locator("[data-pane=preview] .cm-scroller");
  const topId = () => page.locator("[data-pane=preview] [data-testid=macro-mermaid] svg").first().getAttribute("id");
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid] svg").first()).toBeVisible({ timeout: 15000 });

  const roundTrip = async () => {
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await sleep(700);
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    await sleep(900);
    await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid] svg").first()).toBeVisible({ timeout: 15000 });
    return topId();
  };

  const afterRT1 = await roundTrip(); // the first trip may render once to fill the cache
  const afterRT2 = await roundTrip(); // the second is a cache hit with the same id
  expect(afterRT2).toBe(afterRT1); // stable id ⇒ no re-render on the 2nd round-trip (no permanent cache miss)
});

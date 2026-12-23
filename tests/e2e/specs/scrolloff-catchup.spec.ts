import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// After a click leaves the caret below the scrolloff band (clicks never scroll), the first motion does not
// scroll the whole gap at once. Scrolloff closes at most half a line beyond the caret's own movement per
// press. bottom-edge-scroll.spec.ts covers the steady state.
const geo = (p: Page) => p.evaluate(() => {
  const sc = document.querySelector("[data-pane=preview] .cm-scroller")!;
  const c = document.querySelector("[data-pane=preview] .cm-cursor-primary");
  return { scrollTop: Math.round(sc.scrollTop), caretY: c ? Math.round(c.getBoundingClientRect().top) : null };
});

test("the first motion after a click parked below the band catches up gradually, without a leap", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1200, height: 800 } })).newPage();
  await openScratch(page, `catchup-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(Array.from({ length: 60 }, (_, i) => `line ${i + 1} of prose`).join("\n") + "\n");
  await sleep(1200);

  // Click near the bottom edge with plenty of document below (the click does not scroll).
  await page.evaluate(() => { document.querySelector("[data-pane=preview] .cm-scroller")!.scrollTop = 0; });
  await sleep(500);
  const spot = await page.evaluate(() => {
    const sc = document.querySelector("[data-pane=preview] .cm-scroller")!;
    const box = sc.getBoundingClientRect();
    const line = [...document.querySelectorAll("[data-pane=preview] .cm-line")]
      .filter((l) => { const r = l.getBoundingClientRect(); return r.bottom < box.bottom - 40 && r.top > box.top; }).pop()!;
    const r = line.getBoundingClientRect();
    return { x: r.left + 20, y: r.top + r.height / 2 };
  });
  await page.mouse.click(spot.x, spot.y);
  await sleep(400);

  let prev = await geo(page);
  const caretSteps: number[] = [];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("ArrowDown");
    await sleep(350);
    const cur = await geo(page);
    caretSteps.push((cur.caretY ?? 0) - (prev.caretY ?? 0));
    prev = cur;
  }

  const worst = Math.max(...caretSteps.map(Math.abs));
  // The bound allows for CodeMirror's 72px clearance above the floating controls.
  expect(worst, `worst caret displacement ${worst}px (per press: ${JSON.stringify(caretSteps)})`).toBeLessThan(80);
  // Every press after that is gentle.
  const after = caretSteps.slice(1).map(Math.abs);
  expect(Math.max(...after), `later presses: ${JSON.stringify(caretSteps)}`).toBeLessThanOrEqual(20);
});

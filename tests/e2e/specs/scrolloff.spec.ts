import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// vim-style scrolloff: a ~25% scroll margin keeps the caret inside the middle ~50% of the viewport on
// cursor motion, so moving down a long document never drives the caret to the bottom edge.
test("the caret stays in the middle band while moving down a long document (scrolloff)", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1000, height: 700 } })).newPage();
  await openScratch(page, "scrolloff");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(Array.from({ length: 120 }, (_, i) => `line ${i} of the long document`).join("\n"));
  await sleep(300);

  const caretBandFrac = () => page.evaluate(() => {
    const sc = document.querySelector("[data-pane=preview] .cm-scroller") as HTMLElement;
    const cur = document.querySelector("[data-pane=preview] .cm-cursor-primary") as HTMLElement | null;
    if (!sc || !cur) return null;
    const scb = sc.getBoundingClientRect();
    const cb = cur.getBoundingClientRect();
    return (cb.top + cb.height / 2 - scb.top) / scb.height; // 0 = top edge, 1 = bottom edge
  });

  // Go to the top, then walk down well past the top band into the document's middle.
  await page.keyboard.press("Control+Home");
  await sleep(150);
  for (let i = 0; i < 60; i++) await page.keyboard.press("ArrowDown");
  await sleep(300);

  // The caret sits in the middle band (25–75%, with a little slack).
  const frac = await caretBandFrac();
  expect(frac, "no caret rect").not.toBeNull();
  expect(frac!, `caret band fraction ${frac} should be within the middle band`).toBeGreaterThan(0.18);
  expect(frac!, `caret band fraction ${frac} should be within the middle band`).toBeLessThan(0.82);
});

// The band is held by minimal scrolling: at the band edge the caret stays put on screen and the document
// scrolls about one line per keypress, without re-centring.
test.describe("minimal-scroll scrolloff", () => {
  async function setup(browser: import("@playwright/test").Browser) {
    const page = await (await newContext(browser, { viewport: { width: 1000, height: 700 } })).newPage();
    await openScratch(page, "scrolloff-scratch");
    await enterEdit(page);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.insertText(Array.from({ length: 120 }, (_, i) => `line ${i} of the long document`).join("\n"));
    await sleep(300);
    const metrics = () => page.evaluate(() => {
      const sc = document.querySelector("[data-pane=preview] .cm-scroller") as HTMLElement;
      const cur = document.querySelector("[data-pane=preview] .cm-cursor-primary") as HTMLElement | null;
      if (!sc || !cur) return null;
      const scb = sc.getBoundingClientRect();
      const cb = cur.getBoundingClientRect();
      return { caretY: cb.top + cb.height / 2 - scb.top, scrollTop: sc.scrollTop, height: scb.height };
    });
    return { page, metrics };
  }

  test("moving down at the band edge keeps the caret Y and scrolls about one line per press", async ({ browser }) => {
    const { page, metrics } = await setup(browser);
    // Walk past the lower band edge so each further press scrolls.
    await page.keyboard.press("Control+Home");
    await sleep(150);
    for (let i = 0; i < 60; i++) await page.keyboard.press("ArrowDown");
    await sleep(300);

    let prev = await metrics();
    expect(prev, "no caret rect").not.toBeNull();
    for (let i = 0; i < 5; i++) {
      await page.keyboard.press("ArrowDown");
      await sleep(150); // the scrolloff listener runs in a rAF
      const cur = (await metrics())!;
      // The caret stays at the same height on screen,
      expect(Math.abs(cur.caretY - prev!.caretY), `press ${i}: caret Y moved ${prev!.caretY} → ${cur.caretY}`).toBeLessThanOrEqual(8);
      // and the document scrolls about one line. A quarter-viewport (~175px) jump is the failure.
      const delta = cur.scrollTop - prev!.scrollTop;
      expect(delta, `press ${i}: scrollTop delta ${delta}`).toBeGreaterThan(5);
      expect(delta, `press ${i}: scrollTop delta ${delta}`).toBeLessThan(80);
      prev = cur;
    }
    await page.close();
  });

  test("moving up at the band edge holds the caret and scrolls about one line per press", async ({ browser }) => {
    const { page, metrics } = await setup(browser);
    // Start deep in the document, then walk up past the top band edge.
    await page.keyboard.press("Control+End");
    await sleep(150);
    for (let i = 0; i < 60; i++) await page.keyboard.press("ArrowUp");
    await sleep(300);

    let prev = await metrics();
    expect(prev, "no caret rect").not.toBeNull();
    for (let i = 0; i < 5; i++) {
      await page.keyboard.press("ArrowUp");
      await sleep(150);
      const cur = (await metrics())!;
      expect(Math.abs(cur.caretY - prev!.caretY), `press ${i}: caret Y moved ${prev!.caretY} → ${cur.caretY}`).toBeLessThanOrEqual(8);
      const delta = prev!.scrollTop - cur.scrollTop;
      expect(delta, `press ${i}: scrollTop delta ${delta}`).toBeGreaterThan(5);
      expect(delta, `press ${i}: scrollTop delta ${delta}`).toBeLessThan(80);
      prev = cur;
    }
    await page.close();
  });

  test("nothing scrolls inside the band and a mouse click never moves the view", async ({ browser }) => {
    const { page, metrics } = await setup(browser);
    // Inside the band, a couple of presses from the top do not scroll.
    await page.keyboard.press("Control+Home");
    await sleep(200);
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
    await sleep(200);
    const inBand = (await metrics())!;
    expect(inBand.scrollTop, "in-band motion must not scroll").toBe(0);

    // Scroll to the middle and click near the lower edge: pointer selection is excluded from scrolloff,
    // so the view does not move.
    for (let i = 0; i < 60; i++) await page.keyboard.press("ArrowDown");
    await sleep(300);
    const before = (await metrics())!;
    const sc = page.locator("[data-pane=preview] .cm-scroller");
    const box = (await sc.boundingBox())!;
    await page.mouse.click(box.x + 200, box.y + box.height - 40); // well below the lower band edge
    await sleep(300);
    const after = (await metrics())!;
    expect(Math.abs(after.scrollTop - before.scrollTop), "a click must not scroll the view").toBeLessThanOrEqual(1);
    await page.close();
  });
});

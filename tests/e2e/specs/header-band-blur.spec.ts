import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The body fades out under the header band, so the band overlaps the scrolling content: it covers the
// editor top, lets pointer events through, line 1 clears it at scroll-top, and content scrolls behind it.
// The layer is a plain gradient (backdrop-filter repaints the whole window in Firefox).
test("header band overlaps the scrolling editor so the body fades out under it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "header-blur");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(Array.from({ length: 80 }, (_, i) => `line number ${i}`).join("\n"));
  await sleep(500);
  await page.keyboard.press("Control+Home");
  await sleep(300);

  const atTop = await page.evaluate(() => {
    const band = document.querySelector("[data-testid=band-fade]") as HTMLElement;
    const scroller = document.querySelector(".lp-editor-host") as HTMLElement;
    const r = band.getBoundingClientRect(), sc = scroller.getBoundingClientRect();
    const first = (document.querySelector(".lp-editor-host .cm-line") as HTMLElement).getBoundingClientRect();
    return {
      backdrop: getComputedStyle(band).backdropFilter,
      background: getComputedStyle(band).backgroundImage,
      bandPointer: getComputedStyle(band).pointerEvents,
      overlapsScroller: sc.top < r.bottom - 2, // the scroller starts above the band bottom
      line1ClearsBand: first.top >= r.bottom - 4, // line 1 fully below the band at the top
      contentPadTop: getComputedStyle(document.querySelector(".lp-editor-host .cm-content") as HTMLElement).paddingTop,
    };
  });
  expect(atTop.backdrop, "no backdrop-filter over the scrolling body").toBe("none");
  expect(atTop.background, "the band's bottom edge is a gradient").toContain("gradient");
  expect(atTop.bandPointer, "band is pointer-transparent (clicks reach the editor through the gradient)").toBe("none");
  expect(atTop.overlapsScroller, "band must overlap the scroller (else nothing fades under it)").toBe(true);
  expect(atTop.line1ClearsBand, "line 1 must be visible below the band at scroll-top").toBe(true);
  expect(atTop.contentPadTop).not.toBe("0px"); // padded to clear the band

  // Scroll down: content passes under the band.
  await page.mouse.move(640, 400);
  await page.mouse.wheel(0, 220);
  await sleep(300);
  const behind = await page.evaluate(() => {
    const band = document.querySelector("[data-testid=band-fade]") as HTMLElement;
    const r = band.getBoundingClientRect();
    return (Array.from(document.querySelectorAll(".lp-editor-host .cm-line")) as HTMLElement[])
      .filter((l) => { const t = l.getBoundingClientRect(); return t.bottom > r.top + 4 && t.top < r.bottom - 4; }).length;
  });
  expect(behind, "content must scroll behind the band").toBeGreaterThan(0);
});

// The band background fades at its bottom edge, title and status share one row, and the TOC offset
// follows the band height via --wks-band-h.
test("title and status share one row and the band fades at its bottom edge", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1400, height: 900 } })).newPage();
  await openScratch(page, "Demo Page");
  await enterEdit(page);
  const m = await page.evaluate(() => {
    const band = document.querySelector("[data-testid=band-fade]") as HTMLElement;
    const rect = (s: string) => { const el = document.querySelector(s); return el ? el.getBoundingClientRect() : null; };
    const title = rect("[data-testid=page-title]") || rect("[data-testid=page-title-input]");
    const status = rect("[data-testid=page-status]");
    return {
      background: getComputedStyle(band).backgroundImage,
      bandVar: getComputedStyle(document.querySelector(".lp-editor-host") as HTMLElement).getPropertyValue("--wks-band-h").trim(),
      sameRow: title && status ? Math.abs(title.top - status.top) < title.height : false,
    };
  });
  // (1) The band fades toward its bottom.
  expect(m.background, "band has a gradient so its bottom edge dissolves").toContain("gradient");
  // (2) Title and status are on the same row.
  expect(m.sameRow, "title and status share one row").toBe(true);
  // (3) The band height is published for the CM padding and TOC overlay.
  expect(m.bandVar).toMatch(/^\d+px$/);
});

// (1) The fade applies only to the background layer (a separate aria-hidden sibling), so the title and
// controls stay fully opaque. (2) A long title clamps to two lines in view mode. (3) The background stops
// short of the scrollbar gutter.
test("header text stays opaque, title clamps to two lines, background clears the scrollbar", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1400, height: 900 } })).newPage();
  await openScratch(page, "A very long page title that would otherwise wrap onto several rows inside the header band region here and keep going well past three lines of text");
  await sleep(400); // stay in view mode, where the title clamps to two lines
  const m = await page.evaluate(() => {
    const title = document.querySelector("[data-testid=page-title]") as HTMLElement;
    const status = document.querySelector("[data-testid=page-status]") as HTMLElement | null;
    const fade = document.querySelector("[data-testid=band-fade]") as HTMLElement;
    const area = fade.parentElement!.parentElement as HTMLElement; // band to editor area (positioning context)
    const lh = parseFloat(getComputedStyle(title).lineHeight);
    return {
      titleOpacity: getComputedStyle(title).opacity,
      statusOpacity: status ? getComputedStyle(status).opacity : "1",
      titleLines: Math.round(title.getBoundingClientRect().height / lh),
      // The background's right edge is left of the editor area's right edge.
      scrollbarGap: Math.round(area.getBoundingClientRect().right - fade.getBoundingClientRect().right),
    };
  });
  expect(m.titleOpacity, "title is fully opaque (not dimmed by the band mask)").toBe("1");
  expect(m.statusOpacity, "status (badge + TOC) is fully opaque").toBe("1");
  expect(m.titleLines, "a long title clamps to at most two lines in view mode").toBe(2);
  expect(m.scrollbarGap, "the background clears the ~10px scrollbar gutter").toBeGreaterThanOrEqual(8);
});

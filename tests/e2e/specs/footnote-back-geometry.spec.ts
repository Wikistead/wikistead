import { test, expect, type Page } from "@playwright/test";
import { PAGE_API, enterEdit, openScratch, sleep, enterReading } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The footnote back-arrow stays on the definition's line in both renderers (live surface and print portal).
// Tailwind preflight's `svg { display: block }` would otherwise split the inline link.

const FIXTURE = "A note[^1] in some body text.\n\n[^1]: the description text\n";

type Geom = { back: { top: number; width: number; height: number }; text: { top: number; bottom: number } };

// Rects of the back-arrow and of the definition's first text node.
const readGeom = (li: Element): Geom | null => {
  const back = li.querySelector(".cm-lp-footnote-back");
  if (!back) return null;
  const b = back.getBoundingClientRect();
  const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const t = walker.currentNode;
    if ((t.textContent || "").trim()) {
      const r = document.createRange();
      r.selectNodeContents(t);
      const tr = r.getBoundingClientRect();
      return { back: { top: b.top, width: b.width, height: b.height }, text: { top: tr.top, bottom: tr.bottom } };
    }
  }
  return null;
};

function assertSameLine(geom: Geom | null, face: string): void {
  expect(geom, `${face}: the back link and the definition text were found`).not.toBeNull();
  // Icon-sized. It must not stretch over the rest of the line.
  expect(geom!.back.width, `${face}: the arrow's box is icon-sized`).toBeLessThan(30);
  // Its vertical centre is within the text's line.
  const centre = geom!.back.top + geom!.back.height / 2;
  expect(centre, `${face}: the arrow is not below the text's line`).toBeLessThan(geom!.text.bottom);
  expect(centre, `${face}: the arrow is not above the text's line`).toBeGreaterThan(geom!.text.top);
}

test("the footnote back-arrow stays on the definition's line", async ({ browser }) => {
  const page: Page = await (await newContext(browser)).newPage();
  const id = await openScratch(page, `fn-back-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(FIXTURE);
  await sleep(600);
  // Publish through the API (the print portal renders the published body), since the toolbar button
  // leaves edit mode.
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId: id });
  await sleep(500);

  // Live surface: footnotes aggregate in Reading.
  await enterReading(page); // publish, then view
  await sleep(500);
  const section = page.locator("[data-pane=preview] [data-testid=footnotes]");
  await expect(section).toBeVisible();
  const liveGeom = (await section.locator("li#fn-1").evaluate(
    (li, fn) => (new Function("return " + fn)())(li),
    readGeom.toString(),
  )) as Geom | null;
  assertSameLine(liveGeom, "live surface (Reading)");

  // Static renderer: the print portal, visible under print media.
  await page.emulateMedia({ media: "print" });
  await sleep(300);
  const printGeom = (await page.evaluate((fn) => {
    const portal = document.querySelector("[data-print-root]");
    const li = portal?.querySelector("li#fn-1");
    return li ? (new Function("return " + fn)())(li) : null;
  }, readGeom.toString())) as Geom | null;
  assertSameLine(printGeom, "static surface (print portal)");
  await page.emulateMedia({ media: null });
});

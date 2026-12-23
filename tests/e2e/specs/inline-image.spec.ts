import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// An inline image (sharing its line with text) renders as a line-height thumbnail, while a standalone
// image stays a full-size atom. The made-up attachment id does not load, so this checks the max-height cap and
// display. Real wrapping is not checked. Live and view share the widget and CSS.
test("an inline image is a line-height thumbnail while a standalone image stays full-size", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1000, height: 700 } })).newPage();
  await openScratch(page, "inline-img");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Line 1: text, inline image, text. Line 3: a standalone image.
  await page.keyboard.insertText("before ![a](wks-attachment:fake-a) after\n\n![b](wks-attachment:fake-b)\n");
  await sleep(400);

  // The inline image has the thumbnail modifier and a max-height near the line height.
  const inline = page.locator("[data-pane=preview] img.cm-lp-image-inline").first();
  await expect(inline).toBeVisible();
  const inlineMax = await inline.evaluate((el) => getComputedStyle(el).maxHeight);
  expect(inlineMax, `inline max-height ${inlineMax} should be a small thumbnail cap`).not.toBe("none");
  expect(parseFloat(inlineMax), `inline max-height ${inlineMax} px`).toBeGreaterThan(0);
  expect(parseFloat(inlineMax), `inline max-height ${inlineMax} px should be ~1 line, not a full image`).toBeLessThan(48);
  // Tailwind preflight sets img { display: block }, which forces a line break, so the display must be
  // inline.
  const inlineDisplay = await inline.evaluate((el) => getComputedStyle(el).display);
  expect(inlineDisplay, `inline image display ${inlineDisplay} must flow with text, not break the line`).toBe("inline-block");

  // The standalone image (in cm-lp-image-wrap) is not capped.
  const standalone = page.locator("[data-pane=preview] .cm-lp-image-wrap img.cm-lp-image").first();
  await expect(standalone).toBeVisible();
  await expect(standalone).not.toHaveClass(/cm-lp-image-inline/);
  const standaloneMax = await standalone.evaluate((el) => getComputedStyle(el).maxHeight);
  expect(standaloneMax, "standalone image must not be thumbnail-capped").toBe("none");
  const standaloneDisplay = await standalone.evaluate((el) => getComputedStyle(el).display);
  expect(standaloneDisplay, "standalone image stays a block (centred full-size atom)").toBe("block");
});

import { expect, type Page } from "@playwright/test";
import { sleep } from "./helpers";

// Shared assertions for the space-avatar initials chip: the visual font/box ratio must be the same at
// every chip size (14px pin row, 18/20px switcher). The chip draws the glyph at a fixed 16px and
// shrinks it with `transform: scale()`, so a browser minimum-font-size cannot distort it.
//
// A separate module because Playwright does not allow one spec file to import another.

// Read from the inner glyph <span>: rendered glyph px = inner font-size × the transform's scaleX.
export const VISUAL_RATIOS = (els: Element[]): number[] =>
  els
    .filter((el) => (el.textContent ?? "").trim().length > 0)
    .map((el) => {
      const inner = el.querySelector("span");
      if (!inner) return NaN;
      const cs = getComputedStyle(inner);
      const scaleX = new DOMMatrix(cs.transform === "none" ? "" : cs.transform).a || 1;
      const visualFont = parseFloat(cs.fontSize) * scaleX; // rendered glyph px (fixed 16px × the shrink scale)
      return visualFont / el.getBoundingClientRect().height; // ÷ the box
    })
    .filter((r) => isFinite(r) && r > 0);

export async function assertConstantChipRatio(page: Page): Promise<void> {
  await page.waitForSelector("[data-testid=space-switcher]");
  await page.click("[data-testid=space-switcher]");
  await expect(page.getByTestId("space-menu")).toBeVisible();
  await sleep(200);
  // Every initials chip (role=img with text, excluding uploaded <img>) in the switcher must share one
  // visual font/box ratio. Trigger and option rows use different sizes.
  const ratios = await page.locator("[role=img]").evaluateAll(VISUAL_RATIOS);
  expect(ratios.length, "at least two initials chips are on screen").toBeGreaterThanOrEqual(2);
  const spread = Math.max(...ratios) - Math.min(...ratios);
  expect(spread, `visual font/box ratios [${ratios.map((r) => r.toFixed(3)).join(", ")}] must be constant`).toBeLessThan(0.01);
}

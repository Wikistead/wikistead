import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";
import { assertConstantChipRatio } from "../avatar-ratio";

// CJK locales often set a ~10px minimum font size. The chip draws its glyph at 16px and scales it, so
// the ratio holds under that floor. The launch flag needs its own file (`test.use` must be top-level).
test.use({ launchOptions: { args: ["--blink-settings=minimumFontSize=10"] } });

test("chip ratio stays constant even under a 10px font floor", async ({ page }) => {
  await openDemo(page);
  // Check the floor is in effect.
  const clamped = await page.evaluate(() => {
    const p = document.createElement("span");
    p.style.fontSize = "4px";
    p.textContent = "x";
    document.body.appendChild(p);
    const fs = parseFloat(getComputedStyle(p).fontSize);
    p.remove();
    return fs;
  });
  expect(clamped, "the minimumFontSize floor is active for this browser").toBeGreaterThanOrEqual(9.5);
  await assertConstantChipRatio(page);
});

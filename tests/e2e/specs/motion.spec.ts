import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// A hashed keyframe name (e.g. CSS modules rewriting `animation-name`) stops menus, dialogs and panels
// animating while class and token checks still pass, so check computed style. Playwright Chromium defaults
// to prefers-reduced-motion: no-preference, so motion is on here.

test("hover transitions are wired (computed transition-duration is non-zero)", async ({ page }) => {
  await openDemo(page);
  // Any shared Button will do. The edit toggle is always present in read mode.
  const dur = await page.getByTestId("edit-toggle").evaluate((el) => getComputedStyle(el).transitionDuration);
  // --dur-fast is 120ms. The button transitions several properties, so the computed value is a list
  // ("0.12s, 0.12s, ..."). It must contain 0.12s and not be all "0s".
  expect(dur).toContain("0.12s");
  expect(dur).not.toBe("0s");
});

test("menu open animation resolves to a real keyframe", async ({ page }) => {
  await openDemo(page);
  await page.click("[data-testid=space-switcher]");
  const menu = page.locator("[data-testid=space-menu]");
  await menu.waitFor();
  const anim = await menu.evaluate((el) => {
    const s = getComputedStyle(el);
    return { name: s.animationName, duration: s.animationDuration };
  });
  // The menu (Radix DropdownMenu) animates via tw-animate-css `animate-in`: a real keyframe with a
  // non-zero duration.
  expect(anim.name).not.toBe("none");
  expect(anim.duration).not.toBe("0s");
});

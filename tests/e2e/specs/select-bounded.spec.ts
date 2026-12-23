import { test, expect } from "@playwright/test";
import { sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The DS Select opens a bounded popper below its trigger. Radix's "item-aligned" mode overlays the
// trigger and grows as you wheel-scroll. Checked on the member role picker in a short window: the popup
// sits under the trigger, fits the viewport, and wheel-scrolling scrolls inside it.

test("the select dropdown stays bounded and scrolls inside, instead of growing to the viewport", async ({ browser }) => {
  // A short window, so the picker is taller than the window without creating extra spaces.
  const page = await (await newContext(browser, { viewport: { width: 1000, height: 400 } })).newPage();
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 10_000 });
  await sleep(600);

  // A person's row (groups share this table, so the first row may be a group).
  const trigger = page.locator("tr:not([data-testid='member-row-group'])")
    .locator("[data-testid=member-role-select]").first();
  await expect(trigger).toBeEnabled({ timeout: 8000 });
  await trigger.click();

  const viewport = page.viewportSize()!;
  const trigBox = (await trigger.boundingBox())!;

  const content = page.locator("[data-slot=select-content]");
  await expect(content).toBeVisible({ timeout: 8000 });
  const before = (await content.boundingBox())!;

  // Bounded: inside the viewport and on one side of the trigger (below, or above if there is no room),
  // not overlaying it.
  expect(before.height, "popup no taller than the viewport").toBeLessThanOrEqual(viewport.height + 1);
  const below = before.y >= trigBox.y + trigBox.height - 2;
  const above = before.y + before.height <= trigBox.y + 2;
  expect(below || above, `popup sits beside the trigger, not over it (trigger ${trigBox.y}-${trigBox.y + trigBox.height}, popup ${before.y}-${before.y + before.height})`).toBe(true);

  // Wheel-scrolling scrolls inside the popup and it stays bounded. Exact height is not asserted: once the
  // list bottoms out the page scrolls and the popper re-measures.
  await content.hover();
  for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 160); await sleep(80); }
  const after = (await content.boundingBox())!;
  expect(after.height, `still bounded after scrolling (was ${before.height}, now ${after.height})`).toBeLessThanOrEqual(viewport.height + 1);
  // The content inside scrolled.
  const scrolled = await content.evaluate((el) => {
    const vp = el.querySelector("[data-radix-select-viewport]") as HTMLElement | null;
    return vp ? vp.scrollTop : -1;
  });
  expect(scrolled, "the list scrolled inside the bounded popup").toBeGreaterThan(0);
});

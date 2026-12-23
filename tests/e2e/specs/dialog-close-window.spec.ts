import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A closing dialog stops taking clicks at once and still fades out. Needs real hit-testing during the
// animation (`ds-controls.css`, `[data-state="closed"]`).
test("a closing dialog stops taking clicks at once, and still fades out", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1280, height: 720 } })).newPage();
  await openDemo(page);
  await sleep(1200);

  // A point outside the dialog. Only whether the closing dialog still covers it matters.
  const aim = { x: 60, y: 400 };
  const under = (label: string) => `${label}`;
  void under;

  await page.keyboard.press("Control+k");
  await expect(page.locator("[role=dialog]")).toBeVisible({ timeout: 10000 });
  await sleep(300);

  const trace = await page.evaluate((pt) => new Promise<{ firstReachableMs: number; sawFade: boolean; frames: [number, string, string][] }>((resolve) => {
    const frames: [number, string, string][] = [];
    const t0 = performance.now();
    let firstReachableMs = -1;
    let sawFade = false;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const tick = () => {
      const t = Math.round(performance.now() - t0);
      const ov = document.querySelector('[data-slot="dialog-overlay"]') as HTMLElement | null;
      const hit = document.elementFromPoint(pt.x, pt.y);
      const inDialog = !!hit?.closest('[role="dialog"], [data-slot="dialog-overlay"]');
      const opacity = ov ? Number(getComputedStyle(ov).opacity) : NaN;
      // The overlay must be seen mounted and part-way transparent.
      if (ov && opacity > 0 && opacity < 1) sawFade = true;
      if (!inDialog && firstReachableMs < 0) firstReachableMs = t;
      frames.push([t, inDialog ? "dialog" : "page", ov ? `${opacity.toFixed(2)} pe=${getComputedStyle(ov).pointerEvents} inline=${ov.style.pointerEvents || "-"}` : "unmounted"]);
      if (t > 400) return resolve({ firstReachableMs, sawFade, frames });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), aim);

  console.log("[dialog-close] first frame the page is reachable again:", trace.firstReachableMs, "ms");
  console.log("[dialog-close] frames:", JSON.stringify(trace.frames.slice(0, 12)));

  // Allow about one frame, far less than the exit animation.
  expect(trace.firstReachableMs, "the page must be clickable again within a frame of the close").toBeGreaterThanOrEqual(0);
  expect(trace.firstReachableMs, "a click must not be swallowed for the length of the exit animation").toBeLessThan(50);

  // The fade must not have been removed to achieve that.
  expect(trace.sawFade, "the overlay must still fade out (mounted and part-way transparent at some frame)").toBe(true);
});

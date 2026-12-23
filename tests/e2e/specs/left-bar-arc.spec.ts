import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { decodePng, type Bitmap } from "../paint";

// The two top corners of a box with a left bar are cut by the same arc. A strip with
// `border-radius: inherit` gets its radius clamped to half its width (3px wide → 1.5px), while the box
// is cut at the full radius. `getComputedStyle` reports the specified value, so this reads pixels.

/** How far in from an edge the box's own paint starts, row by row down a corner arc. The shot includes
 *  a margin so its first pixel is outside the box. `pad` is where the box begins. */
function cornerProfile(bm: Bitmap, rows: number, pad: number): { left: number[]; right: number[] } {
  const bg = [bm.data[0], bm.data[1], bm.data[2]] as const;
  const differs = (x: number, y: number) => {
    const o = (y * bm.width + x) * 4;
    return Math.abs(bm.data[o] - bg[0]) + Math.abs(bm.data[o + 1] - bg[1]) + Math.abs(bm.data[o + 2] - bg[2]) > 12;
  };
  const left: number[] = [];
  const right: number[] = [];
  for (let i = 0; i < rows; i++) {
    const y = pad + i;
    let l = pad;
    while (l < bm.width && !differs(l, y)) l++;
    let r = pad;
    while (r < bm.width && !differs(bm.width - 1 - r, y)) r++;
    left.push(l - pad);
    right.push(r - pad);
  }
  return { left, right };
}

test("the two top corners of a bar-carrying box are cut by the same arc", async ({ page }) => {
  test.setTimeout(120_000);
  await openScratch(page, "bar-arc");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::warning\nheads up\n:::\n\ntail\n");
  await sleep(1500);

  const box = page.locator("[data-pane=preview] .cm-lp-callout-panel").first();
  await expect(box, "the fixture rendered a bar-carrying box").toBeVisible({ timeout: 15_000 });

  for (const [radius, barW] of [["4px", "3px"], ["8px", "3px"], ["4px", "6px"], ["10px", "2px"]] as const) {
    await page.evaluate(({ radius, barW }) => {
      document.documentElement.style.setProperty("--wks-bar-w", barW);
      const el = document.querySelector<HTMLElement>("[data-pane=preview] .cm-lp-callout-panel")!;
      el.style.borderRadius = radius;
    }, { radius, barW });
    await sleep(150);

    const PAD = 4;
    const rect = (await box.boundingBox())!;
    const rows = Math.round(parseFloat(radius));
    const bm = decodePng(await page.screenshot({
      clip: { x: rect.x - PAD, y: rect.y - PAD, width: rect.width + PAD * 2, height: rows + PAD * 2 },
    }));
    expect(rows, `radius ${radius}: enough rows to see an arc`).toBeGreaterThan(1);

    const p = cornerProfile(bm, rows, PAD);
    // The corner actually curves (a square box must not satisfy this).
    expect(Math.max(...p.left, ...p.right), `radius ${radius}: the corner has an arc at all`).toBeGreaterThan(0);

    for (let i = 0; i < rows; i++) {
      expect(Math.abs(p.left[i] - p.right[i]),
        `radius ${radius} / bar ${barW}: row ${i} — paint starts ${p.left[i]}px in on the left and ${p.right[i]}px in on the right`)
        .toBeLessThanOrEqual(1);
    }
  }
});

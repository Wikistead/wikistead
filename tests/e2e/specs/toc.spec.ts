import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The TOC scroll-spy: a dark current heading plus a light layer for on-screen sections, on the rail
// and the narrow overlay. The rail needs a wide viewport to fit beside the reading column.
const LONG_TITLE = "A deliberately very long page title that wraps onto two lines in the frosted header band";

test("a TOC jump stays active under a two-line title band", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1600, height: 720 } })).newPage();
  await openScratch(page, LONG_TITLE);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  const filler = (n: string) => Array.from({ length: 20 }, (_, i) => `${n} paragraph ${i} lorem ipsum dolor sit amet consectetur.`).join("\n\n");
  await page.keyboard.insertText(
    `# Alpha Heading\n\n${filler("A")}\n\n# Bravo Heading\n\n${filler("B")}\n\n# Charlie Heading\n\n${filler("C")}\n\n# Delta Heading\n\nshort tail\n`,
  );
  await sleep(600);

  // the title band wraps to two lines
  const bandH = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".cm-content")!).paddingTop) || 0);
  expect(bandH, `title band height ${bandH} should exceed 48px`).toBeGreaterThan(48);

  const rail = page.locator("[data-testid=toc][data-variant=rail]");
  await expect(rail).toBeVisible({ timeout: 8000 });
  const items = rail.getByTestId("toc-item");
  await expect(items).toHaveCount(4);

  // the rail grows into the free right margin
  const railW = await rail.evaluate((el) => el.getBoundingClientRect().width);
  expect(railW, `rail width ${railW} should exceed 210px`).toBeGreaterThan(210);

  // the clicked heading stays active through the programmatic jump scroll
  await items.nth(2).click();
  await sleep(500);
  await expect(items.nth(2)).toHaveAttribute("data-active", "");
  await expect(items.nth(1)).not.toHaveAttribute("data-active", "");

  // At the very bottom the short last section is light. The wheel event releases
  // the jump hold.
  await page.locator(".cm-scroller").evaluate((el) => {
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    el.scrollTop = el.scrollHeight;
  });
  await sleep(400);
  await expect(items.nth(3)).toHaveAttribute("data-visible", "");

  // clicking the short last section makes it the active one
  await items.nth(3).click();
  await sleep(500);
  await expect(items.nth(3)).toHaveAttribute("data-active", "");
  await expect(items.nth(2)).not.toHaveAttribute("data-active", "");
});

// Every on-screen section lights, and the light tier is visibly distinct from idle.
test("on-screen sections are lit and distinct from idle ones", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1600, height: 780 } })).newPage();
  await openScratch(page, "toc-visible-layers");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // many short sections, so several are on screen at once
  await page.keyboard.insertText(Array.from({ length: 9 }, (_, i) => `# Section ${i + 1}\n\npara ${i} lorem ipsum dolor sit amet.`).join("\n\n") + "\n");
  await sleep(700);
  const rail = page.locator("[data-testid=toc][data-variant=rail]");
  await expect(rail).toBeVisible({ timeout: 8000 });
  const items = rail.getByTestId("toc-item");
  await expect(items).toHaveCount(9);
  await sleep(400); // let the initial scroll-spy run

  const visibleCount = await items.evaluateAll((els) => els.filter((e) => e.hasAttribute("data-visible")).length);
  expect(visibleCount, `light-visible section count ${visibleCount} should be ≥2`).toBeGreaterThanOrEqual(2);

  // a light item differs from an idle one in text colour and background
  const contrast = await items.evaluateAll((els) => {
    const light = els.find((e) => e.hasAttribute("data-visible") && !e.hasAttribute("data-active"));
    const idle = els.find((e) => !e.hasAttribute("data-visible") && !e.hasAttribute("data-active"));
    if (!light || !idle) return null;
    const lc = getComputedStyle(light), ic = getComputedStyle(idle);
    return { lightColor: lc.color, idleColor: ic.color, lightBg: lc.backgroundColor };
  });
  expect(contrast, "there is both a light and an idle item to compare").not.toBeNull();
  expect(contrast!.lightColor, "the light item's text colour differs from idle").not.toBe(contrast!.idleColor);
  expect(contrast!.lightBg, "the light item carries a background wash (idle has none)").not.toBe("rgba(0, 0, 0, 0)");
});

// With an intro above the first heading, the active layer falls back to the topmost on-screen
// heading.
test("a heading below a top intro is still highlighted", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1600, height: 720 } })).newPage();
  await openScratch(page, "toc-intro-fallback");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // the intro puts the top sample point above the first heading
  const intro = Array.from({ length: 6 }, (_, i) => `Intro paragraph ${i} lorem ipsum dolor sit amet consectetur adipiscing.`).join("\n\n");
  await page.keyboard.insertText(`${intro}\n\n# First Heading\n\nbody one\n\n# Second Heading\n\nbody two\n\n# Third Heading\n\nbody three\n`);
  await sleep(600);
  const rail = page.locator("[data-testid=toc][data-variant=rail]");
  await expect(rail).toBeVisible({ timeout: 8000 });
  const items = rail.getByTestId("toc-item");
  await expect(items).toHaveCount(3);
  // the wheel event releases any jump hold
  await page.locator(".cm-scroller").evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 0; });
  await sleep(400);
  const anyHi = await items.evaluateAll((els) => els.filter((e) => e.hasAttribute("data-active") || e.hasAttribute("data-visible")).length);
  expect(anyHi, "a visible heading must not be left unlit under a top intro").toBeGreaterThanOrEqual(1);
  await expect(items.nth(0)).toHaveAttribute("data-active", "");
});

// The narrow overlay TOC carries the light layer too.
test("the narrow overlay TOC shows the two-layer highlight", async ({ browser }) => {
  // start wide (the edit toggle is in the header), then narrow to get the overlay
  const page = await (await newContext(browser, { viewport: { width: 1600, height: 720 } })).newPage();
  await openScratch(page, "toc-overlay-visible");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(Array.from({ length: 9 }, (_, i) => `# Section ${i + 1}\n\npara ${i} lorem ipsum dolor sit amet.`).join("\n\n") + "\n");
  await sleep(400);
  // Use 900px. Below md the TOC is a sheet instead of an overlay
  await page.setViewportSize({ width: 900, height: 720 });
  await sleep(400);
  // a wheel reveals the overlay and updates the visible set
  await page.locator(".cm-scroller").evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = el.scrollHeight / 3; });
  await sleep(400);
  const overlay = page.locator("[data-testid=toc][data-variant=overlay]");
  await expect(overlay).toBeAttached({ timeout: 8000 });
  const items = overlay.getByTestId("toc-item");
  const visibleCount = await items.evaluateAll((els) => els.filter((e) => e.hasAttribute("data-visible")).length);
  expect(visibleCount, "the overlay TOC receives the light-visible layer").toBeGreaterThanOrEqual(1);
});

// On a long TOC the rail scrolls to keep the active item in view.
test("the rail scrolls to keep the active item visible", async ({ browser }) => {
  // wide enough for the rail to fit, short enough for it to overflow
  const page = await (await newContext(browser, { viewport: { width: 1600, height: 520 } })).newPage();
  await openScratch(page, "toc-follow-bottom");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  const body = Array.from({ length: 16 }, (_, i) => `# Section ${i + 1}\n\n${Array.from({ length: 6 }, (_, j) => `para ${i}.${j} lorem ipsum dolor sit amet.`).join("\n\n")}`).join("\n\n");
  await page.keyboard.insertText(body + "\n");
  await sleep(700);
  const rail = page.locator("[data-testid=toc][data-variant=rail]");
  await expect(rail).toBeVisible({ timeout: 8000 });
  expect(await rail.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

  await page.locator(".cm-scroller").evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.95; });
  await sleep(400);
  const r = await rail.evaluate((nav) => {
    const active = nav.querySelector("[data-testid=toc-item][data-active]") as HTMLElement | null;
    if (!active) return { hasActive: false, inView: false };
    const nr = nav.getBoundingClientRect(), ar = active.getBoundingClientRect();
    return { hasActive: true, inView: ar.top >= nr.top - 1 && ar.bottom <= nr.bottom + 1 };
  });
  expect(r.hasActive, "an active heading is lit near the bottom").toBe(true);
  expect(r.inView, "the active item is scrolled into view in the rail").toBe(true);
});

// Hovering the overlay TOC keeps it from fading out.
test("hovering the overlay TOC holds it open past the fade timeout", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1600, height: 720 } })).newPage();
  await openScratch(page, "toc-overlay-hover");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(Array.from({ length: 10 }, (_, i) => `# Section ${i + 1}\n\npara ${i} lorem ipsum dolor.`).join("\n\n") + "\n");
  await sleep(400);
  await page.setViewportSize({ width: 900, height: 720 }); // overlay width (phones have none)
  await sleep(400);
  await page.locator(".cm-scroller").evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 200; });
  await sleep(200);
  const overlay = page.locator("[data-testid=toc][data-variant=overlay]");
  await expect(overlay).toBeAttached({ timeout: 8000 });
  // wait past the 1.2s fade while hovering
  await overlay.hover();
  await sleep(1500);
  const opacity = await overlay.evaluate((el) => getComputedStyle(el).opacity);
  expect(Number(opacity), "the overlay stays opaque while hovered (no fade-out)").toBeGreaterThan(0.9);
});

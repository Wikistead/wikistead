import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The floating explanation implementations close after the same delay and with the same exit
// animation, measured as time. Each panel is fully open before the pointer leaves, and the pointer moves
// to the same neutral point every time.
const NEUTRAL = { x: 6, y: 6 };

// Radix renders tooltip content twice. The screen-reader copy is clipped and always opaque, so it is
// filtered out. Opacity is read on the panel box, since the inner content keeps `opacity: 1`.
const VISIBLE = `[...new Set([...document.querySelectorAll("[data-role-panel], [data-slot=tooltip-content]")]
  .filter((e) => !e.closest('[role=tooltip][style*="clip"]'))
  .map((e) => e.closest("[data-slot=tooltip-content]") ?? e))]
  .filter((e) => e.getBoundingClientRect().width > 1)`;

/** Hover `trigger`, wait for a panel to be fully open, leave, and report how long it stayed. */
async function graceOf(page: Page, hover: () => Promise<void>): Promise<number | null> {
  await page.mouse.move(NEUTRAL.x, NEUTRAL.y);
  await sleep(400);
  await hover();
  // fully open: opacity 1 marks the end of the enter animation
  const opened = await page.waitForFunction(
    `(() => { const el = ${VISIBLE}[0]; return el ? Number(getComputedStyle(el).opacity) >= 1 : false })()`,
    undefined, { timeout: 6_000 }).catch(() => null);
  if (!opened) return null;

  const start = await page.evaluate(() => performance.now());
  // move in steps, because a teleporting pointer can leave the hover state believing it is still inside
  await page.mouse.move(NEUTRAL.x, NEUTRAL.y, { steps: 6 });
  const gone = await page.waitForFunction(
    `(() => ${VISIBLE}.every((e) => Number(getComputedStyle(e).opacity) === 0))()`,
    undefined, { timeout: 6_000 }).catch(() => null);
  if (!gone) return null;
  const end = await page.evaluate(() => performance.now());
  return Math.round(end - start);
}

// The panels also leave with the same exit animation. Poll from the moment the pointer leaves and keep
// every animation name seen, since one read can miss the exit or catch the enter animation.
async function namesWhileClosing(page: Page, hover: () => Promise<void>): Promise<string[] | null> {
  await page.mouse.move(NEUTRAL.x, NEUTRAL.y);
  await sleep(400);
  await hover();
  const opened = await page.waitForFunction(
    `(() => { const el = ${VISIBLE}[0]; return el ? Number(getComputedStyle(el).opacity) >= 1 : false })()`,
    undefined, { timeout: 6_000 }).catch(() => null);
  if (!opened) return null;

  await page.mouse.move(NEUTRAL.x, NEUTRAL.y, { steps: 6 });
  const seen = await page.evaluate(async (visibleExpr) => {
    const names = new Set<string>();
    const deadline = performance.now() + 4_000;
    while (performance.now() < deadline) {
      const els = eval(visibleExpr) as HTMLElement[];
      if (!els.length) break;
      for (const el of els) {
        // the animation runs on the panel's box. The child keeps `opacity: 1` and no animation
        const box = (el.closest("[data-slot=tooltip-content]") ?? el.closest("[role=tooltip]") ?? el) as HTMLElement;
        const cs = getComputedStyle(box);
        if (Number(cs.opacity) < 1) names.add(cs.animationName);
      }
      await new Promise((r) => setTimeout(r, 8));
    }
    return [...names];
  }, VISIBLE);
  return seen;
}

test("every floating explanation closes with the same exit animation", async ({ page }) => {
  test.setTimeout(180_000);
  await openDemo(page);

  await page.goto("/admin/roles");
  await page.waitForSelector("[class*=cursor-help]", { timeout: 15_000 });
  await sleep(600);
  const radix = await namesWhileClosing(page, async () => {
    const t = page.locator("css=[class*=cursor-help]").first();
    const b = (await t.boundingBox())!;
    await page.mouse.move(b.x - 20, b.y + b.height / 2);
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 });
  });

  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });
  await sleep(600);
  const hand = await namesWhileClosing(page, async () => {
    const t = page.getByTestId("member-role-select").first();
    const b = (await t.boundingBox())!;
    await page.mouse.move(b.x - 20, b.y + b.height / 2);
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 });
  });

  // both implementations were reached
  expect(radix, "the Radix panel opened and closed").not.toBeNull();
  expect(hand, "the hand-placed hint opened and closed").not.toBeNull();

  // Fading with the enter animation still named, or with none, means no exit animation was defined.
  for (const [name, seen] of [["Radix", radix!], ["the hand-placed hint", hand!]] as const) {
    const exits = seen.filter((n) => n !== "enter" && n !== "none" && n !== "");
    expect(exits.length, `${name} animates on the way out; names seen while it faded: ${JSON.stringify(seen)}`)
      .toBeGreaterThan(0);
  }
  // and it is the same exit animation
  expect(new Set([...radix!, ...hand!].filter((n) => n !== "enter" && n !== "none" && n !== "")).size,
    `the two mechanisms run different exits: Radix ${JSON.stringify(radix)} / hand-placed ${JSON.stringify(hand)}`)
    .toBe(1);
});

test("every floating explanation waits the same delay before it closes", async ({ page }) => {
  test.setTimeout(180_000);
  await openDemo(page);

  // 1. The Radix panel: a role name on the roles screen.
  await page.goto("/admin/roles");
  await page.waitForSelector("[class*=cursor-help]", { timeout: 15_000 });
  await sleep(600);
  const radix = await graceOf(page, async () => {
    const t = page.locator("css=[class*=cursor-help]").first();
    const b = (await t.boundingBox())!;
    await page.mouse.move(b.x - 20, b.y + b.height / 2);
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 });
  });

  // 2. The hint `Select` shows for its current value.
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });
  await sleep(600);
  const select = await graceOf(page, async () => {
    const t = page.getByTestId("member-role-select").first();
    const b = (await t.boundingBox())!;
    await page.mouse.move(b.x - 20, b.y + b.height / 2);
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 });
  });

  // both implementations were reached
  expect(radix, "the Radix panel opened and closed").not.toBeNull();
  expect(select, "the hand-placed hint opened and closed").not.toBeNull();

  // With the grace period a panel closes after ~180-225ms, without it after ~98ms (exit animation
  // only), so a floor between the two is checked as well as agreement.
  for (const [name, ms] of [["Radix", radix!], ["Select", select!]] as const) {
    expect(ms, `${name} closed in ${ms}ms, below the grace period`).toBeGreaterThan(140);
  }
  // and they agree
  expect(Math.abs(radix! - select!),
    `the implementations disagree on the closing grace — Radix ${radix}ms, Select ${select}ms`)
    .toBeLessThanOrEqual(90);
});

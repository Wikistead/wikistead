import { test, expect, type Page } from "@playwright/test";

// Every settings tab sits in the same frame and uses the same heading. Needs a real layout engine:
// the property is a computed distance, which happy-dom cannot measure. The tabs are read from the
// rendered rail, so a tab added later is covered automatically.

const RAIL_TABS = '[data-testid^="settings-tab-"]';

/** The two steps the shell offers, and nothing else (SETTINGS_WIDTHS: page / wide). */
const TIERS = [720, 920];

type Frame = {
  tab: string;
  left: number;
  top: number;
  width: number;
  tier: string | null;
  /** The heading's computed look, as one comparable string. `null` = the tab drew no heading. */
  heading: string | null;
};

/**
 * The properties that decide whether two headings look alike. A full computed-style diff would also
 * pick up widths, which differ by design. Preflight strips h1-h6 and settings panes sit outside
 * `.wks-prose`, so a heading not drawn by the shell renders at body size.
 */
const HEADING_PROPS = ["fontSize", "fontWeight", "fontFamily", "lineHeight", "color", "marginTop", "marginBottom"] as const;

/**
 * Measure one tab: the gap between the scrolling section and its content column, and the column's
 * maximum width. The pane is found by its data attribute, so a tab with no pane is reported as such.
 */
async function measure(page: Page, tab: string): Promise<Frame> {
  return page.evaluate(({ tabKey, headingProps }) => {
    const section = document.querySelector("section.overflow-y-auto");
    const pane = section?.querySelector<HTMLElement>("[data-settings-pane]");
    if (!section || !pane) return { tab: tabKey, left: -1, top: -1, width: -1, tier: null, heading: null };
    const s = section.getBoundingClientRect();
    const p = pane.getBoundingClientRect();
    // Found by the attribute the shell writes (never by `h2`), so a hand-written heading is reported as
    // missing.
    const h = pane.querySelector<HTMLElement>("[data-settings-heading]");
    const cs = h && getComputedStyle(h);
    return {
      tab: tabKey,
      left: Math.round(p.left - s.left),
      top: Math.round(p.top - s.top),
    // Read the cap. The painted width of a narrow viewport would just report the viewport.
      width: Math.round(parseFloat(getComputedStyle(pane).maxWidth)),
      tier: pane.getAttribute("data-settings-pane"),
      heading: cs ? headingProps.map((k) => `${k}=${cs[k as never]}`).join(" ") : null,
    };
  }, { tabKey: tab, headingProps: [...HEADING_PROPS] });
}

/** Walk whatever the rail is showing, and measure each one. */
async function walk(page: Page, root: string): Promise<Frame[]> {
  await page.goto(root);
  await expect(page.locator(RAIL_TABS).first(), `the rail rendered at ${root}`).toBeVisible({ timeout: 30_000 });
  // Each rail link's href is where that surface lives.
  const tabs = await page.locator(RAIL_TABS).evaluateAll((els) => els.map((e) => ({
    key: e.getAttribute("data-testid")!.replace("settings-tab-", ""),
    href: (e as HTMLAnchorElement).getAttribute("href")!,
  })));
  expect(tabs.length, `${root} has tabs to walk`).toBeGreaterThan(3);

  const out: Frame[] = [];
  for (const { key, href } of tabs) {
    // Navigate per tab instead of clicking: after a click the previous tab's pane stays in the DOM
    // while the next one mounts, so a wait for "a pane" would measure the old tab.
    await page.goto(href);
    await page.locator("section.overflow-y-auto [data-settings-pane]").first()
      .waitFor({ state: "attached", timeout: 20_000 })
      .catch(() => { /* recorded as tier: null below, the defect this walk looks for */ });
    out.push(await measure(page, `${root} ${key}`));
  }
  return out;
}

test("every settings tab has the same frame, one of two widths, and the same heading", async ({ page }) => {
  test.setTimeout(240_000);
  // Wide viewport so the widest tier is not limited by the window.
  await page.setViewportSize({ width: 1400, height: 900 });

  // Admin, a space's own tabs and the account settings. The space is the seeded demo space.
  const frames = [
    ...await walk(page, "/admin"),
    ...await walk(page, "/spaces/demo_space/settings/general"),
    ...await walk(page, "/settings/account"),
  ];

  // 0. The three consoles have more than twenty-five tabs. Far fewer means a rail did not render.
  expect(frames.length, `tabs measured: ${frames.map((f) => f.tab).join(", ")}`).toBeGreaterThan(20);

  // 1. Every tab has a frame (a tab with no pane measures -1).
  const frameless = frames.filter((f) => f.tier === null);
  expect(frameless.map((f) => f.tab), "these tabs render no content column at all").toEqual([]);

  // 2. The gap is identical everywhere, since it comes from one place.
  const lefts = [...new Set(frames.map((f) => f.left))];
  const tops = [...new Set(frames.map((f) => f.top))];
  expect(lefts, `left gaps differ: ${JSON.stringify(frames.map((f) => [f.tab, f.left]))}`).toHaveLength(1);
  expect(tops, `top gaps differ: ${JSON.stringify(frames.map((f) => [f.tab, f.top]))}`).toHaveLength(1);
  // It is a real gap.
  expect(lefts[0], "the left gap is nonzero").toBeGreaterThan(8);
  expect(tops[0], "the top gap is nonzero").toBeGreaterThan(8);

  // 3. The width is one of the defined tiers. A hand-written max-width fails.
  const strays = frames.filter((f) => !TIERS.includes(f.width));
  expect(strays.map((f) => [f.tab, f.width]), `widths outside ${TIERS.join(" / ")}`).toEqual([]);

  // 4. The tier a tab declares matches the width it renders. The attribute and the class are written
  //    side by side on ~30 roots and can drift apart while passing every check above.
  const named: Record<string, number> = { page: 720, wide: 920 };
  const mismatched = frames.filter((f) => f.tier !== null && named[f.tier] !== f.width);
  expect(mismatched.map((f) => [f.tab, f.tier, f.width]), "these name one step and wear another").toEqual([]);

  // 5. Every tab has a heading drawn by the shell, and all headings look the same (computed style,
  //    since a class list cannot show what preflight strips).
  const headless = frames.filter((f) => f.heading === null);
  expect(headless.map((f) => f.tab), "these tabs render no heading the shell drew").toEqual([]);
  const looks = [...new Set(frames.map((f) => f.heading))];
  expect(
    looks,
    `headings differ:\n${frames.map((f) => `  ${f.tab}: ${f.heading}`).join("\n")}`,
  ).toHaveLength(1);
  // The heading also has to look like a heading.
  const size = parseFloat(looks[0]!.match(/fontSize=([\d.]+)px/)![1]!);
  const weight = parseInt(looks[0]!.match(/fontWeight=(\d+)/)![1]!, 10);
  expect(size, `the heading is larger than the UI text it sits above (${looks[0]})`).toBeGreaterThan(16);
  expect(weight, `the heading is heavier than body weight (${looks[0]})`).toBeGreaterThan(400);
});

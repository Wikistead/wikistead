import { test, expect, type Page } from "@playwright/test";

// No settings pane paints a large surface in the rail's colour (`bg-panel`). The token is legitimately
// used on inputs and small controls, so the painted area is measured in a real layout. Tabs come from
// the rendered rail, as in settings-frame.

const RAIL = '[data-testid^="settings-tab-"]';

/**
 * Form controls are exempt: a filled input is this design system's input. With that exemption a heavy
 * surface paints tens of percent of its pane, while the heaviest legitimate case (a segmented control)
 * is around 4%.
 */
const FORM = ["input", "textarea", "select", "button", "label"];

/** How much of a pane is painted in the rail's colour by things that are not form controls. */
async function paintedFraction(page: Page): Promise<{ pct: number; worst: string } | null> {
  return page.evaluate(({ form }) => {
    const pane = document.querySelector<HTMLElement>("section.overflow-y-auto [data-settings-pane]");
    const rail = document.querySelector<HTMLElement>("nav[aria-label]");
    if (!pane || !rail) return null;
    const railBg = getComputedStyle(rail).backgroundColor;
    const rect = pane.getBoundingClientRect();
    const paneArea = rect.width * Math.max(pane.scrollHeight, rect.height);
    if (!paneArea) return null;
    let painted = 0, largest = 0, worst = "";
    const counted: HTMLElement[] = [];
    for (const el of pane.querySelectorAll<HTMLElement>("*")) {
      if (getComputedStyle(el).backgroundColor !== railBg) continue;
      if (form.includes(el.tagName.toLowerCase())) continue;
      // A painted child of a painted parent is the same paint, counted once.
      if (counted.some((a) => a.contains(el))) continue;
      counted.push(el);
      const rc = el.getBoundingClientRect();
      const a = rc.width * Math.max(rc.height, el.scrollHeight);
      painted += a;
      if (a > largest) { largest = a; worst = `${el.tagName.toLowerCase()}.${(el.className || "").toString().slice(0, 60)}`; }
    }
    return { pct: Math.round((painted / paneArea) * 100), worst };
  }, { form: FORM });
}

test("no settings tab paints a surface in the rail's colour", async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1400, height: 900 });

  const heavy: string[] = [];
  let walked = 0;
  for (const root of ["/admin", "/spaces/demo_space/settings/general", "/settings/account"]) {
    await page.goto(root);
    await expect(page.locator(RAIL).first(), `the rail rendered at ${root}`).toBeVisible({ timeout: 30_000 });
    const tabs = await page.locator(RAIL).evaluateAll((els) => els.map((e) => ({
      key: e.getAttribute("data-testid")!.replace("settings-tab-", ""),
      href: (e as HTMLAnchorElement).getAttribute("href")!,
    })));
    for (const { key, href } of tabs) {
      await page.goto(href);
      await page.locator("section.overflow-y-auto [data-settings-pane]").first()
        .waitFor({ state: "attached", timeout: 20_000 }).catch(() => { /* the settings-frame walk reports that failure */ });
      const r = await paintedFraction(page);
      if (!r) continue;
      walked++;
      // 10%: above every legitimate case (the theme tab's segmented control is 4%) and far below the
      // heavy surfaces this catches (46% and 68%).
      if (r.pct > 10) heavy.push(`${root} ${key}: ${r.pct}% — ${r.worst}`);
    }
  }

  // The walk found tabs.
  expect(walked, "tabs measured").toBeGreaterThan(20);
  expect(heavy, "these tabs paint a surface in the navigation rail's own colour").toEqual([]);
});

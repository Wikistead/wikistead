import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Nothing inside a floating explanation extends past its panel. `HINT_PANEL_W` is the panel width. Its
// content area is narrower by padding and border, so content sized to the same width overflows. A
// text-overflow check would not see a child that is simply wider than its parent.
const SCREENS = [
  { name: "roles", url: "/admin/roles" },
  { name: "tenant members", url: "/admin/members" },
  { name: "space members", url: "/spaces/demo_space/settings/members" },
];

type Spill = { where: string; testid: string | null; child: string; over: number };

/** Hover every `cursor: help` trigger and measure what appears against the box that draws it. */
async function spillsOn(page: Page, where: string): Promise<{ spills: Spill[]; kinds: string[] }> {
  // The hand-placed panels (`Select`'s hint, the group mark) open on hovering a control and carry
  // `HINT_PANEL_W`, so they are hovered too.
  const triggers = page.locator(
    "css=[class*=cursor-help], [data-testid=group-role-name], [data-testid=group-roles-mark], " +
    "[data-testid$=-role-select], [data-testid$=-capability-select], [data-testid=grant-relation]");
  const n = Math.min(await triggers.count(), 8);
  const out: Spill[] = [];
  const kinds = new Set<string>();
  for (let i = 0; i < n; i++) {
    const t = triggers.nth(i);
    if (!(await t.isVisible().catch(() => false))) continue;
    await t.scrollIntoViewIfNeeded().catch(() => {});
    const box = await t.boundingBox();
    if (!box) continue;
    await page.mouse.move(box.x - 24, box.y + box.height / 2);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
    await page.waitForTimeout(450);
    const seen = await page.evaluate((w) => {
      const found: { where: string; testid: string | null; child: string; over: number }[] = [];
      const met = new Set<string>();
      // Collect the boxes that draw a panel (they have the width and padding). `data-role-panel` marks the
      // inner content, which would be measured against itself.
      const panels = [...document.querySelectorAll<HTMLElement>(
        "[data-testid$=-hint], [data-testid=select-hint], [data-testid=group-roles-list], [data-slot=tooltip-content]")]
        // skip the clipped accessibility copy
        .filter((e) => !e.closest('[role=tooltip][style*="clip"]'))
        .filter((e) => e.getBoundingClientRect().width > 1);
      for (const p of panels) {
        // `radix` sizes to its content. `placed` has the shared fixed width and can overflow
        met.add(p.getAttribute('data-slot') === 'tooltip-content' ? 'radix' : 'placed');
        const r = p.getBoundingClientRect();
        const cs = getComputedStyle(p);
        // the content box: the room left after border and padding
        const left = r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
        const right = r.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
        for (const kid of p.querySelectorAll<HTMLElement>("*")) {
          // Radix's pointer svg sticks out on purpose, inside a span, so skip both.
          if (kid.closest("svg") || kid.tagName.toLowerCase() === "svg") continue;
          if (kid.hasAttribute("data-radix-popper-arrow") || kid.querySelector("svg")) continue;
          // the clipped accessibility copy again, excluded at the child level too
          if (kid.closest('[role=tooltip][style*="clip"]')) continue;
          const k = kid.getBoundingClientRect();
          if (k.width === 0) continue;
          const over = Math.round(Math.max(k.right - right, left - k.left));
          if (over > 1) {
            found.push({
              where: w,
              testid: p.getAttribute("data-testid") ?? p.getAttribute("data-slot"),
              child: `${kid.tagName.toLowerCase()}.${kid.className?.toString().slice(0, 40)}`,
              over,
            });
          }
        }
      }
      return { found, met: [...met] };
    }, where);
    out.push(...seen.found);
    for (const k of seen.met) kinds.add(k);
    await page.mouse.move(4, 4);
    await page.waitForTimeout(200);
  }
  return { spills: out, kinds: [...kinds] };
}

for (const lang of ["en", "ja"]) {
  test(`nothing inside a hint panel reaches past its box (${lang})`, async ({ page }) => {
    test.setTimeout(180_000);
    // Japanese packs more into the same width, so run both languages.
    await page.addInitScript((l) => { try { localStorage.setItem("wks.lang", l); } catch { /* private mode */ } }, lang);
    await openDemo(page);

    const spills: Spill[] = [];
    let panels = 0;
    const kinds = new Set<string>();
    for (const s of SCREENS) {
      await page.goto(s.url);
      await page.waitForTimeout(1200);
      const found = await spillsOn(page, s.name);
      spills.push(...found.spills);
      for (const k of found.kinds) kinds.add(k);
      panels += await page.evaluate(() =>
        document.querySelectorAll("[data-role-panel], [data-slot=tooltip-content]").length);
    }
    // panels were found
    expect(panels, "the walk raised panels to measure").toBeGreaterThan(0);
    // including the hand-placed kind, which has the shared width
    expect([...kinds], `only one kind of panel was found: ${JSON.stringify([...kinds])}`).toContain("placed");
    expect(spills, `content extends past its panel: ${JSON.stringify(spills)}`).toEqual([]);
  });
}

import { test, expect, type Page } from "@playwright/test";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Selected radios, checkboxes and switches use the brand accent (`primary` = --accent). The shadcn
// `accent` utility is a trap here: tokens.css maps it to --panel-2 (a faint grey). Checks the DS RadioGroup's checked
// dot against the resolved --accent in light and dark.
async function resolvedVars(page: Page): Promise<{ accent: string; panel2: string }> {
  return page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.position = "absolute";
    document.body.appendChild(probe);
    const resolve = (v: string) => {
      probe.style.backgroundColor = `var(${v})`;
      return getComputedStyle(probe).backgroundColor;
    };
    const out = { accent: resolve("--accent"), panel2: resolve("--panel-2") };
    probe.remove();
    return out;
  });
}

async function checkSurface(page: Page) {
  await page.goto("/settings/account/editor");
  const choices = page.locator("[data-slot=radio-group-choice]");
  await choices.first().waitFor({ timeout: 10000 });
  const { accent, panel2 } = await resolvedVars(page);
  expect(accent).not.toBe(panel2); // the two tokens differ

  await choices.first().click();
  const checked = page.locator('[data-slot=radio-group-choice][data-state="checked"]').first();
  await expect(checked).toBeVisible();
  // The ring paints its dot as a background gradient (see control-alignment.spec.ts), so the colour is
  // in the gradient stops.
  const ring = checked.locator("span[class*=rounded-full]").first();
  const dotPaint = await ring.evaluate((el) => getComputedStyle(el).backgroundImage);
  expect(dotPaint, "the checked dot is painted in the brand accent").toContain(accent);
  expect(dotPaint, "…and never in the faint hover grey").not.toContain(panel2);
  // The row border also turns accent when checked (poll: 120ms colour transition).
  await expect
    .poll(() => checked.evaluate((el) => getComputedStyle(el).borderTopColor), { timeout: 3000 })
    .toBe(accent);
}

test("selected radio dot uses the brand accent (light)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.addInitScript(() => localStorage.setItem("wks.theme", "light"));
  await checkSurface(page);
});

test("selected radio dot uses the brand accent (dark)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.addInitScript(() => localStorage.setItem("wks.theme", "dark"));
  await checkSurface(page);
});

// The checked dot is painted and nothing rests on a transform (a resting transform skips device-pixel
// snapping, and Tailwind v4's `scale-*` and `transform-none` are separate properties). The dot geometry
// is checked in control-alignment.spec.ts.
for (const dsf of [1, 1.25]) {
  test(`the checked radio dot is painted with no transform (dsf ${dsf})`, async ({ browser }) => {
    const page = await (await newContext(browser, { deviceScaleFactor: dsf })).newPage();
    await page.goto("/settings/account/editor");
    const choices = page.locator("[data-slot=radio-group-choice]");
    await choices.first().waitFor({ timeout: 10000 });
    const { accent } = await resolvedVars(page);
    const rings = await page.evaluate(() => {
      const out: { paint: string; scale: string; transform: string; state: string | null }[] = [];
      for (const choice of document.querySelectorAll("[data-slot=radio-group-choice]")) {
        const ring = choice.querySelector("span[class*=rounded-full]");
        if (!ring) continue;
        const cs = getComputedStyle(ring);
        out.push({ paint: cs.backgroundImage, scale: cs.scale, transform: cs.transform, state: choice.getAttribute("data-state") });
      }
      return out;
    });
    expect(rings.length).toBeGreaterThan(1);
    expect(rings.some((r) => r.state === "checked"), "one option is selected").toBe(true);
    for (const r of rings) {
      expect(r.scale, `a ring rests without a scale (got ${r.scale})`).toBe("none");
      expect(r.transform, `a ring rests without a transform (got ${r.transform})`).toBe("none");
      if (r.state === "checked") {
        expect(r.paint, "the checked ring paints a dot in the brand accent").toContain(accent);
      } else {
        expect(r.paint, "an unchecked ring paints no accent dot").not.toContain(accent);
      }
    }
  });
}

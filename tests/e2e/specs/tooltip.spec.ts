import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Native `title` tooltips are slow, unthemed and not shown on focus, so the app uses its own
// (Radix in React, a delegated `data-tip` controller elsewhere).

test("a truncated sidebar page name shows the fast tooltip (not a native title)", async ({ page }) => {
  await openDemo(page);
  await page.waitForSelector("[data-testid=tree-page-name]", { timeout: 15000 });

  const idx = await page.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLElement>("[data-testid=tree-page-name]")];
    return rows.findIndex((el) => el.scrollWidth > el.clientWidth);
  });
  test.skip(idx < 0, "no truncated page name in this fixture");
  // The tooltip is declared on the row and measures the name inside it.
  const row = page.locator("[data-testid=tree-page]").nth(idx).locator("div").first();

  await row.hover();
  // Sidebar rows use `data-tip-if-truncated`. Either attribute is fine.
  await expect.poll(
    async () => (await row.getAttribute("data-tip")) ?? (await row.getAttribute("data-tip-if-truncated")),
    { timeout: 2000 },
  ).toBeTruthy();
  expect(await row.getAttribute("title"), "no native title is left behind").toBeNull();

  // The native delay is about 1s. Ours is 180ms.
  const shown = await page.evaluate(async () => {
    const name = [...document.querySelectorAll<HTMLElement>("[data-testid=tree-page-name]")]
      .find((e) => e.scrollWidth - e.clientWidth > 1);
    const el = name?.closest("[data-tip-if-truncated]") as HTMLElement | null;
    if (!el) return { appeared: false, ms: -1 };
    const t0 = performance.now();
    el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    for (let i = 0; i < 60; i++) {
      const tip = document.querySelector(".wks-tip") as HTMLElement | null;
      if (tip && !tip.hidden) return { appeared: true, ms: Math.round(performance.now() - t0), text: tip.textContent ?? "" };
      await new Promise((r) => setTimeout(r, 20));
    }
    return { appeared: false, ms: -1 };
  });
  expect(shown.appeared, "the delegated tooltip bubble appears").toBe(true);
  expect(shown.ms, "and it appears fast (well under the ~1s native delay)").toBeLessThan(600);
});

test("the delegated tooltip also appears on keyboard focus (native title never does)", async ({ page }) => {
  await openDemo(page);
  await page.waitForSelector("[data-testid=tree-page]", { timeout: 15000 });

  const rep = await page.evaluate(async () => {
    // The button must be laid out for placement. The host reuses one bubble node, so wait for its text.
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.tip = "focus tooltip probe";
    btn.textContent = "probe";
    btn.setAttribute("aria-label", "probe button");
    btn.style.cssText = "position:fixed;left:40px;top:200px;z-index:1";
    document.body.appendChild(btn);
    btn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    btn.focus();
    let shown = false;
    for (let i = 0; i < 80; i++) {
      const tip = document.querySelector(".wks-tip") as HTMLElement | null;
      if (tip && !tip.hidden && (tip.textContent ?? "").includes("focus tooltip probe")) { shown = true; break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    const keptLabel = btn.getAttribute("aria-label");
    btn.remove();
    return { shown, keptLabel };
  });
  expect(rep.shown, "focus shows the tooltip").toBe(true);
  expect(rep.keptLabel, "aria-label is untouched").toBe("probe button");
});

test("the tooltip surface follows the theme (readable in dark)", async ({ page }) => {
  await openDemo(page);
  await page.waitForSelector("[data-testid=tree-page]", { timeout: 15000 });
  const rep = await page.evaluate(async () => {
    document.documentElement.setAttribute("data-theme", "dark");
    const btn = document.createElement("button");
    btn.dataset.tip = "dark probe";
    btn.style.cssText = "position:fixed;left:40px;top:200px;z-index:1";
    document.body.appendChild(btn);
    btn.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    let tip: HTMLElement | null = null;
    for (let i = 0; i < 80; i++) {
      const t = document.querySelector(".wks-tip") as HTMLElement | null;
      if (t && !t.hidden && (t.textContent ?? "").includes("dark probe")) { tip = t; break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    const cs = tip ? getComputedStyle(tip) : null;
    const out = { shown: !!tip, bg: cs?.backgroundColor ?? "", fg: cs?.color ?? "", pos: cs?.position ?? "" };
    btn.remove();
    return out;
  });
  expect(rep.shown, "the bubble showed for the probe").toBe(true);
  expect(rep.bg).not.toBe("rgba(0, 0, 0, 0)");
  expect(rep.bg).not.toBe("");
  expect(rep.pos, "fixed positioning keeps it out of any widget's overflow").toBe("fixed");
});

// The row's hover buttons appear after mouseenter and narrow the name, so truncation is checked when
// the delay elapses.
test("a name that becomes truncated only after hover still gets a tooltip", async ({ page }) => {
  await openDemo(page);
  await page.waitForSelector("[data-testid=tree-page-name]", { timeout: 15000 });

  const result = await page.evaluate(async () => {
    const el = document.querySelector<HTMLElement>("[data-testid=tree-page-name]");
    if (!el) return { ok: false, reason: "no row" };
    el.style.width = "600px";
    el.style.maxWidth = "600px";
    const fitsAtHover = el.scrollWidth - el.clientWidth <= 1;
    el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    el.style.width = "40px";
    el.style.maxWidth = "40px";
    const clippedAfter = el.scrollWidth - el.clientWidth > 1;
    for (let i = 0; i < 60; i++) {
      const tip = document.querySelector(".wks-tip") as HTMLElement | null;
      if (tip && !tip.hidden) return { ok: true, fitsAtHover, clippedAfter, text: tip.textContent ?? "" };
      await new Promise((r) => setTimeout(r, 20));
    }
    return { ok: false, fitsAtHover, clippedAfter, reason: "no bubble" };
  });

  expect(result.fitsAtHover, "the name fits when the pointer arrives").toBe(true);
  expect(result.clippedAfter, "and is clipped once the hover affordances take their space").toBe(true);
  expect(result.ok, "the host re-measures at show time").toBe(true);
});

test("a name that fits the whole time gets no tooltip (no needless bubbles)", async ({ page }) => {
  await openDemo(page);
  await page.waitForSelector("[data-testid=tree-page-name]", { timeout: 15000 });

  const shown = await page.evaluate(async () => {
    const el = document.querySelector<HTMLElement>("[data-testid=tree-page-name]");
    if (!el) return "no row";
    el.style.width = "900px";
    el.style.maxWidth = "900px";
    el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    for (let i = 0; i < 30; i++) {
      const tip = document.querySelector(".wks-tip") as HTMLElement | null;
      if (tip && !tip.hidden) return "shown";
      await new Promise((r) => setTimeout(r, 20));
    }
    return "not shown";
  });
  expect(shown, "a fully visible name needs no tooltip").toBe("not shown");
});

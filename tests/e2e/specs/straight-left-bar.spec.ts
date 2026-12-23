import { test, expect } from "@playwright/test";
import { openDemo, openScratch, enterEdit, sleep } from "../helpers";

// Coloured left bars must be straight. A thick left border or inset shadow on a box with rounded left
// corners curves at both ends, so any such element fails. A plain 1px frame is not a bar.
async function curvedBars(page: import("@playwright/test").Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("*")]
      .map((el) => {
        const cs = getComputedStyle(el);
        const px = (v: string) => parseFloat(v) || 0;
        // A left bar is a thick left border or an inset shadow. The computed form puts `inset` last
        // (`rgb(...) 2px 0px 0px 0px inset`), so read the first offset positionally.
        const borderBar = px(cs.borderLeftWidth) >= 2;
        // `box-shadow` is a list, and Tailwind's ring utilities put transparent zero shadows first.
        const shadowBar = cs.boxShadow.split(/,(?![^(]*\))/).some((part) => {
          if (!part.includes("inset")) return false;
          const offsets = part.match(/(-?[\d.]+)px/g) ?? [];
          return px(offsets[0] ?? "0") >= 2;
        });
        if (!borderBar && !shadowBar) return null;
        const roundedLeft = px(cs.borderTopLeftRadius) > 0 || px(cs.borderBottomLeftRadius) > 0;
        if (!roundedLeft) return null;
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) return null;
        return {
          tag: el.tagName.toLowerCase(),
          testid: el.dataset.testid ?? "",
          cls: el.className.toString().slice(0, 60),
          borderLeft: cs.borderLeftWidth + " " + cs.borderLeftColor,
          shadow: cs.boxShadow.slice(0, 60),
          radius: `${cs.borderTopLeftRadius}/${cs.borderBottomLeftRadius}`,
        };
      })
      .filter(Boolean));
}

for (const [name, path] of [["settings", "/admin/members"], ["login", "/"], ["space settings", "/spaces/demo_space/settings/members"]] as const) {
  test(`no curved left bar on ${name}`, async ({ page }) => {
    await openDemo(page);
    await page.goto(path);
    await sleep(1200);
    const found = await curvedBars(page);
    expect(found, `a coloured left bar against a rounded left edge: ${JSON.stringify(found)}`).toEqual([]);
  });
}

// Container macros: a rounded frame is fine, but its bar must not be a border that follows the curve.
// An absolutely positioned strip or background band stays straight.
const CONTAINER_SOURCES = [
  ":::note\nnote body\n:::",
  ":::info\ninfo body\n:::",
  ":::tip\ntip body\n:::",
  ":::warning\nwarning body\n:::",
  ":::danger\ndanger body\n:::",
  ":::todo\n- [ ] one\n- [ ] two\n:::",
  ":::details[more]\ndetails body\n:::",
];

test("no container macro's bar bends around its frame", async ({ page }) => {
  await openScratch(page, "container-bars");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(CONTAINER_SOURCES.join("\n\n") + "\n\ntail\n");
  await sleep(1500);

  const found = await page.evaluate(() => {
    const px = (v: string) => parseFloat(v) || 0;
    const out: { cls: string; why: string }[] = [];
    let barsSeen = 0;
    for (const el of [...document.querySelectorAll<HTMLElement>("[data-pane=preview] *")]) {
      const cs = getComputedStyle(el);
      // A left border thicker than the others, or with its own colour. A plain 1px frame is a box.
      const l = px(cs.borderLeftWidth);
      const others = [px(cs.borderTopWidth), px(cs.borderRightWidth), px(cs.borderBottomWidth)];
      const thicker = l >= 2 && l > Math.max(...others);
      const leftOnlyColour = l >= 2 && cs.borderLeftColor !== cs.borderTopColor;
      // Also count bars drawn as a `::before` strip or a background layer.
      const b = getComputedStyle(el, "::before");
      const pseudo = b.position === "absolute" && px(b.width) >= 2 && px(b.width) <= 12 && b.left === "0px";
      const grad = /linear-gradient\(\s*to right/.test(cs.backgroundImage || "");
      if (pseudo || grad) barsSeen++;
      if (!thicker && !leftOnlyColour) continue;
      barsSeen++;
      const rounded = px(cs.borderTopLeftRadius) > 0 || px(cs.borderBottomLeftRadius) > 0;
      if (rounded) out.push({ cls: el.className.toString().slice(0, 60), why: `border ${cs.borderLeftWidth} on a radius ${cs.borderTopLeftRadius}/${cs.borderBottomLeftRadius}` });
    }
    return { out, barsSeen };
  });

  expect(found.barsSeen, "the fixture rendered elements that carry a left bar").toBeGreaterThan(0);
  expect(found.out, `a bar drawn as a border on a rounded frame will bend: ${JSON.stringify(found.out)}`).toEqual([]);
});

// A strip takes no layout space, so padding must be derived from the bar-width token to keep content in
// place. Widen the token at runtime: every strip-bearing element's padding must grow by the same amount.
test("a strip does not eat into the space the border used to hold", async ({ page }) => {
  await openScratch(page, "container-bars-c");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(CONTAINER_SOURCES.join("\n\n") + "\n\ntail\n");
  await sleep(1500);

  const GROW = 10;
  const measured = await page.evaluate((grow) => {
    const px = (v: string) => parseFloat(v) || 0;
    const bars = () => {
      const out = new Map<HTMLElement, { strip: number; padLeft: number }>();
      for (const el of [...document.querySelectorAll<HTMLElement>("[data-pane=preview] *")]) {
        const cs = getComputedStyle(el);
        const b = getComputedStyle(el, "::before");
        // The painted width, from a `::before` strip or a background layer.
        let w = 0;
        if (b.position === "absolute" && b.left === "0px") w = px(b.width);
        else {
          // Chrome expands the gradient shorthand with a leading `0px`, so take the first non-zero value.
          if (/linear-gradient\(\s*to right/.test(cs.backgroundImage || "")) {
            w = ((cs.backgroundImage.match(/(\d+(?:\.\d+)?)px/g) || []).map(parseFloat).find((v) => v > 0)) ?? 0;
          }
        }
        if (w < 2 || w > 6 + grow) continue;
        out.set(el, { strip: w, padLeft: px(cs.paddingLeft) });
      }
      return out;
    };
    const before = bars();
    document.documentElement.style.setProperty("--wks-bar-w", `${3 + grow}px`);
    const after = bars();
    document.documentElement.style.removeProperty("--wks-bar-w");
    return [...before].map(([el, b]) => ({
      cls: el.className.toString().slice(0, 50),
      stripGrew: (after.get(el)?.strip ?? b.strip) - b.strip,
      padGrew: (after.get(el)?.padLeft ?? b.padLeft) - b.padLeft,
    }));
  }, GROW);

  expect(measured.length, "the fixture rendered elements that draw a strip").toBeGreaterThan(0);
  for (const m of measured) {
    expect(m.stripGrew, `${m.cls}: draws its bar from the shared width token`).toBeCloseTo(GROW, 0);
    expect(m.padGrew, `${m.cls}: reserves the bar's width — its content moved ${m.padGrew}px when the bar grew ${GROW}px`)
      .toBeCloseTo(GROW, 0);
  }
});

// Absolutely positioned children ignore padding (e.g. the `:::todo` icon), so they must also be
// placed from the bar's width.
test("what the padding cannot move is placed from the bar's width too", async ({ page }) => {
  await openScratch(page, "container-bars-d");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(CONTAINER_SOURCES.join("\n\n") + "\n\ntail\n");
  await sleep(1500);

  const GROW = 10;
  const measured = await page.evaluate((grow) => {
    const placed = () => {
      const out: { key: string; dx: number }[] = [];
      for (const el of [...document.querySelectorAll<HTMLElement>("[data-pane=preview] *")]) {
        // A strip is a `::before` or a background band (first non-zero gradient stop).
        const b = getComputedStyle(el, "::before");
        const img = getComputedStyle(el).backgroundImage || "";
        let w = 0;
        if (b.position === "absolute" && b.left === "0px") w = parseFloat(b.width) || 0;
        else if (/linear-gradient\(\s*to right/.test(img)) {
          w = ((img.match(/(\d+(?:\.\d+)?)px/g) || []).map(parseFloat).find((v) => v > 0)) ?? 0;
        }
        if (w < 2 || w > 6 + grow) continue;
        const box = el.getBoundingClientRect();
        for (const kid of [...el.querySelectorAll<HTMLElement>("*")]) {
          const cs = getComputedStyle(kid);
          if (cs.position !== "absolute") continue;
          // Only children that end before the content are in the left gutter. Chrome resolves `left` even for
          // `right`-anchored elements, so compare geometry. `left: 0` affordances are flush to the edge by design.
          const k = kid.getBoundingClientRect();
          const padLeft = parseFloat(getComputedStyle(el).paddingLeft) || 0;
          if (parseFloat(cs.left) === 0 || k.right > box.left + padLeft + 1) continue;
          const cls = `${el.className.toString().split(/\s+/).slice(-1)[0]} > ${kid.className.toString().split(/\s+/)[0]}`;
          out.push({ key: cls, dx: kid.getBoundingClientRect().left - box.left });
        }
      }
      return out;
    };
    const before = placed();
    document.documentElement.style.setProperty("--wks-bar-w", `${3 + grow}px`);
    const after = placed();
    document.documentElement.style.removeProperty("--wks-bar-w");
    return before.map((b, i) => ({ key: b.key, moved: (after[i]?.dx ?? b.dx) - b.dx }));
  }, GROW);

  expect(measured.length, "the fixture drew a strip box with something absolutely placed in it").toBeGreaterThan(0);
  for (const m of measured) {
    expect(m.moved, `${m.key}: placed from the bar's width — it moved ${m.moved}px when the bar grew ${GROW}px`)
      .toBeCloseTo(GROW, 0);
  }
});

test("the bar is still 3px and in the type's colour", async ({ page }) => {
  await openScratch(page, "container-bars-b");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::warning\nheads up\n:::\n\n:::todo\n- [ ] a\n:::\n\ntail\n");
  await sleep(1500);

  const strips = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-pane=preview] .cm-lp-callout")].slice(0, 4).map((el) => {
      const cs = getComputedStyle(el);
      // The bar is a background band: its width is the first non-zero gradient stop.
      const img = cs.backgroundImage || "";
      const band = (img.match(/(\d+(?:\.\d+)?)px/g) || []).map(parseFloat).find((v) => v > 0) ?? 0;
      return {
        cls: el.className.slice(0, 40),
        w: band,
        bg: (img.match(/rgba?\([^)]*\)/) || ["none"])[0],
        clipped: cs.backgroundClip,
      };
    }));
  expect(strips.length, "callout containers rendered").toBeGreaterThan(0);
  for (const s of strips) {
    expect(s.w, `${s.cls}: the bar is still 3px`).toBeCloseTo(3, 0);
    expect(s.bg, `${s.cls}: carries a colour`).not.toBe("none");
    expect(s.bg, `${s.cls}: colour is not transparent`).not.toMatch(/rgba\(0, 0, 0, 0\)/);
    // Painted inside the box, so the frame's radius clips it.
    expect(s.clipped, `${s.cls}: drawn inside the box, so its corners cut the bar`).toBe("border-box");
  }
});

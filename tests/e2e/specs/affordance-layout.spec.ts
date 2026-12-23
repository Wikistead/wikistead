import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// The affordances of a block (chrome row, raw-edit pill) never overlap, and only the focused block
// offers one.
const NESTED = `::::columns
:::column
:::note[Inner]
inner body text
:::
:::
:::column
right side
:::
::::

tail line
`;

// A top-level macro shows its chrome row and raw-entry pill at once, the one case where they can
// collide. A nested macro suppresses the container's row.
const TOPLEVEL = `:::note[Top]
top body text
:::

after the block
`;

const AFFORDANCE_SEL = ".cm-macro-presence-box, .cm-lp-macro-btnrow, .cm-lp-macro-richui-raw";

async function visibleAffordances(page: import("@playwright/test").Page) {
  return page.evaluate((sel) => {
    const out: { cls: string; top: number; bottom: number; left: number; right: number }[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      if (parseFloat(cs.opacity || "1") <= 0.01) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      out.push({ cls: el.className, top: r.top, bottom: r.bottom, left: r.left, right: r.right });
    }
    return out;
  }, AFFORDANCE_SEL);
}

const intersects = (a: { top: number; bottom: number; left: number; right: number }, b: typeof a) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

test("block affordances never overlap with the caret on a macro", async ({ page }) => {
  await openScratch(page, `affordance-overlap-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(TOPLEVEL);
  await sleep(600);

  // with the caret on the block both of its affordances are visible
  await page.getByText("top body text", { exact: false }).first().click();
  await sleep(500);

  const rects = await visibleAffordances(page);
  // the fixture must render chrome, or the overlap check has nothing to compare
  expect(rects.length, `the block offers an affordance, saw ${JSON.stringify(rects)}`).toBeGreaterThanOrEqual(1);

  const collisions: string[] = [];
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      if (intersects(rects[i]!, rects[j]!)) {
        const ov = Math.min(rects[i]!.bottom, rects[j]!.bottom) - Math.max(rects[i]!.top, rects[j]!.top);
        collisions.push(`${rects[i]!.cls} × ${rects[j]!.cls} (${Math.round(ov)}px)`);
      }
    }
  }
  expect(collisions, "no two visible affordances overlap").toEqual([]);
});

test("placed affordances stay inside the editor", async ({ page }) => {
  await openScratch(page, `affordance-visible-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(TOPLEVEL);
  await sleep(600);
  await page.getByText("top body text", { exact: false }).first().click();
  await sleep(500);

  const rects = await visibleAffordances(page);
  const scroller = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>("[data-pane=preview] .cm-scroller");
    const r = el!.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  });
  // placement must not push an affordance out of view
  for (const r of rects) {
    expect(r.top, `${r.cls} above the surface`).toBeGreaterThanOrEqual(scroller.top - 1);
    expect(r.bottom, `${r.cls} below the surface`).toBeLessThanOrEqual(scroller.bottom + 1);
  }
});

// With the caret in `::::columns > :::column > :::note`, ancestors show no entry affordance.
test("only the innermost block shows an entry affordance", async ({ page }) => {
  await openScratch(page, `affordance-inner-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(NESTED);
  await sleep(600);
  await page.getByText("inner body text", { exact: false }).first().click();
  await sleep(600);

  const report = await page.evaluate(() => {
    const visible = (e: HTMLElement) => {
      const c = getComputedStyle(e);
      return c.display !== "none" && c.visibility !== "hidden" && parseFloat(c.opacity || "1") > 0.01;
    };
    const hints = [...document.querySelectorAll<HTMLElement>(".cm-lp-macro-edit")].filter(visible);
    // pairs of visible affordances where one block's wrap contains the other
    const wrapOf = (e: HTMLElement) => e.closest(".cm-lp-macro-wrap");
    const pairs: string[] = [];
    for (const a of hints) {
      for (const b of hints) {
        if (a === b) continue;
        const wa = wrapOf(a);
        if (wa && wa !== wrapOf(b) && wa.contains(b)) pairs.push(`${a.dataset.testid ?? "?"} ⊃ ${b.dataset.testid ?? "?"}`);
      }
    }
    return { count: hints.length, pairs };
  });

  expect(report.count, "the innermost block offers an entry affordance").toBeGreaterThan(0);
  expect(report.pairs, "ancestors show none while a descendant does").toEqual([]);
});

// Hover re-mounts affordances as CodeMirror rebuilds the widget, so placement must survive pointer
// movement. Known failure: with the row mid-rebuild, a placement pass can leave a stale offset and
// some frames show the pair 8px apart. Fix by placing from the block's own rectangle.
test("affordances stay apart while the pointer moves", async ({ page }) => {
  await openScratch(page, `affordance-move-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(TOPLEVEL);
  await sleep(600);
  await page.getByText("top body text", { exact: false }).first().click();
  await sleep(500);

  const box = await page.getByText("top body text", { exact: false }).first().boundingBox();
  expect(box, "the macro is on screen").not.toBeNull();

  // Check the displacement as well as the overlap: mid-remount an element can be transparent for a
  // tick, which an overlap check alone would skip.
  const lost: string[] = [];
  const collisions: string[] = [];
  for (let step = 0; step < 12; step++) {
    await page.mouse.move(box!.x + 8 + step * 10, box!.y - 8 + (step % 4) * 6);
    await sleep(80);
    const frame = await page.evaluate((sel) => {
      const out: { cls: string; transform: string; top: number; bottom: number; left: number; right: number; shown: boolean }[] = [];
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        out.push({
          cls: el.className,
          transform: cs.transform,
          top: r.top, bottom: r.bottom, left: r.left, right: r.right,
          shown: cs.visibility !== "hidden" && cs.display !== "none" && parseFloat(cs.opacity || "1") > 0.01,
        });
      }
      return out;
    }, AFFORDANCE_SEL);

    // Only the pill is displaced, so `transform: none` on a shown pill means the placement was wiped.
    const pill = frame.find((f) => f.cls.includes("cm-lp-macro-richui-raw"));
    const row = frame.find((f) => f.cls.includes("cm-lp-macro-btnrow"));
    if (pill && row && pill.shown && row.shown && pill.transform === "none") {
      const overlapping = pill.left < row.right && row.left < pill.right && pill.top < row.bottom && row.top < pill.bottom;
      lost.push(`step ${step}: pill lost its displacement (overlapping=${overlapping})`);
    }
    const shownRects = frame.filter((f) => f.shown);
    for (let i = 0; i < shownRects.length; i++) {
      for (let j = i + 1; j < shownRects.length; j++) {
        const a = shownRects[i]!, b = shownRects[j]!;
        if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
          collisions.push(`step ${step}: ${a.cls} × ${b.cls} (${Math.round(Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))}px)`);
        }
      }
    }
  }
  expect(lost, "placement survives pointer movement").toEqual([]);
  expect(collisions, "no overlap at any point during the movement").toEqual([]);
});

// With the caret in the inner note, only that block offers an affordance. Checked by which block
// owns each one, since a count alone would accept the parent's or another block's.
test("only the focused block offers an affordance", async ({ page }) => {
  await openScratch(page, `affordance-focus-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`${NESTED}\n::::tabs\n:::tab[One]\nunrelated tab body\n:::\n::::\n\nend\n`);
  await sleep(700);
  await page.getByText("inner body text", { exact: false }).first().click();
  await sleep(600);

  // A macro nested in a layout container has no `.cm-lp-macro-wrap`. It is the `[data-mac-pos]` slot.
  const report = await page.evaluate(() => {
    const visible = (e: HTMLElement) => {
      const c = getComputedStyle(e);
      return c.display !== "none" && c.visibility !== "hidden" && parseFloat(c.opacity || "1") > 0.01;
    };
    const cursor = document.querySelector<HTMLElement>(".cm-cursor-primary, .cm-cursor");
    // A nested macro being edited is replaced by an edit island, so the island counts as the block.
    const holder = cursor?.parentElement?.closest<HTMLElement>(
      "[data-mac-pos], .cm-lp-slot-edit-island, .cm-lp-nested-edit-island, .cm-lp-macro-wrap",
    ) ?? null;
    const containerOfHolder = holder?.parentElement?.closest<HTMLElement>(".cm-lp-macro-wrap") ?? null;
    const marked = [...document.querySelectorAll<HTMLElement>(".cm-aff-focus")];
    const strayChrome = [...document.querySelectorAll<HTMLElement>(".cm-lp-macro-btnrow, .cm-lp-macro-richui-raw")]
      .filter(visible)
      .filter((el) => !(holder && holder.contains(el)))
      .map((el) => `${el.className} @${Math.round(el.getBoundingClientRect().top)}`);
    return {
      holderIsNested: !!holder && (holder.hasAttribute("data-mac-pos") || !holder.classList.contains("cm-lp-macro-wrap")),
      containerMarked: !!containerOfHolder?.classList.contains("cm-aff-focus"),
      markedCount: marked.length,
      markedIsHolder: marked.length === 1 && marked[0] === holder,
      strayChrome,
    };
  });

  // the caret is inside a nested macro
  expect(report.holderIsNested, "the caret is in a nested macro").toBe(true);
  // the container does not wear the focus mark
  expect(report.containerMarked, "the container is not focused").toBe(false);
  expect(report.markedCount, "exactly one block is focused").toBe(1);
  expect(report.markedIsHolder, "the focused block is the one holding the caret").toBe(true);
  // no chrome anywhere else, including the unrelated tabs block
  expect(report.strayChrome, "no block but the focused one shows chrome").toEqual([]);
});

// The raw pill (source to rich editor) and the rendered block's pencil do different things, so their
// tooltip and icon must differ. Each only shows in its own state, so read them one at a time.
test("the two entry affordances are told apart", async ({ page }) => {
  await openScratch(page, `affordance-distinct-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(NESTED);
  await sleep(800);

  // 1. the rendered nested note's own control (hover-gated, so only existence and wording)
  const rows = await page.evaluate(() => {
    const list = [...document.querySelectorAll<HTMLElement>(".cm-lp-macro-edit, .cm-lp-callout-panel-edit")]
      .filter((e) => !e.classList.contains("cm-lp-macro-richui-raw"));
    return list.map((r) => ({ tip: r.dataset.tip ?? "", svg: r.querySelector("svg")?.innerHTML ?? "" }));
  });
  expect(rows.length, "the rendered block offers its own control").toBeGreaterThan(0);
  expect(rows.every((r) => r.tip.length > 0), "each control names what it does").toBe(true);

  // 2. the raw pill, after clicking into the note reveals its source
  await page.getByText("inner body text", { exact: false }).first().click();
  await sleep(600);
  const pill = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".cm-lp-macro-richui-raw");
    return el ? { tip: el.dataset.tip ?? "", svg: el.querySelector("svg")?.innerHTML ?? "" } : null;
  });
  expect(pill, "the revealed source offers the raw pill").not.toBeNull();
  expect(pill!.tip, "the pill names what it does").toBeTruthy();

  expect(rows.map((r) => r.tip), "the tooltips differ").not.toContain(pill!.tip);
  if (pill!.svg && rows.some((r) => r.svg.length > 0)) {
    expect(rows.filter((r) => r.svg.length > 0).map((r) => r.svg), "the icons differ").not.toContain(pill!.svg);
  }
});

// Hovering a nested macro offers that macro's own affordance, and the visible set stays stable while
// the pointer rests, including across an async diagram swap that replaces the slot's children.
test("a hovered nested macro offers its own affordance steadily", async ({ page }) => {
  await openScratch(page, `affordance-steady-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(NESTED);
  await sleep(700);

  // hover with the caret in the tail line, so the pointer alone decides focus
  await page.getByText("inner body text", { exact: false }).first().hover();
  await sleep(600);

  const samples: { key: string; entries: { ownsHoveredBlock: boolean; top: number }[] }[] = [];
  for (let i = 0; i < 8; i++) {
    samples.push(
      await page.evaluate(() => {
        const visible = (e: HTMLElement) => {
          const c = getComputedStyle(e);
          return c.display !== "none" && c.visibility !== "hidden" && parseFloat(c.opacity || "1") > 0.01;
        };
        const hovered = [...document.querySelectorAll<HTMLElement>("[data-mac-pos]")]
          .find((el) => el.textContent?.includes("inner body text")) ?? null;
        const entries = [...document.querySelectorAll<HTMLElement>(".cm-lp-macro-edit, .cm-lp-macro-btnrow, .cm-lp-macro-richui-raw")]
          .filter(visible)
          // the pencil inside the chrome row counts as part of the row
          .filter((e) => !e.closest(".cm-lp-macro-btnrow") || e.classList.contains("cm-lp-macro-btnrow"))
          .map((e) => ({
            // compare host nodes, since testids change when a renderer is renamed
            ownsHoveredBlock: (e.closest("[data-mac-pos]") ?? e.closest(".cm-lp-macro-wrap"))
              === (hovered?.closest("[data-mac-pos]") ?? null),
            top: Math.round(e.getBoundingClientRect().top),
          }));
        return { key: JSON.stringify(entries.map((x) => `${x.ownsHoveredBlock}@${x.top}`).sort()), entries };
      }),
    );
    await sleep(250);
  }

  // the pointer did not move, so the set must not change
  const distinct = new Set(samples.map((s) => s.key));
  expect([...distinct], "the visible set holds still while the pointer rests").toHaveLength(1);
  // each affordance belongs to the hovered block
  const entries = samples[0]!.entries;
  expect(entries.length, `the hovered nested macro offers an affordance, saw ${samples[0]!.key}`).toBeGreaterThanOrEqual(1);
  for (const e of entries) {
    expect(e.ownsHoveredBlock, "every visible affordance belongs to the hovered nested block").toBe(true);
  }
});

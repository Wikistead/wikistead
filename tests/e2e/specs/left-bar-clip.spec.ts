import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { HAS_LEFT_BAR } from "../left-bar";

// Every coloured left strip stays inside the rounded box it belongs to. `border-radius` clips a box's
// background but not its absolutely positioned children, so a square strip pokes out at the corners
// (visible in dark against the warning yellow). Only the editor's callout panel draws a bar.

/** Every element with a coloured left bar, however it is drawn. The predicate is shared (`../left-bar`);
 *  a bar must not be a border on a rounded box. */
const STRIPS = `[...document.querySelectorAll('*')].map((el) => {
  const cs = getComputedStyle(el);
  const before = getComputedStyle(el, '::before');
  const w = (v) => parseFloat(v) || 0;
  const kind = ${HAS_LEFT_BAR}(el);
  if (!kind) return null;
  const radius = Math.max(w(cs.borderTopLeftRadius), w(cs.borderBottomLeftRadius));
  return {
    cls: (el.className?.toString?.() ?? '').slice(0, 60),
    testid: el.getAttribute('data-testid'),
    kind,
    radius,
    // A pseudo-element strip must inherit the corners; a background is clipped by them; a border on a
    // rounded box cannot follow them.
    stripRadius: kind === 'pseudo'
      ? Math.max(w(before.borderTopLeftRadius), w(before.borderBottomLeftRadius))
      : kind === 'background' ? radius : 0,
    shared: el.classList.contains('wks-left-bar'),
  };
}).filter(Boolean)`;

async function stripsOn(page: Page): Promise<Record<string, unknown>[]> {
  return await page.evaluate(STRIPS) as Record<string, unknown>[];
}

test.beforeEach(async ({ page }) => {
  // Dark theme, where an escaping corner is visible.
  await page.addInitScript(() => { try { localStorage.setItem("wks.theme", "dark"); } catch { /* private */ } });
});

test("coloured left strips follow their box's rounded corners", async ({ page }) => {
  test.setTimeout(180_000);
  // The strip appears in the editing surface (a callout is a run of lines).
  await openScratch(page, `left-bar-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate(() => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no view");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: [
      ":::warning[Warning]", "warning body", ":::", "",
      ":::note[Note]", "note body", ":::", "",
      ":::todo", "- [ ] one", "- [ ] two", ":::", "",
    ].join("\n") } });
  });
  await sleep(1500);

  const strips = await stripsOn(page);
  expect(strips.length, "the editor drew strips").toBeGreaterThan(0);
  const bent = strips.filter((f) => f.kind === "border" && (f.radius as number) > 0);
  expect(bent, `a coloured left border on a rounded line: ${JSON.stringify(bent)}`).toEqual([]);
  const escaping = strips.filter((f) => (f.radius as number) > 0 && (f.stripRadius as number) <= 0);
  expect(escaping, `a square strip on a rounded line: ${JSON.stringify(escaping)}`).toEqual([]);
});

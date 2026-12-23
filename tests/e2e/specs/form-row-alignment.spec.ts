import { test, expect, type Page } from "@playwright/test";

// Rows mixing a labelled field with a bare control keep the controls on one line.
// Screens come from the settings rail and rows from the DOM shape, so new ones are covered.

const RAIL_TABS = '[data-testid^="settings-tab-"]';

/** Allowed bottom-edge difference in px. */
const TOLERANCE = 1;

type Row = {
  where: string;
  /** Bottom edge of each control on the line. */
  controls: { what: string; bottom: number }[];
};

/**
 * Rows that mix a labelled field (a column-flex label above its control) with a bare control.
 * Detected by computed style, so class names do not matter.
 */
async function rowsOn(page: Page, where: string): Promise<Row[]> {
  return page.evaluate((pageName) => {
    const CONTROL = "input, textarea, select, button, [role='combobox']";
    const seen = new Set<Element>();
    const out: { where: string; controls: { what: string; bottom: number }[] }[] = [];

    const name = (el: Element): string => {
      const id = el.getAttribute("data-testid") ?? el.closest("[data-testid]")?.getAttribute("data-testid");
      return id ?? `${el.tagName.toLowerCase()}${el.getAttribute("type") ? `[${el.getAttribute("type")}]` : ""}`;
    };
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.width > 0;
    };

    for (const label of Array.from(document.querySelectorAll("label"))) {
      const control = label.querySelector(CONTROL);
      if (!control || !visible(control)) continue;
      const ls = getComputedStyle(label);
      // Only a label stacked above its control makes the row taller.
      if (!ls.display.includes("flex") || !ls.flexDirection.startsWith("column")) continue;

      const row = label.parentElement;
      if (!row || seen.has(row)) continue;
      const rs = getComputedStyle(row);
      if (!rs.display.includes("flex") || rs.flexDirection.startsWith("column")) continue;

      // Measure the control each child draws. Children with none are ignored.
      const measured: { what: string; bottom: number }[] = [];
      let bare = 0;
      for (const child of Array.from(row.children)) {
        const control2 = child.matches(CONTROL) ? child : child.querySelector(CONTROL);
        if (!control2 || !visible(control2)) continue;
        const isNamed = control2.closest("label") !== null && row.contains(control2.closest("label"));
        if (!isNamed) bare += 1;
        measured.push({ what: `${name(control2)}${isNamed ? "" : " (no label)"}`, bottom: Math.round(control2.getBoundingClientRect().bottom) });
      }
      // Only rows mixing both shapes can be ragged.
      if (bare === 0 || measured.length < 2) continue;
      seen.add(row);
      out.push({ where: `${pageName} ${name(row)}`, controls: measured });
    }
    return out;
  }, where);
}

/** Visit every rail tab and collect its mixed rows. */
async function walk(page: Page, root: string): Promise<Row[]> {
  await page.goto(root);
  await expect(page.locator(RAIL_TABS).first(), `the rail rendered at ${root}`).toBeVisible({ timeout: 30_000 });
  const hrefs = await page.locator(RAIL_TABS).evaluateAll((els) =>
    els.map((e) => ({ key: e.getAttribute("data-testid")!.replace("settings-tab-", ""), href: (e as HTMLAnchorElement).getAttribute("href")! })));
  expect(hrefs.length, `${root} has tabs`).toBeGreaterThan(3);

  const out: Row[] = [];
  for (const { key, href } of hrefs) {
    // Navigate by URL so the previous pane is not still mounted.
    await page.goto(href);
    await page.locator("section.overflow-y-auto [data-settings-pane]").first()
      .waitFor({ state: "attached", timeout: 20_000 })
      .catch(() => { /* a tab may draw no pane */ });
    out.push(...await rowsOn(page, `${root} ${key}`));
  }
  return out;
}

test("a labelled field and the button beside it are aligned", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });

  const rows = [...await walk(page, "/admin"), ...await walk(page, "/settings/account")];

  // At least three screens have such rows. Fewer means a rail did not render.
  expect(rows.length, `rows found: ${rows.map((r) => r.where).join(", ")}`).toBeGreaterThanOrEqual(3);

  // Compare control bottoms, since the labelled child is taller by design.
  const ragged = rows
    .map((r) => {
      const bottoms = r.controls.map((c) => c.bottom);
      const spread = Math.max(...bottoms) - Math.min(...bottoms);
      return { ...r, spread };
    })
    .filter((r) => r.spread > TOLERANCE)
    .map((r) => `${r.where}: ${r.spread}px apart — ${r.controls.map((c) => `${c.what}@${c.bottom}`).join(", ")}`);
  expect(ragged, `misaligned rows:\n${ragged.join("\n")}`).toEqual([]);
});

import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The permission table's radio columns stay aligned in every row, including the types with no
// `write` cell, in Japanese and English. Checked by x-coordinate.
test.describe.configure({ mode: "serial" });

type Cols = { none: number[]; read: number[]; write: number[] };

async function columnsOf(page: import("@playwright/test").Page, lang: string): Promise<Cols> {
  await page.addInitScript((l) => { try { localStorage.setItem("wks.lang", l); } catch { /* private */ } }, lang);
  await openDemo(page);
  await page.goto("/admin/api");
  const toggle = page.getByTestId("api-key-narrow-toggle");
  await expect(toggle, "the create form is on screen").toBeVisible({ timeout: 20_000 });
  await toggle.click();
  await expect(page.getByTestId("api-key-perm-list")).toBeVisible({ timeout: 10_000 });
  await sleep(400);

  const rows = page.getByTestId("api-key-perm-row");
  const n = await rows.count();
  expect(n, "the whole vocabulary is offered").toBeGreaterThan(15);

  const out: Cols = { none: [], read: [], write: [] };
  // Measure the radio input: the label's width depends on the word.
  for (const action of ["none", "read", "write"] as const) {
    const inputs = page.locator(`[data-testid$="-${action}"][type="radio"]`);
    const count = await inputs.count();
    for (let i = 0; i < count; i++) {
      const box = await inputs.nth(i).boundingBox();
      if (box) out[action].push(Math.round(box.x));
    }
  }
  return out;
}

for (const lang of ["ja", "en"] as const) {
  test(`${lang} radios line up in one column per action`, async ({ page }) => {
    test.setTimeout(180_000);
    const cols = await columnsOf(page, lang);

    expect(cols.none.length, "every row offers `none`").toBeGreaterThan(15);
    // some types have no `write` cell, which is what could shift the other radios
    expect(cols.write.length, "some types have no write cell")
      .toBeLessThan(cols.none.length);
    expect(cols.write.length, "most types have a write cell").toBeGreaterThan(10);

    for (const action of ["none", "read", "write"] as const) {
      const distinct = [...new Set(cols[action])];
      expect(distinct, `the \`${action}\` column is misaligned :: ${JSON.stringify(cols[action])}`)
        .toHaveLength(1);
    }
    // and the columns are in order, so they have not collapsed
    expect(cols.none[0]!).toBeLessThan(cols.read[0]!);
    expect(cols.read[0]!).toBeLessThan(cols.write[0]!);
  });
}

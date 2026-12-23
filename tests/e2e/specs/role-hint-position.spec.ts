import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The "what this role can do" panel stays beside the option it describes, including options low on the
// screen and at a short viewport. Positions are compared with the option itself. The space grant
// picker has the longest role list and the tenant row picker offers two tiers.
async function openRolePicker(page: Page): Promise<void> {
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  await sleep(400);
  await page.getByTestId("space-grant-capability").click();
  await expect(page.locator("[data-slot=select-content]")).toBeVisible({ timeout: 5_000 });
  await sleep(200);
}

/** The panel's rect and the hovered option's rect, together. */
async function measure(page: Page): Promise<{ panelTop: number; panelH: number; rowTop: number; rowBottom: number } | null> {
  return page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>("[data-testid$='-hint'], [data-testid=select-hint]");
    const item = document.querySelector<HTMLElement>("[data-slot=select-content] [data-highlighted]")
      ?? document.querySelector<HTMLElement>("[data-slot=select-content] [role=option]:hover");
    if (!panel || !item) return null;
    const p = panel.getBoundingClientRect();
    const r = item.getBoundingClientRect();
    return { panelTop: p.top, panelH: p.height, rowTop: r.top, rowBottom: r.bottom };
  });
}

// Two heights: at 720 the list never reaches the lower part of the screen, at 450 it does.
for (const height of [720, 450]) {
test(`the panel stays beside the option it describes (viewport ${height}px)`, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height });
  await openDemo(page);
  await openRolePicker(page);

  // Walk every option with the keyboard. Each must be described beside itself.
  const count = await page.locator("[data-slot=select-content] [role=option]").count();
  expect(count, "the list has options").toBeGreaterThan(2);
  for (let i = 0; i < count; i++) {
    await page.keyboard.press("ArrowDown");
    await sleep(120);
    const m = await measure(page);
    if (!m) continue; // the placeholder has no hint
    // "Beside" means the panel's top is within one panel height of the option. A panel pushed up to fit
    // still counts, one clamped to a fixed line does not.
    const drift = Math.min(Math.abs(m.panelTop - m.rowTop), Math.abs(m.panelTop - m.rowBottom));
    expect(drift, `option ${i}: the panel is ${Math.round(drift)}px from the option (panel ${Math.round(m.panelH)}px)`)
      .toBeLessThanOrEqual(m.panelH + 8);
  }
});
}

// Tenant tier options have panels too. `member` lists only what this tenant's switches confer, so the
// panel content is read from the screen.
test("the tenant tiers raise a panel of their own", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 10_000 });
  await sleep(400);
  // A person's row, since group rows use a different role vocabulary.
  await page.locator("tr:not([data-testid='member-row-group'])")
    .locator("[data-testid=member-role-select]").first().click();
  await expect(page.locator("[data-slot=select-content]")).toBeVisible({ timeout: 5_000 });
  await sleep(200);

  // Radix opens with the selected item highlighted, so rewind to the first option. The step count comes
  // from the list, since a shared tenant may have many custom roles.
  const steps = await page.locator("[data-slot=select-content] [data-slot=select-item]").count() + 2;
  for (let i = 0; i < steps; i++) await page.keyboard.press("ArrowUp");
  await sleep(120);

  // Walk to the admin tier and read its panel.
  let adminPanel = "";
  for (let i = 0; i < steps && !adminPanel; i++) {
    if (i > 0) await page.keyboard.press("ArrowDown");
    await sleep(120);
    const seen = await page.evaluate(() => {
      const item = document.querySelector<HTMLElement>("[data-slot=select-content] [data-highlighted]");
      const panel = document.querySelector<HTMLElement>("[data-testid$='-hint'], [data-testid=select-hint]");
      return item?.dataset.optionValue === "tier:admin" && panel ? panel.textContent ?? "" : "";
    });
    if (seen) adminPanel = seen;
  }
  expect(adminPanel, "the admin tier raises a panel").toBeTruthy();
  // It lists the permissions admin confers.
  expect(adminPanel.toLowerCase(), "the admin panel lists what admin confers").toContain("audit");
});

// An option above the selected one is reachable by rewinding (the highlight starts on the selected value).
test("an option above the selected one is reachable too", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 10_000 });
  await sleep(400);

  // Find a row whose value is not the first option. Which row that is depends on the fixture.
  const triggers = page.getByTestId("member-role-select");
  const rows = await triggers.count();
  expect(rows, "there are rows to look at").toBeGreaterThan(0);

  let firstOption = "";
  let found = false;
  for (let r = 0; r < rows && !found; r++) {
    await triggers.nth(r).click();
    await expect(page.locator("[data-slot=select-content]")).toBeVisible({ timeout: 5_000 });
    await sleep(200);
    const state = await page.evaluate(() => {
      const box = document.querySelector("[data-slot=select-content]")!;
      const opts = Array.from(box.querySelectorAll<HTMLElement>("[role=option]"));
      return {
        first: opts[0]?.dataset.optionValue ?? "",
        highlighted: box.querySelector<HTMLElement>("[data-highlighted]")?.dataset.optionValue ?? "",
      };
    });
    if (state.first && state.highlighted && state.first !== state.highlighted) {
      firstOption = state.first;
      found = true;
      break;
    }
    await page.keyboard.press("Escape");
    await sleep(150);
  }
  expect(found, "a row whose value is not the first option exists").toBe(true);

  // Rewind, then walk.
  for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowUp");
  await sleep(120);

  let panel = "";
  for (let i = 0; i < 12 && !panel; i++) {
    if (i > 0) await page.keyboard.press("ArrowDown");
    await sleep(120);
    panel = await page.evaluate((want) => {
      const item = document.querySelector<HTMLElement>("[data-slot=select-content] [data-highlighted]");
      const p = document.querySelector<HTMLElement>("[data-testid$='-hint'], [data-testid=select-hint]");
      return item?.dataset.optionValue === want && p ? p.textContent ?? "" : "";
    }, firstOption);
  }
  expect(panel, `the first option (${firstOption}) sits above the selected one and still raises its panel`).toBeTruthy();
});

test("a short viewport still gets the panel", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 450 });
  await openDemo(page);
  await openRolePicker(page);

  // The first option with a hint must show a panel. The 220px panel fits the 1280px-wide screen.
  let seen = false;
  const count = await page.locator("[data-slot=select-content] [role=option]").count();
  for (let i = 0; i < count && !seen; i++) {
    await page.keyboard.press("ArrowDown");
    await sleep(150);
    if (await measure(page)) seen = true;
  }
  expect(seen, "at 1280x450 no option ever showed its panel").toBe(true);
});
